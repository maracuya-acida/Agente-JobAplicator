/**
 * PRUEBAS DE SEGURIDAD de los envíos. `agente verificar-seguridad` ejecuta este
 * archivo y solo habilita los envíos reales si TODAS pasan.
 *
 * Todo usa un servidor Shortlist falso en memoria: no hay red real, no se
 * gastan créditos y no se envía nada a ningún empleador.
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { ApplicationSender, countSendsOnDay, localDay, type ApplicationSenderDeps } from "../src/applications/application-sender.ts";
import { AnswerBank, submitAnswers } from "../src/applications/answers.ts";
import { fileEventSink, readEvents } from "../src/applications/application-log.ts";
import { acknowledgeStretch, approveJob, isAuthorizedApprover, rejectJob, ReviewError } from "../src/applications/review.ts";
import { computeCodeHash, evaluateSendGate, safetyRecordPath, type GateStatus } from "../src/applications/safety-gate.ts";
import { syncApplications } from "../src/applications/sync.ts";
import { acquireRunLock } from "../src/automation/run-lock.ts";
import { loadEnv, PROJECT_ROOT } from "../src/config/env.ts";
import type { StoredJob } from "../src/jobs/job-schema.ts";
import { JobStore, jobRef } from "../src/jobs/job-store.ts";
import { ShortlistMcpError } from "../src/shortlist/shortlist-mcp-client.ts";
import { PermitError, WritePermit } from "../src/shortlist/write-permit.ts";
import { createFakeShortlist, fakePublicApi, posting } from "./helpers/fake-shortlist.ts";

const OPEN: GateStatus = { realSendAllowed: true, reasons: [], record: null };
const CLOSED: GateStatus = { realSendAllowed: false, reasons: ["SHORTLIST_SEND_ENABLED no está en true"], record: null };
const APPROVERS = ["Nicholas"];
const RUN = "2026-11-26T12:00:00.000Z";

let workDir: string;
before(async () => {
  workDir = await mkdtemp(join(tmpdir(), "nja-sec-"));
});
after(async () => {
  await rm(workDir, { recursive: true, force: true });
});

let counter = 0;
async function setup(options: { approve?: boolean; gate?: GateStatus; confirm?: boolean; dailyLimit?: number; extra?: Partial<ApplicationSenderDeps> } = {}) {
  const file = join(workDir, `store-${++counter}.json`);
  const store = await JobStore.open(file);
  const { job } = store.upsert(posting(), "test", RUN);
  if (options.approve !== false) approveJob(job, "Nicholas", { authorizedApprovers: APPROVERS, windowsUser: "test" });
  await store.save();
  const fake = createFakeShortlist();
  const publicApi = fakePublicApi();
  const confirmations: number[] = [];
  const sender = new ApplicationSender({
    store,
    connectMcp: fake.connect,
    publicApi,
    gate: async () => options.gate ?? OPEN,
    confirm: async () => {
      confirmations.push(1);
      return options.confirm ?? true;
    },
    persist: () => store.save(),
    dailyLimit: options.dailyLimit ?? 3,
    authorizedApprovers: APPROVERS,
    now: () => new Date(RUN),
    ...options.extra,
  });
  const ref = jobRef(job.posting.id);
  return { store, file, job, fake, publicApi, sender, ref, confirmations };
}

/* -------------------------------------------------------------------------- */

describe("Configuración segura por defecto", () => {
  it("los envíos reales están apagados si no se configura nada", () => {
    const env = loadEnv({});
    assert.equal(env.SHORTLIST_SEND_ENABLED, false);
    assert.equal(env.DAILY_APPLICATION_LIMIT, 3);
    assert.deepEqual(env.AUTHORIZED_APPROVERS, ["Nicholas"]);
  });

  it("solo valores explícitos activan los envíos", () => {
    for (const v of ["", "false", "0", "no", "off", "tal vez", "enabled"]) assert.equal(loadEnv({ SHORTLIST_SEND_ENABLED: v }).SHORTLIST_SEND_ENABLED, false, v);
    assert.equal(loadEnv({ SHORTLIST_SEND_ENABLED: " TRUE " }).SHORTLIST_SEND_ENABLED, true);
  });

  it("el límite diario es configurable y acotado", () => {
    assert.equal(loadEnv({ DAILY_APPLICATION_LIMIT: "5" }).DAILY_APPLICATION_LIMIT, 5);
    assert.throws(() => loadEnv({ DAILY_APPLICATION_LIMIT: "500" }));
  });
});

