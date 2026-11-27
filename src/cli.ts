/**
 * Interfaz de línea de comandos de Nicholas Job Agent (para PowerShell).
 *
 *   .\scripts\agente.ps1 <comando> [opciones]      (o: npm run agente -- <comando> ...)
 *
 * Ejecuta `.\scripts\agente.ps1 ayuda` para ver los comandos.
 */
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { fileEventSink, readEvents } from "./applications/application-log.ts";
import { checkJobs, describeOutcome } from "./applications/check.ts";
import { AnswerBank, jobsNeedingAnswers, submitAnswers, type ProvidedAnswer } from "./applications/answers.ts";
import { ApplicationSender, countSendsOnDay, localDay, type PreSendSummary, type SendReport } from "./applications/application-sender.ts";
import { acknowledgeStretch, approveJob, isAuthorizedApprover, rejectJob, ReviewError } from "./applications/review.ts";
import { evaluateSendGate, runSafetyCheck, SAFETY_CRITICAL_FILES } from "./applications/safety-gate.ts";
import { syncApplications } from "./applications/sync.ts";
import { acquireRunLock, RunLockedError } from "./automation/run-lock.ts";
import { loadEnv, PROJECT_ROOT, type AgentEnv } from "./config/env.ts";
import type { StoredJob } from "./jobs/job-schema.ts";
import { jobRef, JobStore } from "./jobs/job-store.ts";
import { rankJobs } from "./jobs/report.ts";
import { ShortlistPublicApi } from "./jobs/shortlist-public-api.ts";
import { notifyPending } from "./notifications/notifier.ts";
import { oauthFilePath, resolveShortlistConnection } from "./shortlist/connect.ts";
import { loginWithOAuth } from "./shortlist/login.ts";
import { ShortlistMcpClient, ShortlistMcpError } from "./shortlist/shortlist-mcp-client.ts";

const HELP = `
Nicholas Job Agent — comandos (PowerShell: .\\scripts\\agente.ps1 <comando>)

  Revisión
    pendientes [--todas] [--min N]          Vacantes por revisar (por defecto puntaje >= NOTIFY_MIN_SCORE)
    ver <ref>                               Detalle de una vacante
    aprobar <ref> --por "Nicholas" [--nota "..."]
                                            Aprueba UNA vacante (muestra la vacante y pide escribir la ref)
    rechazar <ref> --por "Nicholas" [--motivo "..."]
    retirar <ref> --por "Nicholas"          Quita la aprobación (vuelve a pendiente) si aún no se envió
    confirmar-exigente <ref> --por "Nicholas"
                                            Segunda confirmación cuando Shortlist dice que es exigente

  Shortlist
    login                                   Inicia sesión (OAuth, abre el navegador una vez)
    logout                                  Borra la sesión guardada en este equipo
    cuenta                                  Verifica el registro de Nicholas y su CV (get_account)
    comprobar <ref|URL> [...]               check_job: ¿se puede postular?, portal, ¿ya postulado? (gratis)
    enviar <ref> [--real]                   Comprueba todo antes de enviar. Sin --real NO envía (modo prueba)
    sincronizar                             Actualiza estados con get_applications (solo lectura)
    preguntas                               Postulaciones con preguntas del empleador
    responder <ref> [--real]                Nicholas escribe/confirma cada respuesta; sin --real no envía.
                                            Al enviarlas, Shortlist reanuda la postulación solo
    registro [--min N]                      Últimos N eventos de postulación (resultados y errores)

  Sistema
    estado                                  Resumen: sesión, compuerta de envíos, límite diario, pendientes
    verificar-seguridad                     Ejecuta las pruebas de seguridad y registra el resultado
    notificar                               Regenera reports\\pendientes-revision.md (sin notificación)
`;

type Args = ReturnType<typeof parseCli>;

function parseCli(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      por: { type: "string" },
      nota: { type: "string" },
      motivo: { type: "string" },
      confirmar: { type: "string" },
      real: { type: "boolean", default: false },
      todas: { type: "boolean", default: false },
      min: { type: "string" },
    },
  });
}

class CliError extends Error {}

interface Ctx {
  env: AgentEnv;
  dataDir: string;
  reportsDir: string;
  args: Args;
  print: (text?: string) => void;
  ask: (question: string) => Promise<string>;
}

