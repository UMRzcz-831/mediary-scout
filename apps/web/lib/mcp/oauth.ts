import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import * as https from "node:https";
import type { NextRequest } from "next/server";
import {
  assertSafeExternalHttpUrl,
  createGuardedDnsLookup,
  type WorkflowRepository,
} from "@media-track/workflow";
import { getOwnerAccountId } from "../agent-api/owner";
import { isDemoMode } from "../demo-mode";
import { buildThrottleKey } from "../login-throttle";
import {
  getWorkflowRepository,
  hasLoginPassword,
  isCookieSecure,
  isMultiUserEnabled,
  loginAccount,
  logoutSession,
  resolveSessionAccountId,
  SESSION_COOKIE_NAME,
} from "../workflow-runtime";
import { getMcpOAuthTokenVersion, MCP_OAUTH_SESSIONS_KEY } from "./oauth-version";
import { canonicalMcpResourceUri, resolveCanonicalMcpOrigin } from "./origin";

const MCP_OAUTH_SIGNING_KEY = "mcp_oauth_signing_key";
const MCP_OAUTH_CLIENTS_KEY = "mcp_oauth_clients";

const MAX_PENDING_DCR_CLIENTS = 100;
const PENDING_DCR_TTL_MS = 15 * 60 * 1000;
const MAX_APPROVED_DCR_CLIENTS = 20;

const MAX_PENDING_AUTH_CODES = 100;
const AUTH_CODE_TTL_MS = 120 * 1000;

const MAX_OAUTH_SESSIONS = 20;
const ACCESS_TOKEN_TTL_SEC = 3600; // 1 hour
const REFRESH_TOKEN_TTL_SEC = 30 * 24 * 3600; // 30 days

const CIMD_TIMEOUT_MS = 5_000;
const CIMD_MAX_BODY_BYTES = 16 * 1024;
const CIMD_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CIMD_CACHE_ENTRIES = 50;

const DCR_RATE_WINDOW_MS = 15 * 60 * 1000;
const DCR_RATE_MAX_PER_IP = 20;
const MAX_DCR_RATE_BUCKETS = 1_000;

const CSRF_COOKIE_NAME = "ms_oauth_csrf";
const CSRF_MAX_AGE_SEC = 600;

const KNOWN_AGENT_HOSTS = new Set([
  "agent.meta.ai",
  "grok.com",
  "console.x.ai",
  "claude.ai",
  "chatgpt.com",
  "127.0.0.1",
  "localhost",
  "[::1]",
]);

export interface OAuthClientRecord {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: "none" | "client_secret_post";
  clientSecretHash?: string;
  createdAt: string;
}

interface PendingDcrClient extends OAuthClientRecord {
  expiresAt: number;
}

interface PendingAuthCode {
  code: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  redirectOrigin: string;
  codeChallenge: string;
  resource: string;
  scope: string;
  accountId: string;
  expiresAt: number;
}

interface CimdCacheEntry {
  client: OAuthClientRecord;
  expiresAt: number;
}

interface DcrRateBucket {
  count: number;
  windowStart: number;
}

export interface McpOAuthSessionRecord {
  sid: string;
  gen: number;
  ver: number;
  clientId: string;
  clientName: string;
  redirectOrigin: string;
  createdAt: string;
  lastUsedAt: string;
}

export interface McpOAuthSessionInfo {
  sid: string;
  clientId: string;
  clientName: string;
  redirectOrigin: string;
  createdAt: string;
  lastUsedAt: string;
}

interface OAuthTokenPayload {
  typ: "at" | "rt";
  sub: string;
  cid: string;
  sid: string;
  gen: number;
  iss: string;
  aud: string;
  scope: string;
  ver: number;
  iat: number;
  exp: number;
}

const pendingDcrClients = new Map<string, PendingDcrClient>();
const pendingAuthCodes = new Map<string, PendingAuthCode>();
const cimdCache = new Map<string, CimdCacheEntry>();
const dcrRateBuckets = new Map<string, DcrRateBucket>();

/** Test-only helper to reset in-memory OAuth state between Vitest cases. */
export function _resetMcpOAuthStateForTest(): void {
  pendingDcrClients.clear();
  pendingAuthCodes.clear();
  cimdCache.clear();
  dcrRateBuckets.clear();
}

const AUTHORIZE_SECURITY_HEADERS: Record<string, string> = {
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

function sanitizeClientName(raw: unknown, fallback = "MCP Client"): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 100);
  return cleaned || fallback;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function parseCookieHeader(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      const val = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(val);
      } catch {
        return val;
      }
    }
  }
  return null;
}

function getClientIpForRateLimit(headers: Headers): string {
  const cfIp = headers.get("cf-connecting-ip")?.trim();
  const xff = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return (cfIp || xff || "unknown").slice(0, 64);
}

function checkAndRecordDcrRateLimit(ip: string, now: number): { allowed: true } | { allowed: false; retryAfterSec: number } {
  for (const [k, b] of dcrRateBuckets) {
    if (now - b.windowStart >= DCR_RATE_WINDOW_MS) {
      dcrRateBuckets.delete(k);
    }
  }
  let bucket = dcrRateBuckets.get(ip);
  if (!bucket || now - bucket.windowStart >= DCR_RATE_WINDOW_MS) {
    if (!bucket && dcrRateBuckets.size >= MAX_DCR_RATE_BUCKETS) {
      const oldestKey = dcrRateBuckets.keys().next().value;
      if (oldestKey !== undefined) {
        dcrRateBuckets.delete(oldestKey);
      }
    }
    bucket = { count: 1, windowStart: now };
    dcrRateBuckets.set(ip, bucket);
    return { allowed: true };
  }
  if (bucket.count >= DCR_RATE_MAX_PER_IP) {
    const retryAfterSec = Math.max(
      1,
      Math.ceil((bucket.windowStart + DCR_RATE_WINDOW_MS - now) / 1000),
    );
    return { allowed: false, retryAfterSec };
  }
  bucket.count += 1;
  return { allowed: true };
}

function isLoopbackRedirectHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "[::1]";
}

