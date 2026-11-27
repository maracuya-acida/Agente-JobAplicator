import type { JobPosting, SendAttempt, StoredJob } from "../jobs/job-schema.ts";
import { jobRef, type JobStore } from "../jobs/job-store.ts";
import { ShortlistMcpError, type ShortlistAccount, type ShortlistMcpClient } from "../shortlist/shortlist-mcp-client.ts";
import { WritePermit } from "../shortlist/write-permit.ts";
import { noopEventSink, type ApplicationEventSink, type ApplicationEventType } from "./application-log.ts";
import { emptyApplicationRecord, isAuthorizedApprover } from "./review.ts";
import type { GateStatus } from "./safety-gate.ts";

/**
 * ApplicationSender: envía UNA vacante aprobada mediante send_application.
 *
 * Orden de comprobaciones (se detiene en la primera que falla; las locales van
 * primero para no tocar la red si no hace falta):
 *
 *  Locales
 *   1. La vacante existe y está `approved`, con registro de aprobación.
 *   2. La aprobación es de una persona autorizada (Nicholas).
 *   3. El enlace no cambió desde la aprobación.
 *   4. No hay postulación previa ni un envío en estado incierto (duplicados).
 *   5. Si Shortlist la marcó como exigente, existe la segunda confirmación.
 *   6. No se superó el límite diario (DAILY_APPLICATION_LIMIT).
 *   7. Compuerta de seguridad (solo para envío real).
 *   8. Hay credenciales de Shortlist.
 *  Remotas, de solo lectura y gratuitas
 *   9. La vacante sigue publicada (API pública).
 *  10. get_account: onboarding (CV) completo y créditos ≥ 1.
 *  11. check_job: se puede postular y NO hay postulación previa en Shortlist.
 *  Envío (solo modo real)
 *  12. Confirmación final de la persona, viendo vacante, créditos y límite.
 *  13. Se anota el intento ANTES de llamar (si el proceso se corta, no se reintenta a ciegas).
 *  14. send_application con confirm:true (y acknowledged:true solo si se confirmó la exigencia).
 *
 * En modo "dry-run" (el predeterminado) hace 1-11 y NUNCA llama a send_application.
 */

export type SendMode = "dry-run" | "real";

export interface CheckResult {
  id: string;
  ok: boolean;
  detail: string;
}

export interface PreSendSummary {
  job: StoredJob;
  account: ShortlistAccount;
  sentToday: number;
  dailyLimit: number;
  acknowledged: boolean;
}

export type SendStatus =
  | "blocked" // alguna comprobación falló; no se envió nada
  | "dry_run_ok" // todo listo, pero no se envió (modo prueba)
  | "cancelled" // la persona no confirmó
  | "sent"
  | "stretch" // Shortlist pidió segunda confirmación; no se envió ni cobró
  | "unknown"
  | "error";

export interface SendReport {
  status: SendStatus;
  ref: string | null;
  checks: CheckResult[];
  applicationId: string | null;
  message: string;
}

export interface PublicJobLookup {
  getJob(slug: string): Promise<JobPosting | null>;
}

export interface ApplicationSenderDeps {
  store: JobStore;
  /** `null` = no hay credenciales de Shortlist. */
  connectMcp: (() => Promise<ShortlistMcpClient>) | null;
  publicApi: PublicJobLookup;
  gate: () => Promise<GateStatus>;
  /** Confirmación final humana (solo modo real). Debe devolver true solo si la persona dice que sí. */
  confirm: (summary: PreSendSummary) => Promise<boolean>;
  /** Guarda el almacén (se llama antes y después de enviar). */
  persist: () => Promise<void>;
  dailyLimit: number;
  authorizedApprovers: readonly string[];
  now?: () => Date;
  log?: (message: string) => void;
  /** Registro de resultados y errores (logs/postulaciones.jsonl). */
  events?: ApplicationEventSink;
}

const EVENT_FOR_STATUS: Record<SendStatus, ApplicationEventType> = {
  blocked: "send_blocked",
  dry_run_ok: "send_dry_run",
  cancelled: "send_cancelled",
  sent: "sent",
  stretch: "stretch",
  unknown: "send_unknown",
  error: "send_error",
};

