import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";
import { WritePermit, consumePermit } from "./write-permit.ts";

/**
 * Cliente del servidor MCP de Shortlist (https://api.shortlistapp.co/mcp),
 * usado directamente desde Node, sin una sesión de Claude Code.
 *
 * Autenticación (en orden de preferencia):
 * 1. OAuth 2.1 (mecanismo oficial): `authProvider`, con tokens guardados por
 *    `agente login` y renovados con refresh_token.
 * 2. `Authorization: Bearer <SHORTLIST_API_KEY>` (lo admite el servidor, pero
 *    Shortlist no documenta cómo obtener la clave).
 *
 * SEGURIDAD:
 * - `callReadOnlyTool` solo acepta las herramientas de `READ_ONLY_TOOLS` y
 *   rechaza el resto ANTES de enviar nada a la red.
 * - `send_application` (postula y consume 1 crédito) y `answer_questions`
 *   (envía respuestas al empleador) solo se llaman con un `WritePermit` de un
 *   solo uso, emitido por el ApplicationSender tras todas sus comprobaciones.
 */

/** Herramientas sin efectos: Shortlist las anota como readOnlyHint y no cobran créditos. */
export const READ_ONLY_TOOLS = ["get_account", "check_job", "get_applications"] as const;
export type ReadOnlyTool = (typeof READ_ONLY_TOOLS)[number];

export const WRITE_TOOLS = ["send_application", "answer_questions"] as const;
export type WriteTool = (typeof WRITE_TOOLS)[number];

const BLOCKED_TOOL_REASONS: Readonly<Record<string, string>> = {
  send_application: "envía una postulación y consume 1 crédito de Shortlist",
  answer_questions: "envía respuestas a un empleador",
};

export class ShortlistMcpError extends Error {
  readonly kind: "unauthorized" | "needs_login" | "forbidden_tool" | "tool_error" | "connection" | "bad_response";
  constructor(kind: ShortlistMcpError["kind"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ShortlistMcpError";
    this.kind = kind;
  }
}

/* -------------------------------------------------------------------------- */
/*  Esquemas de respuesta (tolerantes a campos nuevos)                        */
/* -------------------------------------------------------------------------- */

export const ShortlistAccountSchema = z.object({
  plan: z.string().nullish(),
  applications_left: z.number().nullish(),
  onboarding_done: z.boolean().nullish(),
  next_step: z.string().nullish(),
});
export type ShortlistAccount = z.infer<typeof ShortlistAccountSchema>;

export const CheckJobResultSchema = z.object({
  can_apply: z.boolean(),
  portal: z.string().nullish(),
  existing_application_id: z.string().nullish(),
  existing_status: z.string().nullish(),
});
export type CheckJobResult = z.infer<typeof CheckJobResultSchema>;

export const ShortlistApplicationSchema = z.object({
  id: z.string().min(1),
  status: z.string().min(1),
  company: z.string().nullish(),
  title: z.string().nullish(),
  /** Algunos servidores incluyen el enlace; se usa si viene. */
  job_url: z.string().nullish(),
  questions: z.array(z.string()).nullish(),
});
export type ShortlistApplication = z.infer<typeof ShortlistApplicationSchema>;

export const ApplicationsResultSchema = z.object({
  applications: z.array(ShortlistApplicationSchema).nullish(),
});

/**
 * Respuesta de send_application. Según el server card: application_id, status y
 * questions. Si la vacante es "stretch", Shortlist devuelve los motivos en vez
 * de enviar; como el formato exacto no está documentado, se conserva el texto.
 */
export const SendApplicationResultSchema = z.looseObject({
  application_id: z.string().nullish(),
  status: z.string().nullish(),
  questions: z.array(z.string()).nullish(),
});
export interface SendApplicationResult {
  application_id: string | null;
  status: string | null;
  questions: string[];
  /** Respuesta completa en texto, para registrar motivos de "stretch" u otros. */
  raw: string;
}

export const AnswerQuestionsResultSchema = z.looseObject({ status: z.string() });

/* -------------------------------------------------------------------------- */

export interface ShortlistMcpOptions {
  url?: string;
  /** OAuth (oficial). Si se pasa, tiene prioridad sobre `apiKey`. */
  authProvider?: OAuthClientProvider;
  apiKey?: string;
  /** Transporte alternativo (pruebas). Si se pasa, se ignoran `url`, `authProvider` y `apiKey`. */
  transport?: Transport;
}

interface ToolCallResult {
  content?: unknown;
  structuredContent?: unknown;
  isError?: boolean;
}

/** Extrae el JSON de un resultado de herramienta: structuredContent o el primer texto JSON. */
function extractPayload(result: ToolCallResult): unknown {
  if (result.structuredContent !== undefined && result.structuredContent !== null) return result.structuredContent;
  const blocks = Array.isArray(result.content) ? result.content : [];
  for (const block of blocks) {
    if (block && typeof block === "object" && "type" in block && block.type === "text" && "text" in block) {
      const text = String(block.text);
      try {
        return JSON.parse(text) as unknown;
      } catch {
        return text;
      }
    }
  }
  return null;
}

/** Todo el texto devuelto por la herramienta (para conservar explicaciones como los motivos de "stretch"). */
function allText(result: ToolCallResult): string {
  const blocks = Array.isArray(result.content) ? result.content : [];
  const texts = blocks
    .filter((b): b is { type: "text"; text: unknown } => !!b && typeof b === "object" && "type" in b && b.type === "text" && "text" in b)
    .map((b) => String(b.text));
  if (texts.length > 0) return texts.join("\n");
  return result.structuredContent === undefined ? "" : JSON.stringify(result.structuredContent);
}

function describePayload(payload: unknown): string {
  return typeof payload === "string" ? payload : JSON.stringify(payload);
}

export class ShortlistMcpClient {
  readonly #client: Client;

