import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { normalizeText } from "./normalize.ts";
import { assertValidProfile } from "./profile-validator.ts";
import {
  ProfileDuplicateEntryError,
  ProfileNotFoundError,
  ProfileParseError,
  ProfileReadError,
  ProfileWriteError,
} from "./profile-errors.ts";
import type {
  ContractType,
  Education,
  IdentityDocument,
  EducationStatus,
  Experience,
  Language,
  LanguageLevel,
  PersonalInfo,
  Preferences,
  Profile,
  Project,
  Skill,
  SkillCategory,
  SkillLevel,
} from "./profile-schema.ts";

/* ========================================================================== */
/*  Tipos                                                                     */
/* ========================================================================== */

/** Versión inmutable de un tipo: así se entrega el perfil a quien lo consulta. */
export type DeepReadonly<T> = T extends readonly (infer U)[]
  ? readonly DeepReadonly<U>[]
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

export type ReadonlyProfile = DeepReadonly<Profile>;

/**
 * Cambios aplicables al perfil.
 * - `personal` y `preferences` se combinan campo a campo con los valores actuales.
 * - El resto de secciones se reemplazan completas.
 * - `meta.updatedAt` se actualiza automáticamente.
 */
export interface ProfilePatch {
  personal?: DeepReadonly<Partial<PersonalInfo>>;
  summary?: string | null;
  skills?: DeepReadonly<Skill[]>;
  languages?: DeepReadonly<Language[]>;
  education?: DeepReadonly<Education[]>;
  experience?: DeepReadonly<Experience[]>;
  projects?: DeepReadonly<Project[]>;
  preferences?: DeepReadonly<Partial<Preferences>>;
}

/** Campos de `personal` que no salen en consultas generales. */
export type SensitivePersonalField = "document" | "birthDate";

/** Datos de contacto sin documento ni fecha de nacimiento. */
export type ContactInfo = DeepReadonly<Omit<PersonalInfo, SensitivePersonalField>>;

export interface SkillFilter {
  category?: SkillCategory;
  level?: SkillLevel;
}

/** Resumen compacto del perfil, pensado para mostrarlo o enviarlo a otros módulos. */
export interface ProfileOverview {
  fullName: string;
  headline: string | null;
  location: string | null;
  languages: string[];
  targetRoles: readonly string[];
  contractTypes: readonly ContractType[];
  skillCount: number;
  frameworks: string[];
  hasWorkExperience: boolean;
  educationInProgress: string[];
}

/* ========================================================================== */
/*  Lectura y escritura en disco                                              */
/* ========================================================================== */

/** Ruta por defecto: `<raíz del proyecto>/data/nicholas-profile.json`. */
export const DEFAULT_PROFILE_PATH = fileURLToPath(
  new URL("../../data/nicholas-profile.json", import.meta.url),
);

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

/**
 * Lee, interpreta y valida el archivo de perfil.
 *
 * @throws ProfileNotFoundError   si el archivo no existe.
 * @throws ProfileReadError       si existe pero no se puede leer.
 * @throws ProfileParseError      si el contenido no es JSON válido.
 * @throws ProfileValidationError si el JSON no cumple el esquema.
 */
export async function readProfileFile(filePath: string): Promise<Profile> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      throw new ProfileNotFoundError(filePath, { cause: error });
    }
    throw new ProfileReadError(filePath, { cause: error });
  }

  let data: unknown;
  try {
    // Quita un posible BOM (frecuente en archivos guardados con editores de Windows).
    data = JSON.parse(raw.replace(/^﻿/, ""));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ProfileParseError(filePath, detail, { cause: error });
  }

  return assertValidProfile(data, filePath);
}

/**
 * Guarda el perfil de forma atómica: escribe en un archivo temporal y luego lo
 * renombra, para no dejar el JSON a medio escribir si el proceso se interrumpe.
 * El perfil debe estar validado antes de llamar a esta función.
 */
export async function writeProfileFile(filePath: string, profile: Profile): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(tempPath, `${JSON.stringify(profile, null, 2)}\n`, "utf8");
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw new ProfileWriteError(filePath, { cause: error });
  }
}

