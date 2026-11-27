import { z } from "zod";
import { normalizeText } from "./normalize.ts";

// Mensajes de error de Zod en español (configuración global de Zod).
z.config(z.locales.es());

/* -------------------------------------------------------------------------- */
/*  Primitivas reutilizables                                                  */
/* -------------------------------------------------------------------------- */

const requiredText = z.string().trim().min(1, "No puede estar vacío");

/** Texto opcional: `null` cuando el dato no aparece en el CV. */
const nullableText = requiredText.nullable();

/**
 * Fecha parcial: "YYYY", "YYYY-MM" o "YYYY-MM-DD".
 * Muchos CV solo indican el año o el mes, así que no se exige el día.
 */
export const PartialDateSchema = z
  .string()
  .regex(
    /^\d{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?)?$/,
    'Formato esperado: "YYYY", "YYYY-MM" o "YYYY-MM-DD"',
  );

/**
 * Compara dos fechas parciales usando solo la precisión común
 * ("2024" frente a "2024-05" se compara por año).
 * Devuelve true si `end` no es anterior a `start`.
 */
function isChronological(start: string, end: string): boolean {
  const precision = Math.min(start.length, end.length);
  return end.slice(0, precision) >= start.slice(0, precision);
}

/* -------------------------------------------------------------------------- */
/*  Catálogos                                                                 */
/* -------------------------------------------------------------------------- */

export const SkillCategorySchema = z.enum([
  "language", // Lenguajes (HTML, CSS, JavaScript…)
  "framework", // Frameworks y librerías
  "tool", // Herramientas
  "knowledge", // Otros conocimientos (APIs REST, JSON…)
  "sales", // Competencias comerciales y de servicio
  "soft", // Competencias blandas
]);

export const SkillLevelSchema = z.enum(["basic", "intermediate", "advanced"]);

/** Niveles del Marco Común Europeo, más "native" para la lengua materna. */
export const LanguageLevelSchema = z.enum(["A1", "A2", "B1", "B2", "C1", "C2", "native"]);

export const EducationKindSchema = z.enum([
  "secondary", // Bachillerato
  "technical", // Técnico (SENA)
  "language", // Programa de idiomas
  "course", // Curso corto
  "bootcamp", // Formación intensiva
]);

export const EducationStatusSchema = z.enum(["completed", "in_progress"]);

export const ExperienceTypeSchema = z.enum([
  "employment",
  "academic_project",
  "internship",
  "freelance",
  "volunteer",
]);

export const WorkModeSchema = z.enum(["onsite", "remote", "hybrid"]);

export const ContractTypeSchema = z.enum([
  "full_time", // Tiempo completo
  "part_time", // Medio tiempo
  "freelance", // Independiente / por proyecto
  "internship", // Prácticas
  "temporary", // Temporal
]);

export const DocumentTypeSchema = z.enum([
  "cedula_ciudadania",
  "tarjeta_identidad",
  "cedula_extranjeria",
  "pasaporte",
]);

/* -------------------------------------------------------------------------- */
/*  Secciones del perfil                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Documento de identidad. Dato sensible: no se incluye en `getContactInfo()`
 * ni en `getOverview()`; solo se obtiene con `getIdentityDocument()`.
 */
export const IdentityDocumentSchema = z
  .strictObject({
    type: DocumentTypeSchema,
    number: z.string().regex(/^[A-Z0-9]{5,15}$/, "Solo dígitos o letras mayúsculas, sin puntos ni espacios"),
  })
  .refine((d) => d.type === "pasaporte" || /^\d{6,10}$/.test(d.number), {
    message: "Los documentos colombianos deben tener entre 6 y 10 dígitos, sin puntos",
    path: ["number"],
  });

export const PersonalInfoSchema = z.strictObject({
  fullName: requiredText,
  headline: nullableText,
  document: IdentityDocumentSchema.nullable(),
  /** Fecha completa "YYYY-MM-DD". Dato sensible, igual que `document`. */
  birthDate: z.iso
    .date("Formato esperado: YYYY-MM-DD")
    .refine((date) => date <= new Date().toISOString().slice(0, 10), "La fecha de nacimiento no puede ser futura")
    .nullable(),
  email: z.email("Email inválido").nullable(),
  phone: nullableText,
  location: z.strictObject({
    city: nullableText,
    region: nullableText,
    country: nullableText,
  }),
  links: z.strictObject({
    github: z.url().nullable(),
    portfolio: z.url().nullable(),
    linkedin: z.url().nullable(),
  }),
});

export const SkillSchema = z.strictObject({
  name: requiredText,
  category: SkillCategorySchema,
  /** `null` cuando el CV no indica nivel. */
  level: SkillLevelSchema.nullable(),
});

export const LanguageScoreSchema = z.strictObject({
  skill: requiredText,
  score: z.number().nonnegative(),
  level: LanguageLevelSchema,
});

export const LanguageCertificationSchema = z.strictObject({
  name: requiredText,
  issuer: nullableText,
  date: PartialDateSchema.nullable(),
  scores: z.array(LanguageScoreSchema),
});

export const LanguageSchema = z.strictObject({
  name: requiredText,
  level: LanguageLevelSchema,
  certification: LanguageCertificationSchema.nullable(),
});