/* -------------------------------------------------------------------------- */
/*  Utilidades                                                                */
/* -------------------------------------------------------------------------- */

const storePath = (ctx: Ctx) => join(ctx.dataDir, "jobs.json");
const applicationLogPath = () => join(loadEnv().JOB_AGENT_LOG_DIR ?? join(PROJECT_ROOT, "logs"), "postulaciones.jsonl");
const events = () => fileEventSink(applicationLogPath());

async function withLock<T>(ctx: Ctx, fn: () => Promise<T>): Promise<T> {
  const release = await acquireRunLock(join(ctx.dataDir, ".search.lock"));
  try {
    return await fn();
  } finally {
    await release();
  }
}

function requireRef(ctx: Ctx): string {
  const ref = ctx.args.positionals[1];
  if (!ref) throw new CliError("Falta la referencia de la vacante (la columna Ref del reporte).");
  return ref;
}

function requireJob(store: JobStore, ref: string): StoredJob {
  const job = store.find(ref);
  if (!job) throw new CliError(`No existe ninguna vacante con referencia "${ref}". Usa \`pendientes\` para ver las referencias.`);
  return job;
}

function requirePor(ctx: Ctx): string {
  const por = ctx.args.values.por?.trim();
  if (!por) throw new CliError('Indica quién decide: --por "Nicholas".');
  return por;
}

function jobDetail(job: StoredJob): string {
  const p = job.posting;
  const e = job.evaluation;
  const lines = [
    `Ref ${jobRef(p.id)} · ${p.title} — ${p.company}`,
    `  Puntaje: ${e?.score ?? "?"} (${e?.fit ?? "?"}) · Nivel: ${p.level ?? "?"} · Contrato: ${p.employment ?? "?"} · ${p.remote ? "Remota" : (p.workplace ?? "?")} ${p.location ?? ""}`,
    `  Enlace del empleador: ${p.url}`,
    `  En Shortlist:         ${p.shortlistUrl}`,
    `  Estado: ${job.reviewStatus}`,
  ];
  if (e?.matchedSkills.length) lines.push(`  Coinciden: ${e.matchedSkills.join(", ")}`);
  if (e?.missingSkills.length) lines.push(`  No están en el perfil: ${e.missingSkills.join(", ")}`);
  for (const w of e?.warnings ?? []) lines.push(`  ⚠ ${w}`);
  if (job.approval) lines.push(`  Aprobada por ${job.approval.approvedBy} el ${job.approval.approvedAt} (Windows: ${job.approval.windowsUser})`);
  if (job.rejection) lines.push(`  Rechazada por ${job.rejection.rejectedBy} el ${job.rejection.rejectedAt}${job.rejection.reason ? `: ${job.rejection.reason}` : ""}`);
  const app = job.application;
  if (app) {
    if (app.applicationId) lines.push(`  Postulación ${app.applicationId}: ${app.shortlistStatus ?? "?"} (sincronizada ${app.lastSyncedAt ?? "nunca"})`);
    if (app.stretchReasons) lines.push(`  Exigente según Shortlist: ${app.stretchReasons.replace(/\s+/g, " ").slice(0, 600)}`, `  Confirmación de exigencia: ${app.stretchAcknowledgement ? `${app.stretchAcknowledgement.by} (${app.stretchAcknowledgement.at})` : "pendiente"}`);
    for (const q of app.pendingQuestions) lines.push(`  ? ${q}`);
    for (const a of app.attempts) lines.push(`  Intento ${a.at}: ${a.outcome}${a.applicationId ? ` (${a.applicationId})` : ""}`);
    if (app.lastError) lines.push(`  Último error: ${app.lastError}`);
  }
  return lines.join("\n");
}

/** Pide escribir la referencia exacta (o la acepta por --confirmar). */
async function confirmByTypingRef(ctx: Ctx, job: StoredJob, action: string): Promise<void> {
  const ref = jobRef(job.posting.id);
  const given = ctx.args.values.confirmar ?? (await ctx.ask(`Para ${action}, escribe la referencia ${ref} (Enter para cancelar): `));
  if (given.trim().toLowerCase() !== ref) throw new CliError("Cancelado: la referencia no coincide. No se cambió nada.");
}