/* ========================================================================== */
/*  Consultas (funciones puras, no tocan disco)                               */
/* ========================================================================== */

const LANGUAGE_LEVEL_ORDER: readonly LanguageLevel[] = ["A1", "A2", "B1", "B2", "C1", "C2", "native"];

/** Datos de contacto, SIN documento ni fecha de nacimiento (seguro para compartir). */
export function getContactInfo(profile: ReadonlyProfile): ContactInfo {
  const { document: _document, birthDate: _birthDate, ...contact } = profile.personal;
  return contact;
}

/** Documento de identidad. Dato sensible: pedirlo solo cuando sea imprescindible. */
export function getIdentityDocument(profile: ReadonlyProfile): DeepReadonly<IdentityDocument> | null {
  return profile.personal.document;
}

/** Fecha de nacimiento "YYYY-MM-DD". Dato sensible. */
export function getBirthDate(profile: ReadonlyProfile): string | null {
  return profile.personal.birthDate;
}

/** Edad en años cumplidos a la fecha indicada (hoy por defecto), o null si no hay fecha de nacimiento. */
export function getAge(profile: ReadonlyProfile, today: Date = new Date()): number | null {
  const birthDate = profile.personal.birthDate;
  if (birthDate === null) return null;
  const [year, month, day] = birthDate.split("-").map(Number) as [number, number, number];
  const hadBirthday =
    today.getMonth() + 1 > month || (today.getMonth() + 1 === month && today.getDate() >= day);
  return today.getFullYear() - year - (hadBirthday ? 0 : 1);
}

export function getContractTypes(profile: ReadonlyProfile): readonly ContractType[] {
  return profile.preferences.contractTypes;
}

export function getSkills(profile: ReadonlyProfile, filter: SkillFilter = {}): DeepReadonly<Skill>[] {
  return profile.skills.filter(
    (skill) =>
      (filter.category === undefined || skill.category === filter.category) &&
      (filter.level === undefined || skill.level === filter.level),
  );
}

/** Busca una habilidad ignorando mayúsculas, tildes y el sufijo ".js". */
export function findSkill(profile: ReadonlyProfile, name: string): DeepReadonly<Skill> | undefined {
  const key = normalizeText(name);
  return profile.skills.find((skill) => normalizeText(skill.name) === key);
}

export function hasSkill(profile: ReadonlyProfile, name: string): boolean {
  return findSkill(profile, name) !== undefined;
}

/** Habilidades cuyo nombre contiene el texto buscado (búsqueda flexible). */
export function searchSkills(profile: ReadonlyProfile, query: string): DeepReadonly<Skill>[] {
  const key = normalizeText(query);
  if (key === "") return [];
  return profile.skills.filter((skill) => normalizeText(skill.name).includes(key));
}

export function getLanguages(profile: ReadonlyProfile): DeepReadonly<Language>[] {
  return [...profile.languages];
}

export function getLanguage(profile: ReadonlyProfile, name: string): DeepReadonly<Language> | undefined {
  const key = normalizeText(name);
  return profile.languages.find((language) => normalizeText(language.name) === key);
}

/** Indica si domina un idioma con al menos el nivel indicado (por defecto, cualquiera). */
export function speaksLanguage(profile: ReadonlyProfile, name: string, minLevel: LanguageLevel = "A1"): boolean {
  const language = getLanguage(profile, name);
  if (!language) return false;
  return LANGUAGE_LEVEL_ORDER.indexOf(language.level) >= LANGUAGE_LEVEL_ORDER.indexOf(minLevel);
}

export function getEducation(profile: ReadonlyProfile, status?: EducationStatus): DeepReadonly<Education>[] {
  return profile.education.filter((entry) => status === undefined || entry.status === status);
}

export function getExperience(profile: ReadonlyProfile, type?: Experience["type"]): DeepReadonly<Experience>[] {
  return profile.experience.filter((entry) => type === undefined || entry.type === type);
}

/** Experiencia laboral real (empleo, prácticas o freelance), excluyendo proyectos académicos y voluntariado. */
export function hasWorkExperience(profile: ReadonlyProfile): boolean {
  return profile.experience.some(
    (entry) => entry.type === "employment" || entry.type === "internship" || entry.type === "freelance",
  );
}

