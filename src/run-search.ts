/**
 * Ejecuta la búsqueda diaria (la usa el Programador de tareas de Windows).
 * Nunca envía postulaciones: solo busca, evalúa, sincroniza y avisa.
 *
 *   npm run search                 # ejecución normal
 *   npm run search -- --dry-run    # no guarda almacén ni reporte
 *   npm run search -- --no-check   # no usa el MCP de Shortlist
 *   npm run search -- --no-notify  # sin notificación de escritorio
 *
 * Códigos de salida: 0 = ok · 1 = error fatal · 2 = todas las búsquedas fallaron
 * · 3 = ya había otra ejecución en curso · 4 = búsqueda hecha, pero Shortlist
 * rechazó las credenciales o hay que volver a iniciar sesión.
 */
import { join } from "node:path";
import { parseArgs } from "node:util";
import { fileEventSink } from "./applications/application-log.ts";
import { runDailySearch } from "./automation/daily-search.ts";
import { acquireRunLock, RunLockedError } from "./automation/run-lock.ts";
import { loadEnv, PROJECT_ROOT } from "./config/env.ts";
import { JobStore } from "./jobs/job-store.ts";
import { buildSearchPlan } from "./jobs/search-plan.ts";
import { ShortlistPublicApi } from "./jobs/shortlist-public-api.ts";
import { windowsNotifier } from "./notifications/notifier.ts";
import { ProfileError, ProfileManager } from "./profile/index.ts";
import { resolveShortlistConnection } from "./shortlist/connect.ts";

const log = (message: string) => console.log(`[${new Date().toISOString()}] ${message}`);

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      "dry-run": { type: "boolean", default: false },
      "no-check": { type: "boolean", default: false },
      "no-notify": { type: "boolean", default: false },
      top: { type: "string", default: "15" },
      "max-checks": { type: "string", default: "15" },
      "posted-days": { type: "string", default: "30" },
    },
  });
  const toInt = (value: string, name: string) => {
    const n = Number.parseInt(value, 10);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`--${name} debe ser un entero positivo`);
    return n;
  };

  const env = loadEnv();
  const dataDir = env.JOB_AGENT_DATA_DIR ?? join(PROJECT_ROOT, "data");
  const release = await acquireRunLock(join(dataDir, ".search.lock"));

  try {
    const store = await JobStore.open(join(dataDir, "jobs.json"));
    const connection = await resolveShortlistConnection(env, dataDir);
    if (!values["no-check"] && connection.mode === "none") {
      log("Aviso: no hay sesión de Shortlist (ejecuta `agente login`); se omiten check_job y la sincronización.");
    } else if (!values["no-check"]) {
      log(`Shortlist: autenticación por ${connection.mode === "oauth" ? "OAuth" : "clave Bearer"}.`);
    }

    const result = await runDailySearch(
      {
        profileManager: new ProfileManager(),
        api: new ShortlistPublicApi({ baseUrl: env.SHORTLIST_PUBLIC_API_URL }),
        store,
        connectMcp: values["no-check"] ? null : connection.connect,
        notifier: values["no-notify"] || !env.NOTIFY_DESKTOP ? null : windowsNotifier,
        events: fileEventSink(join(env.JOB_AGENT_LOG_DIR ?? join(PROJECT_ROOT, "logs"), "postulaciones.jsonl")),
        log,
      },
      {
        plan: buildSearchPlan({ postedWithinDays: toInt(values["posted-days"], "posted-days") }),
        reportsDir: join(PROJECT_ROOT, "reports"),
        top: toInt(values.top, "top"),
        maxChecks: toInt(values["max-checks"], "max-checks"),
        notifyMinScore: env.NOTIFY_MIN_SCORE,
        dryRun: values["dry-run"],
      },
    );
    const { summary, topJobs } = result;

    log(
      `Fin: ${summary.fetched} leídas, ${summary.newJobs} nuevas, ${summary.duplicatesMerged} duplicados, ${summary.checkedWithShortlist} verificadas, ${summary.errors.length} errores.`,
    );
    for (const [i, job] of topJobs.slice(0, 5).entries()) {
      log(`  ${i + 1}. [${job.evaluation?.score}] ${job.posting.title} — ${job.posting.company}`);
    }
    for (const error of summary.errors) log(`  Error: ${error}`);

    const allSearchesFailed = summary.fetched === 0 && summary.errors.some((e) => e.startsWith("Búsqueda"));
    if (allSearchesFailed) return 2;
    if (result.authProblem) {
      log(`ATENCIÓN: ${result.authProblem}`);
      return 4;
    }
    return 0;
  } finally {
    await release();
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    if (error instanceof RunLockedError) {
      log(error.message);
      process.exitCode = 3;
      return;
    }
    const prefix = error instanceof ProfileError ? `[${error.code}] ` : "";
    log(`Error fatal: ${prefix}${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
