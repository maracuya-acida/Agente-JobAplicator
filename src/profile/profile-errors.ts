/**
 * Errores del módulo de perfil. Todos heredan de `ProfileError` y exponen un
 * `code` estable para que quien los capture pueda distinguirlos sin depender
 * del texto del mensaje.
 */

export type ProfileErrorCode =
  | "PROFILE_NOT_FOUND"
  | "PROFILE_READ_FAILED"
  | "PROFILE_INVALID_JSON"
  | "PROFILE_INVALID_DATA"
  | "PROFILE_WRITE_FAILED"
  | "PROFILE_DUPLICATE_ENTRY";

export class ProfileError extends Error {
  readonly code: ProfileErrorCode;

  constructor(code: ProfileErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

/** El archivo del perfil no existe en la ruta indicada. */
export class ProfileNotFoundError extends ProfileError {
  readonly filePath: string;

  constructor(filePath: string, options?: ErrorOptions) {
    super("PROFILE_NOT_FOUND", `No se encontró el archivo de perfil: ${filePath}`, options);
    this.filePath = filePath;
  }
}

/** El archivo existe pero no se pudo leer (permisos, es un directorio, etc.). */
export class ProfileReadError extends ProfileError {
  readonly filePath: string;

  constructor(filePath: string, options?: ErrorOptions) {
    super("PROFILE_READ_FAILED", `No se pudo leer el archivo de perfil: ${filePath}`, options);
    this.filePath = filePath;
  }
}

/** El contenido del archivo no es JSON válido. */
export class ProfileParseError extends ProfileError {
  readonly filePath: string;

  constructor(filePath: string, detail: string, options?: ErrorOptions) {
    super("PROFILE_INVALID_JSON", `El archivo ${filePath} no contiene JSON válido: ${detail}`, options);
    this.filePath = filePath;
  }
}

/** Un problema concreto de validación, con la ruta del campo afectado. */
export interface ProfileIssue {
  /** Ruta legible del campo, p. ej. "skills[3].level". "(raíz)" si afecta al objeto completo. */
  path: string;
  message: string;
}

/** Los datos son JSON válido pero no cumplen el esquema del perfil. */
export class ProfileValidationError extends ProfileError {
  readonly issues: readonly ProfileIssue[];

  constructor(issues: readonly ProfileIssue[], source?: string) {
    const origin = source ? ` (${source})` : "";
    const list = issues.map((issue) => `  - ${issue.path}: ${issue.message}`).join("\n");
    super("PROFILE_INVALID_DATA", `El perfil no cumple el esquema${origin}:\n${list}`);
    this.issues = issues;
  }
}

/** No se pudo guardar el perfil en disco. */
export class ProfileWriteError extends ProfileError {
  readonly filePath: string;

  constructor(filePath: string, options?: ErrorOptions) {
    super("PROFILE_WRITE_FAILED", `No se pudo guardar el perfil en: ${filePath}`, options);
    this.filePath = filePath;
  }
}

/** Se intentó agregar un elemento que ya existe (p. ej. una habilidad repetida). */
export class ProfileDuplicateEntryError extends ProfileError {
  constructor(message: string) {
    super("PROFILE_DUPLICATE_ENTRY", message);
  }
}
