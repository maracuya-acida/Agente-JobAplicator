import { normalizeText } from "../profile/normalize.ts";
import { speaksLanguage, type ReadonlyProfile } from "../profile/profile-manager.ts";
import type { ContractType } from "../profile/profile-schema.ts";
import type { JobEvaluation, JobPosting, ScoreBreakdown } from "./job-schema.ts";

/**
 * Evalúa la compatibilidad entre una vacante y el perfil (0-100).
 *
 * Reglas de honestidad: solo cuentan como coincidencia las habilidades que YA
 * están en el perfil. La tabla de equivalencias de abajo traduce nombres del
 * perfil ("APIs REST") a las etiquetas que usa Shortlist ("rest api"); no
 * agrega habilidades nuevas. Lo que la vacante pide y el perfil no tiene se
 * reporta en `missingSkills`.
 */

/** Ponderación de cada componente (suma 1). */
export const SCORE_WEIGHTS: Readonly<ScoreBreakdown> = {
  skills: 0.35,
  seniority: 0.25,
  roleFit: 0.2,
  location: 0.1,
  contract: 0.1,
};

/**
 * Equivalencias: nombre normalizado de la habilidad del perfil → etiquetas
 * (normalizadas) con las que Shortlist puede nombrar ESA MISMA habilidad.
 */
const SKILL_EQUIVALENTS: Readonly<Record<string, readonly string[]>> = {
  html5: ["html", "html5"],
  css3: ["css", "css3"],
  sassscss: ["sass", "scss"],
  javascript: ["javascript", "js", "es6", "ecmascript"],
  react: ["react", "reactjs"],
  angular: ["angular", "angularjs"],
  git: ["git", "versioncontrol"],
  github: ["github"],
  apisrest: ["restapi", "restapis", "rest", "restful", "restfulapi", "restfulapis"],
  json: ["json"],
  peticioneshttp: ["http"],
  disenoresponsive: ["responsivedesign", "responsive", "responsivewebdesign"],
  metodologiasagiles: ["agile", "scrum"],
  visualstudiocode: ["vscode", "visualstudiocode"],
  microsoftexcel: ["excel", "microsoftexcel"],
  microsoftoffice: ["microsoftoffice", "office"],
  googleworkspace: ["googleworkspace", "gsuite"],
  comunicacionverbalyescrita: ["communication", "writtencommunication", "verbalcommunication"],
  trabajoenequipo: ["teamwork", "collaboration"],
  resoluciondeproblemas: ["problemsolving"],
  adaptabilidad: ["adaptability"],
  atencionyorientacionalcliente: ["customerservice", "customersupport"],
};

/** Códigos de idioma de Shortlist → nombre del idioma en el perfil. */
const LANGUAGE_NAMES: Readonly<Record<string, string>> = {
  en: "Inglés",
  es: "Español",
  pt: "Portugués",
  fr: "Francés",
  de: "Alemán",
  it: "Italiano",
};

const SENIOR_TITLE = /\b(senior|sr\.?|lead|principal|staff|head|manager|director|architect|vp)\b/i;
const JUNIOR_TITLE = /\b(junior|jr\.?|entry[\s-]?level|trainee|graduate|intern|internship|apprentice)\b/i;
const YEARS_REQUIRED = /(\d{1,2})\s*\+?\s*(?:-\s*\d{1,2}\s*)?(?:years?|yrs?|años)/i;
const FRONTEND_TITLE =
  /front[\s-]?end|react|web\s+developer|web\s+dev\b|ui\s+(developer|engineer)|javascript\s+developer|desarrollador(a)?\s+(web|front)/i;
