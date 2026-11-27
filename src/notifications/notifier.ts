import { execFile } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PROJECT_ROOT } from "../config/env.ts";
import type { StoredJob } from "../jobs/job-schema.ts";
import { jobRef, type JobStore } from "../jobs/job-store.ts";
import { rankJobs } from "../jobs/report.ts";
import { writeTextFile } from "../shared/json-file.ts";

/**
 * Avisos de lo que espera una decisión de Nicholas:
 * - vacantes nuevas pendientes de revisión (puntaje ≥ NOTIFY_MIN_SCORE),
 * - vacantes que Shortlist marcó como exigentes y esperan la segunda confirmación,
 * - postulaciones con preguntas del empleador (needs_input),
 * - envíos en estado incierto.
 *
 * Siempre se escribe reports/pendientes-revision.md. Además, si hay algo NUEVO,
 * se muestra una notificación de Windows (toast) que abre ese archivo.
 */

export interface PendingDigest {
  newForReview: StoredJob[];
  allForReview: StoredJob[];
  awaitingStretchAck: StoredJob[];
  needsInput: StoredJob[];
  uncertain: StoredJob[];
}

export function buildPendingDigest(store: JobStore, minScore: number): PendingDigest {
  const all = store.all();
  const allForReview = rankJobs(all.filter((j) => j.reviewStatus === "pending_review" && (j.evaluation?.score ?? 0) >= minScore));
  return {
    allForReview,
    newForReview: allForReview.filter((j) => j.notifiedAt === null),
    awaitingStretchAck: all.filter((j) => j.reviewStatus === "approved" && j.application?.stretchReasons && !j.application.stretchAcknowledgement),
    needsInput: all.filter((j) => (j.application?.pendingQuestions.length ?? 0) > 0),
    uncertain: all.filter((j) => j.application?.attempts.some((a) => a.outcome === "sending" || a.outcome === "unknown")),
  };
}

export function markNotified(digest: PendingDigest, now: Date): void {
  for (const job of digest.newForReview) job.notifiedAt = now.toISOString();
}

const line = (job: StoredJob) =>
  `- \`${jobRef(job.posting.id)}\` **${job.evaluation?.score ?? "?"}** · ${job.posting.title} — ${job.posting.company} · ${job.posting.shortlistUrl}`;

export function buildPendingMarkdown(digest: PendingDigest, now: Date): string {
  const out: string[] = [`# Pendientes de Nicholas — ${now.toISOString().slice(0, 16).replace("T", " ")} UTC`, ""];
  out.push("Comandos (PowerShell, en la carpeta del proyecto):", "");
  out.push("```powershell", ".\\scripts\\agente.ps1 ver <ref>", '.\\scripts\\agente.ps1 aprobar <ref> --por "Nicholas"', '.\\scripts\\agente.ps1 rechazar <ref> --por "Nicholas" --motivo "..."', "```", "");
  out.push(`## Vacantes por revisar (${digest.allForReview.length}, nuevas: ${digest.newForReview.length})`, "");
  if (digest.allForReview.length === 0) out.push("Ninguna.");
  const fresh = new Set(digest.newForReview);
  for (const job of digest.allForReview) out.push(`${line(job)}${fresh.has(job) ? " · 🆕" : ""}`);
  if (digest.awaitingStretchAck.length > 0) {
    out.push("", "## Exigentes según Shortlist: necesitan segunda confirmación", "");
    for (const job of digest.awaitingStretchAck) out.push(line(job), `  - Motivos: ${(job.application?.stretchReasons ?? "").replace(/\s+/g, " ").slice(0, 400)}`, `  - \`agente confirmar-exigente ${jobRef(job.posting.id)} --por "Nicholas"\``);
  }
  if (digest.needsInput.length > 0) {
    out.push("", "## Preguntas del empleador (respóndelas tú; el agente no inventa respuestas)", "");
    for (const job of digest.needsInput) {
      out.push(line(job));
      for (const q of job.application?.pendingQuestions ?? []) out.push(`  - ${q}`);
      out.push(`  - \`agente responder ${jobRef(job.posting.id)}\``);
    }
  }
  if (digest.uncertain.length > 0) {
    out.push("", "## Envíos en estado incierto (ejecuta `agente sincronizar`)", "");
    for (const job of digest.uncertain) out.push(line(job));
  }
  return `${out.join("\n")}\n`;
}

export function digestHeadline(digest: PendingDigest): string | null {
  const parts: string[] = [];
  if (digest.newForReview.length > 0) parts.push(`${digest.newForReview.length} vacante(s) nueva(s) por revisar`);
  if (digest.awaitingStretchAck.length > 0) parts.push(`${digest.awaitingStretchAck.length} exigente(s) por confirmar`);
  if (digest.needsInput.length > 0) parts.push(`${digest.needsInput.length} con preguntas del empleador`);
  if (digest.uncertain.length > 0) parts.push(`${digest.uncertain.length} envío(s) incierto(s)`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

export type DesktopNotifier = (title: string, message: string, openPath: string) => Promise<void>;

/** Notificación de Windows mediante scripts\notify.ps1 (toast; si falla, globo en la bandeja). */
export const windowsNotifier: DesktopNotifier = (title, message, openPath) =>
  new Promise((resolve, reject) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(PROJECT_ROOT, "scripts", "notify.ps1"), "-Title", title, "-Message", message, "-OpenUrl", pathToFileURL(openPath).href],
      { windowsHide: true, timeout: 30_000 },
      (error) => (error ? reject(error) : resolve()),
    );
  });

export interface NotifyResult {
  pendingPath: string;
  headline: string | null;
  desktopShown: boolean;
  desktopError: string | null;
}

export async function notifyPending(options: {
  store: JobStore;
  minScore: number;
  reportsDir: string;
  notifier: DesktopNotifier | null;
  now?: Date;
}): Promise<NotifyResult> {
  const now = options.now ?? new Date();
  const digest = buildPendingDigest(options.store, options.minScore);
  const pendingPath = join(options.reportsDir, "pendientes-revision.md");
  await writeTextFile(pendingPath, buildPendingMarkdown(digest, now));
  const headline = digestHeadline(digest);
  let desktopShown = false;
  let desktopError: string | null = null;
  if (headline && options.notifier) {
    try {
      await options.notifier("Nicholas Job Agent", headline, pendingPath);
      desktopShown = true;
    } catch (error) {
      desktopError = error instanceof Error ? error.message : String(error);
    }
  }
  markNotified(digest, now);
  return { pendingPath, headline, desktopShown, desktopError };
}
