import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { FileOAuthProvider } from "./oauth-provider.ts";

/**
 * Inicio de sesión OAuth (una sola vez) con la cuenta de Shortlist de Nicholas:
 *
 *   1. Abre un servidor local SOLO en 127.0.0.1:<puerto>/callback.
 *   2. Registra el agente como cliente OAuth (registro dinámico) y abre el
 *      navegador en la página de inicio de sesión de Shortlist.
 *   3. Nicholas inicia sesión y aprueba; Shortlist redirige con un código.
 *   4. Se valida `state`, se canjea el código (PKCE) y se guardan los tokens.
 */

export interface LoginOptions {
  serverUrl: string;
  filePath: string;
  port: number;
  /** Por defecto abre el navegador predeterminado de Windows. */
  openBrowser?: (url: URL) => void | Promise<void>;
  timeoutMs?: number;
  fetchFn?: FetchLike;
  log?: (message: string) => void;
}

export function openInDefaultBrowser(url: URL): void {
  // rundll32 no interpreta "&" como cmd, así que la URL llega íntegra.
  execFile("rundll32", ["url.dll,FileProtocolHandler", url.toString()], { windowsHide: true }, () => undefined);
}

export async function loginWithOAuth(options: LoginOptions): Promise<FileOAuthProvider> {
  const log = options.log ?? (() => undefined);
  const timeoutMs = options.timeoutMs ?? 5 * 60_000;
  const open = options.openBrowser ?? openInDefaultBrowser;

  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: Error) => void;
  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  codePromise.catch(() => undefined); // se maneja al esperarla; evita avisos de rechazo no manejado

  const provider = new FileOAuthProvider({
    filePath: options.filePath,
    redirectPort: options.port,
    onAuthorizationUrl: async (url) => {
      log(`Abriendo el inicio de sesión de Shortlist en el navegador.\nSi no se abre, copia esta dirección:\n${url.toString()}`);
      await open(url);
    },
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${options.port}`);
    if (url.pathname !== "/callback") {
      res.writeHead(404).end();
      return;
    }
    const error = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const expected = await provider.expectedState();
    const page = (title: string, body: string) =>
      `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:sans-serif;max-width:40em;margin:4em auto"><h1>${title}</h1><p>${body}</p></body>`;
    if (error) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" }).end(page("Inicio de sesión cancelado", "Puedes cerrar esta ventana."));
      rejectCode(new Error(`Shortlist devolvió un error: ${error} ${url.searchParams.get("error_description") ?? ""}`.trim()));
      return;
    }
    if (!code || !state || state !== expected) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" }).end(page("Respuesta no válida", "El parámetro state no coincide."));
      rejectCode(new Error("La respuesta de OAuth no trae un código válido o el state no coincide (posible petición ajena)."));
      return;
    }
    res
      .writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      .end(page("Shortlist conectado", "Nicholas Job Agent ya puede consultar tu cuenta. Puedes cerrar esta ventana."));
    resolveCode(code);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", () => resolve());
  });

  const timer = setTimeout(() => rejectCode(new Error("Tiempo de espera agotado: no se completó el inicio de sesión.")), timeoutMs);
  try {
    const authOptions = { serverUrl: options.serverUrl, ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}) };
    const first = await auth(provider, authOptions);
    if (first === "AUTHORIZED") {
      log("Ya había una sesión válida.");
      return provider;
    }
    const code = await codePromise;
    const second = await auth(provider, { ...authOptions, authorizationCode: code });
    if (second !== "AUTHORIZED") throw new Error("Shortlist no completó la autorización.");
    await provider.invalidateCredentials("verifier");
    log("Sesión de Shortlist guardada.");
    return provider;
  } finally {
    clearTimeout(timer);
    server.close();
  }
}