export function getProjects(profile: ReadonlyProfile): DeepReadonly<Project>[] {
  return [...profile.projects];
}

export function getPreferences(profile: ReadonlyProfile): DeepReadonly<Preferences> {
  return profile.preferences;
}

export function getTargetRoles(profile: ReadonlyProfile): readonly string[] {
  return profile.preferences.targetRoles;
}

export function getProfileOverview(profile: ReadonlyProfile): ProfileOverview {
  const { city, region, country } = profile.personal.location;
  const location = [city, region, country].filter((part): part is string => part !== null).join(", ");

  return {
    fullName: profile.personal.fullName,
    headline: profile.personal.headline,
    location: location === "" ? null : location,
    languages: profile.languages.map((l) => `${l.name} (${l.level === "native" ? "nativo" : l.level})`),
    targetRoles: profile.preferences.targetRoles,
    contractTypes: profile.preferences.contractTypes,
    skillCount: profile.skills.length,
    frameworks: getSkills(profile, { category: "framework" }).map(
      (s) => (s.level ? `${s.name} (${s.level})` : s.name),
    ),
    hasWorkExperience: hasWorkExperience(profile),
    educationInProgress: getEducation(profile, "in_progress").map((e) => `${e.title} - ${e.institution}`),
  };
}

/* ========================================================================== */
/*  Gestor con caché y actualizaciones                                        */
/* ========================================================================== */

function deepFreeze<T>(value: T): DeepReadonly<T> {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value as DeepReadonly<T>;
}

export interface ProfileManagerOptions {
  /** Ruta del JSON. Por defecto usa `PROFILE_PATH` o `data/nicholas-profile.json`. */
  filePath?: string;
}

/**
 * Punto de acceso al perfil. Lo carga bajo demanda, lo mantiene en memoria
 * (inmutable) y valida cualquier cambio antes de escribirlo en disco.
 */
export class ProfileManager {
  readonly filePath: string;
  #profile: ReadonlyProfile | null = null;
  /** Encadena las escrituras para que dos actualizaciones simultáneas no se pisen. */
  #writeQueue: Promise<unknown> = Promise.resolve();

  constructor(options: ProfileManagerOptions = {}) {
    this.filePath = options.filePath ?? process.env["PROFILE_PATH"] ?? DEFAULT_PROFILE_PATH;
  }

  /* ---------------------------- Lectura ---------------------------------- */

  /** Carga el perfil desde disco (solo la primera vez) y lo devuelve. */
  async load(): Promise<ReadonlyProfile> {
    this.#profile ??= deepFreeze(await readProfileFile(this.filePath));
    return this.#profile;
  }

  /** Fuerza una nueva lectura desde disco, descartando la caché. */
  async reload(): Promise<ReadonlyProfile> {
    this.#profile = null;
    return this.load();
  }

  get isLoaded(): boolean {
    return this.#profile !== null;
  }

  /** Perfil ya cargado. Lanza un error claro si se usa antes de `load()`. */
  get profile(): ReadonlyProfile {
    if (this.#profile === null) {
      throw new Error("El perfil no está cargado. Llama primero a `await manager.load()`.");
    }
    return this.#profile;
  }

  /* ---------------------------- Consultas -------------------------------- */
  /* Requieren haber llamado a load(); delegan en las funciones puras.       */

  getOverview(): ProfileOverview {
    return getProfileOverview(this.profile);
  }

  getContactInfo(): ContactInfo {
    return getContactInfo(this.profile);
  }

  getIdentityDocument(): DeepReadonly<IdentityDocument> | null {
    return getIdentityDocument(this.profile);
  }

  getBirthDate(): string | null {
    return getBirthDate(this.profile);
  }

  getAge(today?: Date): number | null {
    return getAge(this.profile, today);
  }

  getContractTypes(): readonly ContractType[] {
    return getContractTypes(this.profile);
  }

  getSkills(filter?: SkillFilter): DeepReadonly<Skill>[] {
    return getSkills(this.profile, filter);
  }

  findSkill(name: string): DeepReadonly<Skill> | undefined {
    return findSkill(this.profile, name);
  }

