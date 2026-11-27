/**
 * Flujo OAuth 2.1 completo contra un servidor de autorización + MCP FALSOS en
 * 127.0.0.1 (mismo protocolo que publica Shortlist: protected-resource
 * metadata, registro dinámico, PKCE S256, refresh_token). Sin red externa.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { FileOAuthProvider, NeedsLoginError } from "../src/shortlist/oauth-provider.ts";
import { loginWithOAuth } from "../src/shortlist/login.ts";
import { ShortlistMcpClient, ShortlistMcpError } from "../src/shortlist/shortlist-mcp-client.ts";

const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let s = "";
    req.on("data", (d: Buffer) => (s += d.toString()));
    req.on("end", () => resolve(s));
  });

interface AuthState {
  validAccess: Set<string>;
  validRefresh: Set<string>;
  codes: Map<string, { challenge: string; redirect: string }>;
  issued: number;
  registrations: number;
  tokenRequests: string[];
}

async function startFakeShortlist() {
  const st: AuthState = { validAccess: new Set(), validRefresh: new Set(), codes: new Map(), issued: 0, registrations: 0, tokenRequests: [] };
  let base = "";
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", base);
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(body));
    };
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return json(200, { resource: `${base}/mcp`, authorization_servers: [base], bearer_methods_supported: ["header"] });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server" || url.pathname === "/.well-known/openid-configuration") {
      return json(200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: ["openid", "profile", "email", "offline_access"],
      });
    }
    if (url.pathname === "/register" && req.method === "POST") {
      st.registrations++;
      const meta = JSON.parse(await readBody(req)) as Record<string, unknown>;
      return json(201, { ...meta, client_id: `client_${st.registrations}`, client_id_issued_at: Math.floor(Date.now() / 1000) });
    }
    if (url.pathname === "/authorize") {
      // El "usuario" aprueba al instante.
      const code = `code_${st.codes.size + 1}`;
      const redirect = url.searchParams.get("redirect_uri") ?? "";
      st.codes.set(code, { challenge: url.searchParams.get("code_challenge") ?? "", redirect });
      const back = new URL(redirect);
      back.searchParams.set("code", code);
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      res.writeHead(302, { Location: back.toString() }).end();
      return;
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const form = new URLSearchParams(await readBody(req));
      st.tokenRequests.push(form.get("grant_type") ?? "");
      const issue = () => {
        st.issued++;
        const access = `at_${st.issued}`;
        const refresh = `rt_${st.issued}`;
        st.validAccess.add(access);
        st.validRefresh.add(refresh);
        return json(200, { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 3600 });
      };
      if (form.get("grant_type") === "authorization_code") {
        const entry = st.codes.get(form.get("code") ?? "");
        const verifier = form.get("code_verifier") ?? "";
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        if (!entry || entry.challenge !== challenge || entry.redirect !== form.get("redirect_uri")) return json(400, { error: "invalid_grant" });
        st.codes.delete(form.get("code") ?? "");
        return issue();
      }
      if (form.get("grant_type") === "refresh_token") {
        const rt = form.get("refresh_token") ?? "";
        if (!st.validRefresh.has(rt)) return json(400, { error: "invalid_grant" });
        st.validRefresh.delete(rt);
        return issue();
      }
      return json(400, { error: "unsupported_grant_type" });
    }
    if (url.pathname === "/mcp") {
      const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
      if (!st.validAccess.has(token)) {
        return json(401, { error: "sign in" }, { "WWW-Authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` });
      }
      const mcp = new McpServer({ name: "fake", version: "0" });
      mcp.registerTool("get_account", { description: "a" }, async () => ({
        content: [{ type: "text", text: JSON.stringify({ plan: "free", applications_left: 10, onboarding_done: true }) }],
      }));
      const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
      res.on("close", () => void transport.close());
      await mcp.connect(transport);
      const body = req.method === "POST" ? (JSON.parse(await readBody(req)) as unknown) : undefined;
      await transport.handleRequest(req, res, body);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { st, base, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** Puerto libre (Windows reserva rangos aleatorios para Hyper-V). */
async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

