/**
 * Normaliza un texto para compararlo sin importar mayúsculas, tildes,
 * espacios ni puntuación. También ignora el sufijo ".js" / " JS" de
 * librerías, de modo que "React", "React.js" y "react js" se consideran iguales.
 */
export function normalizeText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/(?:\.|\s+)js\b/g, "")
    .replace(/[^a-z0-9+#]/g, "");
}
