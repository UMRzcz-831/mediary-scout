import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Hoisted in-memory state for mocked repo, sessions, and remote-access
const state = vi.hoisted(() => ({
  settings: new Map<string, string>(),
  accountSettings: new Map<string, string>(),
  accounts: [
    {
      id: "acct_default",
      username: "owner",
      passwordHash: "scrypt:hash",
      groupId: null,
      isOwner: true,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "acct_member",
      username: "member",
      passwordHash: "scrypt:memberhash",
      groupId: null,
      isOwner: false,
      createdAt: "2026-01-02T00:00:00.000Z",
    },
  ],
  hasLoginPassword: true as boolean | "unknown",
  multiUser: false,
  demoMode: false,
  agentApiToken: null as string | null,
  connectHostname: null as string | null,
  sessionAccountByCookie: new Map<string, string>(),
  httpsRequestImpl: null as
    | ((
        url: URL,
        options: unknown,
        cb: (res: EventEmitter & { statusCode: number; headers: Record<string, string>; destroy: () => void }) => void,
      ) => EventEmitter & { end: () => void; destroy: () => void })
    | null,
}));

vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return {
    ...actual,
    connection: vi.fn(async () => {}),
  };
});

vi.mock("node:https", () => ({
  request: vi.fn((url: URL, options: unknown, cb: (res: unknown) => void) => {
    if (state.httpsRequestImpl) {
      return state.httpsRequestImpl(url, options, cb as never);
    }
    const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
    req.destroy = () => {};
    req.end = () => {
      queueMicrotask(() => req.emit("error", new Error("unexpected network call in test")));
    };
    return req;
  }),
}));

vi.mock("../remote-access", () => ({
  resolveInstanceConnectHostname: vi.fn(async () => state.connectHostname),
}));

vi.mock("../demo-mode", () => ({
  isDemoMode: vi.fn(() => state.demoMode),
}));

vi.mock("../agent-api/auth", () => ({
  getAgentApiToken: vi.fn(async () => state.agentApiToken),
  verifyAgentApiToken: vi.fn(async (header: string | null) => {
    if (!state.agentApiToken || !header) return false;
    const m = header.match(/^Bearer\s+(.+)$/i);
    return m?.[1] === state.agentApiToken;
  }),
}));

vi.mock("../agent-api/owner", () => ({
  getOwnerAccountId: vi.fn(async () => {
    const owner = state.accounts.find((a) => a.isOwner);
    if (!owner) throw new Error("No owner");
    return owner.id;
  }),
}));

const mockRepo = {
  getSetting: vi.fn(async (key: string) => state.settings.get(key) ?? null),
  setSetting: vi.fn(async (key: string, value: string) => {
    state.settings.set(key, value);
  }),
  deleteSetting: vi.fn(async (key: string) => {
    state.settings.delete(key);
  }),
  getAccountSetting: vi.fn(async (accountId: string, key: string) => {
    return state.accountSettings.get(`${accountId}::${key}`) ?? null;
  }),
  setAccountSetting: vi.fn(async (accountId: string, key: string, value: string) => {
    state.accountSettings.set(`${accountId}::${key}`, value);
  }),
  compareAndSetAccountSetting: vi.fn(
    async (
      accountId: string,
      key: string,
      expectedValue: string | null,
      nextValue: string,
    ) => {
      const k = `${accountId}::${key}`;
      const current = state.accountSettings.get(k) ?? null;
      if (current !== expectedValue || current === nextValue) {
        return false;
      }
      state.accountSettings.set(k, nextValue);
      return true;
    },
  ),
  listAccounts: vi.fn(async () => state.accounts),
  getAccountById: vi.fn(async (id: string) => state.accounts.find((a) => a.id === id) ?? null),
  listTrackedSeasonStates: vi.fn(async () => [
    {
      accountId: "acct_default",
      connectedStorageId: "cs_1",
      title: {
        id: "tmdb_tv_123",
        tmdbId: 123,
        type: "tv" as const,
        title: "Test Show",
        originalTitle: "Test Show",
        year: 2026,
        aliases: [],
        posterPath: null,
        backdropPath: null,
        overview: "Overview",
      },
      season: {
        id: "s1",
        seasonNumber: 1,
        totalEpisodes: 2,
        latestAiredEpisode: 2,
        status: "active" as const,
      },
      episodes: [
        { episodeCode: "S01E01", airStatus: "aired" as const, obtained: true },
        { episodeCode: "S01E02", airStatus: "aired" as const, obtained: false },
      ],
    },
  ]),
  listActiveWorkflowRuns: vi.fn(async () => []),
  listNotifications: vi.fn(async () => []),
};

