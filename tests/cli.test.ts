import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { runDailySearch } from "../src/automation/daily-search.ts";
import { approveJob } from "../src/applications/review.ts";
import { JobStore, jobRef } from "../src/jobs/job-store.ts";
import { buildSearchPlan } from "../src/jobs/search-plan.ts";
import { ShortlistPublicApi } from "../src/jobs/shortlist-public-api.ts";
import { ProfileManager } from "../src/profile/index.ts";
import { apiJob, createFakeShortlist, posting } from "./helpers/fake-shortlist.ts";
import { checkJobs, describeOutcome, MAX_CHECKS_PER_COMMAND } from "../src/applications/check.ts";

let dataDir: string;
let ref: string;
const saved = { ...process.env };

before(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "nja-cli-"));
  process.env.JOB_AGENT_DATA_DIR = dataDir;
  process.env.JOB_AGENT_LOG_DIR = join(dataDir, "logs"); // nunca escribir en los registros reales
  delete process.env.SHORTLIST_API_KEY;
  delete process.env.SHORTLIST_SEND_ENABLED;
  const store = await JobStore.open(join(dataDir, "jobs.json"));
  const { job } = store.upsert(posting(), "t", "2026-11-26T12:00:00.000Z");
  ref = jobRef(job.posting.id);
  await store.save();
});
after(async () => {
  process.env = saved;
  await rm(dataDir, { recursive: true, force: true });
});

function io(answers: string[] = []) {
  const out: string[] = [];
  return {
    out,
    text: () => out.join("\n"),
    io: { print: (t = "") => void out.push(t), ask: async () => answers.shift() ?? "" },
  };
}

const reload = async () => (await JobStore.open(join(dataDir, "jobs.json"))).find(ref);

describe("CLI de revisión (PowerShell)", () => {
  it("no aprueba sin --por ni con alguien no autorizado", async () => {
    const a = io([ref]);
    assert.equal(await runCli(["aprobar", ref], a.io), 2);
    const b = io([ref]);
    assert.equal(await runCli(["aprobar", ref, "--por", "Maria"], b.io), 2);
    assert.match(b.text(), /Solo puede aprobar: Nicholas/);
    assert.equal((await reload())?.reviewStatus, "pending_review");
  });

  it("cancela si no se escribe la referencia exacta", async () => {
    const a = io(["otra"]);
    assert.equal(await runCli(["aprobar", ref, "--por", "Nicholas"], a.io), 2);
    assert.equal((await reload())?.reviewStatus, "pending_review");
  });

  it("aprueba mostrando la vacante y registra quién, cuándo y el enlace", async () => {
    const a = io([ref]);
    assert.equal(await runCli(["aprobar", ref, "--por", "Nicholas", "--nota", "me gusta"], a.io), 0);
    assert.match(a.text(), /Junior Frontend Developer — acme/);
    const job = await reload();
    assert.equal(job?.reviewStatus, "approved");
    assert.equal(job?.approval?.approvedBy, "Nicholas");
    assert.equal(job?.approval?.jobUrl, "https://jobs.ashbyhq.com/acme/1/application");
    assert.equal(job?.approval?.note, "me gusta");
  });

  it("enviar sin sesión de Shortlist se bloquea y no envía", async () => {
    const a = io();
    assert.equal(await runCli(["enviar", ref, "--real"], a.io), 2);
    assert.match(a.text(), /compuerta|credenciales/);
  });

  it("el resultado del envío bloqueado queda en el registro de la prueba (no en el real)", async () => {
    const a = io();
    assert.equal(await runCli(["registro"], a.io), 0);
    assert.match(a.text(), /send_blocked/);
  });

  it("estado informa que los envíos reales están bloqueados", async () => {
    const a = io();
    assert.equal(await runCli(["estado"], a.io), 0);
    assert.match(a.text(), /Envíos reales: bloqueados/);
    assert.match(a.text(), /SIN SESIÓN/);
  });

  it("retirar y rechazar dejan constancia", async () => {
    assert.equal(await runCli(["retirar", ref, "--por", "Nicholas"], io().io), 0);
    assert.equal((await reload())?.reviewStatus, "pending_review");
    assert.equal(await runCli(["rechazar", ref, "--por", "Nicholas", "--motivo", "pide inglés C1"], io().io), 0);
    const job = await reload();
    assert.equal(job?.reviewStatus, "rejected");
    assert.equal(job?.rejection?.reason, "pide inglés C1");
  });

  it("pendientes y ver funcionan sin red", async () => {
    const a = io();
    assert.equal(await runCli(["pendientes", "--todas"], a.io), 0);
    assert.equal(await runCli(["ver", ref], a.io), 0);
    assert.match(a.text(), /Rechazada por Nicholas/);
  });
});

