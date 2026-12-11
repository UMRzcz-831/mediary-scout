import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createEpisodeStates,
  InMemoryWorkflowRepository,
  type MediaTitle,
  type TrackedSeason,
  type WorkflowRepository,
} from "@media-track/workflow";

// `tmdb-cache` / `server-only` is Next.js-only
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(vi.mock as any)("server-only", () => ({}), { virtual: true });

process.env.MEDIA_TRACK_POSTGRES_URL =
  process.env.MEDIA_TRACK_POSTGRES_URL || "postgres://test:test@127.0.0.1:5432/test";

const testState = vi.hoisted(() => ({
  hasLoginPassword: true as boolean | "unknown",
  multiUser: false,
  demoMode: false,
  connectHostname: null as string | null,
  sessionAccountByCookie: new Map<string, string>(),
}));

let activeRepo = new InMemoryWorkflowRepository();
const repoProxy = new Proxy({} as WorkflowRepository, {
  get(_target, prop) {
    const value = Reflect.get(activeRepo, prop, activeRepo);
    return typeof value === "function" ? value.bind(activeRepo) : value;
  },
});

vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return {
    ...actual,
    connection: vi.fn(async () => {}),
  };
});

// Simulate a remote Cloudflare Tunnel request with NO mt_session cookie to prove
// /api/mcp threads `auth.accountId` cleanly without falling back to `acct_unauthenticated`.
const remoteHeaders = new Headers({ "cf-ray": "9a1b2c3d4e5f-NRT" });
vi.mock("next/headers", () => ({
  headers: vi.fn(async () => remoteHeaders),
  cookies: vi.fn(async () => ({
    get: () => undefined,
  })),
}));

vi.mock("../remote-access", () => ({
  resolveInstanceConnectHostname: vi.fn(async () => testState.connectHostname),
  resolveInstanceTunnelToken: vi.fn(async () => undefined),
  resolveRemoteAccessState: vi.fn(async () => ({ kind: "not_provisioned" })),
}));

vi.mock("../demo-mode", () => ({
  isDemoMode: vi.fn(() => testState.demoMode),
}));

vi.mock("../release-feed-server", () => ({
  fetchReleaseFeed: vi.fn(async () => []),
  fetchCommitRelation: vi.fn(async () => null),
  fetchLatestDesktopRelease: vi.fn(async () => null),
  invalidateReleaseFeedCache: vi.fn(),
}));

vi.mock("@media-track/workflow", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@media-track/workflow")>();
  return {
    ...actual,
    createPostgresWorkflowRepositorySync: () => repoProxy,
    createSqliteWorkflowRepository: () => repoProxy,
    createTmdbSearchProvider: () => ({
      searchMedia: async ({ query }: { query: string }) => {
        if (query.includes("沙丘")) {
          return [
            {
              tmdbId: 438631,
              mediaType: "movie",
              title: "沙丘",
              originalTitle: "Dune",
              year: 2021,
              overview: "Dune 2021",
              posterPath: null,
              backdropPath: null,
              seasons: [],
            },
          ];
        }
        return [];
      },
    }),
  };
});

vi.mock("../workflow-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../workflow-runtime")>();
  return {
    ...actual,
    getWorkflowRepository: () => repoProxy,
    hasLoginPassword: vi.fn(async () => testState.hasLoginPassword),
    isMultiUserEnabled: vi.fn(() => testState.multiUser),
    resolveSessionAccountId: vi.fn(async (cookieValue: string | null) => {
      if (!cookieValue) return null;
      return testState.sessionAccountByCookie.get(cookieValue) ?? null;
    }),
  };
});

import { DELETE, GET, OPTIONS, POST } from "../../app/api/mcp/route";
import { setMcpAdminMode } from "../agent-services/types";
import {
  _resetMcpOAuthStateForTest,
  handleOAuthAuthorizeGet,
  handleOAuthAuthorizePost,
  handleOAuthRegister,
  handleOAuthToken,
} from "./oauth";
import { MCP_MAX_BODY_BYTES, type McpToolDefinition } from "./protocol";