vi.mock("../workflow-runtime", () => ({
  SESSION_COOKIE_NAME: "mt_session",
  getWorkflowRepository: vi.fn(() => mockRepo),
  hasLoginPassword: vi.fn(async () => state.hasLoginPassword),
  isMultiUserEnabled: vi.fn(() => state.multiUser),
  isCookieSecure: vi.fn(() => false),
  resolveSessionAccountId: vi.fn(async (cookie: string) => {
    return state.sessionAccountByCookie.get(cookie) ?? null;
  }),
  loginAccount: vi.fn(async (username: string, password: string) => {
    if (state.multiUser) {
      if (username === "owner" && password === "owner-pass") {
        return { ok: true as const, accountId: "acct_default", signedCookie: "sess_owner" };
      }
      if (username === "member" && password === "member-pass") {
        return { ok: true as const, accountId: "acct_member", signedCookie: "sess_member" };
      }
      return { ok: false as const, error: "用户名或密码不正确。" };
    }
    if (password === "owner-pass") {
      return { ok: true as const, accountId: "acct_default", signedCookie: "sess_owner" };
    }
    return { ok: false as const, error: "密码不正确。" };
  }),
  logoutSession: vi.fn(async () => {}),
}));

vi.mock("../agent-api/config-io", () => ({
  readAgentConfig: vi.fn(async () => ({
    llm: { baseURL: "https://api.example.com", modelId: "gpt-test", apiKey: "***1234" },
    qualityPreference: "high",
    dailySweepTime: "03:00",
    dailySweepTimes: ["03:00"],
    patrolConcurrency: 2,
    pansouBaseUrl: null,
    prowlarr: null,
    haisou: { apiKey: null },
    jev: { baseUrl: null, apiKey: null, prefilterEnabled: false },
    tmdbApiKey: "***5678",
    assrtToken: null,
    push: {},
    storages: [],
  })),
}));

vi.mock("../title-hub", () => ({
  getDetailView: vi.fn(async (tmdbId: number) =>
    tmdbId === 123
      ? {
          kind: "tv",
          tmdbId: 123,
          title: "Test Show",
          originalTitle: "Test Show",
          year: 2026,
          overview: "Overview",
          posterPath: null,
          backdropPath: null,
          aggregate: "partial",
          airing: true,
          seasons: [],
          untrackedSeasonNumbers: [],
          acquiring: false,
        }
      : null,
  ),
}));

import { authenticateMcpRequest } from "./auth";
import {
  _resetMcpOAuthStateForTest,
  listMcpOAuthSessions,
  resolveCimdClient,
  revokeMcpOAuthSession,
} from "./oauth";
import { bumpMcpOAuthTokenVersion } from "./oauth-version";
import { resolveCanonicalMcpOrigin, validateMcpOriginHeader } from "./origin";
import { handleMcpHttpPost, type McpServerHandlers } from "./protocol";
import { getMcpPrompt, listMcpPrompts, listMcpResources, listMcpResourceTemplates, readMcpResource } from "./resources";
import { GET as getProtectedResourceRoot } from "../../app/.well-known/oauth-protected-resource/route";
import { GET as getProtectedResourceMcp } from "../../app/.well-known/oauth-protected-resource/api/mcp/route";
import { GET as getAuthServerMetadata } from "../../app/.well-known/oauth-authorization-server/route";
import { POST as postRegister } from "../../app/api/mcp/oauth/register/route";
import { GET as getAuthorize, POST as postAuthorize } from "../../app/api/mcp/oauth/authorize/route";
import { POST as postToken } from "../../app/api/mcp/oauth/token/route";

function pkcePair(verifier: string) {
  const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
  return { verifier, challenge };
}

function extractCookieValue(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const first = setCookieHeader.split(";")[0] ?? "";
  const eq = first.indexOf("=");
  if (eq <= 0) return null;
  if (first.slice(0, eq).trim() !== name) return null;
  return decodeURIComponent(first.slice(eq + 1).trim());
}

function extractHiddenInput(html: string, name: string): string {
  const re = new RegExp(`<input[^>]*name="${name}"[^>]*value="([^"]*)"`, "i");
  const match = re.exec(html);
  return match?.[1] ?? "";
}

