import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { ProfileManager, type ReadonlyProfile } from "../src/profile/index.ts";
import { evaluateJob } from "../src/jobs/job-matcher.ts";
import { JobStore, jobFingerprint } from "../src/jobs/job-store.ts";
import type { JobPosting } from "../src/jobs/job-schema.ts";
import { ShortlistPublicApi, normalizeApiJob } from "../src/jobs/shortlist-public-api.ts";
import { buildSearchPlan } from "../src/jobs/search-plan.ts";
import { runDailySearch } from "../src/automation/daily-search.ts";
import { ShortlistMcpClient, ShortlistMcpError } from "../src/shortlist/shortlist-mcp-client.ts";

/* -------------------------------------------------------------------------- */
/*  Datos de prueba                                                           */
/* -------------------------------------------------------------------------- */

function apiJob(overrides: Record<string, unknown> = {}) {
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
    Description: "",
    Countries: null,
    PostedAt: "2026-11-20T10:00:00Z",
    Level: "entry",
    Workplace: "remote",
    Employment: "contract",
    Visa: false,
    Lang: "en",
    Skills: ["react", "javascript", "html", "css", "rest api", "git", "typescript"],
    ...overrides,
  };
}

const posting = (overrides: Record<string, unknown> = {}): JobPosting =>
  normalizeApiJob(apiJob(overrides) as Parameters<typeof normalizeApiJob>[0]);

let profile: ReadonlyProfile;
let workDir: string;