describe("Búsqueda diaria: nunca envía y avisa una sola vez", () => {
  it("no llama a send_application/answer_questions aunque haya vacantes aprobadas, y notifica lo nuevo", async () => {
    const work = await mkdtemp(join(tmpdir(), "nja-daily-"));
    try {
      const store = await JobStore.open(join(work, "jobs.json"));
      const pre = store.upsert(posting({ Key: "gh:pre:1", Slug: "pre-1", Title: "React Developer Junior", Company: "pre" }), "t", "2026-11-25T12:00:00.000Z").job;
      approveJob(pre, "Nicholas", { authorizedApprovers: ["Nicholas"] });
      const fake = createFakeShortlist();
      const notified: string[] = [];
      const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({ jobs: [apiJob()], total: 1, page: 1, pages: 1 }));
      const run = (now: string) =>
        runDailySearch(
          {
            profileManager: new ProfileManager(),
            api: new ShortlistPublicApi({ fetchImpl, minDelayMs: 0 }),
            store,
            connectMcp: fake.connect,
            notifier: async (_t, message) => void notified.push(message),
          },
          { plan: buildSearchPlan(), reportsDir: join(work, "reports"), now: new Date(now) },
        );

      const first = await run("2026-11-26T13:00:00.000Z");
      assert.equal(fake.toolCalls("send_application").length, 0);
      assert.equal(fake.toolCalls("answer_questions").length, 0);
      assert.ok(fake.toolCalls("get_applications").length >= 1, "sincroniza con get_applications");
      assert.equal(first.authProblem, null);
      assert.equal(notified.length, 1);
      assert.match(notified[0] ?? "", /1 vacante\(s\) nueva\(s\) por revisar/);
      assert.equal(pre.reviewStatus, "approved", "la búsqueda no toca decisiones");

      await run("2026-11-27T13:00:00.000Z");
      assert.equal(notified.length, 1, "la misma vacante no se vuelve a notificar");
      await fake.close();
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });
});

describe("comprobar (check_job bajo demanda)", () => {
  it("comprueba referencias y enlaces sueltos, vincula duplicados y nunca envía", async () => {
    const work = await mkdtemp(join(tmpdir(), "nja-check-"));
    try {
      const store = await JobStore.open(join(work, "jobs.json"));
      const { job } = store.upsert(posting(), "t", "2026-11-26T12:00:00.000Z");
      const fake = createFakeShortlist();
      fake.state.check = { can_apply: true, portal: "ashby", existing_application_id: "app_web", existing_status: "applied" };
      const mcp = await fake.connect();
      const out = await checkJobs(store, mcp, [jobRef(job.posting.id), "https://boards.greenhouse.io/otra/jobs/1", "no-es-nada"]);
      await mcp.close();
      assert.deepEqual(fake.calls.map((c) => c.tool), ["check_job", "check_job"]);
      assert.equal(fake.calls[0]?.args.job_url, job.posting.url);
      assert.equal(out[0]?.linked, true);
      assert.equal(job.reviewStatus, "applied", "una postulación existente bloquea reenvíos");
      assert.equal(job.shortlistCheck?.portal, "ashby");
      assert.equal(out[1]?.job, null);
      assert.match(out[2]?.error ?? "", /no es una referencia/);
      assert.match(describeOutcome(out[0]!), /Ya hay postulación: app_web/);
      await assert.rejects(checkJobs(store, mcp, Array.from({ length: MAX_CHECKS_PER_COMMAND + 1 }, () => "x")), /Como máximo/);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it("sin sesión de Shortlist lo explica y no hace nada", async () => {
    const a = io();
    assert.equal(await runCli(["comprobar", ref], a.io), 2);
    assert.match(a.text(), /login/);
  });
});
