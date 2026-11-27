import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Registro de resultados y errores de las postulaciones (logs/postulaciones.jsonl):
 * una línea JSON por evento, solo se añade y nunca se reescribe.
 *
 * Por privacidad registra las ETIQUETAS de las preguntas y cuántas se
 * respondieron, pero NO el texto de las respuestas de Nicholas (salario,
 * disponibilidad...). Esas quedan solo en data/confirmed-answers.json.
 */

export type ApplicationEventType =
  | "send_blocked" // una comprobación impidió enviar (no se llamó a Shortlist)
  | "send_dry_run" // todo listo en modo prueba (no se envió)
  | "send_cancelled" // la persona no confirmó
  | "send_started" // justo antes de llamar a send_application
  | "sent" // Shortlist devolvió application_id
  | "stretch" // Shortlist pidió una segunda confirmación; no envió ni cobró
  | "send_unknown" // respuesta incierta; puede haberse enviado
  | "send_error" // Shortlist devolvió un error
  | "needs_input" // la postulación espera respuestas
  | "answers_blocked"
  | "answers_dry_run"
  | "answers_sent" // answer_questions aceptado; Shortlist reanuda la postulación
  | "answers_error"
  | "status_changed" // cambio detectado al sincronizar
  | "sync_error";

export interface ApplicationEvent {
  at: string;
  type: ApplicationEventType;
  ref: string | null;
  title?: string | null;
  company?: string | null;
  applicationId?: string | null;
  status?: string | null;
  /** Etiquetas de preguntas (nunca las respuestas). */
  questions?: string[];
  detail?: string | null;
}

export type ApplicationEventSink = (event: Omit<ApplicationEvent, "at"> & { at?: string }) => Promise<void>;

export function fileEventSink(filePath: string, now: () => Date = () => new Date()): ApplicationEventSink {
  let queue = Promise.resolve();
  return (event) => {
    const line = `${JSON.stringify({ at: event.at ?? now().toISOString(), ...event })}\n`;
    queue = queue.then(async () => {
      await mkdir(dirname(filePath), { recursive: true });
      await appendFile(filePath, line, "utf8");
    });
    return queue;
  };
}

/** Sumidero que no hace nada (pruebas o cuando no se quiere registrar). */
export const noopEventSink: ApplicationEventSink = async () => undefined;

export async function readEvents(filePath: string): Promise<ApplicationEvent[]> {
  const raw = await readFile(filePath, "utf8").catch(() => "");
  const events: ApplicationEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as ApplicationEvent);
    } catch {
      // Una línea dañada no impide leer el resto.
    }
  }
  return events;
}
