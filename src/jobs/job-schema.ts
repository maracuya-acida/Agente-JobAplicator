import { z } from "zod";

/* ========================================================================== */
/*  Respuesta de la API pública de Shortlist (GET /public/jobs)               */
/*  Esquema tolerante: ignora campos nuevos y acepta vacíos/null.             */
/* ========================================================================== */

const emptyToNull = (value: string | null | undefined): string | null =>
  value === undefined || value === null || value.trim() === "" ? null : value.trim();

const optionalText = z.string().nullish().transform(emptyToNull);

export const ApiJobSchema = z.object({
  Key: z.string().min(1),
  Slug: z.string().min(1),
  Title: z.string().min(1),
  Company: z.string().min(1),
  Location: optionalText,
  URL: z.url(),
  Remote: z.boolean().nullish(),
  RoleFamily: optionalText,
  SalaryMin: z.number().nullish(),
  SalaryMax: z.number().nullish(),
  SalaryCurrency: optionalText,
  Countries: z.array(z.string()).nullish(),
  PostedAt: optionalText,
  Level: optionalText,
  Workplace: optionalText,
  Employment: optionalText,
  Visa: z.boolean().nullish(),
  Lang: optionalText,
  Skills: z.array(z.string()).nullish(),
});

export const ApiJobListSchema = z.object({
  jobs: z.array(z.unknown()),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  pages: z.number().int().nonnegative(),
});

export type ApiJob = z.infer<typeof ApiJobSchema>;

/* ========================================================================== */
/*  Modelo interno                                                            */
/* ========================================================================== */

export const JobLevelSchema = z.enum(["intern", "entry", "mid", "experienced", "lead"]);
export const WorkplaceSchema = z.enum(["remote", "hybrid", "onsite"]);
export const EmploymentSchema = z.enum(["fulltime", "contract", "parttime", "intern"]);

const SalarySchema = z.strictObject({
  min: z.number().nonnegative().nullable(),
  max: z.number().nonnegative().nullable(),
  currency: z.string().nullable(),
});

/** Vacante normalizada, independiente del formato de la API. */
export const JobPostingSchema = z.strictObject({
  /** Clave estable de Shortlist, p. ej. "ashby:empresa:uuid". */
  id: z.string().min(1),
  slug: z.string().min(1),
  title: z.string().min(1),
  company: z.string().min(1),
  location: z.string().nullable(),
  /** Enlace de la vacante en el portal del empleador (lo que acepta check_job). */
  url: z.url(),
  /** Página de la vacante en Shortlist. */
  shortlistUrl: z.url(),
  remote: z.boolean(),
  workplace: WorkplaceSchema.nullable(),
  employment: EmploymentSchema.nullable(),
  level: JobLevelSchema.nullable(),
  roleFamily: z.string().nullable(),
  countries: z.array(z.string()),
  skills: z.array(z.string()),
  salary: SalarySchema.nullable(),
  language: z.string().nullable(),
  postedAt: z.string().nullable(),
});

export type JobPosting = z.infer<typeof JobPostingSchema>;
export type JobLevel = z.infer<typeof JobLevelSchema>;

/* ========================================================================== */
/*  Evaluación frente al perfil                                               */
/* ========================================================================== */

export const ScoreBreakdownSchema = z.strictObject({
  skills: z.number().min(0).max(1),
  seniority: z.number().min(0).max(1),
  roleFit: z.number().min(0).max(1),
  location: z.number().min(0).max(1),
  contract: z.number().min(0).max(1),
});

export const JobEvaluationSchema = z.strictObject({
  /** Compatibilidad total 0-100. */
  score: z.number().int().min(0).max(100),
  fit: z.enum(["alta", "media", "baja"]),
  breakdown: ScoreBreakdownSchema,
  /** Habilidades de la vacante que SÍ están en el perfil. */
  matchedSkills: z.array(z.string()),
  /** Habilidades de la vacante que NO están en el perfil (no se inventan). */
  missingSkills: z.array(z.string()),
  /** Razones legibles de la puntuación. */
  reasons: z.array(z.string()),
  warnings: z.array(z.string()),
  evaluatedAt: z.iso.datetime({ offset: true }),
  /** Versión del perfil usada, para reevaluar si el perfil cambia. */
  profileUpdatedAt: z.string(),
});

export type ScoreBreakdown = z.infer<typeof ScoreBreakdownSchema>;
export type JobEvaluation = z.infer<typeof JobEvaluationSchema>;

/* ========================================================================== */
/*  Verificación con Shortlist MCP (check_job, gratuito)                      */
/* ========================================================================== */

export const ShortlistCheckSchema = z.strictObject({
  /** null = no se pudo verificar (sin credenciales o error). */
  canApply: z.boolean().nullable(),
  portal: z.string().nullable(),
  existingApplicationId: z.string().nullable(),
  existingStatus: z.string().nullable(),
  checkedAt: z.iso.datetime({ offset: true }),
  error: z.string().nullable(),
});

export type ShortlistCheck = z.infer<typeof ShortlistCheckSchema>;

/* ========================================================================== */
/*  Vacante almacenada                                                        */
/* ========================================================================== */

/**
 * Ciclo de revisión (decisión humana, una vacante cada vez):
 *   pending_review ──(Nicholas aprueba)──▶ approved ──(ApplicationSender)──▶ applied
 *        │                                    │
 *        └──(Nicholas descarta)──▶ rejected ◀─┘ (también puede retirarla antes de enviar)
 * La búsqueda automática solo crea vacantes en `pending_review`. Solo el
 * ApplicationSender (o la sincronización con get_applications) marca `applied`.
 */