  private constructor(client: Client) {
    this.#client = client;
  }

  static async connect(options: ShortlistMcpOptions): Promise<ShortlistMcpClient> {
    let transport: Transport;
    if (options.transport) {
      transport = options.transport;
    } else {
      const url = new URL(options.url ?? "https://api.shortlistapp.co/mcp");
      if (options.authProvider) {
        transport = new StreamableHTTPClientTransport(url, { authProvider: options.authProvider });
      } else if (options.apiKey) {
        transport = new StreamableHTTPClientTransport(url, {
          requestInit: { headers: { Authorization: `Bearer ${options.apiKey}` } },
        });
      } else {
        throw new ShortlistMcpError(
          "unauthorized",
          "No hay credenciales de Shortlist: ejecuta `agente login` (OAuth) para conectar la cuenta.",
        );
      }
    }

    const client = new Client({ name: "nicholas-job-agent", version: "0.2.0" });
    try {
      await client.connect(transport);
    } catch (error) {
      if (error instanceof ShortlistMcpError) throw error;
      if (error instanceof UnauthorizedError) {
        throw new ShortlistMcpError(
          "needs_login",
          "Shortlist pide iniciar sesión (no hay token válido o se revocó). Ejecuta `agente login`.",
          { cause: error },
        );
      }
      if (error instanceof StreamableHTTPError && (error.code === 401 || error.code === 403)) {
        throw new ShortlistMcpError("unauthorized", "Shortlist rechazó las credenciales (401/403).", { cause: error });
      }
      // El proveedor OAuth no interactivo lanza su propio error al no poder abrir el navegador.
      const cause = error instanceof Error ? error : undefined;
      if (cause && cause.name === "NeedsLoginError") {
        throw new ShortlistMcpError("needs_login", cause.message, { cause });
      }
      throw new ShortlistMcpError("connection", "No se pudo conectar al MCP de Shortlist.", { cause: error });
    }
    return new ShortlistMcpClient(client);
  }

  async #call(name: string, args: Record<string, unknown>): Promise<{ payload: unknown; result: ToolCallResult }> {
    let result: ToolCallResult;
    try {
      result = (await this.#client.callTool({ name, arguments: args })) as ToolCallResult;
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        throw new ShortlistMcpError("needs_login", "La sesión de Shortlist expiró. Ejecuta `agente login`.", { cause: error });
      }
      throw new ShortlistMcpError("connection", `Fallo al llamar a ${name}.`, { cause: error });
    }
    const payload = extractPayload(result);
    if (result.isError) {
      throw new ShortlistMcpError("tool_error", `${name} devolvió un error: ${describePayload(payload)}`);
    }
    return { payload, result };
  }