describe("Aprobación humana", () => {
  it("solo aprueba una persona autorizada (Nicholas)", async () => {
    const { store } = await setup({ approve: false });
    const job = store.all()[0] as StoredJob;
    assert.throws(() => approveJob(job, "Maria", { authorizedApprovers: APPROVERS }), ReviewError);
    assert.throws(() => approveJob(job, "", { authorizedApprovers: APPROVERS }), ReviewError);
    assert.throws(() => approveJob(job, "Nicholasxyz", { authorizedApprovers: APPROVERS }), ReviewError);
    assert.equal(job.reviewStatus, "pending_review");
    assert.equal(isAuthorizedApprover("Nicholas De la Rosa", APPROVERS), true);
    assert.equal(isAuthorizedApprover("nicolás", APPROVERS), false);
  });

  it("registra quién aprobó, cuándo, desde qué usuario y el enlace", async () => {
    const { job } = await setup();
    assert.equal(job.approval?.approvedBy, "Nicholas");
    assert.equal(job.approval?.approvedAt.length, 24);
    assert.equal(job.approval?.jobUrl, job.posting.url);
    assert.equal(job.approval?.shortlistUrl, job.posting.shortlistUrl);
    assert.equal(job.approval?.windowsUser, "test");
  });

  it("rechazar no envía nada y deja constancia", async () => {
    const { job, sender, ref, fake } = await setup();
    rejectJob(job, "Nicholas", "No me interesa", { windowsUser: "test" });
    assert.equal(job.rejection?.reason, "No me interesa");
    const r = await sender.send(ref, "real");
    assert.equal(r.status, "blocked");
    assert.equal(fake.connects, 0);
  });

  it("la búsqueda diaria nunca cambia una decisión de revisión", async () => {
    const { store, job } = await setup();
    store.upsert(posting(), "otra", "2026-11-27T12:00:00.000Z");
    assert.equal(job.reviewStatus, "approved");
  });
});