/** Fecha local AAAA-MM-DD (el límite diario se cuenta en la hora del equipo). */
export function localDay(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Intentos que pudieron consumir un crédito: enviados, interrumpidos o con respuesta desconocida. */
const COUNTS_AGAINST_LIMIT: ReadonlySet<SendAttempt["outcome"]> = new Set(["sent", "sending", "unknown"]);

export function countSendsOnDay(jobs: StoredJob[], day: string): number {
  let count = 0;
  for (const job of jobs) {
    for (const attempt of job.application?.attempts ?? []) {
      if (COUNTS_AGAINST_LIMIT.has(attempt.outcome) && localDay(new Date(attempt.at)) === day) count++;
    }
  }
  return count;
}

const STRETCH_HINT = /stretch|reach|reason|motivo|exigen|not a (good )?fit|acknowledg/i;

export class ApplicationSender {
  readonly #deps: ApplicationSenderDeps;

  constructor(deps: ApplicationSenderDeps) {
    this.#deps = deps;
  }

  /** Comprueba y (solo en modo real, con todo en regla) envía. Registra siempre el resultado. */
  async send(refOrId: string, mode: SendMode = "dry-run"): Promise<SendReport> {
    const events = this.#deps.events ?? noopEventSink;
    const report = await this.#send(refOrId, mode, events);
    const job = this.#deps.store.find(refOrId);
    const failed = report.checks.find((c) => !c.ok);
    try {
      await events({
        type: EVENT_FOR_STATUS[report.status],
        ref: report.ref,
        title: job?.posting.title ?? null,
        company: job?.posting.company ?? null,
        applicationId: report.applicationId,
        status: job?.application?.shortlistStatus ?? null,
        questions: report.status === "sent" ? (job?.application?.pendingQuestions ?? []) : [],
        detail: `${mode}${failed ? ` · ${failed.id}` : ""} · ${report.message}`.slice(0, 2000),
      });
      if (report.status === "sent" && (job?.application?.pendingQuestions.length ?? 0) > 0) {
        await events({ type: "needs_input", ref: report.ref, title: job?.posting.title ?? null, company: job?.posting.company ?? null, applicationId: report.applicationId, questions: job?.application?.pendingQuestions ?? [] });
      }
    } catch (error) {
      this.#deps.log?.(`No se pudo escribir el registro de postulaciones: ${error instanceof Error ? error.message : String(error)}`);
    }
    return report;
  }

  async #send(refOrId: string, mode: SendMode, events: ApplicationEventSink): Promise<SendReport> {
    const d = this.#deps;
    const now = d.now ?? (() => new Date());
    const log = d.log ?? (() => undefined);
    const checks: CheckResult[] = [];
    const pass = (id: string, detail: string) => checks.push({ id, ok: true, detail });
    const block = (id: string, detail: string, ref: string | null = null): SendReport => {
      checks.push({ id, ok: false, detail });
      return { status: "blocked", ref, checks, applicationId: null, message: detail };
    };

    // 1. Vacante y aprobación.
    const job = d.store.find(refOrId);
    if (!job) return block("vacante", `No existe ninguna vacante con referencia "${refOrId}".`);
    const ref = jobRef(job.posting.id);
    if (job.reviewStatus !== "approved" || !job.approval) {
      return block("aprobacion", `La vacante está en estado "${job.reviewStatus}"; solo se envían vacantes aprobadas por Nicholas.`, ref);
    }
    pass("aprobacion", `Aprobada por ${job.approval.approvedBy} el ${job.approval.approvedAt}.`);

    // 2. Aprobador autorizado.
    if (!isAuthorizedApprover(job.approval.approvedBy, d.authorizedApprovers)) {
      return block("aprobador", `"${job.approval.approvedBy}" no figura en AUTHORIZED_APPROVERS (${d.authorizedApprovers.join(", ")}).`, ref);
    }
    pass("aprobador", "La aprobación es de una persona autorizada.");

    // 3. Enlace sin cambios.
    if (job.approval.jobUrl !== job.posting.url) {
      return block("enlace", `El enlace cambió desde la aprobación (${job.approval.jobUrl} → ${job.posting.url}); vuelve a aprobarla.`, ref);
    }
    pass("enlace", job.posting.url);

    // 4. Duplicados locales.
    const app = job.application;
    if (app?.applicationId) return block("duplicado", `Ya existe la postulación ${app.applicationId} (${app.shortlistStatus ?? "?"}).`, ref);
    const uncertain = app?.attempts.find((a) => a.outcome === "sending" || a.outcome === "unknown");
    if (uncertain) {
      return block("duplicado", `Hay un envío en estado incierto (${uncertain.outcome}, ${uncertain.at}). Ejecuta \`agente sincronizar\` antes de reintentar.`, ref);
    }
    pass("duplicado", "Sin postulaciones previas registradas localmente.");

    // 5. Exigencia (stretch).
    const acknowledged = Boolean(app?.stretchReasons && app.stretchAcknowledgement);
    if (app?.stretchReasons && !app.stretchAcknowledgement) {
      return block("exigencia", `Shortlist indicó que la vacante es exigente para el perfil. Revisa los motivos y, si Nicholas quiere seguir, ejecuta \`agente confirmar-exigente ${ref}\`.`, ref);
    }
    pass("exigencia", acknowledged ? `Exigencia confirmada por ${app?.stretchAcknowledgement?.by}.` : "Sin aviso de exigencia.");

    // 6. Límite diario.
    const today = localDay(now());
    const sentToday = countSendsOnDay(d.store.all(), today);
    if (sentToday >= d.dailyLimit) {
      return block("limite_diario", `Límite diario alcanzado: ${sentToday}/${d.dailyLimit} postulaciones hoy (${today}).`, ref);
    }
    pass("limite_diario", `${sentToday}/${d.dailyLimit} hoy.`);

    // 7. Compuerta de seguridad.
    const gate = await d.gate();
    if (mode === "real" && !gate.realSendAllowed) return block("compuerta", `Envíos reales bloqueados: ${gate.reasons.join(" ")}`, ref);
    checks.push({
      id: "compuerta",
      ok: gate.realSendAllowed || mode === "dry-run",
      detail: gate.realSendAllowed ? "Envíos reales habilitados y verificados." : `Modo prueba (envío real bloqueado: ${gate.reasons.join(" ")})`,
    });

    // 8. Credenciales.
    if (!d.connectMcp) return block("credenciales", "No hay sesión de Shortlist: ejecuta `agente login`.", ref);

    // 9. Disponibilidad pública.
    try {
      const live = await d.publicApi.getJob(job.posting.slug);
      if (!live) return block("disponible", "La vacante ya no está publicada en Shortlist (cerrada o retirada).", ref);
      if (live.url !== job.posting.url) return block("disponible", `La vacante publicada ahora apunta a otro enlace (${live.url}); vuelve a revisarla.`, ref);
      pass("disponible", "Sigue publicada.");
    } catch (error) {
      return block("disponible", `No se pudo comprobar la disponibilidad: ${error instanceof Error ? error.message : String(error)}`, ref);
    }

    let mcp: ShortlistMcpClient | null = null;
    try {
      try {
        mcp = await d.connectMcp();
      } catch (error) {
        return block("credenciales", error instanceof Error ? error.message : String(error), ref);
      }
      pass("credenciales", "Conectado a Shortlist.");

      // 10. Cuenta: CV/onboarding y créditos.
      const account = await mcp.getAccount();
      if (account.onboarding_done !== true) {
        return block("registro", `El registro de Nicholas en Shortlist (CV + respuestas) no está completo. ${account.next_step ?? ""}`.trim(), ref);
      }
      pass("registro", "Onboarding y CV completos en Shortlist.");
      const left = account.applications_left ?? 0;
      if (left < 1) return block("creditos", `Sin créditos de Shortlist (applications_left = ${left}).`, ref);
      pass("creditos", `${left} postulación/es disponibles (plan ${account.plan ?? "?"}).`);

      // 11. check_job: postulable y sin duplicado remoto.
      const check = await mcp.checkJob(job.posting.url);
      d.store.setShortlistCheck(job.posting.id, {
        canApply: check.can_apply,
        portal: check.portal ?? null,
        existingApplicationId: check.existing_application_id ?? null,
        existingStatus: check.existing_status ?? null,
        checkedAt: now().toISOString(),
        error: null,
      });
      if (check.existing_application_id) {
        const record = job.application ?? emptyApplicationRecord();
        record.applicationId = check.existing_application_id;
        record.shortlistStatus = check.existing_status ?? null;
        record.lastSyncedAt = now().toISOString();
        job.application = record;
        job.reviewStatus = "applied";
        await d.persist();
        return block("duplicado_remoto", `Shortlist ya tiene una postulación a esta vacante (${check.existing_application_id}, ${check.existing_status ?? "?"}).`, ref);
      }
      if (!check.can_apply) return block("postulable", `Shortlist no puede postular en este portal (${check.portal ?? "desconocido"}).`, ref);
      pass("postulable", `Postulable vía ${check.portal ?? "Shortlist"}; sin postulación previa.`);

      if (mode === "dry-run") {
        await d.persist();
        return { status: "dry_run_ok", ref, checks, applicationId: null, message: "Todas las comprobaciones pasaron. Modo prueba: NO se envió nada ni se gastó ningún crédito." };
      }

      // 12. Confirmación final humana.
      const confirmed = await d.confirm({ job, account, sentToday, dailyLimit: d.dailyLimit, acknowledged });
      if (!confirmed) return { status: "cancelled", ref, checks, applicationId: null, message: "Envío cancelado por la persona. No se envió nada." };
      pass("confirmacion_final", "Confirmado por la persona.");

      // 13. Anotar el intento antes de llamar.
      const record = job.application ?? emptyApplicationRecord();
      job.application = record;
      const attempt: SendAttempt = { at: now().toISOString(), acknowledged, outcome: "sending", applicationId: null, detail: null };
      record.attempts.push(attempt);
      await d.persist();

      // 14. Envío.
      const permit = WritePermit.issue("send_application", job.posting.url, `aprobada por ${job.approval.approvedBy}`);
      log(`Enviando postulación ${ref} (${job.posting.title} — ${job.posting.company})…`);
      await events({ type: "send_started", ref, title: job.posting.title, company: job.posting.company, detail: `acknowledged=${acknowledged}` }).catch(() => undefined);
      try {
        const result = await mcp.sendApplication(permit, { jobUrl: job.posting.url, acknowledged });
        if (result.application_id) {
          attempt.outcome = "sent";
          attempt.applicationId = result.application_id;
          attempt.detail = result.status;
          record.applicationId = result.application_id;
          record.shortlistStatus = result.status;
          record.pendingQuestions = result.questions;
          record.lastError = null;
          job.reviewStatus = "applied";
          await d.persist();
          const questions = result.questions.length > 0 ? ` Hay ${result.questions.length} pregunta/s del empleador: \`agente responder ${ref}\`.` : "";
          return { status: "sent", ref, checks, applicationId: result.application_id, message: `Enviada (${result.status ?? "en cola"}).${questions}` };
        }
        if (!acknowledged && STRETCH_HINT.test(`${result.status ?? ""} ${result.raw}`)) {
          attempt.outcome = "stretch";
          attempt.detail = result.raw.slice(0, 4000);
          record.stretchReasons = result.raw.slice(0, 4000) || (result.status ?? "Shortlist no detalló los motivos.");
          await d.persist();
          return { status: "stretch", ref, checks, applicationId: null, message: `Shortlist indica que la vacante es exigente para el perfil y NO la envió ni cobró:\n${record.stretchReasons}\nSi Nicholas quiere seguir: \`agente confirmar-exigente ${ref}\`.` };
        }
        attempt.outcome = "unknown";
        attempt.detail = result.raw.slice(0, 4000);
        record.lastError = `Respuesta sin application_id: ${result.raw.slice(0, 500)}`;
        await d.persist();
        return { status: "unknown", ref, checks, applicationId: null, message: `Shortlist respondió sin id de postulación. No se reintenta: ejecuta \`agente sincronizar\`.\n${result.raw.slice(0, 500)}` };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Un error devuelto por la herramienta es un rechazo explícito; un fallo de conexión puede haber llegado a enviarse.
        attempt.outcome = error instanceof ShortlistMcpError && error.kind === "tool_error" ? "error" : "unknown";
        attempt.detail = message;
        record.lastError = message;
        await d.persist();
        return { status: attempt.outcome === "error" ? "error" : "unknown", ref, checks, applicationId: null, message };
      }
    } catch (error) {
      return block("shortlist", error instanceof Error ? error.message : String(error), ref);
    } finally {
      await mcp?.close();
    }
  }
}
