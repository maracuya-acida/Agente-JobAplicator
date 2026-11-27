import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_PROFILE_PATH,
  ProfileDuplicateEntryError,
  ProfileManager,
  ProfileNotFoundError,
  ProfileParseError,
  ProfileValidationError,
  normalizeText,
  readProfileFile,
  validateProfile,
} from "../src/profile/index.ts";

let workDir: string;

before(async () => {
  workDir = await mkdtemp(join(tmpdir(), "nja-test-"));
});

after(async () => {
  await rm(workDir, { recursive: true, force: true });
});

async function freshCopy(name: string): Promise<string> {
  const path = join(workDir, name);
  await copyFile(DEFAULT_PROFILE_PATH, path);
  return path;
}

describe("data/nicholas-profile.json", () => {
  it("cumple el esquema", async () => {
    const profile = await readProfileFile(DEFAULT_PROFILE_PATH);
    assert.equal(profile.personal.fullName, "Nicholas Andres De la Rosa Rivera");
  });
});

describe("lectura con errores", () => {
  it("archivo inexistente → ProfileNotFoundError", async () => {
    await assert.rejects(readProfileFile(join(workDir, "nada.json")), ProfileNotFoundError);
  });

  it("JSON inválido → ProfileParseError", async () => {
    const path = join(workDir, "roto.json");
    await writeFile(path, "{ no es json");
    await assert.rejects(readProfileFile(path), ProfileParseError);
  });

  it("datos fuera del esquema → ProfileValidationError con rutas", async () => {
    const path = join(workDir, "invalido.json");
    await writeFile(path, JSON.stringify({ personal: { fullName: "X" } }));
    await assert.rejects(readProfileFile(path), (error: unknown) => {
      assert.ok(error instanceof ProfileValidationError);
      assert.ok(error.issues.some((issue) => issue.path === "meta"));
      return true;
    });
  });
});

describe("validación", () => {
  it("rechaza habilidades duplicadas y fechas desordenadas", async () => {
    const base = JSON.parse(await readFile(DEFAULT_PROFILE_PATH, "utf8"));
    base.skills.push({ name: "react js", category: "framework", level: null });
    base.experience[0].startDate = "2025";
    base.experience[0].endDate = "2024";

    const result = validateProfile(base);
    assert.equal(result.success, false);
    if (!result.success) {
      const paths = result.issues.map((issue) => issue.path);
      assert.ok(paths.some((p) => /^skills\[\d+\]\.name$/.test(p)));
      assert.ok(paths.includes("experience[0].endDate"));
    }
  });

  it("normalizeText ignora tildes, mayúsculas y sufijo .js", () => {
    assert.equal(normalizeText("React.js"), normalizeText("react"));
    assert.equal(normalizeText("Inglés"), normalizeText("ingles"));
  });
});

describe("ProfileManager", () => {
  it("consulta el perfil", async () => {
    const manager = new ProfileManager();
    await manager.load();
    assert.equal(manager.hasSkill("REACT"), true);
    assert.equal(manager.speaksLanguage("Inglés", "C1"), true);
    assert.equal(manager.speaksLanguage("Inglés", "C2"), false);
    assert.equal(manager.hasWorkExperience(), false);
    assert.equal(manager.findSkill("angular")?.level, "basic");
  });

  it("datos personales confirmados y protección de datos sensibles", async () => {
    const manager = new ProfileManager();
    await manager.load();
    assert.deepEqual(manager.getIdentityDocument(), { type: "cedula_ciudadania", number: "1044630341" });
    assert.equal(manager.getBirthDate(), "2008-07-26");
    assert.equal(manager.getAge(new Date(2026, 6, 25)), 17); // un día antes de cumplir 18
    assert.equal(manager.getAge(new Date(2026, 6, 26)), 18);
    assert.deepEqual(manager.getContractTypes(), ["freelance"]);
    assert.deepEqual(manager.getTargetRoles(), ["Frontend Engineer"]);

    const contact = manager.getContactInfo();
    assert.equal("document" in contact, false);
    assert.equal("birthDate" in contact, false);
    assert.equal(JSON.stringify(manager.getOverview()).includes("1044630341"), false);
  });

  it("valida el documento y la fecha de nacimiento", async () => {
    const base = JSON.parse(await readFile(DEFAULT_PROFILE_PATH, "utf8"));
    base.personal.document.number = "1.044.630.341";
    base.personal.birthDate = "2999-01-01";
    const result = validateProfile(base);
    assert.equal(result.success, false);
    if (!result.success) {
      const paths = result.issues.map((issue) => issue.path);
      assert.ok(paths.includes("personal.document.number"));
      assert.ok(paths.includes("personal.birthDate"));
    }
  });

  it("el perfil entregado es inmutable", async () => {
    const profile = await new ProfileManager().load();
    assert.throws(() => {
      (profile.personal as { fullName: string }).fullName = "Otro";
    }, TypeError);
  });

  it("exige load() antes de consultar", () => {
    assert.throws(() => new ProfileManager().getSkills(), /load\(\)/);
  });

  it("actualiza, persiste y rechaza cambios inválidos sin tocar el archivo", async () => {
    const path = await freshCopy("update.json");
    const manager = new ProfileManager({ filePath: path });

    await manager.addSkill({ name: "TypeScript", category: "language", level: "basic" });
    await assert.rejects(
      manager.addSkill({ name: "typescript", category: "language", level: null }),
      ProfileDuplicateEntryError,
    );

    const before = await readFile(path, "utf8");
    await assert.rejects(manager.updateProfile({ personal: { email: "mal" } }), ProfileValidationError);
    assert.equal(await readFile(path, "utf8"), before, "un cambio inválido no debe escribir en disco");

    const reloaded = new ProfileManager({ filePath: path });
    await reloaded.load();
    assert.equal(reloaded.hasSkill("TypeScript"), true);
  });

  it("no pierde actualizaciones simultáneas", async () => {
    const path = await freshCopy("concurrent.json");
    const manager = new ProfileManager({ filePath: path });
    await Promise.all([
      manager.addSkill({ name: "Node.js", category: "framework", level: null }),
      manager.addSkill({ name: "Docker", category: "tool", level: null }),
    ]);
    const reloaded = new ProfileManager({ filePath: path });
    await reloaded.load();
    assert.equal(reloaded.hasSkill("Node"), true);
    assert.equal(reloaded.hasSkill("Docker"), true);
  });

  it("removeSkill sin coincidencias no escribe en disco", async () => {
    const path = await freshCopy("remove.json");
    const before = await readFile(path, "utf8");
    const removed = await new ProfileManager({ filePath: path }).removeSkill("COBOL");
    assert.equal(removed, false);
    assert.equal(await readFile(path, "utf8"), before);
  });
});