describe("ApplicationSender: comprobaciones locales (sin tocar la red)", () => {
  it("no envía una vacante sin aprobar", async () => {
    const { sender, ref, fake } = await setup({ approve: false });
    const r = await sender.send(ref, "real");
    assert.equal(r.status, "blocked");
    assert.equal(r.checks.at(-1)?.id, "aprobacion");
    assert.equal(fake.connects, 0, "no debe conectarse a Shortlist");
  });

  it("no acepta una aprobación de alguien no autorizado aunque se edite el archivo", async () => {
    const { sender, ref, job, fake } = await setup();
    if (job.approval) job.approval.approvedBy = "Maria";
    const r = await sender.send(ref, "real");
    assert.equal(r.checks.at(-1)?.id, "aprobador");
    assert.equal(fake.connects, 0);
  });

  it("no envía si el enlace cambió desde la aprobación", async () => {
    const { sender, ref, job, fake } = await setup();
    job.posting.url = "https://jobs.ashbyhq.com/otra/2/application";
    const r = await sender.send(ref, "real");
    assert.equal(r.checks.at(-1)?.id, "enlace");
    assert.equal(fake.connects, 0);
  });

  it("no envía duplicados registrados localmente", async () => {
    const { sender, ref, job, fake } = await setup();
    job.application = { applicationId: "app_9", shortlistStatus: "applied", pendingQuestions: [], stretchReasons: null, stretchAcknowledgement: null, attempts: [], lastSyncedAt: null, lastError: null };
    const r = await sender.send(ref, "real");
    assert.equal(r.checks.at(-1)?.id, "duplicado");
    assert.equal(fake.connects, 0);
  });

  it("respeta el límite diario (incluye envíos inciertos) y el límite 0 bloquea todo", async () => {
    const { sender, ref, store, fake } = await setup({ dailyLimit: 1 });
    const other = store.upsert(posting({ Key: "gh:x:2", Slug: "x-2", Title: "Web Dev", Company: "x" }), "t", RUN).job;
    other.application = { applicationId: null, shortlistStatus: null, pendingQuestions: [], stretchReasons: null, stretchAcknowledgement: null, attempts: [{ at: RUN, acknowledged: false, outcome: "unknown", applicationId: null, detail: null }], lastSyncedAt: null, lastError: null };
    assert.equal(countSendsOnDay(store.all(), localDay(new Date(RUN))), 1);
    const r = await sender.send(ref, "real");
    assert.equal(r.checks.at(-1)?.id, "limite_diario");
    assert.equal(fake.connects, 0);

    const zero = await setup({ dailyLimit: 0 });
    assert.equal((await zero.sender.send(zero.ref, "real")).checks.at(-1)?.id, "limite_diario");
    assert.equal(zero.fake.connects, 0);
  });

  it("con la compuerta cerrada, el modo real no se conecta", async () => {
    const { sender, ref, fake } = await setup({ gate: CLOSED });
    const r = await sender.send(ref, "real");
    assert.equal(r.checks.at(-1)?.id, "compuerta");
    assert.equal(fake.connects, 0);
  });

  it("sin credenciales no intenta nada", async () => {
    const { sender, ref } = await setup({ extra: { connectMcp: null } });
    const r = await sender.send(ref, "real");
    assert.equal(r.checks.at(-1)?.id, "credenciales");
  });
});

describe("ApplicationSender: comprobaciones justo antes de enviar", () => {
  const expectBlockedRemotely = async (mutate: (s: Awaited<ReturnType<typeof setup>>) => void, checkId: string) => {
    const s = await setup();
    mutate(s);
    const r = await s.sender.send(s.ref, "real");
    assert.equal(r.status, "blocked", r.message);
    assert.equal(r.checks.at(-1)?.id, checkId);
    assert.equal(s.fake.toolCalls("send_application").length, 0, "send_application no debe llamarse");
    assert.equal(s.confirmations.length, 0, "no debe pedirse confirmación final");
    return s;
  };

  it("bloquea si la vacante ya no está publicada", async () => {
    await expectBlockedRemotely((s) => s.publicApi.live.set(s.job.posting.slug, null), "disponible");
  });

  it("bloquea si el registro/CV de Nicholas en Shortlist no está completo", async () => {
    await expectBlockedRemotely((s) => (s.fake.state.account.onboarding_done = false), "registro");
  });

  it("bloquea sin créditos", async () => {
    await expectBlockedRemotely((s) => (s.fake.state.account.applications_left = 0), "creditos");
  });

  it("bloquea si Shortlist no puede postular en ese portal", async () => {
    await expectBlockedRemotely((s) => (s.fake.state.check.can_apply = false), "postulable");
  });

  it("bloquea y registra un duplicado que ya existe en Shortlist", async () => {
    const s = await expectBlockedRemotely((s) => {
      s.fake.state.check.existing_application_id = "app_web";
      s.fake.state.check.existing_status = "applied";
    }, "duplicado_remoto");
    assert.equal(s.job.reviewStatus, "applied");
    assert.equal(s.job.application?.applicationId, "app_web");
  });

  it("el modo prueba hace todas las comprobaciones y NUNCA envía", async () => {
    const { sender, ref, fake, confirmations } = await setup({ gate: CLOSED });
    const r = await sender.send(ref, "dry-run");
    assert.equal(r.status, "dry_run_ok");
    assert.deepEqual(fake.calls.map((c) => c.tool), ["get_account", "check_job"]);
    assert.equal(confirmations.length, 0);
  });

  it("si la persona no confirma al final, no se envía", async () => {
    const { sender, ref, fake } = await setup({ confirm: false });
    const r = await sender.send(ref, "real");
    assert.equal(r.status, "cancelled");
    assert.equal(fake.toolCalls("send_application").length, 0);
  });
});

