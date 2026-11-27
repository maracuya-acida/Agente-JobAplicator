import type { z } from "zod";
import { ProfileSchema, type Profile } from "./profile-schema.ts";
import { ProfileValidationError, type ProfileIssue } from "./profile-errors.ts";

export type ProfileValidationResult =
  | { readonly success: true; readonly data: Profile }
  | { readonly success: false; readonly issues: readonly ProfileIssue[] };

/** Convierte una ruta de Zod (["skills", 3, "level"]) en texto legible ("skills[3].level"). */
export function formatIssuePath(path: readonly PropertyKey[]): string {
  if (path.length === 0) return "(raíz)";
  return path.reduce<string>((acc, segment) => {
    if (typeof segment === "number") return `${acc}[${segment}]`;
    const key = String(segment);
    return acc === "" ? key : `${acc}.${key}`;
  }, "");
}

/** Traduce los issues de Zod al formato propio del módulo. */
export function toProfileIssues(issues: readonly z.core.$ZodIssue[]): ProfileIssue[] {
  return issues.map((issue) => ({
    path: formatIssuePath(issue.path),
    message: issue.message,
  }));
}

/**
 * Valida datos desconocidos contra el esquema del perfil sin lanzar excepciones.
 * Útil cuando quien llama quiere decidir qué hacer con los errores.
 */
export function validateProfile(data: unknown): ProfileValidationResult {
  const result = ProfileSchema.safeParse(data);
  if (result.success) {
    return { success: true, data: result.data };
  }
  return { success: false, issues: toProfileIssues(result.error.issues) };
}

/**
 * Valida y devuelve el perfil tipado, o lanza `ProfileValidationError`
 * con la lista de campos que fallan.
 *
 * @param source Descripción del origen de los datos (p. ej. la ruta del archivo),
 *               incluida en el mensaje de error.
 */
export function assertValidProfile(data: unknown, source?: string): Profile {
  const result = validateProfile(data);
  if (!result.success) {
    throw new ProfileValidationError(result.issues, source);
  }
  return result.data;
}

/** Atajo booleano, también actúa como type guard. */
export function isValidProfile(data: unknown): data is Profile {
  return ProfileSchema.safeParse(data).success;
}
