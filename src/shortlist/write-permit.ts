import type { WriteTool } from "./shortlist-mcp-client.ts";

/**
 * Permiso de UN SOLO USO para una herramienta de Shortlist con efectos
 * (send_application / answer_questions) sobre UN objetivo concreto (la URL de
 * la vacante o el id de la postulación).
 *
 * Solo `src/applications/application-sender.ts` y `src/applications/answers.ts`
 * pueden emitirlos (lo comprueba tests/security.test.ts), y solo después de
 * pasar todas las comprobaciones de seguridad. Un objeto construido a mano, ya
 * usado o para otro objetivo se rechaza antes de llegar a la red.
 */
const issued = new WeakSet<object>();

export class WritePermit {
  readonly tool: WriteTool;
  readonly target: string;
  readonly issuedAt: string;
  readonly reason: string;

  private constructor(tool: WriteTool, target: string, reason: string) {
    this.tool = tool;
    this.target = target;
    this.reason = reason;
    this.issuedAt = new Date().toISOString();
    Object.freeze(this);
  }

  /** @internal Solo para application-sender.ts y answers.ts. */
  static issue(tool: WriteTool, target: string, reason: string): WritePermit {
    const permit = new WritePermit(tool, target, reason);
    issued.add(permit);
    return permit;
  }
}

export class PermitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermitError";
  }
}

/** Valida y consume el permiso. Lanza si no es válido para esta herramienta y objetivo. */
export function consumePermit(permit: unknown, tool: WriteTool, target: string): void {
  if (!(permit instanceof WritePermit) || !issued.has(permit)) {
    throw new PermitError(`Llamada a ${tool} sin un permiso emitido por el agente: bloqueada.`);
  }
  if (permit.tool !== tool || permit.target !== target) {
    throw new PermitError(`El permiso es para ${permit.tool} → ${permit.target}, no para ${tool} → ${target}: bloqueada.`);
  }
  issued.delete(permit); // un solo uso
}