export const ReviewStatusSchema = z.enum(["pending_review", "approved", "rejected", "applied"]);

/** Quién aprobó la vacante, cuándo y qué enlace vio al aprobarla. */
export const ApprovalSchema = z.strictObject({
  approvedBy: z.string().min(1),
  approvedAt: z.iso.datetime({ offset: true }),
  /** Enlace del empleador que se aprobó (el que se envía a send_application). */
  jobUrl: z.url(),
  shortlistUrl: z.url(),
  /** Usuario de Windows que ejecutó el comando. */
  windowsUser: z.string(),
  /** Puntaje que tenía la vacante al aprobarla. */
  scoreAtApproval: z.number().int().nullable(),
  note: z.string().nullable(),
});
export type Approval = z.infer<typeof ApprovalSchema>;

export const RejectionSchema = z.strictObject({
  rejectedBy: z.string().min(1),
  rejectedAt: z.iso.datetime({ offset: true }),
  reason: z.string().nullable(),
  windowsUser: z.string(),
});
export type Rejection = z.infer<typeof RejectionSchema>;

/**
 * Resultado de cada llamada a send_application.
 * - sending: se anotó ANTES de llamar; si queda así, el proceso se cortó a mitad
 *   (puede haberse enviado y cobrado): nunca se reintenta sin sincronizar.
 * - sent: Shortlist devolvió application_id.
 * - stretch: Shortlist dijo que la vacante es exigente para el perfil; no envió ni cobró.
 * - unknown: respuesta sin application_id ni motivo reconocible; se trata como posible cobro.
 * - error: falló la llamada.
 */
export const SendOutcomeSchema = z.enum(["sending", "sent", "stretch", "unknown", "error"]);
export type SendOutcome = z.infer<typeof SendOutcomeSchema>;

export const SendAttemptSchema = z.strictObject({
  at: z.iso.datetime({ offset: true }),
  acknowledged: z.boolean(),
  outcome: SendOutcomeSchema,
  applicationId: z.string().nullable(),
  detail: z.string().nullable(),
});
export type SendAttempt = z.infer<typeof SendAttemptSchema>;

export const ApplicationRecordSchema = z.strictObject({
  applicationId: z.string().nullable(),
  /** Estado según Shortlist: queued/filling/submitting/applied/needs_input/failed. */
  shortlistStatus: z.string().nullable(),
  /** Preguntas del empleador pendientes (needs_input), tal como las nombra Shortlist. */
  pendingQuestions: z.array(z.string()),
  /** Motivos por los que Shortlist considera la vacante exigente (stretch). */
  stretchReasons: z.string().nullable(),
  /** Segunda confirmación de Nicholas tras ver los motivos. */
  stretchAcknowledgement: z
    .strictObject({ by: z.string().min(1), at: z.iso.datetime({ offset: true }), windowsUser: z.string() })
    .nullable(),
  attempts: z.array(SendAttemptSchema),
  lastSyncedAt: z.iso.datetime({ offset: true }).nullable(),
  lastError: z.string().nullable(),
});
export type ApplicationRecord = z.infer<typeof ApplicationRecordSchema>;

export const StoredJobSchema = z.strictObject({
  posting: JobPostingSchema,
  /** Huella para detectar la misma vacante publicada con distinto id. */
  fingerprint: z.string().min(1),
  /** Otros ids de Shortlist que resultaron ser la misma vacante. */
  duplicateIds: z.array(z.string()),
  /** Búsquedas que encontraron esta vacante. */
  matchedSearches: z.array(z.string()),
  firstSeenAt: z.iso.datetime({ offset: true }),
  lastSeenAt: z.iso.datetime({ offset: true }),
  timesSeen: z.number().int().positive(),
  evaluation: JobEvaluationSchema.nullable(),
  shortlistCheck: ShortlistCheckSchema.nullable(),
  reviewStatus: ReviewStatusSchema,
  reviewNote: z.string().nullable(),
  /** Campos añadidos en la fase de postulación (por defecto null en almacenes antiguos). */
  approval: ApprovalSchema.nullable().default(null),
  rejection: RejectionSchema.nullable().default(null),
  application: ApplicationRecordSchema.nullable().default(null),
  /** Cuándo se avisó por primera vez de esta vacante (para no repetir notificaciones). */
  notifiedAt: z.iso.datetime({ offset: true }).nullable().default(null),
});

export type StoredJob = z.infer<typeof StoredJobSchema>;
export type ReviewStatus = z.infer<typeof ReviewStatusSchema>;

export const RunSummarySchema = z.strictObject({
  startedAt: z.iso.datetime({ offset: true }),
  finishedAt: z.iso.datetime({ offset: true }),
  searches: z.number().int().nonnegative(),
  requests: z.number().int().nonnegative(),
  fetched: z.number().int().nonnegative(),
  newJobs: z.number().int().nonnegative(),
  alreadyKnown: z.number().int().nonnegative(),
  duplicatesMerged: z.number().int().nonnegative(),
  checkedWithShortlist: z.number().int().nonnegative(),
  reportPath: z.string().nullable(),
  errors: z.array(z.string()),
});

export type RunSummary = z.infer<typeof RunSummarySchema>;

export const JobStoreDataSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** Vacantes por id canónico. */
  jobs: z.record(z.string(), StoredJobSchema),
  /** Historial de ejecuciones (las más recientes al final). */
  runs: z.array(RunSummarySchema),
});

export type JobStoreData = z.infer<typeof JobStoreDataSchema>;
