import { randomBytes } from "node:crypto";
import type { OAuthClientProvider, OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { readJsonFileIfExists, writeJsonFileAtomic } from "../shared/json-file.ts";

/**
 * Proveedor OAuth 2.1 para el MCP de Shortlist, con estado en un archivo local.
 *
 * Es el mecanismo OFICIAL que publica Shortlist (protected-resource metadata →
 * servidor de autorización authkit, registro dinámico de cliente, PKCE S256,
 * refresh_token con `offline_access`). No usa claves inventadas ni reutiliza
 * tokens de otras aplicaciones (p. ej. los de Claude Code): el agente se
 * registra como su propio cliente y Nicholas inicia sesión una vez con
 * `agente login`. Después, la tarea programada renueva el token sola.
 *
 * El archivo (por defecto data/.shortlist-oauth.json) contiene tokens: está en
 * .gitignore y nunca se imprime.
 */

export class NeedsLoginError extends Error {
  constructor(message = "Shortlist necesita que inicies sesión: ejecuta `agente login` (abre el navegador una vez).") {
    super(message);
    this.name = "NeedsLoginError";
  }
}

interface OAuthState {
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  tokensSavedAt?: string;
  codeVerifier?: string;
  state?: string;
  discoveryState?: OAuthDiscoveryState;
}

export interface FileOAuthProviderOptions {
  filePath: string;
  /** Puerto local para la redirección (http://127.0.0.1:<puerto>/callback). */
  redirectPort: number;
  /**
   * Qué hacer con la URL de autorización. Si no se pasa (modo no interactivo,
   * p. ej. la tarea programada), se lanza NeedsLoginError en lugar de abrir nada.
   */
  onAuthorizationUrl?: (url: URL) => void | Promise<void>;
}

export const OAUTH_SCOPES = "openid profile email offline_access";

export class FileOAuthProvider implements OAuthClientProvider {
  readonly filePath: string;
  readonly #redirectPort: number;
  readonly #onAuthorizationUrl: FileOAuthProviderOptions["onAuthorizationUrl"];
  #cache: OAuthState | null = null;

  constructor(options: FileOAuthProviderOptions) {
    this.filePath = options.filePath;
    this.#redirectPort = options.redirectPort;
    this.#onAuthorizationUrl = options.onAuthorizationUrl;
    if (!options.onAuthorizationUrl) {
      // Modo no interactivo (tarea programada): sin este método el SDK NO hace
      // registro dinámico, así que nunca crea clientes OAuth sin que Nicholas inicie sesión.
      Object.defineProperty(this, "saveClientInformation", { value: undefined });
    }
  }

  async #load(): Promise<OAuthState> {
    if (this.#cache) return this.#cache;
    const raw = await readJsonFileIfExists(this.filePath).catch(() => null);
    this.#cache = raw && typeof raw === "object" ? (raw as OAuthState) : {};
    return this.#cache;
  }

  async #update(patch: Partial<OAuthState>): Promise<void> {
    const state = { ...(await this.#load()), ...patch };
    for (const key of Object.keys(state) as (keyof OAuthState)[]) if (state[key] === undefined) delete state[key];
    this.#cache = state;
    await writeJsonFileAtomic(this.filePath, state);
  }

  get redirectUrl(): string {
    return `http://127.0.0.1:${this.#redirectPort}/callback`;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "Nicholas Job Agent",
      redirect_uris: [this.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: OAUTH_SCOPES,
    };
  }

  async state(): Promise<string> {
    const value = randomBytes(16).toString("hex");
    await this.#update({ state: value });
    return value;
  }

  async expectedState(): Promise<string | undefined> {
    return (await this.#load()).state;
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    const info = (await this.#load()).clientInformation;
    if (!info && !this.#onAuthorizationUrl) throw new NeedsLoginError();
    return info;
  }

  async saveClientInformation(clientInformation: OAuthClientInformationMixed): Promise<void> {
    await this.#update({ clientInformation });
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    return (await this.#load()).tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    await this.#update({ tokens, tokensSavedAt: new Date().toISOString() });
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    if (!this.#onAuthorizationUrl) throw new NeedsLoginError();
    await this.#onAuthorizationUrl(authorizationUrl);
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    await this.#update({ codeVerifier });
  }

  async codeVerifier(): Promise<string> {
    const verifier = (await this.#load()).codeVerifier;
    if (!verifier) throw new NeedsLoginError("No hay un inicio de sesión en curso (falta el code_verifier). Repite `agente login`.");
    return verifier;
  }

  async saveDiscoveryState(discoveryState: OAuthDiscoveryState): Promise<void> {
    await this.#update({ discoveryState });
  }

  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    return (await this.#load()).discoveryState;
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    if (scope === "all") {
      this.#cache = {};
      await writeJsonFileAtomic(this.filePath, {});
      return;
    }
    const map = { client: "clientInformation", tokens: "tokens", verifier: "codeVerifier", discovery: "discoveryState" } as const;
    await this.#update({ [map[scope]]: undefined });
  }

  /** ¿Hay sesión guardada? (No garantiza que siga siendo válida.) */
  async hasSession(): Promise<boolean> {
    const state = await this.#load();
    return Boolean(state.tokens?.access_token || state.tokens?.refresh_token);
  }

  /** Información no sensible para mostrar (nunca imprime tokens). */
  async describe(): Promise<{ registered: boolean; hasAccessToken: boolean; hasRefreshToken: boolean; tokensSavedAt: string | null }> {
    const state = await this.#load();
    return {
      registered: Boolean(state.clientInformation),
      hasAccessToken: Boolean(state.tokens?.access_token),
      hasRefreshToken: Boolean(state.tokens?.refresh_token),
      tokensSavedAt: state.tokensSavedAt ?? null,
    };
  }
}