async function connection(ctx: Ctx) {
  return resolveShortlistConnection(ctx.env, ctx.dataDir);
}

function gate(ctx: Ctx) {
  return () => evaluateSendGate({ sendEnabled: ctx.env.SHORTLIST_SEND_ENABLED, dataDir: ctx.dataDir });
}

/* -------------------------------------------------------------------------- */
/*  Comandos                                                                  */
/* -------------------------------------------------------------------------- */

async function cmdPendientes(ctx: Ctx): Promise<void> {
  const store = await JobStore.open(storePath(ctx));
  const min = ctx.args.values.todas ? 0 : Number(ctx.args.values.min ?? ctx.env.NOTIFY_MIN_SCORE);
  const jobs = rankJobs(store.all().filter((j) => j.reviewStatus === "pending_review" && (j.evaluation?.score ?? 0) >= min));
  ctx.print(`${jobs.length} vacante(s) pendiente(s) de revisión con puntaje >= ${min}:\n`);
  for (const job of jobs) {
    ctx.print(`  ${jobRef(job.posting.id)}  [${String(job.evaluation?.score ?? "?").padStart(3)}]  ${job.posting.title} — ${job.posting.company}`);
  }
  const approved = store.all().filter((j) => j.reviewStatus === "approved");
  if (approved.length > 0) {
    ctx.print(`\nAprobadas sin enviar (${approved.length}):`);
    for (const job of approved) ctx.print(`  ${jobRef(job.posting.id)}  ${job.posting.title} — ${job.posting.company} (por ${job.approval?.approvedBy})`);
  }
}

async function cmdVer(ctx: Ctx): Promise<void> {
  const store = await JobStore.open(storePath(ctx));
  ctx.print(jobDetail(requireJob(store, requireRef(ctx))));
}

async function cmdAprobar(ctx: Ctx): Promise<void> {
  const por = requirePor(ctx);
  if (!isAuthorizedApprover(por, ctx.env.AUTHORIZED_APPROVERS)) {
    throw new CliError(`Solo puede aprobar: ${ctx.env.AUTHORIZED_APPROVERS.join(", ")}. "${por}" no está autorizado.`);
  }
  await withLock(ctx, async () => {
    const store = await JobStore.open(storePath(ctx));
    const job = requireJob(store, requireRef(ctx));
    ctx.print(jobDetail(job));
    ctx.print(`\n${por}: aprobar significa que Nicholas quiere postular a ESTA vacante. Aún no se envía nada.`);
    await confirmByTypingRef(ctx, job, "aprobar");
    approveJob(job, por, { authorizedApprovers: ctx.env.AUTHORIZED_APPROVERS }, ctx.args.values.nota ?? null);
    await store.save();
    ctx.print(`✓ Aprobada por ${job.approval?.approvedBy} el ${job.approval?.approvedAt}. Enlace registrado: ${job.approval?.jobUrl}`);
    ctx.print(`  Siguiente paso: .\\scripts\\agente.ps1 enviar ${jobRef(job.posting.id)}   (modo prueba, no gasta créditos)`);
  });
}

async function cmdRechazar(ctx: Ctx): Promise<void> {
  const por = requirePor(ctx);
  await withLock(ctx, async () => {
    const store = await JobStore.open(storePath(ctx));
    const job = requireJob(store, requireRef(ctx));
    rejectJob(job, por, ctx.args.values.motivo ?? null, {});
    await store.save();
    ctx.print(`✓ Rechazada: ${job.posting.title} — ${job.posting.company} (por ${por}).`);
  });
}

async function cmdRetirar(ctx: Ctx): Promise<void> {
  const por = requirePor(ctx);
  await withLock(ctx, async () => {
    const store = await JobStore.open(storePath(ctx));
    const job = requireJob(store, requireRef(ctx));
    if (job.reviewStatus !== "approved") throw new CliError(`La vacante está en "${job.reviewStatus}", no aprobada.`);
    if (job.application?.attempts.some((a) => a.outcome !== "stretch" && a.outcome !== "error")) {
      throw new CliError("Ya hubo un intento de envío; ejecuta `sincronizar` y revisa con `ver`.");
    }
    job.reviewStatus = "pending_review";
    job.reviewNote = `Aprobación retirada por ${por} el ${new Date().toISOString()}`;
    job.approval = null;
    await store.save();
    ctx.print("✓ Aprobación retirada; la vacante vuelve a pendiente.");
  });
}