export function isValidRedirectUri(raw: string): boolean {
  if (typeof raw !== "string") return false;
  if (!raw || /[\s*#\u0000-\u001f\u007f]/.test(raw)) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.hash || parsed.username || parsed.password) return false;
  if (!parsed.hostname) return false;
  if (parsed.protocol === "https:") {
    return true;
  }
  if (parsed.protocol === "http:") {
    return isLoopbackRedirectHostname(parsed.hostname);
  }
  return false;
}

export function isKnownAgentHost(redirectUri: string): boolean {
  try {
    const parsed = new URL(redirectUri);
    return KNOWN_AGENT_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function setBoundedMapEntry<V>(
  map: Map<string, V>,
  key: string,
  value: V,
  maxEntries: number,
  isExpired: (v: V) => boolean,
): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    for (const [k, v] of map) {
      if (isExpired(v)) {
        map.delete(k);
      }
    }
    while (map.size >= maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  map.set(key, value);
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function constantTimeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

async function getOrCreateSigningKey(
  repo: Pick<WorkflowRepository, "getSetting" | "setSetting">,
): Promise<string> {
  const existing = (await repo.getSetting(MCP_OAUTH_SIGNING_KEY))?.trim();
  if (existing && /^[0-9a-f]{64}$/i.test(existing)) {
    return existing;
  }
  const generated = randomBytes(32).toString("hex");
  await repo.setSetting(MCP_OAUTH_SIGNING_KEY, generated);
  return generated;
}

async function getExistingSigningKey(
  repo: Pick<WorkflowRepository, "getSetting">,
): Promise<string | null> {
  const existing = (await repo.getSetting(MCP_OAUTH_SIGNING_KEY))?.trim();
  if (existing && /^[0-9a-f]{64}$/i.test(existing)) {
    return existing;
  }
  return null;
}

function signHmacToken(prefix: "ms_at_" | "ms_rt_", payload: OAuthTokenPayload, signingKey: string): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sigB64 = createHmac("sha256", signingKey).update(payloadB64, "utf8").digest("base64url");
  return `${prefix}${payloadB64}.${sigB64}`;
}

function verifyHmacToken(
  prefix: "ms_at_" | "ms_rt_",
  token: string,
  signingKey: string,
): OAuthTokenPayload | null {
  if (!token.startsWith(prefix)) return null;
  const body = token.slice(prefix.length);
  const dot = body.indexOf(".");
  if (dot <= 0 || dot === body.length - 1) return null;
  const payloadB64 = body.slice(0, dot);
  const sigB64 = body.slice(dot + 1);
  if (sigB64.includes(".")) return null;
  const expectedSigB64 = createHmac("sha256", signingKey)
    .update(payloadB64, "utf8")
    .digest("base64url");
  if (!constantTimeEqualUtf8(sigB64, expectedSigB64)) {
    return null;
  }
  try {
    const parsed = JSON.parse(
      Buffer.from(payloadB64, "base64url").toString("utf8"),
    ) as Partial<OAuthTokenPayload>;
    if (!parsed || typeof parsed !== "object") return null;
    if (
      (parsed.typ !== "at" && parsed.typ !== "rt") ||
      typeof parsed.sub !== "string" ||
      typeof parsed.cid !== "string" ||
      typeof parsed.sid !== "string" ||
      !Number.isInteger(parsed.gen) ||
      typeof parsed.iss !== "string" ||
      typeof parsed.aud !== "string" ||
      typeof parsed.scope !== "string" ||
      !Number.isInteger(parsed.ver) ||
      typeof parsed.iat !== "number" ||
      typeof parsed.exp !== "number"
    ) {
      return null;
    }
    return parsed as OAuthTokenPayload;
  } catch {
    return null;
  }
}

function computeCsrfHmac(
  signingKey: string,
  nonce: string,
  params: {
    clientId: string;
    redirectUri: string;
    state: string;
    codeChallenge: string;
    resource: string;
  },
): string {
  const canonical = JSON.stringify([
    nonce,
    params.clientId,
    params.redirectUri,
    params.state,
    params.codeChallenge,
    params.resource,
  ]);
  return createHmac("sha256", signingKey).update(canonical, "utf8").digest("base64url");
}

function parseApprovedClients(raw: string | null | undefined): OAuthClientRecord[] {
  if (!raw?.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is OAuthClientRecord =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as OAuthClientRecord).clientId === "string" &&
        typeof (item as OAuthClientRecord).clientName === "string" &&
        Array.isArray((item as OAuthClientRecord).redirectUris) &&
        ((item as OAuthClientRecord).tokenEndpointAuthMethod === "none" ||
          (item as OAuthClientRecord).tokenEndpointAuthMethod === "client_secret_post"),
    );
  } catch {
    return [];
  }
}

async function promotePendingDcrClient(
  repo: Pick<WorkflowRepository, "getSetting" | "setSetting">,
  client: PendingDcrClient,
): Promise<void> {
  const existing = parseApprovedClients(await repo.getSetting(MCP_OAUTH_CLIENTS_KEY));
  const filtered = existing.filter((c) => c.clientId !== client.clientId);
  const record: OAuthClientRecord = {
    clientId: client.clientId,
    clientName: client.clientName,
    redirectUris: [...client.redirectUris],
    tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
    ...(client.clientSecretHash ? { clientSecretHash: client.clientSecretHash } : {}),
    createdAt: client.createdAt,
  };
  filtered.push(record);
  const capped =
    filtered.length > MAX_APPROVED_DCR_CLIENTS
      ? filtered.slice(filtered.length - MAX_APPROVED_DCR_CLIENTS)
      : filtered;
  await repo.setSetting(MCP_OAUTH_CLIENTS_KEY, JSON.stringify(capped));
  pendingDcrClients.delete(client.clientId);
}

function parseStoredSessions(raw: string | null | undefined): McpOAuthSessionRecord[] {
  if (!raw?.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is McpOAuthSessionRecord =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as McpOAuthSessionRecord).sid === "string" &&
        Number.isInteger((item as McpOAuthSessionRecord).gen) &&
        typeof (item as McpOAuthSessionRecord).clientId === "string" &&
        typeof (item as McpOAuthSessionRecord).clientName === "string" &&
        typeof (item as McpOAuthSessionRecord).redirectOrigin === "string" &&
        typeof (item as McpOAuthSessionRecord).createdAt === "string" &&
        typeof (item as McpOAuthSessionRecord).lastUsedAt === "string",
    );
  } catch {
    return [];
  }
}

async function mutateSessionsCas(
  repo: Pick<WorkflowRepository, "getAccountSetting" | "compareAndSetAccountSetting">,
  ownerAccountId: string,
  mutator: (
    sessions: McpOAuthSessionRecord[],
  ) => { next: McpOAuthSessionRecord[]; result?: unknown; changed: boolean },
): Promise<{ ok: boolean; result?: unknown }> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const expected = await repo.getAccountSetting(ownerAccountId, MCP_OAUTH_SESSIONS_KEY);
    const current = parseStoredSessions(expected);
    const { next, result, changed } = mutator(current);
    if (!changed) {
      return { ok: true, result };
    }
    const nextRaw = JSON.stringify(next);
    if (expected === nextRaw) {
      return { ok: true, result };
    }
    const won = await repo.compareAndSetAccountSetting(
      ownerAccountId,
      MCP_OAUTH_SESSIONS_KEY,
      expected,
      nextRaw,
    );
    if (won) {
      return { ok: true, result };
    }
  }
  return { ok: false };
}

