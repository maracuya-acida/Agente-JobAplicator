/** API pública del módulo de perfil. Los demás módulos deben importar desde aquí. */
export * from "./profile-schema.ts";
export * from "./profile-errors.ts";
export * from "./profile-validator.ts";
export * from "./profile-manager.ts";
export { normalizeText } from "./normalize.ts";