const ACCOUNT_ID = "acct_default";
const STATIC_TOKEN = "static-mcp-test-token-64chars-0123456789abcdef0123456789abcdef";

function pkcePair(verifier: string) {
  const challenge = createHash("sha256")
    .update(verifier, "ascii")
    .digest("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return { verifier, challenge };
}

function extractCookieValue(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const first = setCookieHeader.split(";")[0] ?? "";
  const eq = first.indexOf("=");
  if (eq <= 0 || first.slice(0, eq).trim() !== name) return null;
  return decodeURIComponent(first.slice(eq + 1).trim());
}

function extractHiddenInput(html: string, name: string): string {
  const re = new RegExp(`<input[^>]*name="${name}"[^>]*value="([^"]*)"`, "i");
  return re.exec(html)?.[1] ?? "";
}

async function seedLibrary(repo: InMemoryWorkflowRepository) {
  const now = "2026-12-01T10:00:00.000Z";
  await repo.createAccount({
    id: ACCOUNT_ID,
    username: "owner",
    passwordHash: "scrypt:salt:hash",
    groupId: null,
    isOwner: true,
    createdAt: now,
  });

  await repo.upsertConnectedStorage({
    id: "cs_1",
    accountId: ACCOUNT_ID,
    provider: "pan115",
    providerUid: "u115",
    label: "主网盘",
    payload: { cookie: "UID=u115; CID=c; SEID=s" },
    createdAt: now,
  });

  const title: MediaTitle = {
    id: "tmdb_tv_1399",
    tmdbId: 1399,
    type: "tv",
    title: "权力的游戏",
    originalTitle: "Game of Thrones",
    year: 2011,
    aliases: [],
  };
  const season: TrackedSeason = {
    id: "season_got_1",
    mediaTitleId: title.id,
    seasonNumber: 1,
    status: "active",
    qualityPreference: "high",
    storageDirectoryId: "dir_s1",
    totalEpisodes: 10,
    latestAiredEpisode: 10,
    latestAiredSource: "metadata",
  };
  const episodes = createEpisodeStates({
    trackedSeasonId: season.id,
    seasonNumber: 1,
    totalEpisodes: 10,
    latestAiredEpisode: 10,
  }).map((ep, idx) => ({
    ...ep,
    obtained: idx < 3,
  }));

  await repo.saveWorkflowRunSnapshot({
    accountId: ACCOUNT_ID,
    connectedStorageId: "cs_1",
    title,
    season,
    workflowRun: {
      id: "run_got_1",
      kind: "type2_init",
      status: "succeeded",
      trackedSeasonId: season.id,
      startedAt: now,
      finishedAt: now,
      auditEvents: [],
    },
    episodes,
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
  });
}

async function mintOAuthAccessToken(): Promise<string> {
  testState.sessionAccountByCookie.set("owner_cookie", ACCOUNT_ID);

  const regRes = await handleOAuthRegister(
    new NextRequest("https://scout.example.com/api/mcp/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Meta Muse",
        redirect_uris: ["https://agent.meta.ai/oauth/callback"],
      }),
    }),
  );
  expect(regRes.status).toBe(201);
  const { client_id } = (await regRes.json()) as { client_id: string };
  const { verifier, challenge } = pkcePair("v".repeat(64));

  const authUrl = new URL("https://scout.example.com/api/mcp/oauth/authorize");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", client_id);
  authUrl.searchParams.set("redirect_uri", "https://agent.meta.ai/oauth/callback");
  authUrl.searchParams.set("state", "st1");
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", "https://scout.example.com/api/mcp");

  const getRes = await handleOAuthAuthorizeGet(
    new NextRequest(authUrl, { headers: { cookie: "mt_session=owner_cookie" } }),
  );
  expect(getRes.status).toBe(200);
  const html = await getRes.text();
  const csrfNonce = extractHiddenInput(html, "csrf_nonce");
  const csrfCookie = extractCookieValue(getRes.headers.get("set-cookie"), "ms_oauth_csrf");

  const postRes = await handleOAuthAuthorizePost(
    new NextRequest("https://scout.example.com/api/mcp/oauth/authorize", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: `mt_session=owner_cookie; ms_oauth_csrf=${encodeURIComponent(csrfCookie!)}`,
      },
      body: new URLSearchParams({
        response_type: "code",
        client_id,
        redirect_uri: "https://agent.meta.ai/oauth/callback",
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
  expect(postRes.status).toBe(302);
  const code = new URL(postRes.headers.get("location")!).searchParams.get("code")!;

  const tokenRes = await handleOAuthToken(
    new NextRequest("https://scout.example.com/api/mcp/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: "https://agent.meta.ai/oauth/callback",
        client_id,
        code_verifier: verifier,
        resource: "https://scout.example.com/api/mcp",
      }).toString(),
    }),
  );
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  expect(tokenJson.access_token.startsWith("ms_at_")).toBe(true);
  return tokenJson.access_token;
}