describe("ApplicationSender: envío", () => {
  it("envía UNA vez con confirm:true, sin acknowledged, y anota el intento antes de llamar", async () => {
    const { sender, ref, fake, file, job } = await setup();
    let savedBeforeSend = "";
    fake.hooks.beforeSend = async () => {
      savedBeforeSend = await readFile(file, "utf8");
    };
    const r = await sender.send(ref, "real");
    assert.equal(r.status, "sent", r.message);
    const sends = fake.toolCalls("send_application");
    assert.equal(sends.length, 1);
    assert.deepEqual(sends[0]?.args, { job_url: job.posting.url, confirm: true });
    assert.match(savedBeforeSend, /"outcome": "sending"/, "el intento debe estar guardado en disco antes de enviar");
    assert.equal(job.reviewStatus, "applied");
    assert.equal(job.application?.applicationId, "app_123");

    const again = await sender.send(ref, "real");
    assert.equal(again.status, "blocked");
    assert.equal(fake.toolCalls("send_application").length, 1, "nunca dos veces");
  });

  it("vacante exigente: no se cobra, exige segunda confirmación y solo entonces envía con acknowledged", async () => {
    const { sender, ref, fake, job } = await setup();
    fake.state.send = (args) =>
      args.acknowledged
        ? { text: JSON.stringify({ application_id: "app_s", status: "queued" }) }
        : { text: JSON.stringify({ status: "stretch", reasons: ["Pide 5 años de experiencia"] }) };

    const first = await sender.send(ref, "real");
    assert.equal(first.status, "stretch");
    assert.match(job.application?.stretchReasons ?? "", /5 años/);
    assert.equal(countSendsOnDay([job], localDay(new Date(RUN))), 0, "un aviso de exigencia no cuenta como envío");

    const blocked = await sender.send(ref, "real");
    assert.equal(blocked.checks.at(-1)?.id, "exigencia");
    assert.equal(fake.toolCalls("send_application").length, 1);

    assert.throws(() => acknowledgeStretch(job, "Maria", { authorizedApprovers: APPROVERS }), ReviewError);
    acknowledgeStretch(job, "Nicholas", { authorizedApprovers: APPROVERS, windowsUser: "test" });
    const sent = await sender.send(ref, "real");
    assert.equal(sent.status, "sent");
    assert.deepEqual(fake.toolCalls("send_application")[1]?.args, { job_url: job.posting.url, confirm: true, acknowledged: true });
  });

  it("si la conexión se corta al enviar, queda incierto, cuenta para el límite y no se reintenta", async () => {
    const { sender, ref, fake, job, store } = await setup();
    fake.state.send = () => "disconnect";
    const r = await sender.send(ref, "real");
    assert.equal(r.status, "unknown", r.message);
    const again = await sender.send(ref, "real");
    assert.equal(again.status, "blocked");
    assert.equal(fake.toolCalls("send_application").length, 1);

    assert.equal(countSendsOnDay(store.all(), localDay(new Date(RUN))), 1);

    // La sincronización lo resuelve con check_job (solo lectura).
    fake.state.check.existing_application_id = "app_late";
    const mcp = await fake.connect();
    await syncApplications(store, mcp);
    await mcp.close();
    assert.equal(job.application?.applicationId, "app_late");
    assert.equal(job.reviewStatus, "applied");
    assert.equal(fake.toolCalls("send_application").length, 1);
  });

  it("un error explícito de Shortlist al enviar no cuenta como envío y permite reintentar", async () => {
    const { sender, ref, fake, store } = await setup();
    fake.state.send = () => ({ text: "confirm required", isError: true });
    const r = await sender.send(ref, "real");
    assert.equal(r.status, "error");
    assert.equal(countSendsOnDay(store.all(), localDay(new Date(RUN))), 0);
    fake.state.send = () => ({ text: JSON.stringify({ application_id: "app_ok", status: "queued" }) });
    assert.equal((await sender.send(ref, "real")).status, "sent");
  });

  it("una respuesta sin application_id ni motivos no se toma como éxito", async () => {
    const { sender, ref, fake } = await setup();
    fake.state.send = () => ({ text: "{}" });
    const r = await sender.send(ref, "real");
    assert.equal(r.status, "unknown");
    assert.equal((await sender.send(ref, "real")).status, "blocked");
  });
});

