import { join } from "node:path";
import type { ProfileManager } from "../profile/profile-manager.ts";
import { evaluateJob } from "../jobs/job-matcher.ts";
import type { JobStore } from "../jobs/job-store.ts";
import type { RunSummary, ShortlistCheck, StoredJob } from "../jobs/job-schema.ts";
import { buildMarkdownReport, rankJobs } from "../jobs/report.ts";
import { MAX_PAGES_PER_SEARCH, type SearchSpec } from "../jobs/search-plan.ts";
import type { ShortlistPublicApi } from "../jobs/shortlist-public-api.ts";
import { ShortlistMcpError, type ShortlistAccount, type ShortlistMcpClient } from "../shortlist/shortlist-mcp-client.ts";
import { writeTextFile } from "../shared/json-file.ts";
import { syncApplications, type SyncSummary } from "../applications/sync.ts";
import type { ApplicationEventSink } from "../applications/application-log.ts";
import { notifyPending, type DesktopNotifier, type NotifyResult } from "../notifications/notifier.ts";

/**
 * Flujo diario automático (SIN envíos):
 *
 *   1. Cargar y validar el perfil.
 *   2. Ejecutar el plan de búsqueda en la API pública de Shortlist (sin créditos).
 *   3. Registrar vacantes en el almacén detectando duplicados.
 *   4. Evaluar cada vacante vista hoy contra el perfil.
 *   5. Si hay sesión de Shortlist (todo de solo lectura, sin créditos):
 *      get_account, check_job de las mejores y sincronización con get_applications.
 *   6. Guardar resultados, generar el reporte y avisar de lo pendiente de revisión.
 *
 * NUNCA envía postulaciones ni respuestas: eso exige `agente enviar` con
 * aprobación de Nicholas por vacante.
 */

export interface DailySearchDeps {
  profileManager: ProfileManager;
  api: ShortlistPublicApi;
  store: JobStore;
  /** Conecta al MCP solo si hace falta; `null` = no hay credenciales. */
  connectMcp: (() => Promise<ShortlistMcpClient>) | null;
  /** `null` = no mostrar notificaciones de escritorio (el archivo de pendientes se escribe igual). */
  notifier?: DesktopNotifier | null;
  /** Registro de resultados y errores de postulaciones (cambios de estado, needs_input). */
  events?: ApplicationEventSink;
  log?: (message: string) => void;
}

export interface DailySearchOptions {
  plan: SearchSpec[];
  reportsDir: string;
  /** Vacantes mostradas en el reporte. */
  top?: number;
  /** Puntaje mínimo para gastar una llamada (gratuita) de check_job. */
  minScoreToCheck?: number;
  /** Máximo de check_job por ejecución. */
  maxChecks?: number;
  /** No volver a verificar una vacante revisada hace menos de N días. */
  recheckAfterDays?: number;
  /** Puntaje mínimo para avisar de una vacante nueva pendiente de revisión. */
  notifyMinScore?: number;
  /** No escribir almacén ni reporte. */
  dryRun?: boolean;
  now?: Date;
}

export interface DailySearchResult {
  summary: RunSummary;
  topJobs: StoredJob[];
  report: string;
  account: ShortlistAccount | null;
  sync: SyncSummary | null;
  notification: NotifyResult | null;
  /** Credenciales de Shortlist rechazadas o caducadas (la tarea debe avisar). */
  authProblem: string | null;
}

function needsCheck(job: StoredJob, now: Date, recheckAfterDays: number): boolean {
  const check = job.shortlistCheck;
  if (!check || check.error !== null || check.canApply === null) return true;
  const ageDays = (now.getTime() - Date.parse(check.checkedAt)) / 86_400_000;
  return ageDays >= recheckAfterDays;
}

