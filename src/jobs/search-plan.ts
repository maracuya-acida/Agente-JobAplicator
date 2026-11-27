import type { PublicJobQuery } from "./shortlist-public-api.ts";

/**
 * Plan de búsqueda diario.
 *
 * Probado contra la API pública (nov. 2026):
 * - `q` busca una frase en título/empresa/habilidades: "junior frontend developer"
 *   devuelve 0 resultados, por eso se usan términos cortos y la seniority se
 *   evalúa después, en el matcher.
 * - Filtrar por `level=entry` en la API descarta vacantes junior sin etiquetar,
 *   así que tampoco se usa como filtro.
 */

export interface SearchSpec {
  /** Identificador legible, se guarda en `matchedSearches`. */
  id: string;
  /** Rol prioritario al que apunta (instrucciones: frontend, React, web). */
  targetRole: "Junior Frontend Developer" | "Junior React Developer" | "Junior Web Developer" | "Junior (general)";
  scope: "remoto-internacional" | "colombia";
  query: PublicJobQuery;
}

/** Términos por rol prioritario. */
const ROLE_QUERIES: ReadonlyArray<Pick<SearchSpec, "targetRole"> & { key: string; query: PublicJobQuery }> = [
  { key: "frontend", targetRole: "Junior Frontend Developer", query: { role: "frontend-engineer" } },
  { key: "react", targetRole: "Junior React Developer", query: { q: "react" } },
  { key: "web-developer", targetRole: "Junior Web Developer", query: { q: "web developer" } },
  { key: "junior", targetRole: "Junior (general)", query: { q: "junior" } },
];

const SCOPES: ReadonlyArray<{ scope: SearchSpec["scope"]; query: PublicJobQuery }> = [
  { scope: "remoto-internacional", query: { remote: true } },
  { scope: "colombia", query: { country: "CO" } },
];

export interface SearchPlanOptions {
  /** Solo vacantes publicadas en los últimos N días (por defecto 30). */
  postedWithinDays?: number;
}

export function buildSearchPlan(options: SearchPlanOptions = {}): SearchSpec[] {
  const postedWithinDays = options.postedWithinDays ?? 30;
  return ROLE_QUERIES.flatMap((role) =>
    SCOPES.map((scope) => ({
      id: `${role.key}@${scope.scope}`,
      targetRole: role.targetRole,
      scope: scope.scope,
      query: { ...role.query, ...scope.query, postedWithinDays },
    })),
  );
}

/** Máximo de páginas (40 vacantes c/u) por búsqueda: evita extracción masiva. */
export const MAX_PAGES_PER_SEARCH = 2;