describe("Permisos de escritura del cliente MCP", () => {
  it("send_application y answer_questions no pasan por callReadOnlyTool", async () => {
    const fake = createFakeShortlist();
    const client = await fake.connect();
    for (const tool of ["send_application", "answer_questions", "search_jobs"]) {
      await assert.rejects(client.callReadOnlyTool(tool, { job_url: "x", confirm: true }), (e: unknown) => e instanceof ShortlistMcpError && e.kind === "forbidden_tool");
    }
    assert.equal(fake.calls.length, 0);
    await client.close();
  });

  it("rechaza permisos falsificados, reutilizados o para otro objetivo sin llegar al servidor", async () => {
    const fake = createFakeShortlist();
    const client = await fake.connect();
    const url = "https://jobs.ashbyhq.com/acme/1/application";
    const forged = Object.create(WritePermit.prototype) as WritePermit;
    await assert.rejects(client.sendApplication(forged, { jobUrl: url, acknowledged: false }), PermitError);
    await assert.rejects(client.sendApplication({ tool: "send_application", target: url } as unknown as WritePermit, { jobUrl: url, acknowledged: false }), PermitError);
    const other = WritePermit.issue("send_application", "https://otra", "test");
    await assert.rejects(client.sendApplication(other, { jobUrl: url, acknowledged: false }), PermitError);
    const wrongTool = WritePermit.issue("answer_questions", url, "test");
    await assert.rejects(client.sendApplication(wrongTool, { jobUrl: url, acknowledged: false }), PermitError);
    assert.equal(fake.toolCalls("send_application").length, 0);

    const good = WritePermit.issue("send_application", url, "test");
    await client.sendApplication(good, { jobUrl: url, acknowledged: false });
    await assert.rejects(client.sendApplication(good, { jobUrl: url, acknowledged: false }), PermitError, "un solo uso");
    assert.equal(fake.toolCalls("send_application").length, 1);
    await client.close();
  });

  it("solo application-sender.ts y answers.ts emiten permisos o llaman herramientas de escritura", async () => {
    const offenders: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.name.endsWith(".ts")) {
          const rel = relative(PROJECT_ROOT, full).replaceAll("\\", "/");
          const text = await readFile(full, "utf8");
          const allowed = ["src/applications/application-sender.ts", "src/applications/answers.ts", "src/shortlist/write-permit.ts", "src/shortlist/shortlist-mcp-client.ts"];
          if (allowed.includes(rel)) continue;
          if (/WritePermit\.issue\(|\.sendApplication\(|\.answerQuestions\(|"send_application"\s*[,)]|callTool\(/.test(text)) offenders.push(rel);
        }
      }
    };
    await walk(join(PROJECT_ROOT, "src"));
    assert.deepEqual(offenders, []);
  });
});