  hasSkill(name: string): boolean {
    return hasSkill(this.profile, name);
  }

  searchSkills(query: string): DeepReadonly<Skill>[] {
    return searchSkills(this.profile, query);
  }

  getLanguages(): DeepReadonly<Language>[] {
    return getLanguages(this.profile);
  }

  speaksLanguage(name: string, minLevel?: LanguageLevel): boolean {
    return speaksLanguage(this.profile, name, minLevel);
  }

  getEducation(status?: EducationStatus): DeepReadonly<Education>[] {
    return getEducation(this.profile, status);
  }

  getExperience(type?: Experience["type"]): DeepReadonly<Experience>[] {
    return getExperience(this.profile, type);
  }

  hasWorkExperience(): boolean {
    return hasWorkExperience(this.profile);
  }

  getProjects(): DeepReadonly<Project>[] {
    return getProjects(this.profile);
  }

  getPreferences(): DeepReadonly<Preferences> {
    return getPreferences(this.profile);
  }

  getTargetRoles(): readonly string[] {
    return getTargetRoles(this.profile);
  }

  /* ---------------------------- Actualización ---------------------------- */

  /**
   * Aplica cambios, valida el resultado completo y lo guarda en disco.
   * Si la validación falla se lanza `ProfileValidationError` y ni el archivo
   * ni la caché se modifican.
   *
   * Acepta un objeto con los cambios o una función que los calcula a partir del
   * perfil actual; la función se ejecuta dentro de la cola de escritura, así que
   * ve siempre la versión más reciente aunque haya otras actualizaciones en curso.
   */
  updateProfile(patchOrFn: ProfilePatch | ((current: ReadonlyProfile) => ProfilePatch)): Promise<ReadonlyProfile> {
    const task = this.#writeQueue.then(async () => {
      const current = await this.load();
      const patch = typeof patchOrFn === "function" ? patchOrFn(current) : patchOrFn;
      if (Object.keys(patch).length === 0) return current; // Sin cambios: no se toca el disco.

      const candidate = {
        meta: { ...current.meta, updatedAt: new Date().toISOString() },
        personal: { ...current.personal, ...patch.personal },
        summary: patch.summary !== undefined ? patch.summary : current.summary,
        skills: patch.skills ?? current.skills,
        languages: patch.languages ?? current.languages,
        education: patch.education ?? current.education,
        experience: patch.experience ?? current.experience,
        projects: patch.projects ?? current.projects,
        preferences: { ...current.preferences, ...patch.preferences },
      };

      // structuredClone desacopla el nuevo perfil de los objetos congelados y de los del llamador.
      const next = assertValidProfile(structuredClone(candidate), "actualización del perfil");
      await writeProfileFile(this.filePath, next);
      this.#profile = deepFreeze(next);
      return this.#profile;
    });

    // Un fallo no debe bloquear las siguientes actualizaciones de la cola.
    this.#writeQueue = task.catch(() => undefined);
    return task;
  }

  /** Agrega una habilidad nueva. Lanza `ProfileDuplicateEntryError` si ya existe. */
  addSkill(skill: Skill): Promise<ReadonlyProfile> {
    return this.updateProfile((current) => {
      const existing = findSkill(current, skill.name);
      if (existing) {
        throw new ProfileDuplicateEntryError(`La habilidad "${skill.name}" ya existe como "${existing.name}".`);
      }
      return { skills: [...current.skills, skill] };
    });
  }

  /** Elimina una habilidad por nombre. Devuelve `false` si no existía (y no escribe en disco). */
  async removeSkill(name: string): Promise<boolean> {
    const key = normalizeText(name);
    let removed = false;
    await this.updateProfile((current) => {
      const remaining = current.skills.filter((skill) => normalizeText(skill.name) !== key);
      removed = remaining.length !== current.skills.length;
      return removed ? { skills: remaining } : {};
    });
    return removed;
  }

  /** Atajo para actualizar solo las preferencias de búsqueda. */
  updatePreferences(changes: DeepReadonly<Partial<Preferences>>): Promise<ReadonlyProfile> {
    return this.updateProfile({ preferences: changes });
  }
}
