import type { ShortlistAccount } from "../shortlist/shortlist-mcp-client.ts";
import type { RunSummary, StoredJob } from "./job-schema.ts";
import { jobRef } from "./job-store.ts";

export interface ReportInput {
  runAt: string;
  summary: Omit<RunSummary, "reportPath" | "finishedAt">;
  jobs: StoredJob[];
  account: ShortlistAccount | null;
  /** Motivo por el que no se verificó con Shortlist (si aplica). */
  checkSkippedReason: string | null;
  top: number;
  profileName: string;
}

const escapeCell = (text: string) => text.replace(/\|/g, "\\|").replace(/\n/g, " ");

function applyLabel(job: StoredJob): string {
  const check = job.shortlistCheck;
  if (!check) return "sin verificar";
  if (check.error) return "error al verificar";
  if (check.existingApplicationId) return `ya postulado (${check.existingStatus ?? "?"})`;
  if (check.canApply === true) return `sí${check.portal ? ` (${check.portal})` : ""}`;
  if (check.canApply === false) return `no${check.portal ? ` (${check.portal})` : ""}`;
  return "sin verificar";
}

function modality(job: StoredJob): string {
  const p = job.posting;
  const where = p.remote ? "Remota" : (p.workplace ?? "?");
  const countries = p.countries.length > 0 ? ` [${p.countries.join(", ")}]` : "";
  return `${where}${countries}`;
}

/** Ordena por puntuación descendente y, a igualdad, por fecha de publicación. */
export function rankJobs(jobs: StoredJob[]): StoredJob[] {
  return [...jobs]
    .filter((job) => job.evaluation !== null)
    .sort(
      (a, b) =>
        (b.evaluation?.score ?? 0) - (a.evaluation?.score ?? 0) ||
        (b.posting.postedAt ?? "").localeCompare(a.posting.postedAt ?? ""),
    );
}

export function buildMarkdownReport(input: ReportInput): string {
  const { runAt, summary, account } = input;
  const ranked = rankJobs(input.jobs).slice(0, input.top);
  const date = runAt.slice(0, 10);
  const lines: string[] = [];

  lines.push(`# Oportunidades para ${input.profileName} — ${date}`, "");
  lines.push("> Reporte generado automáticamente. **No se envió ninguna postulación** y no se usaron créditos de Shortlist.", "");
  lines.push("> Para decidir: `.\\scripts\\agente.ps1 ver <ref>` · `aprobar <ref> --por \"Nicholas\"` · `rechazar <ref> --por \"Nicholas\"`.", "");

  lines.push("## Resumen de la ejecución", "");
  lines.push(`- Búsquedas: ${summary.searches} (${summary.requests} peticiones a la API pública)`);
  lines.push(`- Vacantes leídas: ${summary.fetched} · nuevas: **${summary.newJobs}** · ya conocidas: ${summary.alreadyKnown} · duplicados fusionados: ${summary.duplicatesMerged}`);
  lines.push(`- Verificadas con Shortlist (check_job): ${summary.checkedWithShortlist}`);
  if (input.checkSkippedReason) lines.push(`- Verificación con Shortlist omitida: ${input.checkSkippedReason}`);
  if (account) {
    lines.push(
      `- Cuenta Shortlist: plan ${account.plan ?? "?"}, postulaciones disponibles ${account.applications_left ?? "?"}, onboarding ${account.onboarding_done ? "completo" : "pendiente"}`,
    );
    if (account.onboarding_done === false && account.next_step) lines.push(`  - Siguiente paso indicado por Shortlist: ${account.next_step}`);
  }
  if (summary.errors.length > 0) {
    lines.push("", "### Errores", "", ...summary.errors.map((e) => `- ${e}`));
  }
  lines.push("");

  if (ranked.length === 0) {
    lines.push("No se encontraron vacantes en esta ejecución.");
    return `${lines.join("\n")}\n`;
  }

  lines.push(`## Top ${ranked.length}`, "");
  lines.push("| # | Ref | Puntaje | Vacante | Empresa | Modalidad | Nivel | Contrato | ¿Postulable con Shortlist? | Estado | Nueva |");
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|");
  ranked.forEach((job, i) => {
    const p = job.posting;
    const e = job.evaluation;
    lines.push(
      `| ${i + 1} | \`${jobRef(p.id)}\` | **${e?.score ?? "-"}** (${e?.fit ?? "-"}) | [${escapeCell(p.title)}](${p.shortlistUrl}) | ${escapeCell(p.company)} | ${modality(job)} | ${p.level ?? "?"} | ${p.employment ?? "?"} | ${applyLabel(job)} | ${job.reviewStatus} | ${job.firstSeenAt === runAt ? "sí" : ""} |`,
    );
  });
  lines.push("");

  lines.push("## Detalle", "");
  ranked.forEach((job, i) => {
    const p = job.posting;
    const e = job.evaluation;
    if (!e) return;
    lines.push(`### ${i + 1}. ${p.title} — ${p.company} (${e.score}/100)`, "");
    lines.push(`- Enlace: ${p.url}`);
    lines.push(`- Ubicación: ${p.location ?? "no indicada"} · ${modality(job)}`);
    if (p.salary) lines.push(`- Salario publicado: ${p.salary.min ?? "?"}–${p.salary.max ?? "?"} ${p.salary.currency ?? ""}`.trimEnd());
    if (p.postedAt) lines.push(`- Publicada: ${p.postedAt.slice(0, 10)}`);
    lines.push(
      `- Desglose: habilidades ${e.breakdown.skills} · nivel ${e.breakdown.seniority} · rol ${e.breakdown.roleFit} · ubicación ${e.breakdown.location} · contrato ${e.breakdown.contract}`,
    );
    if (e.matchedSkills.length > 0) lines.push(`- Coinciden: ${e.matchedSkills.join(", ")}`);
    if (e.missingSkills.length > 0) lines.push(`- No están en el perfil: ${e.missingSkills.join(", ")}`);
    for (const reason of e.reasons) lines.push(`- ✓ ${reason}`);
    for (const warning of e.warnings) lines.push(`- ⚠ ${warning}`);
    lines.push(`- Referencia: \`${jobRef(p.id)}\` · Estado de revisión: ${job.reviewStatus}`, "");
  });

  lines.push("---", "", "Puntaje = habilidades 35% + nivel 25% + rol 20% + ubicación 10% + contrato 10% (× idioma). Alta ≥ 70, media ≥ 50.");
  return `${lines.join("\n")}\n`;
}