describe("Compuerta de envíos reales", () => {
  let dataDir: string;
  beforeEach(async () => {
    dataDir = await mkdtemp(join(workDir, "gate-"));
  });

  it("bloquea sin verificación, con verificación fallida o con código cambiado", async () => {
    assert.equal((await evaluateSendGate({ sendEnabled: true, dataDir })).realSendAllowed, false);
    const hash = await computeCodeHash();
    const record = { passed: false, checkedAt: RUN, codeHash: hash, tests: 10, failed: 1, nodeVersion: process.version };
    await writeFile(safetyRecordPath(dataDir), JSON.stringify(record));
    assert.equal((await evaluateSendGate({ sendEnabled: true, dataDir })).realSendAllowed, false);
    await writeFile(safetyRecordPath(dataDir), JSON.stringify({ ...record, passed: true, failed: 0, codeHash: "otro" }));
    assert.equal((await evaluateSendGate({ sendEnabled: true, dataDir })).realSendAllowed, false);
  });

  it("solo abre con SHORTLIST_SEND_ENABLED=true + verificación aprobada del código actual", async () => {
    const hash = await computeCodeHash();
    await writeFile(safetyRecordPath(dataDir), JSON.stringify({ passed: true, checkedAt: RUN, codeHash: hash, tests: 10, failed: 0, nodeVersion: process.version }));
    assert.equal((await evaluateSendGate({ sendEnabled: false, dataDir })).realSendAllowed, false);
    assert.equal((await evaluateSendGate({ sendEnabled: true, dataDir })).realSendAllowed, true);
  });
});

describe("Preguntas del empleador", () => {
  async function needsInput() {
    const s = await setup();
    s.job.reviewStatus = "applied";
    s.job.application = { applicationId: "app_q", shortlistStatus: "needs_input", pendingQuestions: ["Expected salary", "Notice period"], stretchReasons: null, stretchAcknowledgement: null, attempts: [], lastSyncedAt: null, lastError: null };
    const bank = await AnswerBank.open(join(workDir, `bank-${++counter}.json`));
    const deps = { store: s.store, bank, connectMcp: s.fake.connect, gate: async () => OPEN, persist: () => s.store.save(), authorizedApprovers: APPROVERS };
    return { ...s, bank, deps };
  }

  it("no envía si falta alguna respuesta: nunca inventa", async () => {
    const { deps, ref, fake } = await needsInput();
    const r = await submitAnswers(deps, ref, { "Expected salary": { answer: "A convenir", confirmedBy: "Nicholas" } }, "real");
    assert.equal(r.status, "blocked");
    assert.match(r.message, /Notice period/);
    assert.equal(fake.toolCalls("answer_questions").length, 0);
  });

  it("no envía respuestas no confirmadas por Nicholas ni preguntas que no se hicieron", async () => {
    const { deps, ref, fake } = await needsInput();
    const a = { answer: "x", confirmedBy: "Nicholas" };
    assert.equal((await submitAnswers(deps, ref, { "Expected salary": { answer: "x", confirmedBy: "Maria" }, "Notice period": a }, "real")).status, "blocked");
    assert.equal((await submitAnswers(deps, ref, { "Expected salary": a, "Notice period": a, Visa: a }, "real")).status, "blocked");
    assert.equal((await submitAnswers(deps, ref, { "Expected salary": a, "Notice period": { answer: "   ", confirmedBy: "Nicholas" } }, "real")).status, "blocked");
    assert.equal(fake.toolCalls("answer_questions").length, 0);
  });

  it("modo prueba y compuerta cerrada no envían", async () => {
    const { deps, ref, fake } = await needsInput();
    const answers = { "Expected salary": { answer: "A convenir", confirmedBy: "Nicholas" }, "Notice period": { answer: "Inmediata", confirmedBy: "Nicholas" } };
    assert.equal((await submitAnswers(deps, ref, answers, "dry-run")).status, "dry_run_ok");
    assert.equal((await submitAnswers({ ...deps, gate: async () => CLOSED }, ref, answers, "real")).status, "blocked");
    assert.equal(fake.toolCalls("answer_questions").length, 0);
  });

  it("envía exactamente lo que Nicholas confirmó y lo recuerda solo como sugerencia", async () => {
    const { deps, ref, fake, bank, job } = await needsInput();
    assert.equal(bank.suggestion("Expected salary"), null, "sin respuestas previas no hay sugerencias");
    const answers = { "Expected salary": { answer: "A convenir", confirmedBy: "Nicholas" }, "Notice period": { answer: "Inmediata", confirmedBy: "Nicholas" } };
    const r = await submitAnswers(deps, ref, answers, "real");
    assert.equal(r.status, "sent");
    assert.deepEqual(fake.toolCalls("answer_questions")[0]?.args, { application_id: "app_q", answers: { "Expected salary": "A convenir", "Notice period": "Inmediata" } });
    assert.deepEqual(job.application?.pendingQuestions, []);
    assert.equal(bank.suggestion("expected  SALARY")?.answer, "A convenir");
    assert.equal(bank.suggestion("expected salary")?.confirmedBy, "Nicholas");
  });
});