export const EducationSchema = z
  .strictObject({
    title: requiredText,
    institution: requiredText,
    location: nullableText,
    kind: EducationKindSchema,
    status: EducationStatusSchema,
    startDate: PartialDateSchema.nullable(),
    endDate: PartialDateSchema.nullable(),
    hours: z.number().int().positive().nullable(),
    notes: nullableText,
  })
  .refine((e) => !(e.status === "in_progress" && e.endDate !== null), {
    message: "Una formación en curso no puede tener fecha de finalización",
    path: ["endDate"],
  })
  .refine((e) => e.startDate === null || e.endDate === null || isChronological(e.startDate, e.endDate), {
    message: "endDate no puede ser anterior a startDate",
    path: ["endDate"],
  });

export const ExperienceSchema = z
  .strictObject({
    role: requiredText,
    organization: requiredText,
    type: ExperienceTypeSchema,
    startDate: PartialDateSchema.nullable(),
    endDate: PartialDateSchema.nullable(),
    isCurrent: z.boolean(),
    highlights: z.array(requiredText),
  })
  .refine((e) => !(e.isCurrent && e.endDate !== null), {
    message: "Una experiencia actual no puede tener fecha de finalización",
    path: ["endDate"],
  })
  .refine((e) => e.startDate === null || e.endDate === null || isChronological(e.startDate, e.endDate), {
    message: "endDate no puede ser anterior a startDate",
    path: ["endDate"],
  });

export const ProjectSchema = z.strictObject({
  name: requiredText,
  description: nullableText,
  url: z.url().nullable(),
  context: nullableText,
});

export const SalaryExpectationSchema = z
  .strictObject({
    min: z.number().positive(),
    max: z.number().positive().nullable(),
    currency: z.string().length(3, "Código ISO 4217 de 3 letras (p. ej. COP)").toUpperCase(),
  })
  .refine((s) => s.max === null || s.max >= s.min, {
    message: "max no puede ser menor que min",
    path: ["max"],
  });

export const PreferencesSchema = z.strictObject({
  targetRoles: z.array(requiredText),
  workModes: z.array(WorkModeSchema),
  /** Tipos de contrato que acepta. Vacío = sin definir. */
  contractTypes: z.array(ContractTypeSchema),
  preferredLocations: z.array(requiredText),
  availability: z.strictObject({
    immediate: z.boolean().nullable(),
    schedule: nullableText,
  }),
  salaryExpectation: SalaryExpectationSchema.nullable(),
});

export const ProfileMetaSchema = z.strictObject({
  schemaVersion: z.literal(1),
  updatedAt: z.iso.datetime({ offset: true }),
  sources: z.array(requiredText),
});

/* -------------------------------------------------------------------------- */
/*  Perfil completo                                                           */
/* -------------------------------------------------------------------------- */

export const ProfileSchema = z
  .strictObject({
    meta: ProfileMetaSchema,
    personal: PersonalInfoSchema,
    summary: nullableText,
    skills: z.array(SkillSchema),
    languages: z.array(LanguageSchema),
    education: z.array(EducationSchema),
    experience: z.array(ExperienceSchema),
    projects: z.array(ProjectSchema),
    preferences: PreferencesSchema,
  })
  .superRefine((profile, ctx) => {
    // Evita habilidades duplicadas ("React" y "React.js" cuentan como la misma).
    const seen = new Map<string, number>();
    profile.skills.forEach((skill, index) => {
      const key = normalizeText(skill.name);
      const firstIndex = seen.get(key);
      if (firstIndex !== undefined) {
        ctx.addIssue({
          code: "custom",
          message: `Habilidad duplicada: "${skill.name}" (ya existe en skills[${firstIndex}])`,
          path: ["skills", index, "name"],
        });
      } else {
        seen.set(key, index);
      }
    });

    // Evita idiomas duplicados.
    const languages = new Set<string>();
    profile.languages.forEach((language, index) => {
      const key = normalizeText(language.name);
      if (languages.has(key)) {
        ctx.addIssue({
          code: "custom",
          message: `Idioma duplicado: "${language.name}"`,
          path: ["languages", index, "name"],
        });
      }
      languages.add(key);
    });
  });

/* -------------------------------------------------------------------------- */
/*  Tipos inferidos (única fuente de verdad: el esquema)                      */
/* -------------------------------------------------------------------------- */

export type Profile = z.infer<typeof ProfileSchema>;
export type ProfileMeta = z.infer<typeof ProfileMetaSchema>;
export type PersonalInfo = z.infer<typeof PersonalInfoSchema>;
export type IdentityDocument = z.infer<typeof IdentityDocumentSchema>;
export type ContractType = z.infer<typeof ContractTypeSchema>;
export type Skill = z.infer<typeof SkillSchema>;
export type SkillCategory = z.infer<typeof SkillCategorySchema>;
export type SkillLevel = z.infer<typeof SkillLevelSchema>;
export type Language = z.infer<typeof LanguageSchema>;
export type LanguageLevel = z.infer<typeof LanguageLevelSchema>;
export type Education = z.infer<typeof EducationSchema>;
export type EducationStatus = z.infer<typeof EducationStatusSchema>;
export type Experience = z.infer<typeof ExperienceSchema>;
export type Project = z.infer<typeof ProjectSchema>;
export type Preferences = z.infer<typeof PreferencesSchema>;
export type WorkMode = z.infer<typeof WorkModeSchema>;
