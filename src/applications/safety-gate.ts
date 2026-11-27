import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { PROJECT_ROOT } from "../config/env.ts";
import { readJsonFileIfExists, writeJsonFileAtomic } from "../shared/json-file.ts";

/**
 * Compuerta de seguridad de los envíos reales.
 *
 * Un envío real (send_application / answer_questions) solo se permite si:
 *   1. SHORTLIST_SEND_ENABLED=true en .env (apagado por defecto), y
 *   2. `agente verificar-seguridad` pasó TODAS las pruebas de seguridad, y
 *   3. el código relevante no cambió desde esa verificación (huella SHA-256).
 * Si cualquier archivo de la lista cambia, hay que volver a verificar.
 */

export const SAFETY_CRITICAL_FILES = [
  "src/applications/application-sender.ts",
  "src/applications/answers.ts",
  "src/applications/review.ts",
  "src/applications/safety-gate.ts",
  "src/applications/sync.ts",
  "src/shortlist/shortlist-mcp-client.ts",
  "src/shortlist/write-permit.ts",
  "src/config/env.ts",
  "src/jobs/job-schema.ts",
  "tests/security.test.ts",
] as const;

export const SECURITY_TEST_FILE = "tests/security.test.ts";

const SafetyRecordSchema = z.object({
  passed: z.boolean(),
  checkedAt: z.string(),
  codeHash: z.string(),
  tests: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  nodeVersion: z.string(),
});
export type SafetyRecord = z.infer<typeof SafetyRecordSchema>;

export function safetyRecordPath(dataDir: string): string {
  return join(dataDir, ".safety-check.json");
}

export async function computeCodeHash(root: string = PROJECT_ROOT): Promise<string> {
  const hash = createHash("sha256");
  for (const file of SAFETY_CRITICAL_FILES) {
    hash.update(`${file}\0`);
    hash.update(await readFile(join(root, file)).catch(() => Buffer.from("<falta>")));
    hash.update("\0");
  }
  return hash.digest("hex");
}

export async function readSafetyRecord(dataDir: string): Promise<SafetyRecord | null> {
  const raw = await readJsonFileIfExists(safetyRecordPath(dataDir)).catch(() => null);
  const parsed = SafetyRecordSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export interface GateStatus {
  /** true solo si se cumplen las tres condiciones. */
  realSendAllowed: boolean;
  reasons: string[];
  record: SafetyRecord | null;
}

export async function evaluateSendGate(options: { sendEnabled: boolean; dataDir: string; root?: string }): Promise<GateStatus> {
  const reasons: string[] = [];
  if (!options.sendEnabled) reasons.push("SHORTLIST_SEND_ENABLED no está en true (envíos reales apagados).");
  const record = await readSafetyRecord(options.dataDir);
  if (!record) reasons.push("Nunca se ejecutó `agente verificar-seguridad`.");
  else if (!record.passed) reasons.push(`La última verificación de seguridad falló (${record.failed} prueba/s, ${record.checkedAt}).`);
  else if (record.codeHash !== (await computeCodeHash(options.root))) {
    reasons.push("El código de envío cambió desde la última verificación: vuelve a ejecutar `agente verificar-seguridad`.");
  }
  return { realSendAllowed: reasons.length === 0, reasons, record };
}

/**
 * Ejecuta las pruebas de seguridad en un proceso aparte, SIN red real y con
 * los envíos desactivados, y guarda el resultado con la huella del código.
 */
export async function runSafetyCheck(dataDir: string, log: (line: string) => void = () => undefined): Promise<SafetyRecord> {
  const codeHash = await computeCodeHash();
  const output = await new Promise<{ code: number; text: string }>((resolve) => {
    const child = spawn(process.execPath, ["--test", "--test-reporter=tap", SECURITY_TEST_FILE], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, SHORTLIST_SEND_ENABLED: "false", SHORTLIST_API_KEY: "", JOB_AGENT_SAFETY_TEST: "1" },
      windowsHide: true,
    });
    let text = "";
    child.stdout.on("data", (d: Buffer) => (text += d.toString()));
    child.stderr.on("data", (d: Buffer) => (text += d.toString()));
    child.on("close", (code) => resolve({ code: code ?? 1, text }));
    child.on("error", (error) => resolve({ code: 1, text: String(error) }));
  });

  const count = (label: string) => Number(new RegExp(`^# ${label} (\\d+)`, "m").exec(output.text)?.[1] ?? "0");
  const tests = count("tests");
  const failed = count("fail") + count("cancelled");
  for (const line of output.text.split(/\r?\n/)) if (/^(not )?ok /.test(line.trim()) || /^# (tests|pass|fail)/.test(line)) log(line);

  const record: SafetyRecord = {
    passed: output.code === 0 && tests > 0 && failed === 0,
    checkedAt: new Date().toISOString(),
    codeHash,
    tests,
    failed,
    nodeVersion: process.version,
  };
  await writeJsonFileAtomic(safetyRecordPath(dataDir), record);
  return record;
}