export async function listMcpOAuthSessions(
  repo: Pick<WorkflowRepository, "getAccountSetting" | "getSetting">,
  ownerAccountId: string,
): Promise<McpOAuthSessionInfo[]> {
  const [raw, currentVer] = await Promise.all([
    repo.getAccountSetting(ownerAccountId, MCP_OAUTH_SESSIONS_KEY),
    getMcpOAuthTokenVersion(repo),
  ]);
  return parseStoredSessions(raw)
    .filter((s) => (s.ver ?? 1) === currentVer)
    .map(({ sid, clientId, clientName, redirectOrigin, createdAt, lastUsedAt }) => ({
      sid,
      clientId,
      clientName,
      redirectOrigin,
      createdAt,
      lastUsedAt,
    }));
}

export async function revokeMcpOAuthSession(
  repo: Pick<WorkflowRepository, "getAccountSetting" | "compareAndSetAccountSetting">,
  ownerAccountId: string,
  sid: string,
): Promise<boolean> {
  if (!sid) return false;
  const outcome = await mutateSessionsCas(repo, ownerAccountId, (sessions) => {
    const next = sessions.filter((s) => s.sid !== sid);
    return {
      next,
      changed: next.length !== sessions.length,
      result: next.length !== sessions.length,
    };
  });
  return outcome.ok && outcome.result === true;
}

async function fetchSafeCimdDocument(url: string): Promise<{ status: number; text: string } | null> {
  const safeUrl = assertSafeExternalHttpUrl(url, "cimd");
  const parsed = new URL(safeUrl);
  if (parsed.protocol !== "https:") return null;
  const guardedLookup = createGuardedDnsLookup("cimd");

  return new Promise<{ status: number; text: string } | null>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (val: { status: number; text: string } | null) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(val);
    };

    const req = https.request(
      parsed,
      {
        method: "GET",
        headers: { Accept: "application/json" },
        agent: false,
        lookup: guardedLookup,
        timeout: CIMD_TIMEOUT_MS,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status !== 200) {
          res.destroy();
          finish(null);
          return;
        }
        const rawCt = res.headers["content-type"];
        const ct = (Array.isArray(rawCt) ? rawCt[0] : rawCt ?? "").toLowerCase();
        if (ct && !ct.includes("json") && !ct.includes("text")) {
          res.destroy();
          finish(null);
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > CIMD_MAX_BODY_BYTES) {
            res.destroy();
            finish(null);
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          finish({ status, text: Buffer.concat(chunks, total).toString("utf8") });
        });
        res.on("error", () => finish(null));
      },
    );

    timer = setTimeout(() => {
      req.destroy(new Error("cimd: timeout"));
    }, CIMD_TIMEOUT_MS);

    req.on("timeout", () => req.destroy(new Error("cimd: timeout")));
    req.on("error", () => finish(null));
    req.end();
  });
}

