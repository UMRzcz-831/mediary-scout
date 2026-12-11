import type { NextRequest } from "next/server";
import { getAgentApiToken, verifyAgentApiToken } from "../agent-api/auth";
import { getOwnerAccountId } from "../agent-api/owner";
import { hasLoginPassword, getWorkflowRepository } from "../workflow-runtime";
import { verifyMcpOAuthAccessToken } from "./oauth";

export type McpAuthResult =
  | { ok: true; mode: "static_bearer"; accountId: string }
  | { ok: true; mode: "oauth"; accountId: string; sessionId: string; clientId: string }
  | { ok: false; status: 401 | 404; headers: Record<string, string>; error: string };

function extractBearerToken(authHeader: string | null): string | null {
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

/**
 * Adaptive Dual-Auth gate for `/api/mcp`:
 * - Stealth 404 when neither Static Bearer nor OAuth (owner login password) is configured.
 * - Accepts configured Static Bearer token (constant-time SHA-256 compare).
 * - Accepts OAuth 2.1 `ms_at_*` access token when owner login password is set.
 * - Otherwise returns 401 with `WWW-Authenticate` advertising RFC 9728 metadata iff OAuth is active.
 */
export async function authenticateMcpRequest(
  request: NextRequest | Request,
  canonicalOrigin: string,
): Promise<McpAuthResult> {
  const [staticToken, passwordState] = await Promise.all([
    getAgentApiToken(),
    hasLoginPassword(),
  ]);
  const oauthActive = passwordState === true;

  if (!staticToken && !oauthActive) {
    return {
      ok: false,
      status: 404,
      headers: { "Cache-Control": "no-store" },
      error: "not found",
    };
  }

  const authHeader = request.headers.get("authorization");

  if (staticToken && (await verifyAgentApiToken(authHeader))) {
    const ownerAccountId = await getOwnerAccountId();
    return {
      ok: true,
      mode: "static_bearer",
      accountId: ownerAccountId,
    };
  }

  const bearer = extractBearerToken(authHeader);
  if (oauthActive && bearer && bearer.startsWith("ms_at_")) {
    const verified = await verifyMcpOAuthAccessToken(
      bearer,
      canonicalOrigin,
      getWorkflowRepository(),
    );
    if (verified.ok) {
      return {
        ok: true,
        mode: "oauth",
        accountId: verified.accountId,
        sessionId: verified.sessionId,
        clientId: verified.clientId,
      };
    }
  }

  const wwwAuthenticate = oauthActive
    ? `Bearer resource_metadata="${canonicalOrigin}/.well-known/oauth-protected-resource/api/mcp", scope="mcp"`
    : "Bearer";

  return {
    ok: false,
    status: 401,
    headers: {
      "WWW-Authenticate": wwwAuthenticate,
      "Cache-Control": "no-store",
    },
    error: "unauthorized",
  };
}