async function cmdConfirmarExigente(ctx: Ctx): Promise<void> {
  const por = requirePor(ctx);
  await withLock(ctx, async () => {
    const store = await JobStore.open(storePath(ctx));
    const job = requireJob(store, requireRef(ctx));
    ctx.print(jobDetail(job));
    ctx.print("\nShortlist considera esta vacante exigente para el perfil (motivos arriba).");
    await confirmByTypingRef(ctx, job, "confirmar que Nicholas quiere postular de todos modos");
    acknowledgeStretch(job, por, { authorizedApprovers: ctx.env.AUTHORIZED_APPROVERS });
    await store.save();
    ctx.print(`✓ Exigencia confirmada por ${por}. El próximo \`enviar ${jobRef(job.posting.id)} --real\` incluirá acknowledged:true.`);
  });
}

async function cmdLogin(ctx: Ctx): Promise<void> {
  ctx.print("Se abrirá el navegador para iniciar sesión en Shortlist con la cuenta de Nicholas.");
  ctx.print("El agente se registra como su propia aplicación OAuth; no usa claves ni tokens de otras apps.");
  await loginWithOAuth({
    serverUrl: ctx.env.SHORTLIST_MCP_URL,
    filePath: oauthFilePath(ctx.dataDir),
    port: ctx.env.SHORTLIST_OAUTH_PORT,
    log: (m) => ctx.print(m),
  });
  await cmdCuenta(ctx);
}

async function cmdLogout(ctx: Ctx): Promise<void> {
  const conn = await connection(ctx);
  await conn.provider.invalidateCredentials("all");
  ctx.print("✓ Sesión de Shortlist borrada de este equipo. (Para revocar el acceso también en Shortlist, hazlo desde tu cuenta.)");
}

async function connectOrExplain(ctx: Ctx): Promise<ShortlistMcpClient> {
  const conn = await connection(ctx);
  if (!conn.connect) throw new CliError("No hay sesión de Shortlist. Ejecuta: .\\scripts\\agente.ps1 login");
  return conn.connect();
}

async function cmdCuenta(ctx: Ctx): Promise<void> {
  const mcp = await connectOrExplain(ctx);
  try {
    const account = await mcp.getAccount();
    ctx.print(`Cuenta de Shortlist conectada.`);
    ctx.print(`  Plan: ${account.plan ?? "?"} · Postulaciones disponibles: ${account.applications_left ?? "?"}`);
    if (account.onboarding_done) {
      ctx.print("  ✓ Registro completo: Shortlist tiene el CV y las respuestas básicas de Nicholas.");
    } else {
      ctx.print("  ✗ Registro INCOMPLETO: falta subir el CV o responder el onboarding. Postular no funcionará todavía.");
      if (account.next_step) ctx.print(`    Siguiente paso indicado por Shortlist: ${account.next_step}`);
    }
    ctx.print("  Nota: Shortlist rellena los formularios con el CV de la cuenta, no con data/nicholas-profile.json.");
  } finally {
    await mcp.close();
  }
}

function printSendReport(ctx: Ctx, report: SendReport): void {
  for (const c of report.checks) ctx.print(`  ${c.ok ? "✓" : "✗"} ${c.id}: ${c.detail}`);
  ctx.print(`\n${report.status.toUpperCase()}: ${report.message}`);
}