describe("MCP origin resolution & validation", () => {
  beforeEach(() => {
    delete process.env.MEDIA_TRACK_PUBLIC_BASE_URL;
    delete process.env.MEDIA_TRACK_TRUST_PROXY;
    delete process.env.MEDIA_TRACK_MCP_ALLOWED_ORIGINS;
    state.connectHostname = null;
  });

  it("prefers MEDIA_TRACK_PUBLIC_BASE_URL over all headers", async () => {
    process.env.MEDIA_TRACK_PUBLIC_BASE_URL = "https://scout.example.com/some/path";
    const req = new Request("http://127.0.0.1:3000/api/mcp", {
      headers: { host: "localhost:3000", "x-forwarded-host": "evil.tld" },
    });
    expect(await resolveCanonicalMcpOrigin(req)).toBe("https://scout.example.com");
  });

  it("uses connect hostname when cf-ray is present and Host matches", async () => {
    state.connectHostname = "alice.mediaryconnect.app";
    const req = new Request("http://127.0.0.1:3000/api/mcp", {
      headers: {
        "cf-ray": "123456-NRT",
        host: "alice.mediaryconnect.app",
      },
    });
    expect(await resolveCanonicalMcpOrigin(req)).toBe("https://alice.mediaryconnect.app");
  });

  it("ignores x-forwarded-host/proto when untrusted (anti-spoofing)", async () => {
    const req = new Request("http://192.168.1.10:3000/api/mcp", {
      headers: {
        host: "192.168.1.10:3000",
        "x-forwarded-host": "evil.tld",
        "x-forwarded-proto": "https",
      },
    });
    expect(await resolveCanonicalMcpOrigin(req)).toBe("http://192.168.1.10:3000");
  });

  it("trusts x-forwarded-* when MEDIA_TRACK_TRUST_PROXY=1 or cf-ray is present", async () => {
    process.env.MEDIA_TRACK_TRUST_PROXY = "1";
    const req = new Request("http://127.0.0.1:3000/api/mcp", {
      headers: {
        host: "127.0.0.1:3000",
        "x-forwarded-host": "proxy.example.com",
        "x-forwarded-proto": "https",
      },
    });
    expect(await resolveCanonicalMcpOrigin(req)).toBe("https://proxy.example.com");
  });

  it("validates Origin header strictly without wildcard", () => {
    expect(validateMcpOriginHeader(new Request("http://127.0.0.1:3000/api/mcp"), "https://a.example")).toBe(true);
    expect(
      validateMcpOriginHeader(
        new Request("http://127.0.0.1:3000/api/mcp", { headers: { origin: "null" } }),
        "https://a.example",
      ),
    ).toBe(false);
    expect(
      validateMcpOriginHeader(
        new Request("http://127.0.0.1:3000/api/mcp", { headers: { origin: "https://a.example" } }),
        "https://a.example",
      ),
    ).toBe(true);
    expect(
      validateMcpOriginHeader(
        new Request("http://127.0.0.1:3000/api/mcp", { headers: { origin: "http://127.0.0.1:5173" } }),
        "http://localhost:3000",
      ),
    ).toBe(true);
    expect(
      validateMcpOriginHeader(
        new Request("http://127.0.0.1:3000/api/mcp", { headers: { origin: "http://127.0.0.1:5173" } }),
        "https://a.example",
      ),
    ).toBe(false);

    process.env.MEDIA_TRACK_MCP_ALLOWED_ORIGINS = "https://claude.ai, https://chatgpt.com";
    expect(
      validateMcpOriginHeader(
        new Request("http://127.0.0.1:3000/api/mcp", { headers: { origin: "https://claude.ai" } }),
        "https://a.example",
      ),
    ).toBe(true);
    expect(
      validateMcpOriginHeader(
        new Request("http://127.0.0.1:3000/api/mcp", { headers: { origin: "https://evil.tld" } }),
        "https://a.example",
      ),
    ).toBe(false);
  });
});