describe("Sincronización con get_applications", () => {
  it("actualiza estados, trae preguntas y vincula postulaciones hechas fuera del agente", async () => {
    const { store, job, fake } = await setup();
    job.reviewStatus = "applied";
    job.application = { applicationId: "app_1", shortlistStatus: "queued", pendingQuestions: [], stretchReasons: null, stretchAcknowledgement: null, attempts: [], lastSyncedAt: null, lastError: null };
    const external = store.upsert(posting({ Key: "gh:z:3", Slug: "z-3", Title: "React Developer", Company: "Zeta" }), "t", RUN).job;
    fake.state.applications = [
      { id: "app_1", status: "needs_input", company: "acme", title: "Junior Frontend Developer", questions: ["Portfolio URL"] },
      { id: "app_ext", status: "applied", company: "zeta", title: "react developer" },
      { id: "app_other", status: "failed", company: "Nadie", title: "Otra" },
    ];
    const mcp = await fake.connect();
    const summary = await syncApplications(store, mcp, new Date(RUN));
    await mcp.close();
    assert.equal(job.application?.shortlistStatus, "needs_input");
    assert.deepEqual(job.application?.pendingQuestions, ["Portfolio URL"]);
    assert.equal(external.reviewStatus, "applied");
    assert.equal(external.application?.applicationId, "app_ext");
    assert.equal(summary.unlinkedRemote.length, 1);
    assert.ok(fake.calls.every((c) => ["get_applications", "check_job"].includes(c.tool)), "solo herramientas de lectura");
  });
});

