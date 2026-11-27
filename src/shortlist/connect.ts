import { join } from "node:path";
import type { AgentEnv } from "../config/env.ts";
import { FileOAuthProvider } from "./oauth-provider.ts";
import { ShortlistMcpClient } from "./shortlist-mcp-client.ts";

export type ShortlistAuthMode = "oauth" | "api_key" | "none";

export interface ShortlistConnection {
  mode: ShortlistAuthMode;
  /** `null` si no hay credenciales de ningún tipo. */
  connect: (() => Promise<ShortlistMcpClient>) | null;
  provider: FileOAuthProvider;
}

export function oauthFilePath(dataDir: string): string {
  return join(dataDir, ".shortlist-oauth.json");
}

/**
 * Elige cómo autenticarse con Shortlist: OAuth si hay sesión guardada
 * (`agente login`), si no la clave Bearer si existe, si no nada.
 * El proveedor es NO interactivo: si el token caduca y no se puede renovar,
 * lanza un error que pide `agente login` (nunca abre el navegador solo).
 */
export async function resolveShortlistConnection(env: AgentEnv, dataDir: string): Promise<ShortlistConnection> {
  const provider = new FileOAuthProvider({ filePath: oauthFilePath(dataDir), redirectPort: env.SHORTLIST_OAUTH_PORT });
  if (await provider.hasSession()) {
    return { mode: "oauth", provider, connect: () => ShortlistMcpClient.connect({ url: env.SHORTLIST_MCP_URL, authProvider: provider }) };
  }
  const apiKey = env.SHORTLIST_API_KEY;
  if (apiKey) {
    return { mode: "api_key", provider, connect: () => ShortlistMcpClient.connect({ url: env.SHORTLIST_MCP_URL, apiKey }) };
  }
  return { mode: "none", provider, connect: null };
}