export async function runDailySearch(deps: DailySearchDeps, options: DailySearchOptions): Promise<DailySearchResult> {
  const log = deps.log ?? (() => undefined);
  const now = options.now ?? new Date();
  const runAt = now.toISOString();
  const errors: string[] = [];
  const counts = { fetched: 0, newJobs: 0, alreadyKnown: 0, duplicatesMerged: 0, checked: 0 };

  // 1. Perfil (si es inválido, el error detiene la ejecución: no tiene sentido evaluar).
  const profile = await deps.profileManager.load();
  log(`Perfil cargado: ${profile.personal.fullName}`);

  // 2-3. Búsquedas + almacenamiento con deduplicación.
  for (const search of options.plan) {
    for (let page = 1; page <= MAX_PAGES_PER_SEARCH; page++) {
      try {
        const result = await deps.api.searchJobs({ ...search.query, page });
        counts.fetched += result.jobs.length;
        if (result.skipped > 0) errors.push(`${search.id} p${page}: ${result.skipped} vacantes con formato inválido omitidas`);
        for (const posting of result.jobs) {
          const { kind } = deps.store.upsert(posting, search.id, runAt);
          if (kind === "new") counts.newJobs++;
          else if (kind === "known") counts.alreadyKnown++;
          else counts.duplicatesMerged++;
        }
        log(`Búsqueda ${search.id} p${page}: ${result.jobs.length} de ${result.total}`);
        if (page >= result.pages) break;
      } catch (error) {
        errors.push(`Búsqueda ${search.id} p${page}: ${error instanceof Error ? error.message : String(error)}`);
        break;
      }
    }
  }

  // 4. Evaluación contra el perfil (siempre con la versión actual del perfil).
  const seenToday = deps.store.seenInRun(runAt);
  for (const job of seenToday) deps.store.setEvaluation(job.posting.id, evaluateJob(job.posting, profile, now));
  log(`Evaluadas ${seenToday.length} vacantes`);

  // 5. Shortlist (solo lectura, gratuito): cuenta, check_job y sincronización de postulaciones.
  let account: ShortlistAccount | null = null;
  let checkSkippedReason: string | null = null;
  let sync: SyncSummary | null = null;
  let authProblem: string | null = null;
  const candidates = rankJobs(seenToday)
    .filter((job) => (job.evaluation?.score ?? 0) >= (options.minScoreToCheck ?? 45))
    .filter((job) => needsCheck(job, now, options.recheckAfterDays ?? 3))
    .slice(0, options.maxChecks ?? 15);

  if (deps.connectMcp === null) {
    checkSkippedReason = "no hay sesión de Shortlist (ejecuta `agente login`)";
  } else {
    let mcp: ShortlistMcpClient | null = null;
    try {
      mcp = await deps.connectMcp();
      account = await mcp.getAccount();
      if (candidates.length === 0) {
        checkSkippedReason = "ninguna vacante nueva supera el puntaje mínimo o todas se verificaron hace poco";
      }
      for (const job of candidates) {
        let check: ShortlistCheck;
        try {
          const r = await mcp.checkJob(job.posting.url);
          check = {
            canApply: r.can_apply,
            portal: r.portal ?? null,
            existingApplicationId: r.existing_application_id ?? null,
            existingStatus: r.existing_status ?? null,
            checkedAt: new Date().toISOString(),
            error: null,
          };
          counts.checked++;
        } catch (error) {
          if (error instanceof ShortlistMcpError && ["unauthorized", "needs_login", "connection"].includes(error.kind)) throw error;
          check = {
            canApply: null,
            portal: null,
            existingApplicationId: null,
            existingStatus: null,
            checkedAt: new Date().toISOString(),
            error: error instanceof Error ? error.message : String(error),
          };
        }
        deps.store.setShortlistCheck(job.posting.id, check);
      }
      log(`Verificadas con Shortlist: ${counts.checked}`);
      try {
        sync = await syncApplications(deps.store, mcp, now, deps.events);
        log(`Sincronizadas ${sync.remoteApplications} postulaciones; ${sync.changes.length} cambios, ${sync.needsInput.length} con preguntas.`);
        for (const e of sync.errors) errors.push(`Sincronización: ${e}`);
      } catch (error) {
        if (error instanceof ShortlistMcpError && ["unauthorized", "needs_login", "connection"].includes(error.kind)) throw error;
        errors.push(`Sincronización: ${error instanceof Error ? error.message : String(error)}`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      checkSkippedReason = `error con el MCP de Shortlist: ${message}`;
      errors.push(`Shortlist MCP: ${message}`);
      if (error instanceof ShortlistMcpError && (error.kind === "unauthorized" || error.kind === "needs_login")) authProblem = message;
    } finally {
      await mcp?.close();
    }
  }

  // 6. Reporte y guardado.
  const baseSummary = {
    startedAt: runAt,
    searches: options.plan.length,
    requests: deps.api.requestCount,
    fetched: counts.fetched,
    newJobs: counts.newJobs,
    alreadyKnown: counts.alreadyKnown,
    duplicatesMerged: counts.duplicatesMerged,
    checkedWithShortlist: counts.checked,
    errors,
  };
  const top = options.top ?? 15;
  const report = buildMarkdownReport({
    runAt,
    summary: baseSummary,
    jobs: seenToday,
    account,
    checkSkippedReason,
    top,
    profileName: profile.personal.fullName,
  });

  const reportPath = options.dryRun ? null : join(options.reportsDir, `oportunidades-${runAt.slice(0, 10)}.md`);
  const summary: RunSummary = { ...baseSummary, finishedAt: new Date().toISOString(), reportPath };

  let notification: NotifyResult | null = null;
  if (!options.dryRun && reportPath) {
    deps.store.addRun(summary);
    await writeTextFile(reportPath, report);
    log(`Reporte: ${reportPath}`);
    try {
      notification = await notifyPending({
        store: deps.store,
        minScore: options.notifyMinScore ?? 45,
        reportsDir: options.reportsDir,
        notifier: deps.notifier ?? null,
        now,
      });
      log(`Pendientes: ${notification.headline ?? "nada nuevo"}${notification.desktopShown ? " (notificación mostrada)" : ""}`);
      if (notification.desktopError) summary.errors.push(`Notificación de escritorio: ${notification.desktopError}`);
    } catch (error) {
      summary.errors.push(`Notificaciones: ${error instanceof Error ? error.message : String(error)}`);
    }
    await deps.store.save();
  }

  return { summary, topJobs: rankJobs(seenToday).slice(0, top), report, account, sync, notification, authProblem };
}