const GENERIC_DEV_TITLE = /developer|engineer|desarrollador|programador|programmer/i;
const COLOMBIA_LOCATION = /colombia|bogot|medell|barranquilla|\bcali\b|cartagena|bucaramanga/i;
const LATAM_LOCATION = /latam|latin\s*america|south\s*america|am[eé]rica\s+latina/i;
const WORLDWIDE_LOCATION = /worldwide|anywhere|global|remote\s*\(?any/i;
const REMOTE_WORDS = /\b(remote|remoto|remota|fully|100%|work\s+from\s+home|wfh)\b/gi;

/** Conjunto de etiquetas normalizadas que el perfil puede respaldar. */
export function buildProfileSkillTags(profile: ReadonlyProfile): Set<string> {
  const tags = new Set<string>();
  for (const skill of profile.skills) {
    const key = normalizeText(skill.name);
    tags.add(key);
    for (const equivalent of SKILL_EQUIVALENTS[key] ?? []) tags.add(equivalent);
  }
  return tags;
}

function scoreSkills(job: JobPosting, profileTags: Set<string>, reasons: string[], warnings: string[]) {
  const matchedSkills = job.skills.filter((s) => profileTags.has(normalizeText(s)));
  const missingSkills = job.skills.filter((s) => !profileTags.has(normalizeText(s)));
  if (job.skills.length === 0) {
    warnings.push("La vacante no lista habilidades; la coincidencia técnica no se pudo medir.");
    return { score: 0.5, matchedSkills, missingSkills };
  }
  // Las vacantes suelen listar muchas habilidades; con 8 coincidencias se considera cobertura completa.
  const score = Math.min(1, matchedSkills.length / Math.min(job.skills.length, 8));
  reasons.push(`Habilidades: ${matchedSkills.length} de ${job.skills.length} coinciden con el perfil.`);
  return { score, matchedSkills, missingSkills };
}

function scoreSeniority(job: JobPosting, reasons: string[], warnings: string[]): number {
  const levelScores: Record<string, number> = { intern: 0.9, entry: 1, mid: 0.3, experienced: 0.05, lead: 0 };
  let score = job.level ? (levelScores[job.level] ?? 0.5) : 0.5;

  if (JUNIOR_TITLE.test(job.title)) score = Math.max(score, 1);
  if (SENIOR_TITLE.test(job.title)) score = 0;

  const years = YEARS_REQUIRED.exec(job.title);
  if (years?.[1] && Number(years[1]) >= 3) {
    score = Math.min(score, 0.1);
    warnings.push(`El título pide ${years[1]}+ años de experiencia; el perfil no tiene experiencia laboral formal.`);
  }

  if (score >= 0.9) reasons.push("Nivel junior / de entrada.");
  else if (score <= 0.1) warnings.push(`Nivel ${job.level ?? "senior (por el título)"}: por encima del perfil actual.`);
  else if (job.level === null) reasons.push("Nivel no indicado en la vacante.");
  return score;
}

function scoreRoleFit(job: JobPosting, reasons: string[]): number {
  const frontendStack = job.skills.some((s) => ["react", "javascript", "html", "css", "typescript", "angular"].includes(normalizeText(s)));
  let score = 0;
  if (job.roleFamily === "frontend-engineer" || FRONTEND_TITLE.test(job.title)) score = 1;
  else if (/software-engineer|full-?stack|web/.test(job.roleFamily ?? "") && frontendStack) score = 0.6;
  else if (GENERIC_DEV_TITLE.test(job.title)) score = frontendStack ? 0.5 : 0.3;
  if (score === 1) reasons.push("Rol frontend / web, alineado con el objetivo (Frontend Engineer).");
  return score;
}

function scoreLocation(job: JobPosting, profile: ReadonlyProfile, reasons: string[], warnings: string[]): number {
  const modes = profile.preferences.workModes;
  const location = job.location ?? "";
  const inColombia = job.countries.includes("CO") || COLOMBIA_LOCATION.test(location);

  if (job.remote) {
    if (!modes.includes("remote")) {
      warnings.push("Es remota, pero el perfil no acepta trabajo remoto.");
      return 0;
    }
    if (inColombia || LATAM_LOCATION.test(location)) {
      reasons.push(inColombia ? "Remota y contrata en Colombia." : "Remota para Latinoamérica.");
      return 1;
    }
    if (job.countries.length > 0) {
      warnings.push(`Remota pero restringida a: ${job.countries.join(", ")}.`);
      return 0.3;
    }
    if (WORLDWIDE_LOCATION.test(location)) {
      reasons.push("Remota global (worldwide/anywhere).");
      return 1;
    }
    // Sin países declarados: el texto de ubicación suele revelar la restricción
    // ("Remote - Ireland", "United States").
    const residue = location.replace(REMOTE_WORDS, "").replace(/[\s,;·|()/-]+/g, " ").trim();
    if (residue !== "") {
      warnings.push(`Remota, pero la ubicación indica "${location}": verifica si contrata desde Colombia.`);
      return 0.4;
    }
    warnings.push("Remota sin país indicado: verifica si contrata desde Colombia.");
    return 0.8;
  }

  if (inColombia) {
    if (!modes.includes("onsite") && !modes.includes("hybrid")) {
      warnings.push("Es presencial/híbrida y el perfil solo acepta remoto.");
      return 0;
    }
    const city = profile.personal.location.city;
    if (city && normalizeText(location).includes(normalizeText(city))) {
      reasons.push(`Presencial/híbrida en ${city}.`);
      return 1;
    }
    warnings.push(`Presencial/híbrida en Colombia pero fuera de ${city ?? "la ciudad del perfil"} (${location || "ciudad no indicada"}).`);
    return 0.6;
  }

  warnings.push(`Presencial/híbrida fuera de Colombia (${location || "ubicación no indicada"}).`);
  return 0;
}

const EMPLOYMENT_TO_CONTRACT: Readonly<Record<string, readonly ContractType[]>> = {
  contract: ["freelance", "temporary"],
  fulltime: ["full_time"],
  parttime: ["part_time"],
  intern: ["internship"],
};

function scoreContract(job: JobPosting, profile: ReadonlyProfile, reasons: string[], warnings: string[]): number {
  const wanted = profile.preferences.contractTypes;
  if (wanted.length === 0) return 1;
  if (job.employment === null) {
    warnings.push(`Tipo de contrato no indicado; el perfil busca: ${wanted.join(", ")}.`);
    return 0.5;
  }
  const offered = EMPLOYMENT_TO_CONTRACT[job.employment] ?? [];
  if (offered.some((c) => wanted.includes(c))) {
    reasons.push(`Contrato ${job.employment}, compatible con la preferencia (${wanted.join(", ")}).`);
    return 1;
  }
  warnings.push(`Contrato ${job.employment}; el perfil busca solo: ${wanted.join(", ")}.`);
  return 0.2;
}

/** Penalización por idioma: 1 si lo domina (B2+) o no se indica; 0.5 si no. */
function languageFactor(job: JobPosting, profile: ReadonlyProfile, warnings: string[]): number {
  if (job.language === null) return 1;
  const name = LANGUAGE_NAMES[job.language.toLowerCase()];
  if (name === undefined) {
    warnings.push(`Idioma de la vacante "${job.language}" no reconocido.`);
    return 0.8;
  }
  if (speaksLanguage(profile, name, "B2")) return 1;
  warnings.push(`La vacante está en ${name} y el perfil no lo domina.`);
  return 0.5;
}

export function evaluateJob(job: JobPosting, profile: ReadonlyProfile, now: Date = new Date()): JobEvaluation {
  const reasons: string[] = [];
  const warnings: string[] = [];
  const profileTags = buildProfileSkillTags(profile);

  const skills = scoreSkills(job, profileTags, reasons, warnings);
  const breakdown: ScoreBreakdown = {
    skills: skills.score,
    seniority: scoreSeniority(job, reasons, warnings),
    roleFit: scoreRoleFit(job, reasons),
    location: scoreLocation(job, profile, reasons, warnings),
    contract: scoreContract(job, profile, reasons, warnings),
  };

  let total = (Object.keys(SCORE_WEIGHTS) as (keyof ScoreBreakdown)[]).reduce(
    (sum, key) => sum + breakdown[key] * SCORE_WEIGHTS[key],
    0,
  );
  total *= languageFactor(job, profile, warnings);
  let score = Math.round(total * 100);

  // Una vacante senior no puede quedar "alta" o "media" solo por coincidir en tecnologías.
  if (breakdown.seniority <= 0.1) score = Math.min(score, 35);

  const round = (n: number) => Math.round(n * 100) / 100;
  return {
    score,
    fit: score >= 70 ? "alta" : score >= 50 ? "media" : "baja",
    breakdown: {
      skills: round(breakdown.skills),
      seniority: round(breakdown.seniority),
      roleFit: round(breakdown.roleFit),
      location: round(breakdown.location),
      contract: round(breakdown.contract),
    },
    matchedSkills: skills.matchedSkills,
    missingSkills: skills.missingSkills,
    reasons,
    warnings,
    evaluatedAt: now.toISOString(),
    profileUpdatedAt: profile.meta.updatedAt,
  };
}
