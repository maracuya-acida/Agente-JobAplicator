import { setTimeout as sleep } from "node:timers/promises";
import {
  ApiJobListSchema,
  ApiJobSchema,
  EmploymentSchema,
  JobLevelSchema,
  WorkplaceSchema,
  type ApiJob,
  type JobPosting,
} from "./job-schema.ts";

/**
 * Cliente de la API pública de Shortlist (`/public/jobs`).
 *
 * - No requiere autenticación y no consume créditos.
 * - Los términos de Shortlist prohíben extraer el tablero de forma masiva, así
 *   que el cliente hace pocas peticiones, secuenciales, con pausa entre ellas
 *   y con un tope de páginas por búsqueda.
 */

export interface PublicJobQuery {
  q?: string;
  role?: string;
  country?: string;
  remote?: boolean;
  level?: "entry" | "mid" | "experienced" | "intern";
  workplace?: "remote" | "hybrid" | "onsite";
  employment?: "fulltime" | "contract" | "parttime" | "intern";
  /** Solo vacantes publicadas en los últimos N días. */
  postedWithinDays?: number;
  page?: number;
}

export interface PublicJobPage {
  jobs: JobPosting[];
  total: number;
  page: number;
  pages: number;
  /** Elementos que no cumplían el formato esperado y se omitieron. */
  skipped: number;
}

export interface ShortlistPublicApiOptions {
  baseUrl?: string;
  /** Pausa mínima entre peticiones, en ms. */
  minDelayMs?: number;
  timeoutMs?: number;
  retries?: number;
  fetchImpl?: typeof fetch;
}

export class ShortlistPublicApiError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null, options?: ErrorOptions) {
    super(message, options);
    this.name = "ShortlistPublicApiError";
    this.status = status;
  }
}

const SHORTLIST_SITE = "https://shortlistapp.co";

function toEnum<T extends string>(schema: { safeParse(v: unknown): { success: boolean; data?: T } }, value: string | null): T | null {
  if (value === null) return null;
  const parsed = schema.safeParse(value.toLowerCase());
  return parsed.success && parsed.data !== undefined ? parsed.data : null;
}

/** Convierte el formato de la API al modelo interno. */
export function normalizeApiJob(job: ApiJob): JobPosting {
  const hasSalary = (job.SalaryMin ?? 0) > 0 || (job.SalaryMax ?? 0) > 0;
  return {
    id: job.Key,
    slug: job.Slug,
    title: job.Title.trim(),
    company: job.Company.trim(),
    location: job.Location,
    url: job.URL,
    shortlistUrl: `${SHORTLIST_SITE}/job/${encodeURIComponent(job.Slug)}`,
    remote: job.Remote === true || job.Workplace === "remote",
    workplace: toEnum(WorkplaceSchema, job.Workplace),
    employment: toEnum(EmploymentSchema, job.Employment),
    level: toEnum(JobLevelSchema, job.Level),
    roleFamily: job.RoleFamily,
    countries: (job.Countries ?? []).map((c) => c.toUpperCase()),
    skills: [...new Set((job.Skills ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean))],
    salary: hasSalary
      ? {
          min: job.SalaryMin && job.SalaryMin > 0 ? job.SalaryMin : null,
          max: job.SalaryMax && job.SalaryMax > 0 ? job.SalaryMax : null,
          currency: job.SalaryCurrency,
        }
      : null,
    language: job.Lang,
    postedAt: job.PostedAt,
  };
}

export class ShortlistPublicApi {
  readonly #baseUrl: string;
  readonly #minDelayMs: number;
  readonly #timeoutMs: number;
  readonly #retries: number;
  readonly #fetch: typeof fetch;
  #lastRequestAt = 0;
  #requestCount = 0;

