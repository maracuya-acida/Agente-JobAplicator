/**
 * Punto de entrada para probar el módulo de perfil de Nicholas Job Agent.
 *
 *   npm start
 *
 * 1. Carga y valida el perfil real (data/nicholas-profile.json) y muestra consultas.
 * 2. Comprueba el manejo de errores con archivos temporales (inexistente,
 *    JSON inválido y datos fuera del esquema).
 * 3. Prueba las actualizaciones sobre una COPIA temporal del perfil, sin
 *    modificar el archivo real.
 */
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProfileError, ProfileManager, ProfileValidationError } from "./profile/index.ts";

function section(title: string): void {
  console.log(`\n=== ${title} ${"=".repeat(Math.max(0, 60 - title.length))}`);
}

function describeError(error: unknown): string {
  if (error instanceof ProfileError) return `[${error.code}] ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

/* -------------------------------------------------------------------------- */
/*  1. Perfil real                                                            */
/* -------------------------------------------------------------------------- */

async function showRealProfile(): Promise<ProfileManager> {
  section("1. Perfil cargado");
  const manager = new ProfileManager();
  await manager.load();
  console.log(`Archivo: ${manager.filePath}`);
  console.log(manager.getOverview());

  section("Consultas");
  const contact = manager.getContactInfo();
  console.log("Contacto:", contact.email, "|", contact.phone);
  console.log("¿Contacto expone el documento?", "document" in contact);
  console.log("Documento (petición explícita):", manager.getIdentityDocument());
  console.log("Edad:                 ", manager.getAge());
  console.log("Tipos de contrato:    ", manager.getContractTypes());
  console.log("¿Sabe React?          ", manager.hasSkill("react"));
  console.log("¿Sabe TypeScript?     ", manager.hasSkill("TypeScript"));
  console.log("¿Inglés >= B2?        ", manager.speaksLanguage("ingles", "B2"));
  console.log("¿Experiencia laboral? ", manager.hasWorkExperience());
  console.log(
    "Herramientas:         ",
    manager.getSkills({ category: "tool" }).map((s) => s.name).join(", "),
  );
  console.log("Búsqueda 'venta':     ", manager.searchSkills("venta").map((s) => s.name));
  console.log(
    "Formación en curso:   ",
    manager.getEducation("in_progress").map((e) => `${e.title} (${e.institution})`),
  );
  console.log("Proyectos:            ", manager.getProjects().map((p) => p.name).join(", "));
  console.log("Roles objetivo:       ", manager.getTargetRoles().join(" | "));
  return manager;
}

/* -------------------------------------------------------------------------- */
/*  2. Manejo de errores                                                      */
/* -------------------------------------------------------------------------- */

async function showErrorHandling(workDir: string): Promise<void> {
  section("2. Manejo de errores");

  const cases: Array<{ label: string; file: string; content?: string }> = [
    { label: "Archivo inexistente", file: join(workDir, "no-existe.json") },
    { label: "JSON inválido", file: join(workDir, "roto.json"), content: '{ "personal": { "fullName": ' },
    {
      label: "No cumple el esquema",
      file: join(workDir, "invalido.json"),
      content: JSON.stringify({
        meta: { schemaVersion: 1, updatedAt: "ayer", sources: [] },
        personal: { fullName: "", email: "no-es-un-email" },
        skills: [{ name: "React", category: "framework", level: "experto" }],
      }),
    },
  ];

  for (const { label, file, content } of cases) {
    if (content !== undefined) await writeFile(file, content, "utf8");
    try {
      await new ProfileManager({ filePath: file }).load();
      console.log(`✗ ${label}: se esperaba un error y no ocurrió`);
    } catch (error) {
      console.log(`✓ ${label}:\n  ${describeError(error).replaceAll("\n", "\n  ")}`);
    }
  }
}

/* -------------------------------------------------------------------------- */
/*  3. Actualizaciones (sobre una copia)                                      */
/* -------------------------------------------------------------------------- */

async function showUpdates(realManager: ProfileManager, workDir: string): Promise<void> {
  section("3. Actualizaciones (copia temporal)");
  const copyPath = join(workDir, "perfil-copia.json");
  await copyFile(realManager.filePath, copyPath);
  const manager = new ProfileManager({ filePath: copyPath });

  await manager.addSkill({ name: "TypeScript", category: "language", level: "basic" });
  console.log("✓ addSkill('TypeScript') → hasSkill:", manager.hasSkill("typescript"));

  try {
    await manager.addSkill({ name: "react js", category: "framework", level: null });
  } catch (error) {
    console.log(`✓ Duplicado rechazado: ${describeError(error)}`);
  }

  await manager.updatePreferences({ workModes: ["onsite", "remote", "hybrid"] });
  console.log("✓ updatePreferences → workModes:", manager.getPreferences().workModes);

  try {
    await manager.updateProfile({ personal: { email: "correo-mal-escrito" } });
  } catch (error) {
    if (error instanceof ProfileValidationError) {
      console.log(`✓ Cambio inválido rechazado (${error.issues.length} problema/s):`, error.issues);
      console.log("  El email en memoria sigue siendo:", manager.getContactInfo().email);
    } else {
      throw error;
    }
  }

  // Releer del disco confirma que los cambios válidos se guardaron.
  const fresh = new ProfileManager({ filePath: copyPath });
  await fresh.load();
  console.log("✓ Releído desde disco → hasSkill('TypeScript'):", fresh.hasSkill("TypeScript"));
  await realManager.reload();
  console.log("✓ El perfil real NO cambió → hasSkill('TypeScript'):", realManager.hasSkill("TypeScript"));
}

/* -------------------------------------------------------------------------- */

async function main(): Promise<void> {
  const workDir = await mkdtemp(join(tmpdir(), "nicholas-job-agent-"));
  try {
    const manager = await showRealProfile();
    await showErrorHandling(workDir);
    await showUpdates(manager, workDir);
    section("Listo");
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(`\nError: ${describeError(error)}`);
  process.exitCode = 1;
});
