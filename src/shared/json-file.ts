import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** Resultado de leer un JSON: `null` si el archivo no existe. */
export async function readJsonFileIfExists(filePath: string): Promise<unknown | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  return JSON.parse(raw.replace(/^﻿/, "")) as unknown;
}

/**
 * Escribe JSON de forma atómica (archivo temporal + rename) y crea la carpeta
 * si no existe. Evita dejar archivos a medio escribir si el proceso se corta,
 * algo importante en ejecuciones programadas.
 */
export async function writeJsonFileAtomic(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Escribe texto (p. ej. un reporte Markdown) creando la carpeta si hace falta. */
export async function writeTextFile(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}
