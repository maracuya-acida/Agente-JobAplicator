import { mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";

/** Una ejecución que lleve más de esto se considera colgada y su bloqueo se descarta. */
const STALE_AFTER_MS = 2 * 60 * 60 * 1000;

export class RunLockedError extends Error {
  constructor(lockPath: string, holder: string) {
    super(`Ya hay una ejecución en curso (bloqueo ${lockPath}, ${holder}).`);
    this.name = "RunLockedError";
  }
}

/** ¿Sigue vivo el proceso? (`kill(pid, 0)` no envía señal, solo comprueba.) */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM = existe pero es de otro usuario.
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

async function isStale(lockPath: string): Promise<boolean> {
  const info = await stat(lockPath).catch(() => null);
  if (!info) return true;
  if (Date.now() - info.mtimeMs > STALE_AFTER_MS) return true;
  const raw = await readFile(lockPath, "utf8").catch(() => "");
  let pid: number | null = null;
  try {
    pid = Number((JSON.parse(raw) as { pid?: unknown }).pid);
  } catch {
    // Archivo a medio escribir: si es reciente, se respeta.
    return Date.now() - info.mtimeMs > 60_000;
  }
  return !isProcessAlive(pid);
}

/**
 * Evita que dos ejecuciones (la programada y un comando manual) escriban el
 * almacén a la vez. Un bloqueo huérfano (su proceso ya no existe, p. ej. tras
 * cerrar la ventana o apagar el equipo) se descarta en el acto.
 * Devuelve la función para liberar el bloqueo.
 */
export async function acquireRunLock(lockPath: string): Promise<() => Promise<void>> {
  await mkdir(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const handle = await open(lockPath, "wx");
      await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
      await handle.close();
      return () => rm(lockPath, { force: true });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      if (await isStale(lockPath)) {
        await rm(lockPath, { force: true });
        continue;
      }
      const holder = await readFile(lockPath, "utf8").catch(() => "desconocido");
      throw new RunLockedError(lockPath, holder);
    }
  }
  throw new RunLockedError(lockPath, "no se pudo adquirir");
}
