import { fileURLToPath } from "node:url";
import { z } from "zod";

/** Raíz del proyecto (funciona igual desde src/ y desde dist/). */
export const PROJECT_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** "true"/"1"/"si" → true; cualquier otra cosa (o ausente) → false. Nunca activa nada por error. */
const strictBoolean = z
  .string()
  .optional()
  .transform((value) => ["true", "1", "si", "sí", "yes"].includes((value ?? "").trim().toLowerCase()));

const optionalText = z.string().trim().min(1).optional().catch(undefined);

/**
 * Variables de entorno del agente. Las credenciales NUNCA van en el código:
 * se leen del entorno o de un archivo `.env` local (ignorado por git), que Node
 * carga con `--env-file-if-exists=.env`.
 */
const EnvSchema = z.object({
  /**
   * Alternativa NO documentada a OAuth: Shortlist acepta `Authorization: Bearer <clave>`,
   * pero no publica cómo obtener esa clave. El mecanismo oficial es OAuth
   * (`agente login`), que no necesita esta variable.
   */
  SHORTLIST_API_KEY: optionalText,
  SHORTLIST_MCP_URL: z.url().default("https://api.shortlistapp.co/mcp"),
  SHORTLIST_PUBLIC_API_URL: z.url().default("https://api.shortlistapp.co/public"),
  /** Puerto local (127.0.0.1) donde `agente login` recibe la respuesta de OAuth. */
  SHORTLIST_OAUTH_PORT: z.coerce.number().int().min(1024).max(65535).default(8765),
  /** Carpeta donde se guardan jobs.json, tokens y la verificación de seguridad. */
  JOB_AGENT_DATA_DIR: optionalText,
  /** Carpeta de registros (por defecto <proyecto>\logs): búsquedas y logs/postulaciones.jsonl. */
  JOB_AGENT_LOG_DIR: optionalText,

  /**
   * Interruptor maestro de envíos reales (send_application / answer_questions).
   * Apagado por defecto. Aunque esté en true, el envío exige además una
   * verificación de seguridad aprobada para el código actual.
   */
  SHORTLIST_SEND_ENABLED: strictBoolean,
  /** Máximo de postulaciones por día (hora local). */
  DAILY_APPLICATION_LIMIT: z.coerce.number().int().min(0).max(25).default(3),
  /** Nombres (separados por coma) cuya aprobación vale para enviar. */
  AUTHORIZED_APPROVERS: z
    .string()
    .default("Nicholas")
    .transform((value) =>
      value
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean),
    ),
  /** Puntaje mínimo para avisar de una vacante nueva pendiente de revisión. */
  NOTIFY_MIN_SCORE: z.coerce.number().int().min(0).max(100).default(45),
  /** false = no mostrar notificaciones de Windows (los archivos se generan igual). */
  NOTIFY_DESKTOP: z
    .string()
    .optional()
    .transform((value) => !["false", "0", "no"].includes((value ?? "").trim().toLowerCase())),
});

export type AgentEnv = z.infer<typeof EnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): AgentEnv {
  const result = EnvSchema.safeParse(source);
  if (!result.success) {
    throw new Error(`Configuración inválida en variables de entorno:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}