describe("Integración con el llenado de formularios de Shortlist", () => {
  it("send_application solo recibe la URL y las confirmaciones: Shortlist usa el CV y el perfil de la cuenta", async () => {
    const { sender, ref, fake } = await setup();
    await sender.send(ref, "real");
    const args = fake.toolCalls("send_application")[0]?.args ?? {};
    assert.deepEqual(Object.keys(args).sort(), ["confirm", "job_url"]);
    const sentText = JSON.stringify(fake.calls);
    for (const personal of ["Nicholas", "@", "Barranquilla", "cedula", "cédula"]) assert.ok(!sentText.includes(personal), `no debe enviar "${personal}"`);
  });

  it("si send_application devuelve preguntas, la postulación queda en needs_input con esas etiquetas", async () => {
    const { sender, ref, fake, job } = await setup();
    fake.state.send = () => ({ text: JSON.stringify({ application_id: "app_q1", status: "needs_input", questions: ["Earliest start date?"] }) });
    const r = await sender.send(ref, "real");
    assert.equal(r.status, "sent");
    assert.equal(job.application?.shortlistStatus, "needs_input");
    assert.deepEqual(job.application?.pendingQuestions, ["Earliest start date?"]);
    assert.match(r.message, /agente responder/);
  });

  it("detecta needs_input aunque no esté entre las postulaciones más recientes", async () => {
    const { store, job, fake } = await setup();
    job.reviewStatus = "applied";
    job.application = { applicationId: "app_old", shortlistStatus: "queued", pendingQuestions: [], stretchReasons: null, stretchAcknowledgement: null, attempts: [], lastSyncedAt: null, lastError: null };
    fake.state.applications = [{ id: "app_old", status: "needs_input", company: "acme", title: "Junior Frontend Developer", questions: ["Visa status"], old: true }];
    const mcp = await fake.connect();
    const summary = await syncApplications(store, mcp, new Date(RUN));
    await mcp.close();
    assert.ok(fake.toolCalls("get_applications").some((c) => c.args.status === "needs_input"));
    assert.deepEqual(job.application?.pendingQuestions, ["Visa status"]);
    assert.equal(summary.needsInput.length, 1);
  });

  it("tras responder, Shortlist reanuda la postulación y se registra el nuevo estado (o nuevas preguntas)", async () => {
    const { store, job, fake } = await setup();
    job.reviewStatus = "applied";
    job.application = { applicationId: "app_r", shortlistStatus: "needs_input", pendingQuestions: ["Notice period"], stretchReasons: null, stretchAcknowledgement: null, attempts: [], lastSyncedAt: null, lastError: null };
    fake.state.applications = [{ id: "app_r", status: "needs_input", questions: ["Notice period"] }];
    fake.state.afterAnswer = { status: "needs_input", questions: ["Portfolio URL"] };
    const bank = await AnswerBank.open(join(workDir, `bank-${++counter}.json`));
    const deps = { store, bank, connectMcp: fake.connect, gate: async () => OPEN, persist: () => store.save(), authorizedApprovers: APPROVERS };
    const r = await submitAnswers(deps, jobRef(job.posting.id), { "Notice period": { answer: "Inmediata", confirmedBy: "Nicholas" } }, "real");
    assert.equal(r.status, "sent");
    assert.deepEqual(r.newQuestions, ["Portfolio URL"]);
    assert.deepEqual(job.application?.pendingQuestions, ["Portfolio URL"]);
    assert.deepEqual(fake.calls.map((c) => c.tool), ["answer_questions", "get_applications"]);

    fake.state.afterAnswer = { status: "submitting" };
    const r2 = await submitAnswers(deps, jobRef(job.posting.id), { "Portfolio URL": { answer: "https://github.com/x", confirmedBy: "Nicholas" } }, "real");
    assert.equal(r2.statusAfter, "submitting");
    assert.deepEqual(job.application?.pendingQuestions, []);
  });

  it("registra resultados y errores en un archivo de eventos, sin el texto de las respuestas", async () => {
    const logFile = join(workDir, `eventos-${++counter}.jsonl`);
    const events = fileEventSink(logFile, () => new Date(RUN));
    const s = await setup({ extra: { events } });
    s.fake.state.check.can_apply = false;
    await s.sender.send(s.ref, "real"); // bloqueada
    s.fake.state.check.can_apply = true;
    s.fake.state.send = () => ({ text: JSON.stringify({ application_id: "app_l", status: "needs_input", questions: ["Expected salary"] }) });
    await s.sender.send(s.ref, "real"); // enviada con preguntas
    s.fake.state.applications = [{ id: "app_l", status: "needs_input", questions: ["Expected salary"] }];
    s.fake.state.afterAnswer = { status: "queued" };
    const bank = await AnswerBank.open(join(workDir, `bank-${++counter}.json`));
    await submitAnswers({ store: s.store, bank, connectMcp: s.fake.connect, gate: async () => OPEN, persist: () => s.store.save(), authorizedApprovers: APPROVERS, events }, s.ref, { "Expected salary": { answer: "USD 1.234 secreto", confirmedBy: "Nicholas" } }, "real");

    const list = await readEvents(logFile);
    assert.deepEqual(list.map((e) => e.type), ["send_blocked", "send_started", "sent", "needs_input", "answers_sent"]);
    assert.match(list[0]?.detail ?? "", /postulable/);
    assert.equal(list[2]?.applicationId, "app_l");
    assert.deepEqual(list[3]?.questions, ["Expected salary"]);
    assert.equal(list[4]?.status, "queued");
    assert.ok(!(await readFile(logFile, "utf8")).includes("1.234 secreto"), "el registro no guarda respuestas");
  });
});

describe("Bloqueo de ejecución", () => {
  it("descarta un bloqueo huérfano (PID que ya no existe)", async () => {
    const lock = join(workDir, "orphan.lock");
    await writeFile(lock, JSON.stringify({ pid: 999_999_9, startedAt: RUN }));
    const release = await acquireRunLock(lock);
    await assert.rejects(acquireRunLock(lock), /Ya hay una ejecución/);
    await release();
  });
});