  constructor(options: ShortlistPublicApiOptions = {}) {
    this.#baseUrl = (options.baseUrl ?? "https://api.shortlistapp.co/public").replace(/\/+$/, "");
    this.#minDelayMs = options.minDelayMs ?? 1_500;
    this.#timeoutMs = options.timeoutMs ?? 20_000;
    this.#retries = options.retries ?? 2;
    this.#fetch = options.fetchImpl ?? fetch;
  }

  /** Número de peticiones HTTP hechas (para el resumen de la ejecución). */
  get requestCount(): number {
    return this.#requestCount;
  }

  async searchJobs(query: PublicJobQuery): Promise<PublicJobPage> {
    const params = new URLSearchParams();
    if (query.q) params.set("q", query.q);
    if (query.role) params.set("role", query.role);
    if (query.country) params.set("country", query.country.toUpperCase());
    if (query.remote) params.set("remote", "1");
    if (query.level) params.set("level", query.level);
    if (query.workplace) params.set("workplace", query.workplace);
    if (query.employment) params.set("employment", query.employment);
    if (query.postedWithinDays) params.set("posted", String(query.postedWithinDays));
    if (query.page && query.page > 1) params.set("page", String(query.page));

    const body = await this.#getJson(`${this.#baseUrl}/jobs?${params.toString()}`);
    const list = ApiJobListSchema.safeParse(body);
    if (!list.success) {
      throw new ShortlistPublicApiError("Respuesta de /public/jobs con formato inesperado", null);
    }

    const jobs: JobPosting[] = [];
    let skipped = 0;
    for (const raw of list.data.jobs) {
      const parsed = ApiJobSchema.safeParse(raw);
      if (parsed.success) jobs.push(normalizeApiJob(parsed.data));
      else skipped++;
    }
    return { jobs, total: list.data.total, page: list.data.page, pages: list.data.pages, skipped };
  }

  /**
   * Detalle de una vacante. `null` si ya no existe (Shortlist borra las
   * vacantes cerradas): sirve para comprobar disponibilidad antes de enviar.
   */
  async getJob(slug: string): Promise<JobPosting | null> {
    let body: unknown;
    try {
      body = await this.#getJson(`${this.#baseUrl}/jobs/${encodeURIComponent(slug)}`);
    } catch (error) {
      if (error instanceof ShortlistPublicApiError && (error.status === 404 || error.status === 410)) return null;
      throw error;
    }
    const parsed = ApiJobSchema.safeParse(body);
    if (!parsed.success) throw new ShortlistPublicApiError(`Respuesta de /public/jobs/${slug} con formato inesperado`, null);
    return normalizeApiJob(parsed.data);
  }

  async #getJson(url: string): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      await this.#throttle();
      this.#requestCount++;
      let response: Response;
      try {
        response = await this.#fetch(url, {
          headers: { Accept: "application/json", "User-Agent": "nicholas-job-agent/0.1" },
          signal: AbortSignal.timeout(this.#timeoutMs),
        });
      } catch (error) {
        if (attempt < this.#retries) {
          await sleep(2_000 * (attempt + 1));
          continue;
        }
        throw new ShortlistPublicApiError(`No se pudo conectar con ${url}`, null, { cause: error });
      }

      const retryable = response.status === 429 || response.status >= 500;
      if (retryable && attempt < this.#retries) {
        const retryAfter = Number(response.headers.get("retry-after"));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1_000 : 3_000 * (attempt + 1));
        continue;
      }
      if (!response.ok) {
        throw new ShortlistPublicApiError(`HTTP ${response.status} en ${url}`, response.status);
      }
      try {
        return (await response.json()) as unknown;
      } catch (error) {
        throw new ShortlistPublicApiError(`Respuesta no JSON en ${url}`, response.status, { cause: error });
      }
    }
  }

  async #throttle(): Promise<void> {
    const wait = this.#lastRequestAt + this.#minDelayMs - Date.now();
    if (wait > 0) await sleep(wait);
    this.#lastRequestAt = Date.now();
  }
}
