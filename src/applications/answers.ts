import { z } from "zod";
import type { StoredJob } from "../jobs/job-schema.ts";
import { jobRef, type JobStore } from "../jobs/job-store.ts";
import { normalizeText } from "../profile/normalize.ts";
import { readJsonFileIfExists, writeJsonFileAtomic } from "../shared/json-file.ts";
import type { ShortlistMcpClient } from "../shortlist/shortlist-mcp-client.ts";
import { WritePermit } from "../shortlist/write-permit.ts";
import { noopEventSink, type ApplicationEventSink } from "./application-log.ts";
import { currentWindowsUser, isAuthorizedApprover } from "./review.ts";
import type { GateStatus } from "./safety-gate.ts";

/**
 * Respuestas a preguntas de empleadores (postulaciones en `needs_input`).
 *
 * Regla: SOLO se usan respuestas escritas o confirmadas por Nicholas. El agente
 * no genera respuestas ni las deduce del perfil. Lo único que hace es recordar
 * lo que Nicholas ya confirmó (banco local) para proponérselo la próxima vez
 * que aparezca la misma pregunta; aun así, cada uso exige su confirmación.
 */

const ConfirmedAnswerSchema = z.object({
  label: z.string().min(1),
  answer: z.string().min(1),
  confirmedBy: z.string().min(1),
  confirmedAt: z.string(),
  windowsUser: z.string(),
});
export type ConfirmedAnswer = z.infer<typeof ConfirmedAnswerSchema>;

const AnswerBankSchema = z.object({ answers: z.record(z.string(), ConfirmedAnswerSchema) });

export class AnswerBank {
  readonly filePath: string;
  #answers: Record<string, ConfirmedAnswer>;

  private constructor(filePath: string, answers: Record<string, ConfirmedAnswer>) {
    this.filePath = filePath;
    this.#answers = answers;
  }

  static async open(filePath: string): Promise<AnswerBank> {
    const raw = await readJsonFileIfExists(filePath);
    if (raw === null) return new AnswerBank(filePath, {});
    const parsed = AnswerBankSchema.safeParse(raw);
    if (!parsed.success) throw new Error(`El banco de respuestas ${filePath} no tiene un formato válido.`);
    return new AnswerBank(filePath, parsed.data.answers);
  }

  /** Respuesta confirmada antes para esta misma pregunta (o null). Nunca inventa. */
  suggestion(label: string): ConfirmedAnswer | null {
    return this.#answers[normalizeText(label)] ?? null;
  }

  remember(answer: ConfirmedAnswer): void {
    this.#answers[normalizeText(answer.label)] = answer;
  }

