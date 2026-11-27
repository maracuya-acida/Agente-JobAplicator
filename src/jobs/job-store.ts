import { createHash } from "node:crypto";
import { z } from "zod";
import { normalizeText } from "../profile/normalize.ts";
import { readJsonFileIfExists, writeJsonFileAtomic } from "../shared/json-file.ts";
import {
  JobStoreDataSchema,
  type JobEvaluation,
  type JobPosting,
  type JobStoreData,
  type RunSummary,
  type ShortlistCheck,
  type StoredJob,
} from "./job-schema.ts";

/** Cuántas ejecuciones se conservan en el historial. */
const MAX_RUNS_KEPT = 90;

export class JobStoreError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "JobStoreError";
  }
}

/**
 * Huella de una vacante para detectar duplicados que llegan con distinto id
 * (la misma oferta publicada dos veces, o en dos portales).
 */
export function jobFingerprint(posting: Pick<JobPosting, "company" | "title" | "location">): string {
  return [posting.company, posting.title, posting.location ?? ""].map(normalizeText).join("|");
}

/**
 * Referencia corta y estable de una vacante (8 caracteres hexadecimales) para
 * escribirla en PowerShell en lugar del id completo ("ashby:empresa:uuid").
 */
export function jobRef(id: string): string {
  return createHash("sha256").update(id).digest("hex").slice(0, 8);
}

/**
 * Resultado de registrar una vacante:
 * - `new`: nunca vista.
 * - `known`: vista en ejecuciones anteriores.
 * - `duplicate`: misma vacante que otra ya registrada (otro id con la misma huella,
 *   u otra búsqueda de esta misma ejecución).
 */
export type UpsertKind = "new" | "known" | "duplicate";

export class JobStore {
  readonly filePath: string;
  #data: JobStoreData;
  /** id (canónico o duplicado) → id canónico. */
  #idIndex = new Map<string, string>();
  /** huella → id canónico. */
  #fingerprintIndex = new Map<string, string>();

  private constructor(filePath: string, data: JobStoreData) {
    this.filePath = filePath;
    this.#data = data;
    for (const [id, job] of Object.entries(data.jobs)) this.#index(id, job);
  }

  /** Carga el almacén; si el archivo no existe empieza vacío. */
  static async open(filePath: string): Promise<JobStore> {
    let raw: unknown;
    try {
      raw = await readJsonFileIfExists(filePath);
    } catch (error) {
      throw new JobStoreError(`No se pudo leer ${filePath} (¿JSON dañado?)`, { cause: error });
    }
    if (raw === null) return new JobStore(filePath, { schemaVersion: 1, jobs: {}, runs: [] });

    const parsed = JobStoreDataSchema.safeParse(raw);
    if (!parsed.success) {
      throw new JobStoreError(`El almacén ${filePath} no cumple el esquema:\n${z.prettifyError(parsed.error)}`);
    }
    return new JobStore(filePath, parsed.data);
  }

  #index(id: string, job: StoredJob): void {
    this.#idIndex.set(id, id);
    for (const alt of job.duplicateIds) this.#idIndex.set(alt, id);
    this.#fingerprintIndex.set(job.fingerprint, id);
  }

  get(id: string): StoredJob | undefined {
    const canonical = this.#idIndex.get(id);
    return canonical === undefined ? undefined : this.#data.jobs[canonical];
  }

  /** Busca por referencia corta, id canónico o id duplicado. */
  find(refOrId: string): StoredJob | undefined {
    const key = refOrId.trim();
    const direct = this.get(key);
    if (direct) return direct;
    const lower = key.toLowerCase();
    const matches = this.all().filter((job) => jobRef(job.posting.id) === lower);
    return matches.length === 1 ? matches[0] : undefined;
  }

  all(): StoredJob[] {
    return Object.values(this.#data.jobs);
  }

  get runs(): readonly RunSummary[] {
    return this.#data.runs;
  }

  /**
   * Registra una vacante encontrada en la ejecución `runAt`.
   * Nunca modifica `reviewStatus`: las decisiones de revisión son del usuario.
   */
  upsert(posting: JobPosting, searchId: string, runAt: string): { kind: UpsertKind; job: StoredJob } {
    const fingerprint = jobFingerprint(posting);
    const canonicalId = this.#idIndex.get(posting.id) ?? this.#fingerprintIndex.get(fingerprint);

    if (canonicalId === undefined) {
      const job: StoredJob = {
        posting,
        fingerprint,
        duplicateIds: [],
        matchedSearches: [searchId],
        firstSeenAt: runAt,
        lastSeenAt: runAt,
        timesSeen: 1,
        evaluation: null,
        shortlistCheck: null,
        reviewStatus: "pending_review",
        reviewNote: null,
        approval: null,
        rejection: null,
        application: null,
        notifiedAt: null,
      };
      this.#data.jobs[posting.id] = job;
      this.#index(posting.id, job);
      return { kind: "new", job };
    }

    const job = this.#data.jobs[canonicalId];
    if (job === undefined) throw new JobStoreError(`Índice inconsistente para ${canonicalId}`);

    const sameRun = job.lastSeenAt === runAt;
    const differentId = canonicalId !== posting.id;
    if (differentId && !job.duplicateIds.includes(posting.id)) {
      job.duplicateIds.push(posting.id);
      this.#idIndex.set(posting.id, canonicalId);
    }
    if (!job.matchedSearches.includes(searchId)) job.matchedSearches.push(searchId);
    if (!differentId) job.posting = posting; // datos más recientes de la misma vacante
    if (!sameRun) {
      job.lastSeenAt = runAt;
      job.timesSeen += 1;
    }
    return { kind: sameRun || differentId ? "duplicate" : "known", job };
  }

  setEvaluation(id: string, evaluation: JobEvaluation): void {
    const job = this.get(id);
    if (job) job.evaluation = evaluation;
  }

  setShortlistCheck(id: string, check: ShortlistCheck): void {
    const job = this.get(id);
    if (job) job.shortlistCheck = check;
  }

  /** Vacantes vistas en una ejecución concreta. */
  seenInRun(runAt: string): StoredJob[] {
    return this.all().filter((job) => job.lastSeenAt === runAt);
  }

  addRun(summary: RunSummary): void {
    this.#data.runs.push(summary);
    if (this.#data.runs.length > MAX_RUNS_KEPT) this.#data.runs.splice(0, this.#data.runs.length - MAX_RUNS_KEPT);
  }

  async save(): Promise<void> {
    // Validar antes de escribir: nunca se guarda un almacén inválido.
    const valid = JobStoreDataSchema.parse(this.#data);
    try {
      await writeJsonFileAtomic(this.filePath, valid);
    } catch (error) {
      throw new JobStoreError(`No se pudo guardar ${this.filePath}`, { cause: error });
    }
  }
}