describe("MCP Adaptive Dual-Auth & OAuth 2.1 security", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.settings.clear();
    state.accountSettings.clear();
    state.sessionAccountByCookie.clear();
    state.hasLoginPassword = true;
    state.multiUser = false;
    state.demoMode = false;
    state.agentApiToken = null;
    state.connectHostname = null;
    state.httpsRequestImpl = null;
    _resetMcpOAuthStateForTest();
    delete process.env.MEDIA_TRACK_PUBLIC_BASE_URL;
  });

  it("returns stealth 404 when neither static token nor login password is set", async () => {
    state.hasLoginPassword = false;
    state.agentApiToken = null;
    const authRes = await authenticateMcpRequest(
      new Request("https://scout.example.com/api/mcp"),
      "https://scout.example.com",
    );
    expect(authRes).toMatchObject({ ok: false, status: 404 });

    // Also stealth 404 on well-known & OAuth routes
    expect((await getProtectedResourceRoot(new NextRequest("https://scout.example.com/.well-known/oauth-protected-resource"))).status).toBe(404);
    expect((await getProtectedResourceMcp(new NextRequest("https://scout.example.com/.well-known/oauth-protected-resource/api/mcp"))).status).toBe(404);
    expect((await getAuthServerMetadata(new NextRequest("https://scout.example.com/.well-known/oauth-authorization-server"))).status).toBe(404);
    expect((await getAuthorize(new NextRequest("https://scout.example.com/api/mcp/oauth/authorize"))).status).toBe(404);

    // Also fail-closed when hasLoginPassword() is "unknown"
    state.hasLoginPassword = "unknown";
    const authUnknown = await authenticateMcpRequest(
      new Request("https://scout.example.com/api/mcp"),
      "https://scout.example.com",
    );
    expect(authUnknown).toMatchObject({ ok: false, status: 404 });
    expect((await getAuthorize(new NextRequest("https://scout.example.com/api/mcp/oauth/authorize"))).status).toBe(404);
  });

  it("authenticates Static Bearer and suppresses OAuth metadata when password is unset", async () => {
    state.hasLoginPassword = false;
    state.agentApiToken = "static-secret-token";

    const okRes = await authenticateMcpRequest(
      new Request("https://scout.example.com/api/mcp", {
        headers: { authorization: "Bearer static-secret-token" },
      }),
      "https://scout.example.com",
    );
    expect(okRes).toEqual({
      ok: true,
      mode: "static_bearer",
      accountId: "acct_default",
    });

    const badRes = await authenticateMcpRequest(
      new Request("https://scout.example.com/api/mcp"),
      "https://scout.example.com",
    );
    expect(badRes).toMatchObject({
      ok: false,
      status: 401,
      headers: {
        "WWW-Authenticate": "Bearer",
        "Cache-Control": "no-store",
      },
    });
  });

  it("serves RFC 9728 & RFC 8414 metadata when owner password is set", async () => {
    process.env.MEDIA_TRACK_PUBLIC_BASE_URL = "https://scout.example.com";
    const r1 = await getProtectedResourceMcp(
      new NextRequest("https://scout.example.com/.well-known/oauth-protected-resource/api/mcp"),
    );
    expect(r1.status).toBe(200);
    expect(r1.headers.get("cache-control")).toBe("no-store");
    expect(await r1.json()).toEqual({
      resource: "https://scout.example.com/api/mcp",
      authorization_servers: ["https://scout.example.com"],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp"],
    });

    const r2 = await getAuthServerMetadata(
      new NextRequest("https://scout.example.com/.well-known/oauth-authorization-server"),
    );
    expect(r2.status).toBe(200);
    const meta = (await r2.json()) as Record<string, unknown>;
    expect(meta.issuer).toBe("https://scout.example.com");
    expect(meta.code_challenge_methods_supported).toEqual(["S256"]);
    expect(meta.client_id_metadata_document_supported).toBe(true);
  });

  it("DCR rejects bad redirect URIs, stores only in memory until owner approves, and rate-limits per IP", async () => {
    process.env.MEDIA_TRACK_PUBLIC_BASE_URL = "https://scout.example.com";

    for (const badUri of [
      "http://evil.tld/cb",
      "javascript:alert(1)",
      "https://claude.ai/cb#frag",
      "https://*.claude.ai/cb",
    ]) {
      const bad = await postRegister(
        new NextRequest("https://scout.example.com/api/mcp/oauth/register", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "1.2.3.4" },
          body: JSON.stringify({
            client_name: "Bad",
            redirect_uris: [badUri],
          }),
        }),
      );
      expect(bad.status).toBe(400);
    }

    const ok = await postRegister(
      new NextRequest("https://scout.example.com/api/mcp/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "1.2.3.4" },
        body: JSON.stringify({
          client_name: "Claude",
          redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
          token_endpoint_auth_method: "none",
        }),
      }),
    );
    expect(ok.status).toBe(201);
    // NEVER written to DB before owner approves /authorize!
    expect(state.settings.has("mcp_oauth_clients")).toBe(false);

    // Rate-limit: remaining 15 requests succeed, 21st total fails with 429
    for (let i = 0; i < 15; i += 1) {
      const res = await postRegister(
        new NextRequest("https://scout.example.com/api/mcp/oauth/register", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "1.2.3.4" },
          body: JSON.stringify({
            client_name: `Client ${i}`,
            redirect_uris: ["http://127.0.0.1:4321/cb"],
          }),
        }),
      );
      expect(res.status).toBe(201);
    }
    const throttled = await postRegister(
      new NextRequest("https://scout.example.com/api/mcp/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "1.2.3.4" },
        body: JSON.stringify({
          client_name: "Flood",
          redirect_uris: ["http://127.0.0.1:4321/cb"],
        }),
      }),
    );
    expect(throttled.status).toBe(429);
  });

  it("complete OAuth 2.1 PKCE flow + refresh rotation + replay detection + immediate revocation", async () => {
    process.env.MEDIA_TRACK_PUBLIC_BASE_URL = "https://scout.example.com";
    state.sessionAccountByCookie.set("owner_cookie", "acct_default");

    const regRes = await postRegister(
      new NextRequest("https://scout.example.com/api/mcp/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Claude.ai",
          redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        }),
      }),
    );
    const { client_id } = (await regRes.json()) as { client_id: string };
    const { verifier, challenge } = pkcePair("a".repeat(64));

    const authUrl = new URL("https://scout.example.com/api/mcp/oauth/authorize");
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client_id);
    authUrl.searchParams.set("redirect_uri", "https://claude.ai/api/mcp/auth_callback");
    authUrl.searchParams.set("state", "xyz");
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("resource", "https://scout.example.com/api/mcp");

    const getRes = await getAuthorize(
      new NextRequest(authUrl, {
        headers: { cookie: "mt_session=owner_cookie" },
      }),
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("x-frame-options")).toBe("DENY");
    expect(getRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(getRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(getRes.headers.get("cache-control")).toBe("no-store");

    const html = await getRes.text();
    const csrfNonce = extractHiddenInput(html, "csrf_nonce");
    const csrfCookie = extractCookieValue(getRes.headers.get("set-cookie"), "ms_oauth_csrf");
    expect(csrfNonce).toBeTruthy();
    expect(csrfCookie).toBeTruthy();

    // Known host + valid mt_session -> 1-click consent allowed without password
    const form = new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      state: "xyz",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: "https://scout.example.com/api/mcp",
      scope: "mcp",
      csrf_nonce: csrfNonce,
      action: "approve",
    });

    const postRes = await postAuthorize(
      new NextRequest("https://scout.example.com/api/mcp/oauth/authorize", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: `mt_session=owner_cookie; ms_oauth_csrf=${encodeURIComponent(csrfCookie!)}`,
        },
        body: form.toString(),
      }),
    );
    expect(postRes.status).toBe(302);
    const redirectLocation = new URL(postRes.headers.get("location")!);
    const code = redirectLocation.searchParams.get("code")!;
    expect(code).toBeTruthy();
    expect(redirectLocation.searchParams.get("state")).toBe("xyz");

    // Client is NOW promoted to DB!
    expect(state.settings.has("mcp_oauth_clients")).toBe(true);

    // Wrong PKCE verifier fails
    const badTokenRes = await postToken(
      new NextRequest("https://scout.example.com/api/mcp/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: "b".repeat(64),
          client_id,
          redirect_uri: "https://claude.ai/api/mcp/auth_callback",
        }).toString(),
      }),
    );
    expect(badTokenRes.status).toBe(400);

    // Reusing consumed code also fails (single-use atomic consumption)
    const replayCodeRes = await postToken(
      new NextRequest("https://scout.example.com/api/mcp/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          client_id,
          redirect_uri: "https://claude.ai/api/mcp/auth_callback",
        }).toString(),
      }),
    );
    expect(replayCodeRes.status).toBe(400);

    // Mint a fresh code and exchange properly
    const getRes2 = await getAuthorize(
      new NextRequest(authUrl, { headers: { cookie: "mt_session=owner_cookie" } }),
    );
    const html2 = await getRes2.text();
    const postRes2 = await postAuthorize(
      new NextRequest("https://scout.example.com/api/mcp/oauth/authorize", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: `mt_session=owner_cookie; ms_oauth_csrf=${encodeURIComponent(
            extractCookieValue(getRes2.headers.get("set-cookie"), "ms_oauth_csrf")!,
          )}`,
        },
        body: new URLSearchParams({
          response_type: "code",
          client_id,
          redirect_uri: "https://claude.ai/api/mcp/auth_callback",
          state: "xyz",
          code_challenge: challenge,
          code_challenge_method: "S256",
          resource: "https://scout.example.com/api/mcp",
          scope: "mcp",
          csrf_nonce: extractHiddenInput(html2, "csrf_nonce"),
          action: "approve",
        }).toString(),
      }),
    );
    const code2 = new URL(postRes2.headers.get("location")!).searchParams.get("code")!;
    const tokenRes = await postToken(
      new NextRequest("https://scout.example.com/api/mcp/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code2,
          code_verifier: verifier,
          client_id,
          redirect_uri: "https://claude.ai/api/mcp/auth_callback",
          resource: "https://scout.example.com/api/mcp",
        }).toString(),
      }),
    );
    expect(tokenRes.status).toBe(200);
    const tokens1 = (await tokenRes.json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect(tokens1.access_token.startsWith("ms_at_")).toBe(true);
    expect(tokens1.refresh_token.startsWith("ms_rt_")).toBe(true);

    // Authenticate with access_token
    const authOk = await authenticateMcpRequest(
      new Request("https://scout.example.com/api/mcp", {
        headers: { authorization: `Bearer ${tokens1.access_token}` },
      }),
      "https://scout.example.com",
    );
    expect(authOk).toMatchObject({ ok: true, mode: "oauth", accountId: "acct_default", clientId: client_id });

    // Wrong audience rejected
    const wrongAud = await authenticateMcpRequest(
      new Request("https://other.example.com/api/mcp", {
        headers: { authorization: `Bearer ${tokens1.access_token}` },
      }),
      "https://other.example.com",
    );
    expect(wrongAud).toMatchObject({ ok: false, status: 401 });

    // Refresh rotation (gen 1 -> gen 2)
    const refreshRes = await postToken(
      new NextRequest("https://scout.example.com/api/mcp/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokens1.refresh_token,
          client_id,
        }).toString(),
      }),
    );
    expect(refreshRes.status).toBe(200);
    const tokens2 = (await refreshRes.json()) as {
      access_token: string;
      refresh_token: string;
    };

    // Replay old gen=1 refresh token -> 400 invalid_grant AND deletes session!
    const replayRtRes = await postToken(
      new NextRequest("https://scout.example.com/api/mcp/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokens1.refresh_token,
          client_id,
        }).toString(),
      }),
    );
    expect(replayRtRes.status).toBe(400);
    expect(await listMcpOAuthSessions(mockRepo, "acct_default")).toEqual([]);

    // Even gen=2 tokens are now dead after replay revocation!
    const afterReplayAuth = await authenticateMcpRequest(
      new Request("https://scout.example.com/api/mcp", {
        headers: { authorization: `Bearer ${tokens2.access_token}` },
      }),
      "https://scout.example.com",
    );
    expect(afterReplayAuth).toMatchObject({ ok: false, status: 401 });
  });

  it("forces warning banner + password re-entry on unknown redirect host and blocks non-owners", async () => {
    process.env.MEDIA_TRACK_PUBLIC_BASE_URL = "https://scout.example.com";
    state.multiUser = true;
    state.sessionAccountByCookie.set("owner_cookie", "acct_default");

    const regRes = await postRegister(
      new NextRequest("https://scout.example.com/api/mcp/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Meta Muse", // Spoofed name!
          redirect_uris: ["https://evil-phish.example/cb"],
        }),
      }),
    );
    const { client_id } = (await regRes.json()) as { client_id: string };
    const { challenge } = pkcePair("c".repeat(64));

    const authUrl = new URL("https://scout.example.com/api/mcp/oauth/authorize");
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client_id);
    authUrl.searchParams.set("redirect_uri", "https://evil-phish.example/cb");
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    const getRes = await getAuthorize(
      new NextRequest(authUrl, { headers: { cookie: "mt_session=owner_cookie" } }),
    );
    const html = await getRes.text();
    expect(html).toContain("Warning: Unrecognized Redirect Host");
    expect(html).toContain("https://evil-phish.example/cb");
    expect(html).toContain('name="password"');

    const csrfCookie = extractCookieValue(getRes.headers.get("set-cookie"), "ms_oauth_csrf")!;
    const csrfNonce = extractHiddenInput(html, "csrf_nonce");

    // Attempting 1-click without password fails!
    const noPassRes = await postAuthorize(
      new NextRequest("https://scout.example.com/api/mcp/oauth/authorize", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: `mt_session=owner_cookie; ms_oauth_csrf=${encodeURIComponent(csrfCookie)}`,
        },
        body: new URLSearchParams({
          response_type: "code",
          client_id,
          redirect_uri: "https://evil-phish.example/cb",
          code_challenge: challenge,
          code_challenge_method: "S256",
          resource: "https://scout.example.com/api/mcp",
          scope: "mcp",
          csrf_nonce: csrfNonce,
          action: "approve",
        }).toString(),
      }),
    );
    expect(noPassRes.status).toBe(401);

    // Non-owner multi-user account is rejected 403!
    const noPassHtml = await noPassRes.text();
    const memberRes = await postAuthorize(
      new NextRequest("https://scout.example.com/api/mcp/oauth/authorize", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: `ms_oauth_csrf=${encodeURIComponent(
            extractCookieValue(noPassRes.headers.get("set-cookie"), "ms_oauth_csrf")!,
          )}`,
        },
        body: new URLSearchParams({
          response_type: "code",
          client_id,
          redirect_uri: "https://evil-phish.example/cb",
          code_challenge: challenge,
          code_challenge_method: "S256",
          resource: "https://scout.example.com/api/mcp",
          scope: "mcp",
          csrf_nonce: extractHiddenInput(noPassHtml, "csrf_nonce"),
          username: "member",
          password: "member-pass",
          action: "approve",
        }).toString(),
      }),
    );
    expect(memberRes.status).toBe(403);
  });

  it("supports session listing/revocation and token version bump invalidation", async () => {
    process.env.MEDIA_TRACK_PUBLIC_BASE_URL = "https://scout.example.com";
    state.sessionAccountByCookie.set("owner_cookie", "acct_default");

    const regRes = await postRegister(
      new NextRequest("https://scout.example.com/api/mcp/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Grok Bot",
          redirect_uris: ["https://grok.com/cb"],
        }),
      }),
    );
    const { client_id } = (await regRes.json()) as { client_id: string };
    const { verifier, challenge } = pkcePair("d".repeat(64));

    const authUrl = new URL("https://scout.example.com/api/mcp/oauth/authorize");
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client_id);
    authUrl.searchParams.set("redirect_uri", "https://grok.com/cb");
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    const getRes = await getAuthorize(
      new NextRequest(authUrl, { headers: { cookie: "mt_session=owner_cookie" } }),
    );
    const html = await getRes.text();
    const postRes = await postAuthorize(
      new NextRequest("https://scout.example.com/api/mcp/oauth/authorize", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: `mt_session=owner_cookie; ms_oauth_csrf=${encodeURIComponent(
            extractCookieValue(getRes.headers.get("set-cookie"), "ms_oauth_csrf")!,
          )}`,
        },
        body: new URLSearchParams({
          response_type: "code",
          client_id,
          redirect_uri: "https://grok.com/cb",
          code_challenge: challenge,
          code_challenge_method: "S256",
          resource: "https://scout.example.com/api/mcp",
          scope: "mcp",
          csrf_nonce: extractHiddenInput(html, "csrf_nonce"),
          action: "approve",
        }).toString(),
      }),
    );
    const code = new URL(postRes.headers.get("location")!).searchParams.get("code")!;
    const tokRes = await postToken(
      new NextRequest("https://scout.example.com/api/mcp/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          client_id,
          redirect_uri: "https://grok.com/cb",
        }).toString(),
      }),
    );
    const { access_token } = (await tokRes.json()) as { access_token: string };

    const sessions = await listMcpOAuthSessions(mockRepo, "acct_default");
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.clientName).toBe("Grok Bot");

    // Revoke single session
    expect(await revokeMcpOAuthSession(mockRepo, "acct_default", sessions[0]!.sid)).toBe(true);
    expect(await listMcpOAuthSessions(mockRepo, "acct_default")).toEqual([]);
    expect(
      await authenticateMcpRequest(
        new Request("https://scout.example.com/api/mcp", {
          headers: { authorization: `Bearer ${access_token}` },
        }),
        "https://scout.example.com",
      ),
    ).toMatchObject({ ok: false, status: 401 });

    // Also test global token version bump
    await bumpMcpOAuthTokenVersion(mockRepo);
    expect(state.settings.get("mcp_oauth_token_version")).toBe("2");
  });

  it("CIMD rejects private/loopback IPs and resolves valid public https:// client metadata with cache", async () => {
    expect(await resolveCimdClient("https://127.0.0.1/client.json")).toBeNull();
    expect(await resolveCimdClient("https://169.254.169.254/latest/meta-data")).toBeNull();
    expect(await resolveCimdClient("http://example.com/client.json")).toBeNull();

    let calls = 0;
    state.httpsRequestImpl = (_url, _opts, cb) => {
      calls += 1;
      const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
      req.destroy = () => {};
      req.end = () => {
        const res = new EventEmitter() as EventEmitter & {
          statusCode: number;
          headers: Record<string, string>;
          destroy: () => void;
        };
        res.statusCode = 200;
        res.headers = { "content-type": "application/json" };
        res.destroy = () => {};
        cb(res);
        queueMicrotask(() => {
          res.emit(
            "data",
            Buffer.from(
              JSON.stringify({
                client_id: "https://app.example.com/oauth/client.json",
                client_name: "Example CIMD Client",
                redirect_uris: ["https://app.example.com/callback"],
                token_endpoint_auth_method: "none",
              }),
            ),
          );
          res.emit("end");
        });
      };
      return req;
    };

    const client = await resolveCimdClient("https://app.example.com/oauth/client.json");
    expect(client).toMatchObject({
      clientId: "https://app.example.com/oauth/client.json",
      clientName: "Example CIMD Client",
      redirectUris: ["https://app.example.com/callback"],
    });
    // Cached hit avoids duplicate fetch
    expect(await resolveCimdClient("https://app.example.com/oauth/client.json")).not.toBeNull();
    expect(calls).toBe(1);

    // Mismatched client_id inside CIMD JSON is rejected
    state.httpsRequestImpl = (_url, _opts, cb) => {
      const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
      req.destroy = () => {};
      req.end = () => {
        const res = new EventEmitter() as EventEmitter & {
          statusCode: number;
          headers: Record<string, string>;
          destroy: () => void;
        };
        res.statusCode = 200;
        res.headers = { "content-type": "application/json" };
        res.destroy = () => {};
        cb(res);
        queueMicrotask(() => {
          res.emit(
            "data",
            Buffer.from(
              JSON.stringify({
                client_id: "https://other.example.com/client.json",
                redirect_uris: ["https://other.example.com/cb"],
              }),
            ),
          );
          res.emit("end");
        });
      };
      return req;
    };
    expect(await resolveCimdClient("https://spoof.example.com/oauth/client.json")).toBeNull();
  });

  it("enforces CSRF on authorize POST, handles deny redirects, and verifies client_secret_post", async () => {
    process.env.MEDIA_TRACK_PUBLIC_BASE_URL = "https://scout.example.com";
    state.sessionAccountByCookie.set("owner_cookie", "acct_default");

    const regRes = await postRegister(
      new NextRequest("https://scout.example.com/api/mcp/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Confidential Client",
          redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
          token_endpoint_auth_method: "client_secret_post",
        }),
      }),
    );
    expect(regRes.status).toBe(201);
    const { client_id, client_secret } = (await regRes.json()) as {
      client_id: string;
      client_secret: string;
    };
    expect(client_secret).toMatch(/^ms_cs_/);

    const { verifier, challenge } = pkcePair("e".repeat(64));
    const authUrl = new URL("https://scout.example.com/api/mcp/oauth/authorize");
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client_id);
    authUrl.searchParams.set("redirect_uri", "https://chatgpt.com/connector_platform_oauth_redirect");
    authUrl.searchParams.set("state", "st1");
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    const getRes = await getAuthorize(
      new NextRequest(authUrl, { headers: { cookie: "mt_session=owner_cookie" } }),
    );
    const html = await getRes.text();
    const csrfCookie = extractCookieValue(getRes.headers.get("set-cookie"), "ms_oauth_csrf")!;
    const csrfNonce = extractHiddenInput(html, "csrf_nonce");

    // Tampered CSRF fails 403
    const badCsrfRes = await postAuthorize(
      new NextRequest("https://scout.example.com/api/mcp/oauth/authorize", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: `mt_session=owner_cookie; ms_oauth_csrf=tampered`,
        },
        body: new URLSearchParams({
          response_type: "code",
          client_id,
          redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
          state: "st1",
          code_challenge: challenge,
          code_challenge_method: "S256",
          resource: "https://scout.example.com/api/mcp",
          scope: "mcp",
          csrf_nonce: csrfNonce,
          action: "approve",
        }).toString(),
      }),
    );
    expect(badCsrfRes.status).toBe(403);

    // Deny redirects with error=access_denied
    const denyRes = await postAuthorize(
      new NextRequest("https://scout.example.com/api/mcp/oauth/authorize", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: `mt_session=owner_cookie; ms_oauth_csrf=${encodeURIComponent(csrfCookie)}`,
        },
        body: new URLSearchParams({
          response_type: "code",
          client_id,
          redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
          state: "st1",
          code_challenge: challenge,
          code_challenge_method: "S256",
          resource: "https://scout.example.com/api/mcp",
          scope: "mcp",
          csrf_nonce: csrfNonce,
          action: "deny",
        }).toString(),
      }),
    );
    expect(denyRes.status).toBe(302);
    expect(denyRes.headers.get("location")).toBe(
      "https://chatgpt.com/connector_platform_oauth_redirect?error=access_denied&state=st1",
    );

    // Approve and test client_secret_post enforcement on /token
    const approveRes = await postAuthorize(
      new NextRequest("https://scout.example.com/api/mcp/oauth/authorize", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: `mt_session=owner_cookie; ms_oauth_csrf=${encodeURIComponent(csrfCookie)}`,
        },
        body: new URLSearchParams({
          response_type: "code",
          client_id,
          redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
          state: "st1",
          code_challenge: challenge,
          code_challenge_method: "S256",
          resource: "https://scout.example.com/api/mcp",
          scope: "mcp",
          csrf_nonce: csrfNonce,
          action: "approve",
        }).toString(),
      }),
    );
    const code = new URL(approveRes.headers.get("location")!).searchParams.get("code")!;

    // Wrong client_secret fails 401 invalid_client (note: fails before consuming code? Let's verify!)
    const badSecretRes = await postToken(
      new NextRequest("https://scout.example.com/api/mcp/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          client_id,
          client_secret: "wrong-secret",
          redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
        }).toString(),
      }),
    );
    expect(badSecretRes.status).toBe(401);
  });
});