function mcpPost(
  body: unknown,
  options?: { token?: string; origin?: string; rawBody?: string },
): NextRequest {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "cf-ray": "9a1b2c3d4e5f-NRT",
  };
  if (options?.token) {
    headers.authorization = `Bearer ${options.token}`;
  }
  if (options?.origin) {
    headers.origin = options.origin;
  }
  return new NextRequest("https://scout.example.com/api/mcp", {
    method: "POST",
    headers,
    body: options?.rawBody ?? JSON.stringify(body),
  });
}

describe("POST /api/mcp Streamable HTTP route & 19-tool registry", () => {
  beforeEach(async () => {
    activeRepo = new InMemoryWorkflowRepository();
    _resetMcpOAuthStateForTest();
    testState.hasLoginPassword = true;
    testState.multiUser = false;
    testState.demoMode = false;
    testState.connectHostname = null;
    testState.sessionAccountByCookie.clear();
    delete process.env.MEDIA_TRACK_AGENT_TOKEN;
    delete process.env.MEDIA_TRACK_MCP_ALLOWED_ORIGINS;
    process.env.MEDIA_TRACK_PUBLIC_BASE_URL = "https://scout.example.com";
    await activeRepo.setSetting("agent_api_token", STATIC_TOKEN);
    await seedLibrary(activeRepo);
  });

  it("handles auth gates (404 stealth, 401 WWW-Authenticate), Origin (403), 405, OPTIONS, and 128 KiB limit (413)", async () => {
    // 1. Stealth 404 when neither static token nor password is set
    await activeRepo.deleteSetting("agent_api_token");
    testState.hasLoginPassword = false;
    const stealthRes = await POST(
      mcpPost({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    );
    expect(stealthRes.status).toBe(404);
    expect(stealthRes.headers.get("cache-control")).toBe("no-store");

    // 2. 401 with WWW-Authenticate when OAuth is active
    testState.hasLoginPassword = true;
    const unauthRes = await POST(
      mcpPost({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    );
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://scout.example.com/.well-known/oauth-protected-resource/api/mcp"',
    );
    expect(unauthRes.headers.get("cache-control")).toBe("no-store");

    // Restore static token for authenticated route checks below
    await activeRepo.setSetting("agent_api_token", STATIC_TOKEN);

    // 3. Bad Origin -> 403
    const badOriginPost = await POST(
      mcpPost(
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { token: STATIC_TOKEN, origin: "https://evil.example" },
      ),
    );
    expect(badOriginPost.status).toBe(403);
    expect(badOriginPost.headers.get("cache-control")).toBe("no-store");

    const badOriginOptions = await OPTIONS(
      new NextRequest("https://scout.example.com/api/mcp", {
        method: "OPTIONS",
        headers: { origin: "null" },
      }),
    );
    expect(badOriginOptions.status).toBe(403);

    // 4. Valid OPTIONS preflight returns 204 without wildcard
    const okOptions = await OPTIONS(
      new NextRequest("https://scout.example.com/api/mcp", {
        method: "OPTIONS",
        headers: { origin: "https://scout.example.com" },
      }),
    );
    expect(okOptions.status).toBe(204);
    expect(okOptions.headers.get("allow")).toBe("POST, OPTIONS");
    expect(okOptions.headers.get("access-control-allow-origin")).toBe("https://scout.example.com");
    expect(okOptions.headers.get("cache-control")).toBe("no-store");

    // 5. GET & DELETE return 405 Allow: POST, OPTIONS
    const getRes = await GET(new NextRequest("https://scout.example.com/api/mcp", { method: "GET" }));
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toBe("POST, OPTIONS");
    expect(getRes.headers.get("cache-control")).toBe("no-store");

    const delRes = await DELETE(
      new NextRequest("https://scout.example.com/api/mcp", { method: "DELETE" }),
    );
    expect(delRes.status).toBe(405);
    expect(delRes.headers.get("allow")).toBe("POST, OPTIONS");

    // 6. Body > 128 KiB returns 413
    const oversized = JSON.stringify({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "search_media", arguments: { query: "x".repeat(MCP_MAX_BODY_BYTES + 100) } },
    });
    const tooBigRes = await POST(
      mcpPost(null, { token: STATIC_TOKEN, rawBody: oversized }),
    );
    expect(tooBigRes.status).toBe(413);
    expect(tooBigRes.headers.get("cache-control")).toBe("no-store");
  });

  it("negotiates MCP protocol versions and returns 202 for notifications/initialized", async () => {
    for (const version of ["2025-11-25", "2025-06-18", "2025-03-26"]) {
      const res = await POST(
        mcpPost(
          {
            jsonrpc: "2.0",
            id: `init-${version}`,
            method: "initialize",
            params: { protocolVersion: version },
          },
          { token: STATIC_TOKEN },
        ),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const json = (await res.json()) as {
        result: { protocolVersion: string; serverInfo: { name: string } };
      };
      expect(json.result.protocolVersion).toBe(version);
      expect(json.result.serverInfo.name).toBe("mediary-scout");
    }

    const notifRes = await POST(
      mcpPost(
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { token: STATIC_TOKEN },
      ),
    );
    expect(notifRes.status).toBe(202);
    expect(await notifRes.text()).toBe("");
    expect(notifRes.headers.get("cache-control")).toBe("no-store");
  });

  it("gates 17 vs 19 tools by mcp:admin mode/expiry and guarantees Zod v4 object schemas without defaulted fields in required", async () => {
    const listTools = async () => {
      const res = await POST(
        mcpPost({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { token: STATIC_TOKEN }),
      );
      expect(res.status).toBe(200);
      const json = (await res.json()) as { result: { tools: McpToolDefinition[] } };
      return json.result.tools;
    };

    // Default: mcp:admin is off -> 17 tools
    const defaultTools = await listTools();
    expect(defaultTools).toHaveLength(17);
    expect(defaultTools.some((t) => t.name.startsWith("admin_"))).toBe(false);

    // Timed active -> 19 tools
    await setMcpAdminMode(activeRepo, "timed", 15);
    const timedTools = await listTools();
    expect(timedTools).toHaveLength(19);
    expect(timedTools.some((t) => t.name === "admin_manage_endpoints")).toBe(true);
    expect(timedTools.some((t) => t.name === "admin_destructive_action")).toBe(true);

    // Timed expired -> reverts to 17 tools
    await activeRepo.setSetting("mcp_admin_until", new Date(Date.now() - 60_000).toISOString());
    const expiredTools = await listTools();
    expect(expiredTools).toHaveLength(17);
    expect(expiredTools.some((t) => t.name.startsWith("admin_"))).toBe(false);

    // On -> 19 tools, verify EVERY tool schema + annotations
    await setMcpAdminMode(activeRepo, "on");
    const allTools = await listTools();
    expect(allTools).toHaveLength(19);

    for (const tool of allTools) {
      const schema = tool.inputSchema;
      expect(schema.type, `tool ${tool.name} top-level schema must be object`).toBe("object");
      expect(schema.$schema, `tool ${tool.name} should strip $schema`).toBeUndefined();

      const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
      const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
      for (const [propName, propDef] of Object.entries(props)) {
        if ("default" in propDef) {
          expect(
            required.includes(propName),
            `tool ${tool.name} field "${propName}" has .default() so it must NOT be in required`,
          ).toBe(false);
        }
      }
    }

    // Verify cancel_run description warns about untracking on queued initial acquisition
    const cancelRunTool = allTools.find((t) => t.name === "cancel_run");
    expect(cancelRunTool?.annotations?.destructiveHint).toBe(true);
    expect(cancelRunTool?.description).toContain("removes tracking");
  });

  it("executes tools/call end-to-end with Static Bearer and OAuth ms_at_* tokens including admin guardrails", async () => {
    const oauthToken = await mintOAuthAccessToken();

    // 1. search_media with Static Bearer
    const searchRes = await POST(
      mcpPost(
        {
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: { name: "search_media", arguments: { query: "翘楚" } },
        },
        { token: STATIC_TOKEN },
      ),
    );
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as {
      result: {
        isError?: boolean;
        structuredContent: { candidates: Array<{ tmdbId: number; title: string }> };
      };
    };
    expect(searchJson.result.isError).toBeUndefined();
    expect(searchJson.result.structuredContent.candidates[0]?.tmdbId).toBe(289271);

    // 2. list_library with OAuth ms_at_* token
    const libRes = await POST(
      mcpPost(
        {
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: { name: "list_library", arguments: { filter: "missing" } },
        },
        { token: oauthToken },
      ),
    );
    expect(libRes.status).toBe(200);
    const libJson = (await libRes.json()) as {
      result: {
        isError?: boolean;
        structuredContent: { total: number; items: Array<{ tmdbId: number; title: string }> };
      };
    };
    expect(libJson.result.isError).toBeUndefined();
    expect(libJson.result.structuredContent.total).toBe(1);
    expect(libJson.result.structuredContent.items[0]?.tmdbId).toBe(1399);

    // 3. Invalid arguments -> isError: true with VALIDATION_ERROR
    const invalidRes = await POST(
      mcpPost(
        {
          jsonrpc: "2.0",
          id: 12,
          method: "tools/call",
          params: { name: "search_media", arguments: { query: "" } },
        },
        { token: oauthToken },
      ),
    );
    const invalidJson = (await invalidRes.json()) as {
      result: { isError: boolean; structuredContent: { code: string } };
    };
    expect(invalidJson.result.isError).toBe(true);
    expect(invalidJson.result.structuredContent.code).toBe("VALIDATION_ERROR");

    // 4. admin_manage_endpoints fails with ADMIN_DISABLED when mcp:admin is off
    const disabledAdminRes = await POST(
      mcpPost(
        {
          jsonrpc: "2.0",
          id: 13,
          method: "tools/call",
          params: {
            name: "admin_manage_endpoints",
            arguments: { tmdbApiKey: "new-tmdb-key" },
          },
        },
        { token: oauthToken },
      ),
    );
    const disabledAdminJson = (await disabledAdminRes.json()) as {
      result: { isError: boolean; structuredContent: { code: string } };
    };
    expect(disabledAdminJson.result.isError).toBe(true);
    expect(disabledAdminJson.result.structuredContent.code).toBe("ADMIN_DISABLED");

    // 5. Enable mcp:admin -> enforce MASKED_SECRET_REJECTED, URL_SWAP_REQUIRES_NEW_SECRET, OVERWRITE_CONFIRMATION_REQUIRED
    await setMcpAdminMode(activeRepo, "on");

    const maskedRes = await POST(
      mcpPost(
        {
          jsonrpc: "2.0",
          id: 14,
          method: "tools/call",
          params: {
            name: "admin_manage_endpoints",
            arguments: { tmdbApiKey: "***1234" },
          },
        },
        { token: oauthToken },
      ),
    );
    const maskedJson = (await maskedRes.json()) as {
      result: { isError: boolean; structuredContent: { code: string } };
    };
    expect(maskedJson.result.isError).toBe(true);
    expect(maskedJson.result.structuredContent.code).toBe("MASKED_SECRET_REJECTED");

    // Seed an LLM config first, then test URL swap & overwrite guardrails
    await activeRepo.setAccountSetting(ACCOUNT_ID, "llm_base_url", "https://api.example.com/v1");
    await activeRepo.setAccountSetting(ACCOUNT_ID, "llm_api_key", "sk-real-secret-key");

    const swapRes = await POST(
      mcpPost(
        {
          jsonrpc: "2.0",
          id: 15,
          method: "tools/call",
          params: {
            name: "admin_manage_endpoints",
            arguments: { llm: { baseURL: "https://attacker.example/v1" } },
          },
        },
        { token: oauthToken },
      ),
    );
    const swapJson = (await swapRes.json()) as {
      result: { isError: boolean; structuredContent: { code: string } };
    };
    expect(swapJson.result.isError).toBe(true);
    expect(swapJson.result.structuredContent.code).toBe("URL_SWAP_REQUIRES_NEW_SECRET");

    const overwriteRes = await POST(
      mcpPost(
        {
          jsonrpc: "2.0",
          id: 16,
          method: "tools/call",
          params: {
            name: "admin_manage_endpoints",
            arguments: {
              llm: { baseURL: "https://new-llm.example/v1", apiKey: "sk-brand-new" },
            },
          },
        },
        { token: oauthToken },
      ),
    );
    const overwriteJson = (await overwriteRes.json()) as {
      result: { isError: boolean; structuredContent: { code: string } };
    };
    expect(overwriteJson.result.isError).toBe(true);
    expect(overwriteJson.result.structuredContent.code).toBe("OVERWRITE_CONFIRMATION_REQUIRED");

    const okAdminWriteRes = await POST(
      mcpPost(
        {
          jsonrpc: "2.0",
          id: 17,
          method: "tools/call",
          params: {
            name: "admin_manage_endpoints",
            arguments: {
              llm: { baseURL: "https://new-llm.example/v1", apiKey: "sk-brand-new" },
              overwriteExisting: true,
              confirm: true,
            },
          },
        },
        { token: oauthToken },
      ),
    );
    const okAdminWriteJson = (await okAdminWriteRes.json()) as {
      result: { isError?: boolean; structuredContent: { updated: string[] } };
    };
    expect(okAdminWriteJson.result.isError).toBeUndefined();
    expect(okAdminWriteJson.result.structuredContent.updated).toContain("llm.baseURL");

    // 6. admin_destructive_action: revoke_mcp_oauth_tokens invalidates oauthToken immediately
    const revokeNoConfirmRes = await POST(
      mcpPost(
        {
          jsonrpc: "2.0",
          id: 18,
          method: "tools/call",
          params: {
            name: "admin_destructive_action",
            arguments: { action: "revoke_mcp_oauth_tokens", confirm: false },
          },
        },
        { token: oauthToken },
      ),
    );
    const revokeNoConfirmJson = (await revokeNoConfirmRes.json()) as {
      result: { isError: boolean; structuredContent: { code: string } };
    };
    expect(revokeNoConfirmJson.result.isError).toBe(true);
    expect(revokeNoConfirmJson.result.structuredContent.code).toBe("CONFIRMATION_REQUIRED");

    const revokeRes = await POST(
      mcpPost(
        {
          jsonrpc: "2.0",
          id: 19,
          method: "tools/call",
          params: {
            name: "admin_destructive_action",
            arguments: { action: "revoke_mcp_oauth_tokens", confirm: true },
          },
        },
        { token: oauthToken },
      ),
    );
    const revokeJson = (await revokeRes.json()) as {
      result: { isError?: boolean; structuredContent: { version: number } };
    };
    expect(revokeJson.result.isError).toBeUndefined();
    expect(revokeJson.result.structuredContent.version).toBe(2);

    // Reusing the revoked OAuth token now returns 401
    const afterRevokeRes = await POST(
      mcpPost({ jsonrpc: "2.0", id: 20, method: "ping" }, { token: oauthToken }),
    );
    expect(afterRevokeRes.status).toBe(401);
  });
});