async function cmdEnviar(ctx: Ctx): Promise<number> {
  const mode = ctx.args.values.real ? "real" : "dry-run";
  return withLock(ctx, async () => {
    const store = await JobStore.open(storePath(ctx));
    const conn = await connection(ctx);
    const sender = new ApplicationSender({
      store,
      connectMcp: conn.connect,
      publicApi: new ShortlistPublicApi({ baseUrl: ctx.env.SHORTLIST_PUBLIC_API_URL }),
      gate: gate(ctx),
      persist: () => store.save(),
      dailyLimit: ctx.env.DAILY_APPLICATION_LIMIT,
      authorizedApprovers: ctx.env.AUTHORIZED_APPROVERS,
      log: (m) => ctx.print(m),
      events: events(),
      confirm: async (s: PreSendSummary) => {
        ctx.print(`\n${jobDetail(s.job)}`);
        ctx.print(`\nSe usará 1 crédito de Shortlist (quedan ${s.account.applications_left ?? "?"}). Hoy: ${s.sentToday}/${s.dailyLimit}.`);
        if (s.acknowledged) ctx.print("Se enviará con acknowledged:true (Nicholas confirmó la exigencia).");
        const answer = await ctx.ask('Escribe ENVIAR para postular ahora (cualquier otra cosa cancela): ');
        return answer.trim() === "ENVIAR";
      },
    });
    ctx.print(mode === "real" ? "Envío REAL: se comprobará todo y se pedirá confirmación final." : "Modo prueba: se comprueba todo, NO se envía nada.");
    const report = await sender.send(requireRef(ctx), mode);
    printSendReport(ctx, report);
    return report.status === "blocked" || report.status === "error" || report.status === "unknown" ? 2 : 0;
  });
}

async function cmdSincronizar(ctx: Ctx): Promise<void> {
  await withLock(ctx, async () => {
    const store = await JobStore.open(storePath(ctx));
    const mcp = await connectOrExplain(ctx);
    try {
      const summary = await syncApplications(store, mcp, new Date(), events());
      await store.save();
      ctx.print(`Postulaciones en Shortlist: ${summary.remoteApplications}`);
      for (const c of summary.changes) ctx.print(`  ${c.ref} ${c.title} — ${c.company}: ${c.change}`);
      for (const c of summary.needsInput) ctx.print(`  ? ${c.ref} ${c.title}: ${c.change} → .\\scripts\\agente.ps1 responder ${c.ref}`);
      for (const a of summary.unlinkedRemote) ctx.print(`  · ${a.id} ${a.title ?? ""} — ${a.company ?? ""}: ${a.status} (hecha fuera del agente)`);
      for (const e of summary.errors) ctx.print(`  ✗ ${e}`);
      if (summary.changes.length === 0 && summary.errors.length === 0) ctx.print("  Sin cambios.");
    } finally {
      await mcp.close();
    }
  });
}

async function cmdPreguntas(ctx: Ctx): Promise<void> {
  const store = await JobStore.open(storePath(ctx));
  const jobs = jobsNeedingAnswers(store);
  if (jobs.length === 0) ctx.print("No hay preguntas pendientes. (Ejecuta `sincronizar` para actualizar.)");
  for (const job of jobs) {
    ctx.print(`${jobRef(job.posting.id)} ${job.posting.title} — ${job.posting.company}`);
    for (const q of job.application?.pendingQuestions ?? []) ctx.print(`  ? ${q}`);
  }
}

async function cmdResponder(ctx: Ctx): Promise<number> {
  const mode = ctx.args.values.real ? "real" : "dry-run";
  return withLock(ctx, async () => {
    const store = await JobStore.open(storePath(ctx));
    const job = requireJob(store, requireRef(ctx));
    const bank = await AnswerBank.open(join(ctx.dataDir, "confirmed-answers.json"));
    const questions = job.application?.pendingQuestions ?? [];
    if (questions.length === 0) throw new CliError("Esta vacante no tiene preguntas pendientes (prueba `sincronizar`).");

    const who = (await ctx.ask("¿Quién responde? (debe ser Nicholas): ")).trim();
    if (!isAuthorizedApprover(who, ctx.env.AUTHORIZED_APPROVERS)) throw new CliError(`Solo puede responder: ${ctx.env.AUTHORIZED_APPROVERS.join(", ")}.`);
    ctx.print("Escribe cada respuesta tal como quieres enviarla. El agente NO inventa respuestas. Enter vacío = dejar sin responder (no se envía nada).");

    const provided: Record<string, ProvidedAnswer> = {};
    for (const label of questions) {
      const prior = bank.suggestion(label);
      ctx.print(`\n? ${label}`);
      let answer = "";
      if (prior) {
        const reuse = await ctx.ask(`  Respuesta que confirmaste antes (${prior.confirmedAt.slice(0, 10)}): "${prior.answer}". ¿Usarla? (s/n): `);
        if (reuse.trim().toLowerCase() === "s") answer = prior.answer;
      }
      if (!answer) answer = (await ctx.ask("  Respuesta: ")).trim();
      if (!answer) throw new CliError(`Sin respuesta para "${label}". No se envía nada.`);
      provided[label] = { answer, confirmedBy: who };
    }
    ctx.print("\nResumen:");
    for (const [label, a] of Object.entries(provided)) ctx.print(`  ${label}: ${a.answer}`);
    if ((await ctx.ask("¿Son correctas y quieres que se usen? Escribe SI: ")).trim().toUpperCase() !== "SI") throw new CliError("Cancelado. No se envió nada.");

    const report = await submitAnswers(
      { store, bank, connectMcp: (await connection(ctx)).connect, gate: gate(ctx), persist: () => store.save(), authorizedApprovers: ctx.env.AUTHORIZED_APPROVERS, events: events() },
      jobRef(job.posting.id),
      provided,
      mode,
    );
    ctx.print(`${report.status.toUpperCase()}: ${report.message}`);
    return report.status === "sent" || report.status === "dry_run_ok" ? 0 : 2;
  });
}

