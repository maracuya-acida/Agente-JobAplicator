import type { StoredJob } from "../jobs/job-schema.ts";
import { jobRef, type JobStore } from "../jobs/job-store.ts";
import { normalizeText } from "../profile/normalize.ts";
import type { ShortlistApplication, ShortlistMcpClient } from "../shortlist/shortlist-mcp-client.ts";
import { noopEventSink, type ApplicationEventSink } from "./application-log.ts";
import { emptyApplicationRecord } from "./review.ts";

/**
 * Sincroniza el estado local con Shortlist usando SOLO herramientas de lectura
 * (get_applications y check_job). No envía nada ni gasta créditos.
 *
 * - Actualiza el estado de cada postulación (queued/filling/submitting/applied/needs_input/failed).
 * - Trae las preguntas pendientes de las que están en needs_input.
 * - Resuelve envíos inciertos (proceso cortado o respuesta sin id) con check_job.
 * - Vincula postulaciones hechas fuera del agente (p. ej. desde la web) con la
 *   vacante local equivalente, para no enviarlas dos veces.
 */

export interface SyncChange {
  ref: string;
  title: string;
  company: string;
  change: string;
}

export interface SyncSummary {
  remoteApplications: number;
  changes: SyncChange[];
  needsInput: SyncChange[];
  unlinkedRemote: ShortlistApplication[];
  errors: string[];
}

const key = (company: string | null | undefined, title: string | null | undefined) =>
  `${normalizeText(company ?? "")}|${normalizeText(title ?? "")}`;

export async function syncApplications(
  store: JobStore,
  mcp: ShortlistMcpClient,
  now: Date = new Date(),
  events: ApplicationEventSink = noopEventSink,
): Promise<SyncSummary> {
  const at = now.toISOString();
  const summary: SyncSummary = { remoteApplications: 0, changes: [], needsInput: [], unlinkedRemote: [], errors: [] };
  const describe = (job: StoredJob, change: string): SyncChange => ({
    ref: jobRef(job.posting.id),
    title: job.posting.title,
    company: job.posting.company,
    change,
  });

  const recent = await mcp.getApplications({ limit: 25 });
  // Las que esperan a Nicholas, aunque no estén entre las 25 más recientes.
  const waiting = await mcp.getApplications({ status: "needs_input", limit: 25 });
  const byId = new Map([...recent, ...waiting].map((a) => [a.id, a]));
  const remote = [...byId.values()];
  summary.remoteApplications = remote.length;

  // 1. Envíos inciertos → check_job dice si Shortlist registró la postulación.
  for (const job of store.all()) {
    const app = job.application;
    if (!app || app.applicationId) continue;
    const uncertain = app.attempts.filter((a) => a.outcome === "sending" || a.outcome === "unknown");
    if (uncertain.length === 0) continue;
    try {
      const check = await mcp.checkJob(job.posting.url);
      if (check.existing_application_id) {
        app.applicationId = check.existing_application_id;
        app.shortlistStatus = check.existing_status ?? null;
        for (const a of uncertain) {
          a.outcome = "sent";
          a.applicationId = check.existing_application_id;
        }
        job.reviewStatus = "applied";
        summary.changes.push(describe(job, `envío incierto confirmado: ${check.existing_application_id}`));
      } else {
        for (const a of uncertain) {
          a.outcome = "error";
          a.detail = `${a.detail ?? ""} [sincronizado ${at}: Shortlist no registra la postulación]`.trim();
        }
        summary.changes.push(describe(job, "envío incierto: Shortlist no lo registra; se puede volver a intentar"));
      }
      app.lastSyncedAt = at;
    } catch (error) {
      summary.errors.push(`${jobRef(job.posting.id)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // 2. Postulaciones remotas sin vacante local vinculada → enlazar por empresa + título.
  const linked = new Set(store.all().map((j) => j.application?.applicationId).filter((id): id is string => Boolean(id)));
  const localByKey = new Map(store.all().map((j) => [key(j.posting.company, j.posting.title), j]));
  for (const remoteApp of remote) {
    if (linked.has(remoteApp.id)) continue;
    const job = localByKey.get(key(remoteApp.company, remoteApp.title));
    if (job && !job.application?.applicationId) {
      const record = job.application ?? emptyApplicationRecord();
      record.applicationId = remoteApp.id;
      record.shortlistStatus = remoteApp.status;
      record.lastSyncedAt = at;
      job.application = record;
      job.reviewStatus = "applied";
      linked.add(remoteApp.id);
      summary.changes.push(describe(job, `vinculada a una postulación hecha fuera del agente (${remoteApp.id}, ${remoteApp.status})`));
    } else if (!job) {
      summary.unlinkedRemote.push(remoteApp);
    }
  }

  // 3. Estado y preguntas de cada postulación conocida.
  for (const job of store.all()) {
    const app = job.application;
    if (!app?.applicationId) continue;
    try {
      let info = byId.get(app.applicationId);
      if (!info || info.status === "needs_input") {
        // Detalle individual: trae las preguntas pendientes (y las que no salen en las 25 más recientes).
        info = (await mcp.getApplications({ applicationId: app.applicationId }))[0] ?? info;
      }
      if (!info) {
        summary.errors.push(`${jobRef(job.posting.id)}: Shortlist no devolvió la postulación ${app.applicationId}`);
        continue;
      }
      const before = { status: app.shortlistStatus, questions: app.pendingQuestions.join(" | ") };
      if (info.status !== app.shortlistStatus) summary.changes.push(describe(job, `${app.shortlistStatus ?? "?"} → ${info.status}`));
      app.shortlistStatus = info.status;
      app.pendingQuestions = info.status === "needs_input" ? (info.questions ?? []) : [];
      const base = { ref: jobRef(job.posting.id), title: job.posting.title, company: job.posting.company, applicationId: app.applicationId, status: info.status };
      if (before.status !== info.status) await events({ ...base, type: "status_changed", detail: `${before.status ?? "?"} → ${info.status}` });
      if (info.status === "needs_input" && (before.status !== "needs_input" || before.questions !== app.pendingQuestions.join(" | "))) {
        await events({ ...base, type: "needs_input", questions: app.pendingQuestions });
      }
      app.lastSyncedAt = at;
      if (info.status === "failed") app.lastError = "Shortlist marcó la postulación como failed.";
      if (info.status === "applied" || info.status === "queued" || info.status === "filling" || info.status === "submitting") app.lastError = null;
      job.reviewStatus = "applied";
      if (info.status === "needs_input") summary.needsInput.push(describe(job, `${app.pendingQuestions.length} pregunta/s pendiente/s`));
    } catch (error) {
      summary.errors.push(`${jobRef(job.posting.id)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  for (const e of summary.errors) await events({ type: "sync_error", ref: null, detail: e });
  for (const c of summary.changes.filter((c) => c.change.startsWith("envío incierto") || c.change.startsWith("vinculada"))) {
    await events({ type: "status_changed", ref: c.ref, title: c.title, company: c.company, detail: c.change });
  }
  return summary;
}