  /** Llama a una herramienta de SOLO LECTURA. Cualquier otra se rechaza localmente. */
  async callReadOnlyTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    if (!(READ_ONLY_TOOLS as readonly string[]).includes(name)) {
      const reason = BLOCKED_TOOL_REASONS[name] ?? "no está en la lista de herramientas de solo lectura";
      throw new ShortlistMcpError("forbidden_tool", `Herramienta "${name}" bloqueada: ${reason}.`);
    }
    return (await this.#call(name, args)).payload;
  }

  /** Plan, postulaciones restantes y estado del onboarding (CV + respuestas). Solo lectura. */
  async getAccount(): Promise<ShortlistAccount> {
    const payload = await this.callReadOnlyTool("get_account");
    const parsed = ShortlistAccountSchema.safeParse(payload);
    if (!parsed.success) {
      throw new ShortlistMcpError("bad_response", `Respuesta inesperada de get_account: ${describePayload(payload)}`);
    }
    return parsed.data;
  }

  /** ¿Se puede postular con Shortlist a esta vacante? ¿Ya se postuló? Gratis. */
  async checkJob(jobUrl: string): Promise<CheckJobResult> {
    const payload = await this.callReadOnlyTool("check_job", { job_url: jobUrl });
    const parsed = CheckJobResultSchema.safeParse(payload);
    if (!parsed.success) {
      throw new ShortlistMcpError("bad_response", `Respuesta inesperada de check_job: ${describePayload(payload)}`);
    }
    return parsed.data;
  }

  /** Postulaciones de la cuenta (o una, con sus preguntas pendientes). Solo lectura. */
  async getApplications(options: { applicationId?: string; status?: string; limit?: number } = {}): Promise<ShortlistApplication[]> {
    const args: Record<string, unknown> = {};
    if (options.applicationId) args.application_id = options.applicationId;
    if (options.status) args.status = options.status;
    if (options.limit) args.limit = Math.min(25, Math.max(1, options.limit));
    const payload = await this.callReadOnlyTool("get_applications", args);
    const parsed = ApplicationsResultSchema.safeParse(payload);
    if (!parsed.success) {
      throw new ShortlistMcpError("bad_response", `Respuesta inesperada de get_applications: ${describePayload(payload)}`);
    }
    return parsed.data.applications ?? [];
  }

  /**
   * ENVÍA una postulación (1 crédito). Solo con un permiso válido, de un solo
   * uso, emitido para esta misma vacante y herramienta.
   */
  async sendApplication(permit: WritePermit, args: { jobUrl: string; acknowledged: boolean }): Promise<SendApplicationResult> {
    consumePermit(permit, "send_application", args.jobUrl);
    const callArgs: Record<string, unknown> = { job_url: args.jobUrl, confirm: true };
    if (args.acknowledged) callArgs.acknowledged = true;
    const { payload, result } = await this.#call("send_application", callArgs);
    const parsed = SendApplicationResultSchema.safeParse(payload);
    const data = parsed.success ? parsed.data : {};
    return {
      application_id: data.application_id ?? null,
      status: data.status ?? null,
      questions: data.questions ?? [],
      raw: allText(result),
    };
  }

  /** ENVÍA respuestas al empleador. Solo con permiso válido para esa postulación. */
  async answerQuestions(permit: WritePermit, args: { applicationId: string; answers: Record<string, string> }): Promise<string> {
    consumePermit(permit, "answer_questions", args.applicationId);
    const { payload } = await this.#call("answer_questions", { application_id: args.applicationId, answers: args.answers });
    const parsed = AnswerQuestionsResultSchema.safeParse(payload);
    return parsed.success ? parsed.data.status : describePayload(payload);
  }

  async close(): Promise<void> {
    await this.#client.close().catch(() => undefined);
  }
}