describe("MCP protocol & resources", () => {
  const handlers: McpServerHandlers = {
    instructions: "Use search_media first.",
    listTools: () => [{ name: "ping_tool", inputSchema: { type: "object" } }],
    callTool: async (name) => ({ content: [{ type: "text", text: `called ${name}` }] }),
    listResources: () => listMcpResources(),
    listResourceTemplates: () => listMcpResourceTemplates(),
    readResource: (uri) => readMcpResource(uri, "acct_default"),
    listPrompts: () => listMcpPrompts(),
    getPrompt: (name, args) => getMcpPrompt(name, args),
  };

  it("negotiates protocol versions, handles notifications with 202, and enforces 128 KiB limit", async () => {
    const initRes = await handleMcpHttpPost(
      new Request("https://scout.example.com/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-06-18" },
        }),
      }),
      handlers,
    );
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as { result: { protocolVersion: string; instructions: string } };
    expect(initJson.result.protocolVersion).toBe("2025-06-18");
    expect(initJson.result.instructions).toBe("Use search_media first.");

    const notifRes = await handleMcpHttpPost(
      new Request("https://scout.example.com/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      }),
      handlers,
    );
    expect(notifRes.status).toBe(202);

    const huge = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping", params: { pad: "x".repeat(132_000) } });
    const tooLarge = await handleMcpHttpPost(
      new Request("https://scout.example.com/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: huge,
      }),
      handlers,
    );
    expect(tooLarge.status).toBe(413);
  });

  it("dispatches resources/* and prompts/*", async () => {
    const summaryRes = await handleMcpHttpPost(
      new Request("https://scout.example.com/api/mcp", {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "resources/read",
          params: { uri: "mediary://library/summary" },
        }),
      }),
      handlers,
    );
    const summaryJson = (await summaryRes.json()) as { result: { contents: Array<{ text: string }> } };
    expect(JSON.parse(summaryJson.result.contents[0]!.text)).toMatchObject({
      accountId: "acct_default",
      totalTitles: 1,
    });

    const titleRes = await handleMcpHttpPost(
      new Request("https://scout.example.com/api/mcp", {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 11,
          method: "resources/read",
          params: { uri: "mediary://title/tv/123" },
        }),
      }),
      handlers,
    );
    const titleJson = (await titleRes.json()) as { result: { contents: Array<{ text: string }> } };
    expect(JSON.parse(titleJson.result.contents[0]!.text)).toMatchObject({ tmdbId: 123 });

    const promptRes = await handleMcpHttpPost(
      new Request("https://scout.example.com/api/mcp", {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 12,
          method: "prompts/get",
          params: { name: "find-and-acquire", arguments: { query: "Sand" } },
        }),
      }),
      handlers,
    );
    const promptJson = (await promptRes.json()) as {
      result: { messages: Array<{ content: { text: string } }> };
    };
    expect(promptJson.result.messages[0]!.content.text).toContain("Sand");
  });
});