let workDir: string;
let port: number;
let fake: Awaited<ReturnType<typeof startFakeShortlist>>;
before(async () => {
  workDir = await mkdtemp(join(tmpdir(), "nja-oauth-"));
  fake = await startFakeShortlist();
  port = await freePort();
});
after(async () => {
  await fake.close();
  await rm(workDir, { recursive: true, force: true });
});

describe("OAuth con Shortlist (servidor falso local)", () => {
  const filePath = () => join(workDir, "oauth.json");

  it("en modo no interactivo nunca abre el navegador: pide `agente login`", async () => {
    const provider = new FileOAuthProvider({ filePath: join(workDir, "vacio.json"), redirectPort: port });
    await assert.rejects(provider.redirectToAuthorization(new URL("https://x")), NeedsLoginError);
    await assert.rejects(ShortlistMcpClient.connect({ url: `${fake.base}/mcp`, authProvider: provider }), (e: unknown) => e instanceof ShortlistMcpError && e.kind === "needs_login");
    assert.equal(fake.st.registrations, 0, "sin login no se registra ningún cliente OAuth");
  });

  it("login: registro dinámico, PKCE, state y tokens guardados", async () => {
    let opened = "";
    await loginWithOAuth({
      serverUrl: `${fake.base}/mcp`,
      filePath: filePath(),
      port,
      timeoutMs: 10_000,
      openBrowser: async (url) => {
        opened = url.toString();
        // Simula el navegador: sigue la redirección hasta el callback local.
        await fetch(url, { redirect: "follow" });
      },
    });
    const authUrl = new URL(opened);
    assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authUrl.searchParams.get("redirect_uri"), `http://127.0.0.1:${port}/callback`);
    assert.ok(authUrl.searchParams.get("state"));
    assert.match(authUrl.searchParams.get("scope") ?? "", /offline_access/);
    assert.equal(fake.st.registrations, 1);
    const saved = JSON.parse(await readFile(filePath(), "utf8")) as { tokens?: { access_token?: string; refresh_token?: string }; codeVerifier?: string };
    assert.equal(saved.tokens?.access_token, "at_1");
    assert.equal(saved.codeVerifier, undefined, "el code_verifier se borra al terminar");
  });

  it("la tarea programada usa el token guardado sin interacción", async () => {
    const provider = new FileOAuthProvider({ filePath: filePath(), redirectPort: port });
    const client = await ShortlistMcpClient.connect({ url: `${fake.base}/mcp`, authProvider: provider });
    assert.equal((await client.getAccount()).applications_left, 10);
    await client.close();
    const info = await provider.describe();
    assert.deepEqual({ ...info, tokensSavedAt: null }, { registered: true, hasAccessToken: true, hasRefreshToken: true, tokensSavedAt: null });
    assert.ok(!JSON.stringify(info).includes("at_"), "describe() no expone tokens");
  });

  it("si el token caduca, lo renueva solo con el refresh_token", async () => {
    fake.st.validAccess.clear();
    const provider = new FileOAuthProvider({ filePath: filePath(), redirectPort: port });
    const client = await ShortlistMcpClient.connect({ url: `${fake.base}/mcp`, authProvider: provider });
    assert.equal((await client.getAccount()).onboarding_done, true);
    await client.close();
    assert.ok(fake.st.tokenRequests.includes("refresh_token"));
    assert.equal((await provider.tokens())?.access_token, "at_2");
    assert.equal(fake.st.registrations, 1, "no se vuelve a registrar");
  });

  it("si Shortlist revoca la sesión, falla con needs_login (sin abrir nada)", async () => {
    fake.st.validAccess.clear();
    fake.st.validRefresh.clear();
    const provider = new FileOAuthProvider({ filePath: filePath(), redirectPort: port });
    await assert.rejects(ShortlistMcpClient.connect({ url: `${fake.base}/mcp`, authProvider: provider }), (e: unknown) => e instanceof ShortlistMcpError && e.kind === "needs_login");
  });

  it("rechaza un callback con state incorrecto", async () => {
    const p2 = await freePort();
    await assert.rejects(
      loginWithOAuth({
        serverUrl: `${fake.base}/mcp`,
        filePath: join(workDir, "oauth2.json"),
        port: p2,
        timeoutMs: 10_000,
        openBrowser: async () => {
          await fetch(`http://127.0.0.1:${p2}/callback?code=robado&state=otro`);
        },
      }),
      /state no coincide/,
    );
  });
});
