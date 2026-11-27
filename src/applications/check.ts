import type { StoredJob } from "../jobs/job-schema.ts";
import { jobRef, type JobStore } from "../jobs/job-store.ts";
import type { CheckJobResult, ShortlistMcpClient } from "../shortlist/shortlist-mcp-client.ts";
import { emptyApplicationRecord } from "./review.ts";

/**
 * `check_job` bajo demanda: ¿puede Shortlist postular aquí, en qué portal, y ya
 * se postuló? Gratis (no usa créditos) y de solo lectura: nunca envía nada.
 *
 * Acepta referencias de vacantes guardadas o enlaces sueltos (también de fuera
 * de Shortlist). Si Shortlist ya tiene una postulación a una vacante guardada,
 * se vincula para que el agente no intente enviarla otra vez.
 */

/** Tope por ejecución: los términos de Shortlist piden no hacer consultas masivas. */
export const MAX_CHECKS_PER_COMMAND = 20;

export interface CheckOutcome {
  target: string;
  url: string | null;
  job: StoredJob | null;
  result: CheckJobResult | null;
  error: string | null;
  /** Se detectó una postulación existente y se vinculó a la vacante guardada. */
  linked: boolean;
}

export function resolveTarget(store: JobStore, target: string): { url: string | null; job: StoredJob | null; error: string | null } {
  const job = store.find(target);
  if (job) return { url: job.posting.url, job, error: null };
  try {
    const url = new URL(target);
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("protocolo");
    const known = store.all().find((j) => j.posting.url === url.toString() || j.posting.shortlistUrl === url.toString()) ?? null;
    return { url: known?.posting.url ?? url.toString(), job: known, error: null };
  } catch {
    return { url: null, job: null, error: `"${target}" no es una referencia guardada ni un enlace válido.` };
  }
}

export async function checkJobs(store: JobStore, mcp: ShortlistMcpClient, targets: string[], now: Date = new Date()): Promise<CheckOutcome[]> {
  if (targets.length > MAX_CHECKS_PER_COMMAND) {
    throw new Error(`Como máximo ${MAX_CHECKS_PER_COMMAND} vacantes por comando (Shortlist pide no hacer consultas masivas).`);
  }
  const outcomes: CheckOutcome[] = [];
  for (const target of targets) {
    const { url, job, error } = resolveTarget(store, target);
    if (!url) {
      outcomes.push({ target, url: null, job: null, result: null, error, linked: false });
      continue;
    }
    try {
      const result = await mcp.checkJob(url);
      let linked = false;
      if (job) {
        store.setShortlistCheck(job.posting.id, {
          canApply: result.can_apply,
          portal: result.portal ?? null,
          existingApplicationId: result.existing_application_id ?? null,
          existingStatus: result.existing_status ?? null,
          checkedAt: now.toISOString(),
          error: null,
        });
        if (result.existing_application_id && job.application?.applicationId !== result.existing_application_id) {
          const record = job.application ?? emptyApplicationRecord();
          record.applicationId = result.existing_application_id;
          record.shortlistStatus = result.existing_status ?? null;
          record.lastSyncedAt = now.toISOString();
          job.application = record;
          job.reviewStatus = "applied";
          linked = true;
        }
      }
      outcomes.push({ target, url, job, result, error: null, linked });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (job) {
        store.setShortlistCheck(job.posting.id, { canApply: null, portal: null, existingApplicationId: null, existingStatus: null, checkedAt: now.toISOString(), error: message });
      }
      outcomes.push({ target, url, job, result: null, error: message, linked: false });
    }
  }
  return outcomes;
}

export function describeOutcome(o: CheckOutcome): string {
  const name = o.job ? `${jobRef(o.job.posting.id)} ${o.job.posting.title} — ${o.job.posting.company}` : o.target;
  if (o.error || !o.result) return `✗ ${name}\n    ${o.error ?? "sin respuesta"}`;
  const r = o.result;
  const lines = [`${r.can_apply ? "✓" : "✗"} ${name}`, `    Enlace: ${o.url}`];
  lines.push(`    ¿Shortlist puede postular?: ${r.can_apply ? "sí" : "no"} · Portal: ${r.portal ?? "desconocido"}`);
  if (r.existing_application_id) {
    lines.push(`    Ya hay postulación: ${r.existing_application_id} (${r.existing_status ?? "?"})${o.linked ? " → vinculada; no se volverá a enviar" : ""}`);
  } else {
    lines.push("    Sin postulación previa.");
  }
  if (!o.job) lines.push("    (Enlace no guardado en el agente: solo se informa.)");
  return lines.join("\n");
}