/** Resolve and validate a CIMD (`https://...`) client metadata document via SSRF-safe GET. */
export async function resolveCimdClient(clientId: string): Promise<OAuthClientRecord | null> {
  if (!clientId.startsWith("https://")) return null;
  if (/[\s*#\u0000-\u001f\u007f]/.test(clientId)) return null;
  let parsedId: URL;
  try {
    parsedId = new URL(clientId);
  } catch {
    return null;
  }
  if (parsedId.protocol !== "https:" || parsedId.username || parsedId.password || parsedId.hash) {
    return null;
  }
  try {
    assertSafeExternalHttpUrl(clientId, "cimd");
  } catch {
    return null;
  }

  const now = Date.now();
  const cached = cimdCache.get(clientId);
  if (cached && cached.expiresAt > now) {
    return cached.client;
  }
  if (cached) {
    cimdCache.delete(clientId);
  }

  let res: { status: number; text: string } | null = null;
  try {
    res = await fetchSafeCimdDocument(clientId);
  } catch {
    return null;
  }

  if (!res || res.status !== 200 || !res.text) {
    return null;
  }

  let doc: unknown;
  try {
    doc = JSON.parse(res.text);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return null;
  }
  const obj = doc as Record<string, unknown>;
  if (obj.client_id !== clientId) {
    return null;
  }
  if (!Array.isArray(obj.redirect_uris) || obj.redirect_uris.length === 0) {
    return null;
  }
  const redirectUris: string[] = [];
  for (const item of obj.redirect_uris) {
    if (typeof item !== "string" || !isValidRedirectUri(item)) {
      return null;
    }
    redirectUris.push(item);
  }
  const authMethod = obj.token_endpoint_auth_method;
  if (authMethod !== undefined && authMethod !== "none") {
    return null;
  }

  const client: OAuthClientRecord = {
    clientId,
    clientName: sanitizeClientName(obj.client_name, parsedId.hostname),
    redirectUris,
    tokenEndpointAuthMethod: "none",
    createdAt: new Date(now).toISOString(),
  };

  setBoundedMapEntry(
    cimdCache,
    clientId,
    { client, expiresAt: now + CIMD_CACHE_TTL_MS },
    MAX_CIMD_CACHE_ENTRIES,
    (entry) => entry.expiresAt <= now,
  );
  return client;
}

async function resolveClientById(
  repo: Pick<WorkflowRepository, "getSetting">,
  clientId: string,
): Promise<{ client: OAuthClientRecord; pending?: PendingDcrClient } | null> {
  if (!clientId) return null;
  if (clientId.startsWith("https://")) {
    const cimd = await resolveCimdClient(clientId);
    return cimd ? { client: cimd } : null;
  }
  const approved = parseApprovedClients(await repo.getSetting(MCP_OAUTH_CLIENTS_KEY));
  const foundApproved = approved.find((c) => c.clientId === clientId);
  if (foundApproved) {
    return { client: foundApproved };
  }
  const now = Date.now();
  const pending = pendingDcrClients.get(clientId);
  if (pending) {
    if (pending.expiresAt <= now) {
      pendingDcrClients.delete(clientId);
      return null;
    }
    return { client: pending, pending };
  }
  return null;
}

export async function isOAuthAvailable(): Promise<boolean> {
  if (isDemoMode()) return false;
  return (await hasLoginPassword()) === true;
}

function jsonNoStore(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

function oauthErrorJson(error: string, errorDescription: string, status = 400): Response {
  return jsonNoStore({ error, error_description: errorDescription }, status);
}

/** Handle `POST /api/mcp/oauth/register` (RFC 7591 DCR into bounded in-memory pending map). */
export async function handleOAuthRegister(request: NextRequest | Request): Promise<Response> {
  if (!(await isOAuthAvailable())) {
    return jsonNoStore({ error: "not_found" }, 404);
  }

  const now = Date.now();
  const ip = getClientIpForRateLimit(request.headers);
  const rateVerdict = checkAndRecordDcrRateLimit(ip, now);
  if (!rateVerdict.allowed) {
    return new Response(
      JSON.stringify({
        error: "too_many_requests",
        error_description: "Too many client registration requests. Please retry later.",
      }),
      {
        status: 429,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "Retry-After": String(rateVerdict.retryAfterSec),
        },
      },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return oauthErrorJson("invalid_client_metadata", "Invalid JSON body", 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return oauthErrorJson("invalid_client_metadata", "JSON object required", 400);
  }
  const obj = body as Record<string, unknown>;

  if (!Array.isArray(obj.redirect_uris) || obj.redirect_uris.length === 0 || obj.redirect_uris.length > 10) {
    return oauthErrorJson(
      "invalid_redirect_uri",
      "redirect_uris must be a non-empty array of at most 10 valid redirect URIs",
      400,
    );
  }
  const redirectUris: string[] = [];
  for (const uri of obj.redirect_uris) {
    if (typeof uri !== "string" || !isValidRedirectUri(uri)) {
      return oauthErrorJson(
        "invalid_redirect_uri",
        "Each redirect_uri must use https:// or loopback http:// without wildcards or fragments",
        400,
      );
    }
    if (!redirectUris.includes(uri)) {
      redirectUris.push(uri);
    }
  }

  const rawAuthMethod = obj.token_endpoint_auth_method ?? "none";
  if (rawAuthMethod !== "none" && rawAuthMethod !== "client_secret_post") {
    return oauthErrorJson(
      "invalid_client_metadata",
      "Supported token_endpoint_auth_method values: none, client_secret_post",
      400,
    );
  }

  if (obj.grant_types !== undefined) {
    if (!Array.isArray(obj.grant_types) || !obj.grant_types.includes("authorization_code")) {
      return oauthErrorJson(
        "invalid_client_metadata",
        "grant_types must include authorization_code",
        400,
      );
    }
  }
  if (obj.response_types !== undefined) {
    if (!Array.isArray(obj.response_types) || !obj.response_types.includes("code")) {
      return oauthErrorJson("invalid_client_metadata", "response_types must include code", 400);
    }
  }

  const clientId = `ms_dcr_${randomBytes(16).toString("hex")}`;
  const clientName = sanitizeClientName(obj.client_name, "MCP Client");
  const clientSecret =
    rawAuthMethod === "client_secret_post" ? `ms_cs_${randomBytes(24).toString("hex")}` : undefined;
  const createdAt = new Date(now).toISOString();

  const pending: PendingDcrClient = {
    clientId,
    clientName,
    redirectUris,
    tokenEndpointAuthMethod: rawAuthMethod,
    ...(clientSecret ? { clientSecretHash: sha256Hex(clientSecret) } : {}),
    createdAt,
    expiresAt: now + PENDING_DCR_TTL_MS,
  };

  setBoundedMapEntry(
    pendingDcrClients,
    clientId,
    pending,
    MAX_PENDING_DCR_CLIENTS,
    (entry) => entry.expiresAt <= now,
  );

  return jsonNoStore(
    {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: rawAuthMethod,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_id_issued_at: Math.floor(now / 1000),
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
    },
    201,
  );
}

interface AuthorizeParams {
  responseType: string;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  resource: string;
  scope: string;
}

function validatePkceChallengeFormat(challenge: string): boolean {
  return /^[A-Za-z0-9_-]{43,128}$/.test(challenge);
}

function validatePkceVerifierFormat(verifier: string): boolean {
  return /^[A-Za-z0-9._~-]{43,128}$/.test(verifier);
}

function htmlResponse(html: string, status: number, extraHeaders?: Record<string, string>): Response {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      ...AUTHORIZE_SECURITY_HEADERS,
      ...(extraHeaders ?? {}),
    },
  });
}

function renderSimpleAuthorizeErrorPage(title: string, message: string, status = 400): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 24px; display: flex; min-height: 100vh; align-items: center; justify-content: center; }
  .card { max-width: 480px; width: 100%; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; }
  h1 { margin: 0 0 12px; font-size: 18px; color: #f8fafc; }
  p { margin: 0; font-size: 14px; line-height: 1.6; color: #cbd5e1; }
</style>
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </main>
</body>
</html>`;
  return htmlResponse(html, status);
}

function renderConsentPage(input: {
  params: AuthorizeParams;
  client: OAuthClientRecord;
  redirectOrigin: string;
  knownHost: boolean;
  hasValidOwnerSession: boolean;
  multiUser: boolean;
  csrfNonce: string;
  errorMessage?: string;
}): string {
  const {
    params,
    client,
    redirectOrigin,
    knownHost,
    hasValidOwnerSession,
    multiUser,
    csrfNonce,
    errorMessage,
  } = input;
  const requirePassword = !knownHost || !hasValidOwnerSession;

  const warningHtml = !knownHost
    ? `<div class="danger-banner" role="alert">
        <strong>Warning: Unrecognized Redirect Host</strong>
        <p>This authorization request wants to send an access code to an unrecognized external destination. Verify this URL carefully and re-enter your owner password to continue:</p>
        <div class="uri-box"><strong>Origin:</strong> <code>${escapeHtml(redirectOrigin)}</code></div>
        <div class="uri-box"><strong>Full redirect_uri:</strong> <code>${escapeHtml(params.redirectUri)}</code></div>
      </div>`
    : "";

  const errorHtml = errorMessage
    ? `<div class="error-box" role="alert">${escapeHtml(errorMessage)}</div>`
    : "";

  const usernameField =
    requirePassword && multiUser
      ? `<label class="field">
          <span>Owner Username</span>
          <input type="text" name="username" autocomplete="username" required />
        </label>`
      : "";

  const passwordField = requirePassword
    ? `<label class="field">
        <span>Owner Password</span>
        <input type="password" name="password" autocomplete="current-password" required />
      </label>`
    : `<p class="session-note">Signed in as instance owner. Click Authorize to grant <code>${escapeHtml(params.scope)}</code> access.</p>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Authorize MCP Access — Mediary Scout</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 24px; display: flex; min-height: 100vh; align-items: center; justify-content: center; }
  .card { max-width: 500px; width: 100%; background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 24px; box-shadow: 0 20px 50px rgba(0,0,0,0.4); }
  h1 { margin: 0 0 8px; font-size: 20px; color: #f8fafc; }
  .subtitle { margin: 0 0 18px; font-size: 14px; color: #94a3b8; }
  .meta { background: #0f172a; border: 1px solid #334155; border-radius: 10px; padding: 12px 14px; margin-bottom: 16px; font-size: 13px; line-height: 1.5; }
  .meta div { margin: 4px 0; word-break: break-all; }
  .danger-banner { background: #450a0a; border: 2px solid #ef4444; color: #fecaca; border-radius: 10px; padding: 14px; margin-bottom: 16px; font-size: 13px; line-height: 1.5; }
  .danger-banner strong { color: #fee2e2; display: block; margin-bottom: 6px; font-size: 14px; }
  .danger-banner p { margin: 0 0 8px; }
  .uri-box { margin-top: 6px; word-break: break-all; background: rgba(0,0,0,0.3); padding: 6px 8px; border-radius: 6px; }
  .error-box { background: #7f1d1d; border: 1px solid #f87171; color: #fee2e2; border-radius: 8px; padding: 10px 12px; margin-bottom: 14px; font-size: 13px; }
  .field { display: block; margin-bottom: 14px; }
  .field span { display: block; font-size: 13px; color: #cbd5e1; margin-bottom: 6px; }
  .field input { width: 100%; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 14px; }
  .session-note { font-size: 13px; color: #cbd5e1; margin: 0 0 16px; }
  .actions { display: flex; gap: 10px; margin-top: 16px; }
  button { flex: 1; padding: 10px 14px; border-radius: 8px; border: 0; font-size: 14px; font-weight: 600; cursor: pointer; }
  .btn-approve { background: #2563eb; color: #fff; }
  .btn-deny { background: #334155; color: #e2e8f0; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
</style>
</head>
<body>
  <main class="card">
    <h1>Authorize MCP Client</h1>
    <p class="subtitle"><strong>${escapeHtml(client.clientName)}</strong> requests access to your Mediary Scout MCP server.</p>
    <div class="meta">
      <div><strong>Client:</strong> ${escapeHtml(client.clientName)} (<code>${escapeHtml(client.clientId)}</code>)</div>
      <div><strong>Redirect Origin:</strong> <code>${escapeHtml(redirectOrigin)}</code></div>
      <div><strong>Scope:</strong> <code>${escapeHtml(params.scope)}</code></div>
      <div><strong>Resource:</strong> <code>${escapeHtml(params.resource)}</code></div>
    </div>
    ${warningHtml}
    ${errorHtml}
    <form method="POST" action="/api/mcp/oauth/authorize">
      <input type="hidden" name="response_type" value="${escapeHtml(params.responseType)}" />
      <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
      <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(params.codeChallengeMethod)}" />
      <input type="hidden" name="resource" value="${escapeHtml(params.resource)}" />
      <input type="hidden" name="scope" value="${escapeHtml(params.scope)}" />
      <input type="hidden" name="csrf_nonce" value="${escapeHtml(csrfNonce)}" />
      ${usernameField}
      ${passwordField}
      <div class="actions">
        <button type="submit" name="action" value="deny" class="btn-deny" formnovalidate>Deny</button>
        <button type="submit" name="action" value="approve" class="btn-approve">Authorize</button>
      </div>
    </form>
  </main>
</body>
</html>`;
}

async function validateAuthorizeInput(
  raw: {
    responseType: string;
    clientId: string;
    redirectUri: string;
    state: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    resource: string;
    scope: string;
  },
  canonicalOrigin: string,
  repo: Pick<WorkflowRepository, "getSetting">,
): Promise<
  | {
      ok: true;
      params: AuthorizeParams;
      client: OAuthClientRecord;
      pending?: PendingDcrClient;
      redirectOrigin: string;
    }
  | { ok: false; errorTitle: string; errorMessage: string; status: number }
> {
  if (!raw.clientId) {
    return { ok: false, errorTitle: "Invalid OAuth Request", errorMessage: "Missing client_id.", status: 400 };
  }
  if (!raw.redirectUri || !isValidRedirectUri(raw.redirectUri)) {
    return {
      ok: false,
      errorTitle: "Invalid OAuth Request",
      errorMessage: "Missing or invalid redirect_uri.",
      status: 400,
    };
  }
  const resolved = await resolveClientById(repo, raw.clientId);
  if (!resolved) {
    return {
      ok: false,
      errorTitle: "Unknown Client",
      errorMessage: "The requested client_id is unknown or expired.",
      status: 400,
    };
  }
  if (!resolved.client.redirectUris.includes(raw.redirectUri)) {
    return {
      ok: false,
      errorTitle: "Redirect URI Mismatch",
      errorMessage: "redirect_uri does not match the registered client.",
      status: 400,
    };
  }
  if (raw.responseType !== "code") {
    return {
      ok: false,
      errorTitle: "Unsupported Response Type",
      errorMessage: "Only response_type=code is supported.",
      status: 400,
    };
  }
  if (raw.codeChallengeMethod !== "S256" || !validatePkceChallengeFormat(raw.codeChallenge)) {
    return {
      ok: false,
      errorTitle: "PKCE Required",
      errorMessage: "Valid PKCE code_challenge and code_challenge_method=S256 are required.",
      status: 400,
    };
  }
  const expectedResource = canonicalMcpResourceUri(canonicalOrigin);
  if (raw.resource && raw.resource !== expectedResource) {
    return {
      ok: false,
      errorTitle: "Invalid Resource",
      errorMessage: `resource must match ${expectedResource}.`,
      status: 400,
    };
  }
  const normalizedResource = raw.resource || expectedResource;
  const scopes = (raw.scope || "mcp")
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!scopes.includes("mcp")) {
    return {
      ok: false,
      errorTitle: "Invalid Scope",
      errorMessage: 'scope must include "mcp".',
      status: 400,
    };
  }

  return {
    ok: true,
    params: {
      responseType: raw.responseType,
      clientId: raw.clientId,
      redirectUri: raw.redirectUri,
      state: raw.state,
      codeChallenge: raw.codeChallenge,
      codeChallengeMethod: raw.codeChallengeMethod,
      resource: normalizedResource,
      scope: "mcp",
    },
    client: resolved.client,
    ...(resolved.pending ? { pending: resolved.pending } : {}),
    redirectOrigin: new URL(raw.redirectUri).origin,
  };
}

function appendAuthorizeRedirectParams(
  redirectUri: string,
  extra: Record<string, string>,
): string {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(extra)) {
    if (v !== "") {
      url.searchParams.set(k, v);
    }
  }
  return url.toString();
}

function buildCsrfCookieHeader(hmacValue: string, request: NextRequest | Request): string {
  const nextUrl = (request as { nextUrl?: { protocol?: string } }).nextUrl;
  const secure = isCookieSecure({
    headers: request.headers,
    ...(nextUrl ? { nextUrl } : {}),
  });
  const parts = [
    `${CSRF_COOKIE_NAME}=${encodeURIComponent(hmacValue)}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/api/mcp/oauth/authorize",
    `Max-Age=${CSRF_MAX_AGE_SEC}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

/** Handle `GET /api/mcp/oauth/authorize`. */
export async function handleOAuthAuthorizeGet(request: NextRequest | Request): Promise<Response> {
  if (isDemoMode() || (await hasLoginPassword()) !== true) {
    return renderSimpleAuthorizeErrorPage(
      "OAuth Unavailable",
      "OAuth authorization requires an owner login password to be set. Configure a password in Settings or use a Static Bearer token.",
      404,
    );
  }

  const repo = getWorkflowRepository();
  const canonicalOrigin = await resolveCanonicalMcpOrigin(request);
  const url = new URL(request.url);
  const checked = await validateAuthorizeInput(
    {
      responseType: url.searchParams.get("response_type") ?? "",
      clientId: url.searchParams.get("client_id") ?? "",
      redirectUri: url.searchParams.get("redirect_uri") ?? "",
      state: url.searchParams.get("state") ?? "",
      codeChallenge: url.searchParams.get("code_challenge") ?? "",
      codeChallengeMethod: url.searchParams.get("code_challenge_method") ?? "",
      resource: url.searchParams.get("resource") ?? "",
      scope: url.searchParams.get("scope") ?? "mcp",
    },
    canonicalOrigin,
    repo,
  );
  if (!checked.ok) {
    return renderSimpleAuthorizeErrorPage(checked.errorTitle, checked.errorMessage, checked.status);
  }

  const ownerAccountId = await getOwnerAccountId();
  const ownerAccount = await repo.getAccountById(ownerAccountId);
  if (!ownerAccount?.isOwner) {
    return renderSimpleAuthorizeErrorPage("Owner Account Unavailable", "Instance owner account not found.", 403);
  }

  const sessionCookie = parseCookieHeader(request.headers.get("cookie"), SESSION_COOKIE_NAME);
  let hasValidOwnerSession = false;
  if (sessionCookie) {
    try {
      const resolvedId = await resolveSessionAccountId(sessionCookie);
      hasValidOwnerSession = resolvedId === ownerAccountId && ownerAccount.isOwner === true;
    } catch {
      hasValidOwnerSession = false;
    }
  }

  const knownHost = isKnownAgentHost(checked.params.redirectUri);
  const signingKey = await getOrCreateSigningKey(repo);
  const csrfNonce = randomBytes(16).toString("hex");
  const csrfHmacNormalized = computeCsrfHmac(signingKey, csrfNonce, {
    clientId: checked.params.clientId,
    redirectUri: checked.params.redirectUri,
    state: checked.params.state,
    codeChallenge: checked.params.codeChallenge,
    resource: checked.params.resource,
  });

  const html = renderConsentPage({
    params: checked.params,
    client: checked.client,
    redirectOrigin: checked.redirectOrigin,
    knownHost,
    hasValidOwnerSession,
    multiUser: isMultiUserEnabled(),
    csrfNonce,
  });

  return htmlResponse(html, 200, {
    "Set-Cookie": buildCsrfCookieHeader(csrfHmacNormalized, request),
  });
}

/** Handle `POST /api/mcp/oauth/authorize`. */
export async function handleOAuthAuthorizePost(request: NextRequest | Request): Promise<Response> {
  if (isDemoMode() || (await hasLoginPassword()) !== true) {
    return renderSimpleAuthorizeErrorPage(
      "OAuth Unavailable",
      "OAuth authorization requires an owner login password to be set. Configure a password in Settings or use a Static Bearer token.",
      404,
    );
  }

  const repo = getWorkflowRepository();
  const canonicalOrigin = await resolveCanonicalMcpOrigin(request);

  let form: URLSearchParams;
  try {
    const rawBody = await request.text();
    form = new URLSearchParams(rawBody);
  } catch {
    return renderSimpleAuthorizeErrorPage("Invalid Request", "Malformed form submission.", 400);
  }

  const checked = await validateAuthorizeInput(
    {
      responseType: form.get("response_type") ?? "",
      clientId: form.get("client_id") ?? "",
      redirectUri: form.get("redirect_uri") ?? "",
      state: form.get("state") ?? "",
      codeChallenge: form.get("code_challenge") ?? "",
      codeChallengeMethod: form.get("code_challenge_method") ?? "",
      resource: form.get("resource") ?? "",
      scope: form.get("scope") ?? "mcp",
    },
    canonicalOrigin,
    repo,
  );
  if (!checked.ok) {
    return renderSimpleAuthorizeErrorPage(checked.errorTitle, checked.errorMessage, checked.status);
  }

  const signingKey = await getExistingSigningKey(repo);
  const csrfCookie = parseCookieHeader(request.headers.get("cookie"), CSRF_COOKIE_NAME);
  const csrfNonce = form.get("csrf_nonce") ?? "";
  if (!signingKey || !csrfCookie || !csrfNonce) {
    return renderSimpleAuthorizeErrorPage(
      "Invalid CSRF Token",
      "Authorization session expired or invalid. Please restart the OAuth flow.",
      403,
    );
  }
  const expectedCsrf = computeCsrfHmac(signingKey, csrfNonce, {
    clientId: checked.params.clientId,
    redirectUri: checked.params.redirectUri,
    state: checked.params.state,
    codeChallenge: checked.params.codeChallenge,
    resource: checked.params.resource,
  });
  if (!constantTimeEqualUtf8(csrfCookie, expectedCsrf)) {
    return renderSimpleAuthorizeErrorPage(
      "Invalid CSRF Token",
      "CSRF verification failed. Please restart the OAuth flow.",
      403,
    );
  }

  const action = form.get("action") ?? "approve";
  if (action === "deny") {
    const location = appendAuthorizeRedirectParams(checked.params.redirectUri, {
      error: "access_denied",
      state: checked.params.state,
    });
    return new Response(null, {
      status: 302,
      headers: {
        Location: location,
        ...AUTHORIZE_SECURITY_HEADERS,
      },
    });
  }

  const ownerAccountId = await getOwnerAccountId();
  const ownerAccount = await repo.getAccountById(ownerAccountId);
  if (!ownerAccount?.isOwner) {
    return renderSimpleAuthorizeErrorPage("Owner Account Unavailable", "Instance owner account not found.", 403);
  }

  const knownHost = isKnownAgentHost(checked.params.redirectUri);
  const sessionCookie = parseCookieHeader(request.headers.get("cookie"), SESSION_COOKIE_NAME);
  let hasValidOwnerSession = false;
  if (sessionCookie) {
    try {
      const resolvedId = await resolveSessionAccountId(sessionCookie);
      hasValidOwnerSession = resolvedId === ownerAccountId && ownerAccount.isOwner === true;
    } catch {
      hasValidOwnerSession = false;
    }
  }

  const multiUser = isMultiUserEnabled();
  const password = form.get("password") ?? "";
  const username = form.get("username") ?? "";

  const reRenderWithError = (errorMessage: string, status: number) => {
    const newNonce = randomBytes(16).toString("hex");
    const newCsrf = computeCsrfHmac(signingKey, newNonce, {
      clientId: checked.params.clientId,
      redirectUri: checked.params.redirectUri,
      state: checked.params.state,
      codeChallenge: checked.params.codeChallenge,
      resource: checked.params.resource,
    });
    const html = renderConsentPage({
      params: checked.params,
      client: checked.client,
      redirectOrigin: checked.redirectOrigin,
      knownHost,
      hasValidOwnerSession,
      multiUser,
      csrfNonce: newNonce,
      errorMessage,
    });
    return htmlResponse(html, status, {
      "Set-Cookie": buildCsrfCookieHeader(newCsrf, request),
    });
  };

  // Unknown redirect hosts MUST always re-enter the owner password even with mt_session!
  if (!(knownHost && hasValidOwnerSession && password === "")) {
    if (!password) {
      return reRenderWithError("Owner password is required to authorize this client.", 401);
    }
    const throttleIdentity = multiUser ? username : "";
    const loginRes = await loginAccount(
      username,
      password,
      buildThrottleKey(request.headers, throttleIdentity),
    );
    if (!loginRes.ok) {
      return reRenderWithError(loginRes.error, 401);
    }
    const authedAccount = await repo.getAccountById(loginRes.accountId);
    if (loginRes.accountId !== ownerAccountId || !authedAccount?.isOwner) {
      await logoutSession(loginRes.signedCookie);
      return reRenderWithError("Only the instance owner can authorize MCP clients.", 403);
    }
  }

  if (checked.pending) {
    await promotePendingDcrClient(repo, checked.pending);
  }

  const now = Date.now();
  const code = `ms_ac_${randomBytes(24).toString("hex")}`;
  const authCodeEntry: PendingAuthCode = {
    code,
    clientId: checked.params.clientId,
    clientName: checked.client.clientName,
    redirectUri: checked.params.redirectUri,
    redirectOrigin: checked.redirectOrigin,
    codeChallenge: checked.params.codeChallenge,
    resource: checked.params.resource,
    scope: checked.params.scope,
    accountId: ownerAccountId,
    expiresAt: now + AUTH_CODE_TTL_MS,
  };
  setBoundedMapEntry(
    pendingAuthCodes,
    code,
    authCodeEntry,
    MAX_PENDING_AUTH_CODES,
    (entry) => entry.expiresAt <= now,
  );

  const location = appendAuthorizeRedirectParams(checked.params.redirectUri, {
    code,
    state: checked.params.state,
  });

  return new Response(null, {
    status: 302,
    headers: {
      Location: location,
      ...AUTHORIZE_SECURITY_HEADERS,
    },
  });
}

async function parseTokenRequestBody(request: Request): Promise<Record<string, string> | null> {
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  const raw = await request.text();
  if (contentType.includes("application/json")) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === "string") out[k] = v;
      }
      return out;
    } catch {
      return null;
    }
  }
  const params = new URLSearchParams(raw);
  const out: Record<string, string> = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

async function verifyClientSecretIfNeeded(
  repo: Pick<WorkflowRepository, "getSetting">,
  clientId: string,
  clientSecret: string | undefined,
): Promise<boolean> {
  if (clientId.startsWith("https://")) {
    return true;
  }
  const approved = parseApprovedClients(await repo.getSetting(MCP_OAUTH_CLIENTS_KEY));
  const client = approved.find((c) => c.clientId === clientId);
  if (!client) {
    // Allow refresh_token if client record was evicted from max-20 LRU as long as it was public
    return true;
  }
  if (client.tokenEndpointAuthMethod === "client_secret_post") {
    if (!clientSecret || !client.clientSecretHash) return false;
    return constantTimeEqualUtf8(sha256Hex(clientSecret), client.clientSecretHash);
  }
  return true;
}

/** Handle `POST /api/mcp/oauth/token` (`authorization_code` + `refresh_token` with replay detection). */
export async function handleOAuthToken(request: NextRequest | Request): Promise<Response> {
  if (!(await isOAuthAvailable())) {
    return jsonNoStore({ error: "not_found" }, 404);
  }

  const params = await parseTokenRequestBody(request);
  if (!params) {
    return oauthErrorJson("invalid_request", "Malformed token request body", 400);
  }

  const grantType = params.grant_type ?? "";
  const repo = getWorkflowRepository();
  const canonicalOrigin = await resolveCanonicalMcpOrigin(request);
  const expectedResource = canonicalMcpResourceUri(canonicalOrigin);
  const ownerAccountId = await getOwnerAccountId();
  const signingKey = await getOrCreateSigningKey(repo);
  const currentVersion = await getMcpOAuthTokenVersion(repo);

  if (grantType === "authorization_code") {
    const code = params.code ?? "";
    const codeVerifier = params.code_verifier ?? "";
    const clientId = params.client_id ?? "";
    const redirectUri = params.redirect_uri ?? "";
    const resource = params.resource ?? "";

    // Consume authorization code atomically before any await (single-use)
    const entry = code ? pendingAuthCodes.get(code) : undefined;
    if (code) {
      pendingAuthCodes.delete(code);
    }

    const nowMs = Date.now();
    if (!entry || nowMs >= entry.expiresAt) {
      return oauthErrorJson("invalid_grant", "Invalid or expired authorization code", 400);
    }
    if (!clientId || entry.clientId !== clientId) {
      return oauthErrorJson("invalid_grant", "client_id mismatch", 400);
    }
    if (!redirectUri || entry.redirectUri !== redirectUri) {
      return oauthErrorJson("invalid_grant", "redirect_uri mismatch", 400);
    }
    if (resource && (resource !== entry.resource || resource !== expectedResource)) {
      return oauthErrorJson("invalid_grant", "resource mismatch", 400);
    }
    if (entry.resource !== expectedResource) {
      return oauthErrorJson("invalid_grant", "resource mismatch", 400);
    }
    if (!(await verifyClientSecretIfNeeded(repo, clientId, params.client_secret))) {
      return oauthErrorJson("invalid_client", "Client authentication failed", 401);
    }
    if (!validatePkceVerifierFormat(codeVerifier)) {
      return oauthErrorJson("invalid_grant", "Invalid PKCE code_verifier", 400);
    }
    const computedChallenge = createHash("sha256")
      .update(codeVerifier, "ascii")
      .digest("base64url");
    if (!constantTimeEqualUtf8(computedChallenge, entry.codeChallenge)) {
      return oauthErrorJson("invalid_grant", "PKCE verification failed", 400);
    }

    const sid = `ms_sid_${randomBytes(12).toString("hex")}`;
    const nowIso = new Date(nowMs).toISOString();
    const casOutcome = await mutateSessionsCas(repo, ownerAccountId, (sessions) => {
      const active = sessions.filter((s) => (s.ver ?? 1) === currentVersion);
      active.push({
        sid,
        gen: 1,
        ver: currentVersion,
        clientId: entry.clientId,
        clientName: entry.clientName,
        redirectOrigin: entry.redirectOrigin,
        createdAt: nowIso,
        lastUsedAt: nowIso,
      });
      active.sort((a, b) => a.lastUsedAt.localeCompare(b.lastUsedAt));
      const capped =
        active.length > MAX_OAUTH_SESSIONS
          ? active.slice(active.length - MAX_OAUTH_SESSIONS)
          : active;
      return { next: capped, changed: true };
    });
    if (!casOutcome.ok) {
      return oauthErrorJson("server_error", "Could not persist OAuth session", 500);
    }

    const nowSec = Math.floor(nowMs / 1000);
    const accessToken = signHmacToken(
      "ms_at_",
      {
        typ: "at",
        sub: ownerAccountId,
        cid: entry.clientId,
        sid,
        gen: 1,
        iss: canonicalOrigin,
        aud: expectedResource,
        scope: entry.scope,
        ver: currentVersion,
        iat: nowSec,
        exp: nowSec + ACCESS_TOKEN_TTL_SEC,
      },
      signingKey,
    );
    const refreshToken = signHmacToken(
      "ms_rt_",
      {
        typ: "rt",
        sub: ownerAccountId,
        cid: entry.clientId,
        sid,
        gen: 1,
        iss: canonicalOrigin,
        aud: expectedResource,
        scope: entry.scope,
        ver: currentVersion,
        iat: nowSec,
        exp: nowSec + REFRESH_TOKEN_TTL_SEC,
      },
      signingKey,
    );

    return jsonNoStore({
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SEC,
      scope: entry.scope,
    });
  }

  if (grantType === "refresh_token") {
    const refreshToken = params.refresh_token ?? "";
    const clientId = params.client_id ?? "";
    const resource = params.resource ?? "";
    if (!refreshToken || !clientId) {
      return oauthErrorJson("invalid_request", "refresh_token and client_id are required", 400);
    }
    if (!(await verifyClientSecretIfNeeded(repo, clientId, params.client_secret))) {
      return oauthErrorJson("invalid_client", "Client authentication failed", 401);
    }

    const payload = verifyHmacToken("ms_rt_", refreshToken, signingKey);
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    if (
      !payload ||
      payload.typ !== "rt" ||
      payload.exp <= nowSec ||
      payload.ver !== currentVersion ||
      payload.aud !== expectedResource ||
      payload.cid !== clientId ||
      payload.sub !== ownerAccountId ||
      (resource && resource !== expectedResource)
    ) {
      return oauthErrorJson("invalid_grant", "Invalid or expired refresh_token", 400);
    }

    let nextGen = 0;
    let replayDetected = false;
    let sessionMissing = false;
    const nowIso = new Date(nowMs).toISOString();

    const casOutcome = await mutateSessionsCas(repo, ownerAccountId, (sessions) => {
      const idx = sessions.findIndex((s) => s.sid === payload.sid);
      if (idx === -1) {
        sessionMissing = true;
        return { next: sessions, changed: false };
      }
      const session = sessions[idx]!;
      if ((session.ver ?? 1) !== currentVersion) {
        sessionMissing = true;
        return { next: sessions.filter((s) => s.sid !== payload.sid), changed: true };
      }
      if (payload.gen !== session.gen) {
        // Replay detected: revoke this session immediately!
        replayDetected = true;
        return {
          next: sessions.filter((s) => s.sid !== payload.sid),
          changed: true,
        };
      }
      replayDetected = false;
      sessionMissing = false;
      nextGen = session.gen + 1;
      const updated: McpOAuthSessionRecord = {
        ...session,
        gen: nextGen,
        lastUsedAt: nowIso,
      };
      const copy = [...sessions];
      copy[idx] = updated;
      return { next: copy, changed: true };
    });

    if (!casOutcome.ok) {
      return oauthErrorJson("server_error", "Could not rotate OAuth session", 500);
    }
    if (sessionMissing || replayDetected || nextGen < 1) {
      return oauthErrorJson("invalid_grant", "Refresh token revoked or replayed", 400);
    }

    const newAccessToken = signHmacToken(
      "ms_at_",
      {
        typ: "at",
        sub: ownerAccountId,
        cid: payload.cid,
        sid: payload.sid,
        gen: nextGen,
        iss: canonicalOrigin,
        aud: expectedResource,
        scope: payload.scope,
        ver: currentVersion,
        iat: nowSec,
        exp: nowSec + ACCESS_TOKEN_TTL_SEC,
      },
      signingKey,
    );
    const newRefreshToken = signHmacToken(
      "ms_rt_",
      {
        typ: "rt",
        sub: ownerAccountId,
        cid: payload.cid,
        sid: payload.sid,
        gen: nextGen,
        iss: canonicalOrigin,
        aud: expectedResource,
        scope: payload.scope,
        ver: currentVersion,
        iat: nowSec,
        exp: nowSec + REFRESH_TOKEN_TTL_SEC,
      },
      signingKey,
    );

    return jsonNoStore({
      access_token: newAccessToken,
      refresh_token: newRefreshToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SEC,
      scope: payload.scope,
    });
  }

  return oauthErrorJson("unsupported_grant_type", `Unsupported grant_type: ${grantType}`, 400);
}

/** Verify an OAuth 2.1 `ms_at_*` access token against signing key, audience, version, owner, and live session. */
export async function verifyMcpOAuthAccessToken(
  token: string,
  canonicalOrigin: string,
  repo: Pick<WorkflowRepository, "getSetting" | "getAccountSetting" | "listAccounts">,
): Promise<
  | { ok: true; accountId: string; sessionId: string; clientId: string }
  | { ok: false; error: string }
> {
  const signingKey = await getExistingSigningKey(repo);
  if (!signingKey) {
    return { ok: false, error: "missing signing key" };
  }
  const payload = verifyHmacToken("ms_at_", token, signingKey);
  if (!payload || payload.typ !== "at") {
    return { ok: false, error: "invalid access token" };
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (payload.exp <= nowSec) {
    return { ok: false, error: "access token expired" };
  }
  const expectedResource = canonicalMcpResourceUri(canonicalOrigin);
  if (payload.aud !== expectedResource) {
    return { ok: false, error: "audience mismatch" };
  }
  const currentVersion = await getMcpOAuthTokenVersion(repo);
  if (payload.ver !== currentVersion) {
    return { ok: false, error: "token version revoked" };
  }
  const accounts = await repo.listAccounts();
  const owner = accounts.find((a) => a.isOwner);
  if (!owner || payload.sub !== owner.id) {
    return { ok: false, error: "subject is not owner" };
  }
  const sessions = parseStoredSessions(
    await repo.getAccountSetting(owner.id, MCP_OAUTH_SESSIONS_KEY),
  );
  const activeSession = sessions.find(
    (s) => s.sid === payload.sid && (s.ver ?? 1) === currentVersion,
  );
  if (!activeSession) {
    return { ok: false, error: "session revoked" };
  }
  return {
    ok: true,
    accountId: owner.id,
    sessionId: payload.sid,
    clientId: payload.cid,
  };
}
