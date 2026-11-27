import { userInfo } from "node:os";
import { normalizeText } from "../profile/normalize.ts";
import type { ApplicationRecord, StoredJob } from "../jobs/job-schema.ts";

/**
 * Decisiones humanas sobre vacantes: aprobar, rechazar, retirar la aprobación
 * y confirmar una vacante "exigente" (stretch). Cada decisión queda registrada
 * con quién la tomó, cuándo, desde qué usuario de Windows y qué enlace vio.
 *
 * Aquí no se envía nada: solo se modifica la vacante en memoria; el llamador
 * guarda el almacén.
 */

export class ReviewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReviewError";
  }
}

export function currentWindowsUser(): string {
  try {
    return userInfo().username;
  } catch {
    return process.env.USERNAME ?? "desconocido";
  }
}

/** ¿El nombre corresponde a alguien autorizado a aprobar (por defecto, Nicholas)? */
export function isAuthorizedApprover(name: string, authorized: readonly string[]): boolean {
  const given = normalizeText(name);
  if (given === "") return false;
  const firstWord = normalizeText(name.trim().split(/\s+/)[0] ?? "");
  return authorized.some((allowed) => {
    const a = normalizeText(allowed);
    return a !== "" && (given === a || firstWord === a);
  });
}

function requireApprover(by: string, authorized: readonly string[]): string {
  const name = by.trim();
  if (!isAuthorizedApprover(name, authorized)) {
    throw new ReviewError(
      `"${name || "(vacío)"}" no está autorizado para aprobar. Solo valen aprobaciones de: ${authorized.join(", ")} (AUTHORIZED_APPROVERS).`,
    );
  }
  return name;
}

export function emptyApplicationRecord(): ApplicationRecord {
  return {
    applicationId: null,
    shortlistStatus: null,
    pendingQuestions: [],
    stretchReasons: null,
    stretchAcknowledgement: null,
    attempts: [],
    lastSyncedAt: null,
    lastError: null,
  };
}

export interface DecisionContext {
  authorizedApprovers: readonly string[];
  now?: Date;
  windowsUser?: string;
}

export function approveJob(job: StoredJob, by: string, ctx: DecisionContext, note: string | null = null): StoredJob {
  if (job.reviewStatus === "applied" || job.application?.applicationId) {
    throw new ReviewError("Esta vacante ya tiene una postulación registrada; no se puede volver a aprobar.");
  }
  if (job.reviewStatus === "approved") throw new ReviewError("La vacante ya estaba aprobada.");
  const approvedBy = requireApprover(by, ctx.authorizedApprovers);
  job.reviewStatus = "approved";
  job.approval = {
    approvedBy,
    approvedAt: (ctx.now ?? new Date()).toISOString(),
    jobUrl: job.posting.url,
    shortlistUrl: job.posting.shortlistUrl,
    windowsUser: ctx.windowsUser ?? currentWindowsUser(),
    scoreAtApproval: job.evaluation?.score ?? null,
    note,
  };
  job.rejection = null;
  job.reviewNote = note;
  return job;
}

/** Rechazar no exige estar autorizado: descartar nunca envía nada. */
export function rejectJob(job: StoredJob, by: string, reason: string | null, ctx: Omit<DecisionContext, "authorizedApprovers">): StoredJob {
  if (job.reviewStatus === "applied" || job.application?.applicationId) {
    throw new ReviewError("Esta vacante ya se envió; rechazarla aquí no retira la postulación en el portal del empleador.");
  }
  if (job.application?.attempts.some((a) => a.outcome === "sending" || a.outcome === "unknown")) {
    throw new ReviewError("Hay un envío en estado incierto; ejecuta `agente sincronizar` antes de rechazarla.");
  }
  const rejectedBy = by.trim();
  if (rejectedBy === "") throw new ReviewError("Indica quién la rechaza (--por).");
  job.reviewStatus = "rejected";
  job.rejection = {
    rejectedBy,
    rejectedAt: (ctx.now ?? new Date()).toISOString(),
    reason,
    windowsUser: ctx.windowsUser ?? currentWindowsUser(),
  };
  job.approval = null;
  job.reviewNote = reason;
  return job;
}

/** Segunda confirmación cuando Shortlist indicó que la vacante es exigente para el perfil. */
export function acknowledgeStretch(job: StoredJob, by: string, ctx: DecisionContext): StoredJob {
  if (job.reviewStatus !== "approved" || !job.approval) throw new ReviewError("Primero hay que aprobar la vacante.");
  const app = job.application;
  if (!app?.stretchReasons) throw new ReviewError("Shortlist no ha marcado esta vacante como exigente; no hay nada que confirmar.");
  if (app.stretchAcknowledgement) throw new ReviewError("La exigencia ya estaba confirmada.");
  const name = requireApprover(by, ctx.authorizedApprovers);
  app.stretchAcknowledgement = {
    by: name,
    at: (ctx.now ?? new Date()).toISOString(),
    windowsUser: ctx.windowsUser ?? currentWindowsUser(),
  };
  return job;
}