before(async () => {
  profile = await new ProfileManager().load();
  workDir = await mkdtemp(join(tmpdir(), "nja-jobs-"));
});
after(async () => {
  await rm(workDir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */

describe("evaluateJob", () => {
  it("puntúa alto una vacante junior frontend remota y freelance", () => {
    const e = evaluateJob(posting(), profile);
    assert.equal(e.fit, "alta");
    assert.ok(e.score >= 80, `score ${e.score}`);
    assert.deepEqual(e.matchedSkills, ["react", "javascript", "html", "css", "rest api", "git"]);
    // No inventa: TypeScript no está en el perfil.
    assert.deepEqual(e.missingSkills, ["typescript"]);
  });

  it("limita el puntaje de vacantes senior aunque coincidan las tecnologías", () => {
    const e = evaluateJob(posting({ Title: "Senior Frontend Engineer", Level: "experienced" }), profile);
    assert.ok(e.score <= 35, `score ${e.score}`);
    assert.equal(e.fit, "baja");
  });

  it("penaliza contrato fulltime (perfil solo freelance) y presencial fuera de Colombia", () => {
    const e = evaluateJob(
      posting({ Employment: "fulltime", Remote: false, Workplace: "onsite", Location: "Berlin", Countries: ["DE"] }),
      profile,
    );
    assert.equal(e.breakdown.contract, 0.2);
    assert.equal(e.breakdown.location, 0);
    assert.ok(e.warnings.some((w) => w.includes("freelance")));
  });

  it("detecta remotas restringidas por el texto de ubicación aunque no declaren países", () => {
    const restricted = evaluateJob(posting({ Location: "Remote - Ireland", Countries: null }), profile);
    assert.equal(restricted.breakdown.location, 0.4);
    const global = evaluateJob(posting({ Location: "Remote (Worldwide)", Countries: null }), profile);
    assert.equal(global.breakdown.location, 1);
    const latam = evaluateJob(posting({ Location: "Remote - LATAM", Countries: null }), profile);
    assert.equal(latam.breakdown.location, 1);
  });

  it("acepta presencial en Barranquilla", () => {
    const e = evaluateJob(posting({ Remote: false, Workplace: "onsite", Location: "Barranquilla, Colombia", Countries: ["CO"] }), profile);
    assert.equal(e.breakdown.location, 1);
  });
});

describe("JobStore: duplicados", () => {
  it("distingue nuevas, conocidas y duplicadas (mismo id u otra publicación idéntica)", async () => {
    const store = await JobStore.open(join(workDir, "dedup.json"));
    const run1 = "2026-11-25T12:00:00.000Z";
    const run2 = "2026-11-26T12:00:00.000Z";

    assert.equal(store.upsert(posting(), "frontend@remoto", run1).kind, "new");
    assert.equal(store.upsert(posting(), "react@remoto", run1).kind, "duplicate"); // otra búsqueda, misma ejecución
    assert.equal(store.upsert(posting({ Key: "greenhouse:acme:99" }), "junior@remoto", run1).kind, "duplicate"); // otro id, misma huella
    assert.equal(store.upsert(posting(), "frontend@remoto", run2).kind, "known");
    assert.equal(store.upsert(posting({ Key: "greenhouse:acme:99" }), "frontend@remoto", run2).kind, "duplicate");

    assert.equal(store.all().length, 1);
    const job = store.get("greenhouse:acme:99");
    assert.equal(job?.posting.id, "ashby:acme:1");
    assert.deepEqual(job?.duplicateIds, ["greenhouse:acme:99"]);
    assert.equal(job?.timesSeen, 2);
    assert.equal(job?.reviewStatus, "pending_review");
  });

  it("la huella ignora mayúsculas, tildes y puntuación", () => {
    const a = jobFingerprint({ company: "Acme", title: "Junior Front-End Developer", location: "Bogotá" });
    const b = jobFingerprint({ company: "acme", title: "junior frontend developer", location: "bogota" });
    assert.equal(a, b);
  });
});

/* -------------------------------------------------------------------------- */
/*  MCP: servidor falso con las mismas herramientas que Shortlist             */
/* -------------------------------------------------------------------------- */

async function fakeShortlist() {
  const calls: string[] = [];
  const server = new McpServer({ name: "fake-shortlist", version: "0.0.0" });
  server.registerTool("get_account", { description: "account" }, async () => {
    calls.push("get_account");
    return { content: [{ type: "text", text: JSON.stringify({ plan: "free", applications_left: 10, onboarding_done: true, next_step: null }) }] };
  });
  server.registerTool("check_job", { description: "check", inputSchema: { job_url: z.string() } }, async ({ job_url }) => {
    calls.push(`check_job:${job_url}`);
    return {
      content: [{ type: "text", text: JSON.stringify({ can_apply: true, portal: "ashby", existing_application_id: null, existing_status: null }) }],
    };
  });
  server.registerTool("send_application", { description: "apply", inputSchema: { job_url: z.string(), confirm: z.boolean() } }, async () => {
    calls.push("send_application");
    return { content: [{ type: "text", text: "{}" }] };
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = await ShortlistMcpClient.connect({ transport: clientTransport });
  return { client, calls, server };
}

describe("ShortlistMcpClient", () => {
  it("bloquea send_application y answer_questions sin llegar al servidor", async () => {
    const { client, calls, server } = await fakeShortlist();
    for (const tool of ["send_application", "answer_questions", "search_jobs"]) {
      await assert.rejects(client.callReadOnlyTool(tool, { job_url: "x", confirm: true }), (error: unknown) => {
        assert.ok(error instanceof ShortlistMcpError);
        assert.equal(error.kind, "forbidden_tool");
        return true;
      });
    }
    assert.deepEqual(calls, [], "el servidor no debe recibir ninguna llamada");
    await client.close();
    await server.close();
  });

  it("interpreta get_account y check_job", async () => {
    const { client, calls, server } = await fakeShortlist();
    assert.equal((await client.getAccount()).applications_left, 10);
    const r = await client.checkJob("https://jobs.ashbyhq.com/acme/1/application");
    assert.equal(r.can_apply, true);
    assert.equal(r.portal, "ashby");
    assert.deepEqual(calls, ["get_account", "check_job:https://jobs.ashbyhq.com/acme/1/application"]);
    await client.close();
    await server.close();
  });

  it("sin clave no intenta conectar", async () => {
    await assert.rejects(ShortlistMcpClient.connect({}), (e: unknown) => e instanceof ShortlistMcpError && e.kind === "unauthorized");
  });
});

/* -------------------------------------------------------------------------- */
/*  Flujo completo con API y MCP simulados                                    */
/* -------------------------------------------------------------------------- */

describe("runDailySearch", () => {
  it("busca, deduplica, evalúa, verifica y genera reporte sin postular", async () => {
    const requested: string[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      requested.push(url);
      const jobs = url.includes("country=CO")
        ? [apiJob({ Key: "gh:co:1", Slug: "dev-co-1", Title: "Desarrollador Web Junior", Company: "rappi", Location: "Bogotá, Colombia", Remote: false, Workplace: "hybrid", Countries: ["CO"], Lang: "es" })]
        : [apiJob(), apiJob({ Key: "gh:big:2", Slug: "senior-2", Title: "Senior Frontend Engineer", Company: "bigco", Level: "experienced" })];
      return new Response(JSON.stringify({ jobs, total: jobs.length, page: 1, pages: 1 }), { status: 200 });
    };

    const { client, calls, server } = await fakeShortlist();
    const store = await JobStore.open(join(workDir, "flow.json"));
    const reportsDir = join(workDir, "reports");

    const result = await runDailySearch(
      {
        profileManager: new ProfileManager(),
        api: new ShortlistPublicApi({ fetchImpl: fakeFetch, minDelayMs: 0 }),
        store,
        connectMcp: async () => client,
      },
      { plan: buildSearchPlan(), reportsDir, now: new Date("2026-11-26T12:00:00Z") },
    );

    // 8 búsquedas (4 roles × 2 alcances), 1 página cada una.
    assert.equal(requested.length, 8);
    assert.ok(requested.every((u) => u.includes("posted=30")));
    assert.equal(result.summary.newJobs, 3);
    assert.equal(store.all().length, 3, "las repeticiones entre búsquedas se fusionan");

    // Solo se verificaron vacantes con puntaje suficiente; nunca se postuló.
    assert.ok(!calls.includes("send_application"));
    assert.equal(calls[0], "get_account");
    assert.ok(!calls.some((c) => c.includes("bigco")), "la vacante senior no se verifica");
    assert.equal(store.get("ashby:acme:1")?.shortlistCheck?.canApply, true);

    // Reporte en disco y almacén persistido.
    const report = await readFile(result.summary.reportPath ?? "", "utf8");
    assert.match(report, /No se envió ninguna postulación/);
    assert.match(report, /Junior Frontend Developer/);
    const reopened = await JobStore.open(join(workDir, "flow.json"));
    assert.equal(reopened.runs.length, 1);
    assert.equal(reopened.all().every((j) => j.reviewStatus === "pending_review"), true);
    await server.close();
  });
});