async function cmdEstado(ctx: Ctx): Promise<void> {
  const store = await JobStore.open(storePath(ctx));
  const conn = await connection(ctx);
  const session = await conn.provider.describe();
  const g = await gate(ctx)();
  const all = store.all();
  const by = (s: StoredJob["reviewStatus"]) => all.filter((j) => j.reviewStatus === s).length;
  ctx.print(`Vacantes: ${all.length} · pendientes ${by("pending_review")} · aprobadas ${by("approved")} · rechazadas ${by("rejected")} · enviadas ${by("applied")}`);
  ctx.print(`Shortlist: ${conn.mode === "oauth" ? `OAuth (refresh token: ${session.hasRefreshToken ? "sí" : "no"}, guardado ${session.tokensSavedAt ?? "?"})` : conn.mode === "api_key" ? "clave Bearer (SHORTLIST_API_KEY)" : "SIN SESIÓN → .\\scripts\\agente.ps1 login"}`);
  ctx.print(`Límite diario: ${countSendsOnDay(all, localDay(new Date()))}/${ctx.env.DAILY_APPLICATION_LIMIT} hoy · Aprobadores autorizados: ${ctx.env.AUTHORIZED_APPROVERS.join(", ")}`);
  ctx.print(`Envíos reales: ${g.realSendAllowed ? "HABILITADOS" : "bloqueados"}`);
  for (const r of g.reasons) ctx.print(`  - ${r}`);
  if (g.record) ctx.print(`Última verificación de seguridad: ${g.record.passed ? "aprobada" : "FALLIDA"} (${g.record.tests} pruebas, ${g.record.checkedAt})`);
  const last = store.runs.at(-1);
  if (last) ctx.print(`Última búsqueda: ${last.startedAt} · ${last.fetched} leídas · ${last.newJobs} nuevas · ${last.errors.length} errores`);
}

async function cmdVerificarSeguridad(ctx: Ctx): Promise<number> {
  ctx.print("Ejecutando pruebas de seguridad (sin red real, sin créditos)…");
  const record = await runSafetyCheck(ctx.dataDir, (l) => ctx.print(`  ${l}`));
  ctx.print(`\n${record.passed ? "✓ APROBADA" : "✗ FALLIDA"}: ${record.tests} pruebas, ${record.failed} fallidas. Huella del código registrada.`);
  ctx.print(`Archivos cubiertos por la huella: ${SAFETY_CRITICAL_FILES.length}. Si cambian, hay que volver a verificar.`);
  if (record.passed && !ctx.env.SHORTLIST_SEND_ENABLED) ctx.print("Los envíos reales siguen apagados hasta que pongas SHORTLIST_SEND_ENABLED=true en .env.");
  return record.passed ? 0 : 2;
}