  get size(): number {
    return Object.keys(this.#answers).length;
  }

  async save(): Promise<void> {
    await writeJsonFileAtomic(this.filePath, { answers: this.#answers });
  }
}

export interface ProvidedAnswer {
  answer: string;
  /** Quién escribió/confirmó esta respuesta. */
  confirmedBy: string;
}

export interface AnswerSubmitDeps {
  store: JobStore;
  bank: AnswerBank;
  connectMcp: (() => Promise<ShortlistMcpClient>) | null;
  gate: () => Promise<GateStatus>;
  persist: () => Promise<void>;
  authorizedApprovers: readonly string[];
  now?: () => Date;
  /** Registro de resultados y errores (sin el texto de las respuestas). */
  events?: ApplicationEventSink;
}

export interface AnswerSubmitReport {
  status: "blocked" | "dry_run_ok" | "sent" | "error";
  message: string;
  /** Estado de la postulación tras reanudarse (get_applications), si se pudo consultar. */
  statusAfter?: string | null;
  /** Preguntas NUEVAS que Shortlist pidió después de reanudar. */
  newQuestions?: string[];
}

/** Postulaciones que esperan respuestas de Nicholas. */
export function jobsNeedingAnswers(store: JobStore): StoredJob[] {
  return store.all().filter((job) => job.application?.applicationId && job.application.pendingQuestions.length > 0);
}

/**
 * Valida y (en modo real) envía las respuestas de Nicholas a una postulación.
 * Exige una respuesta no vacía, confirmada por una persona autorizada, para
 * CADA pregunta pendiente, y ninguna respuesta a preguntas que no se hicieron.
 */
export async function submitAnswers(
  deps: AnswerSubmitDeps,
  refOrId: string,
  provided: Record<string, ProvidedAnswer>,
  mode: "dry-run" | "real",
): Promise<AnswerSubmitReport> {
  const job = deps.store.find(refOrId);
  const questions = job?.application?.pendingQuestions.slice() ?? [];
  const report = await submitAnswersInner(deps, refOrId, provided, mode);
  const type = report.status === "sent" ? "answers_sent" : report.status === "dry_run_ok" ? "answers_dry_run" : report.status === "error" ? "answers_error" : "answers_blocked";
  await (deps.events ?? noopEventSink)({
    type,
    ref: job ? jobRef(job.posting.id) : null,
    title: job?.posting.title ?? null,
    company: job?.posting.company ?? null,
    applicationId: job?.application?.applicationId ?? null,
    status: report.statusAfter ?? job?.application?.shortlistStatus ?? null,
    questions,
    detail: `${mode} · ${Object.keys(provided).length} respuesta(s) · ${report.message}`.slice(0, 2000),
  }).catch(() => undefined);
  if (report.newQuestions && report.newQuestions.length > 0 && job) {
    await (deps.events ?? noopEventSink)({ type: "needs_input", ref: jobRef(job.posting.id), title: job.posting.title, company: job.posting.company, applicationId: job.application?.applicationId ?? null, questions: report.newQuestions }).catch(() => undefined);
  }
  return report;
}

async function submitAnswersInner(
  deps: AnswerSubmitDeps,
  refOrId: string,
  provided: Record<string, ProvidedAnswer>,
  mode: "dry-run" | "real",
): Promise<AnswerSubmitReport> {
  const now = deps.now ?? (() => new Date());
  const block = (message: string): AnswerSubmitReport => ({ status: "blocked", message });

  const job = deps.store.find(refOrId);
  if (!job) return block(`No existe la vacante "${refOrId}".`);
  const app = job.application;
  if (!app?.applicationId) return block("La vacante no tiene una postulación enviada.");
  if (app.pendingQuestions.length === 0) return block("La postulación no tiene preguntas pendientes (ejecuta `agente sincronizar`).");

  const pending = new Set(app.pendingQuestions);
  for (const label of Object.keys(provided)) {
    if (!pending.has(label)) return block(`"${label}" no es una de las preguntas pendientes; no se envía nada.`);
  }
  const answers: Record<string, string> = {};
  for (const label of app.pendingQuestions) {
    const given = provided[label];
    if (!given || given.answer.trim() === "") return block(`Falta la respuesta de Nicholas a: "${label}". No se inventan respuestas.`);
    if (!isAuthorizedApprover(given.confirmedBy, deps.authorizedApprovers)) {
      return block(`La respuesta a "${label}" no está confirmada por una persona autorizada (${deps.authorizedApprovers.join(", ")}).`);
    }
    answers[label] = given.answer.trim();
  }

  const gate = await deps.gate();
  if (mode === "real" && !gate.realSendAllowed) return block(`Envíos reales bloqueados: ${gate.reasons.join(" ")}`);
  if (mode === "dry-run") {
    return { status: "dry_run_ok", message: `Respuestas completas y confirmadas para ${app.pendingQuestions.length} pregunta/s. Modo prueba: no se envió nada.` };
  }
  if (!deps.connectMcp) return block("No hay sesión de Shortlist: ejecuta `agente login`.");

  const mcp = await deps.connectMcp();
  try {
    const permit = WritePermit.issue("answer_questions", app.applicationId, `respuestas confirmadas para ${jobRef(job.posting.id)}`);
    const status = await mcp.answerQuestions(permit, { applicationId: app.applicationId, answers });
    const at = now().toISOString();
    for (const label of app.pendingQuestions) {
      const given = provided[label];
      if (given) deps.bank.remember({ label, answer: answers[label] ?? given.answer, confirmedBy: given.confirmedBy, confirmedAt: at, windowsUser: currentWindowsUser() });
    }
    app.pendingQuestions = [];
    app.shortlistStatus = status;
    app.lastError = null;
    app.lastSyncedAt = at;
    await deps.bank.save();
    await deps.persist();

    // Shortlist reanuda la postulación por sí solo ("then re-run it"): consultar su estado (solo lectura).
    let statusAfter: string | null = status;
    let newQuestions: string[] = [];
    try {
      const info = (await mcp.getApplications({ applicationId: app.applicationId }))[0];
      if (info) {
        statusAfter = info.status;
        app.shortlistStatus = info.status;
        // Shortlist es la fuente de verdad: se guardan TODAS las preguntas que siga pidiendo.
        app.pendingQuestions = info.status === "needs_input" ? (info.questions ?? []) : [];
        newQuestions = app.pendingQuestions.filter((q) => !(q in answers));
        await deps.persist();
      }
    } catch (error) {
      app.lastError = `Respuestas enviadas, pero no se pudo consultar el estado: ${error instanceof Error ? error.message : String(error)}`;
      await deps.persist();
    }
    const more = newQuestions.length > 0 ? ` Shortlist pide ${newQuestions.length} dato(s) más: \`agente responder ${jobRef(job.posting.id)}\`.` : "";
    return { status: "sent", message: `Respuestas enviadas; Shortlist reanudó la postulación. Estado: ${statusAfter ?? "?"}.${more}`, statusAfter, newQuestions };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    app.lastError = message;
    await deps.persist();
    return { status: "error", message };
  } finally {
    await mcp.close();
  }
}
