import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { ShortlistMcpClient } from "../../src/shortlist/shortlist-mcp-client.ts";
import { normalizeApiJob } from "../../src/jobs/shortlist-public-api.ts";
import type { JobPosting } from "../../src/jobs/job-schema.ts";

/**
 * Servidor Shortlist FALSO en memoria, con las 6 herramientas reales.
 * Registra cada llamada (nombre + argumentos) para comprobar qué llegó "a la red".
 * Nada de esto sale del proceso: no hay red real ni créditos.
 */

export interface FakeState {
  account: { plan: string; applications_left: number; onboarding_done: boolean; next_step?: string };
  check: { can_apply: boolean; portal?: string; existing_application_id?: string; existing_status?: string };
  /** Respuesta de send_application según los argumentos; "disconnect" = se corta la conexión. */
  send: (args: { job_url: string; confirm?: boolean | undefined; acknowledged?: boolean | undefined }) => { text: string; isError?: boolean } | "disconnect";
  /** `old: true` = no aparece entre las más recientes (solo con filtro de estado o por id). */
  applications: Array<{ id: string; status: string; company?: string; title?: string; questions?: string[] | null; old?: boolean }>;
  answerStatus: string;
  /** Estado y preguntas que tendrá la postulación cuando Shortlist la reanude tras answer_questions. */
  afterAnswer?: { status: string; questions?: string[] };
}

export interface CallRecord {
  tool: string;
  args: Record<string, unknown>;
}

export function defaultState(): FakeState {
  return {
    account: { plan: "free", applications_left: 10, onboarding_done: true },
    check: { can_apply: true, portal: "ashby" },
    send: () => ({ text: JSON.stringify({ application_id: "app_123", status: "queued", questions: [] }) }),
    applications: [],
    answerStatus: "queued",
  };
}

export function createFakeShortlist(state: FakeState = defaultState()) {
  const calls: CallRecord[] = [];
  const servers: McpServer[] = [];
  const hooks: { beforeSend?: () => Promise<void> | void } = {};

  const build = () => {
    const server = new McpServer({ name: "fake-shortlist", version: "0.0.0" });
    const text = (value: unknown) => ({ content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) }] });
    server.registerTool("get_account", { description: "account" }, async () => {
      calls.push({ tool: "get_account", args: {} });
      return text(state.account);
    });
    server.registerTool("check_job", { description: "check", inputSchema: { job_url: z.string() } }, async (args) => {
      calls.push({ tool: "check_job", args });
      return text(state.check);
    });
    server.registerTool(
      "get_applications",
      { description: "apps", inputSchema: { application_id: z.string().optional(), status: z.string().optional(), limit: z.number().optional() } },
      async (args) => {
        calls.push({ tool: "get_applications", args });
        const list = args.application_id
          ? state.applications.filter((a) => a.id === args.application_id)
          : args.status
            ? state.applications.filter((a) => a.status === args.status)
            : state.applications.filter((a) => !a.old);
        return text({ applications: list.map(({ old: _old, ...a }) => (args.application_id ? a : { ...a, questions: null })) });
      },
    );
    server.registerTool(
      "search_jobs",
      { description: "search", inputSchema: { query: z.string().optional() } },
      async (args) => {
        calls.push({ tool: "search_jobs", args });
        return text({ total_matches: 0, jobs: [] });
      },
    );
    server.registerTool(
      "send_application",
      { description: "apply", inputSchema: { job_url: z.string(), confirm: z.boolean().optional(), acknowledged: z.boolean().optional() } },
      async (args) => {
        calls.push({ tool: "send_application", args });
        await hooks.beforeSend?.();
        const r = state.send(args);
        if (r === "disconnect") {
          // Simula un corte de red a mitad de la llamada: el cliente no recibe respuesta.
          setTimeout(() => void server.close(), 0);
          return new Promise<never>(() => undefined);
        }
        return { ...text(r.text), ...(r.isError ? { isError: true } : {}) };
      },
    );
    server.registerTool(
      "answer_questions",
      { description: "answer", inputSchema: { application_id: z.string(), answers: z.record(z.string(), z.string()) } },
      async (args) => {
        calls.push({ tool: "answer_questions", args });
        const app = state.applications.find((a) => a.id === args.application_id);
        if (app && state.afterAnswer) {
          app.status = state.afterAnswer.status;
          app.questions = state.afterAnswer.questions ?? null;
        }
        return text({ status: state.answerStatus });
      },
    );
    return server;
  };

  let connects = 0;
  const connect = async (): Promise<ShortlistMcpClient> => {
    connects++;
    const server = build();
    servers.push(server);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    return ShortlistMcpClient.connect({ transport: clientTransport });
  };

  return {
    state,
    calls,
    hooks,
    connect,
    get connects() {
      return connects;
    },
    toolCalls: (tool: string) => calls.filter((c) => c.tool === tool),
    async close() {
      for (const s of servers) await s.close().catch(() => undefined);
    },
  };
}

export function apiJob(overrides: Record<string, unknown> = {}) {
  return {
    Key: "ashby:acme:1",
    Slug: "junior-frontend-developer-at-acme-1",
    Title: "Junior Frontend Developer",
    Company: "acme",
    Location: "Remote",
    URL: "https://jobs.ashbyhq.com/acme/1/application",
    Remote: true,
    RoleFamily: "frontend-engineer",
    SalaryMin: 0,
    SalaryMax: 0,
    SalaryCurrency: "",
    Countries: null,
    PostedAt: "2026-11-20T10:00:00Z",
    Level: "entry",
    Workplace: "remote",
    Employment: "contract",
    Visa: false,
    Lang: "en",
    Skills: ["react", "javascript", "html", "css"],
    ...overrides,
  };
}

export const posting = (overrides: Record<string, unknown> = {}): JobPosting =>
  normalizeApiJob(apiJob(overrides) as Parameters<typeof normalizeApiJob>[0]);

/** API pública falsa: `live` decide si la vacante sigue publicada. */
export function fakePublicApi(live: Map<string, JobPosting | null> = new Map()) {
  const requested: string[] = [];
  return {
    requested,
    live,
    async getJob(slug: string): Promise<JobPosting | null> {
      requested.push(slug);
      return live.has(slug) ? (live.get(slug) ?? null) : posting({ Slug: slug });
    },
  };
}