async function cmdNotificar(ctx: Ctx): Promise<void> {
  await withLock(ctx, async () => {
    const store = await JobStore.open(storePath(ctx));
    const result = await notifyPending({ store, minScore: ctx.env.NOTIFY_MIN_SCORE, reportsDir: ctx.reportsDir, notifier: null });
    await store.save();
    ctx.print(`${result.headline ?? "Nada nuevo."}\n${result.pendingPath}`);
  });
}

async function cmdComprobar(ctx: Ctx): Promise<number> {
  const targets = ctx.args.positionals.slice(1);
  if (targets.length === 0) throw new CliError("Indica una o más referencias o enlaces: comprobar <ref|URL> [...]");
  return withLock(ctx, async () => {
    const store = await JobStore.open(storePath(ctx));
    const mcp = await connectOrExplain(ctx);
    try {
      ctx.print("check_job (gratis, solo lectura: no envía nada ni gasta créditos)");
      ctx.print();
      const outcomes = await checkJobs(store, mcp, targets);
      await store.save();
      for (const o of outcomes) ctx.print(describeOutcome(o));
      return outcomes.some((o) => o.error) ? 2 : 0;
    } finally {
      await mcp.close();
    }
  });
}

async function cmdRegistro(ctx: Ctx): Promise<void> {
  const n = Number(ctx.args.values.min ?? 30);
  const list = (await readEvents(applicationLogPath())).slice(-n);
  if (list.length === 0) ctx.print(`Sin eventos todavía (${applicationLogPath()}).`);
  for (const e of list) {
    const who = [e.ref, e.title && `${e.title} — ${e.company ?? ""}`].filter(Boolean).join(" ");
    const extra = [e.applicationId, e.status].filter(Boolean).join(" · ");
    ctx.print(`${e.at.slice(0, 19).replace("T", " ")}  ${e.type.padEnd(15)} ${who}${extra ? ` [${extra}]` : ""}`);
    if (e.questions?.length) for (const q of e.questions) ctx.print(`      ? ${q}`);
    if (e.detail) ctx.print(`      ${e.detail.replace(/\s+/g, " ").slice(0, 300)}`);
  }
}

const COMMANDS: Record<string, (ctx: Ctx) => Promise<number | void>> = {
  pendientes: cmdPendientes,
  ver: cmdVer,
  aprobar: cmdAprobar,
  rechazar: cmdRechazar,
  retirar: cmdRetirar,
  "confirmar-exigente": cmdConfirmarExigente,
  login: cmdLogin,
  logout: cmdLogout,
  cuenta: cmdCuenta,
  enviar: cmdEnviar,
  sincronizar: cmdSincronizar,
  preguntas: cmdPreguntas,
  responder: cmdResponder,
  estado: cmdEstado,
  "verificar-seguridad": cmdVerificarSeguridad,
  notificar: cmdNotificar,
  registro: cmdRegistro,
  comprobar: cmdComprobar,
};

export async function runCli(argv: string[], io?: { print?: (t?: string) => void; ask?: (q: string) => Promise<string> }): Promise<number> {
  const args = parseCli(argv);
  const command = args.positionals[0] ?? "ayuda";
  const print = io?.print ?? ((t = "") => console.log(t));
  if (command === "ayuda" || command === "help" || !(command in COMMANDS)) {
    print(HELP);
    return command === "ayuda" || command === "help" ? 0 : 1;
  }
  const env = loadEnv();
  const dataDir = env.JOB_AGENT_DATA_DIR ?? join(PROJECT_ROOT, "data");
  let rl: ReturnType<typeof createInterface> | null = null;
  const ask =
    io?.ask ??
    (async (q: string) => {
      rl ??= createInterface({ input: process.stdin, output: process.stdout });
      return rl.question(q);
    });
  try {
    const handler = COMMANDS[command];
    if (!handler) return 1;
    const code = await handler({ env, dataDir, reportsDir: join(PROJECT_ROOT, "reports"), args, print, ask });
    return typeof code === "number" ? code : 0;
  } catch (error) {
    if (error instanceof CliError || error instanceof ReviewError || error instanceof RunLockedError || error instanceof ShortlistMcpError) {
      print(`✗ ${error.message}`);
      return 2;
    }
    throw error;
  } finally {
    (rl as ReturnType<typeof createInterface> | null)?.close();
  }
}

if (import.meta.main) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    });
}
