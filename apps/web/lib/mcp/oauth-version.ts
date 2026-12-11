import type { WorkflowRepository } from "@media-track/workflow";

export const MCP_OAUTH_TOKEN_VERSION_KEY = "mcp_oauth_token_version";
export const MCP_OAUTH_SESSIONS_KEY = "mcp_oauth_sessions";

/** Read the current global OAuth token version (defaults to 1). */
export async function getMcpOAuthTokenVersion(
  repo: Pick<WorkflowRepository, "getSetting">,
): Promise<number> {
  const raw = (await repo.getSetting(MCP_OAUTH_TOKEN_VERSION_KEY))?.trim();
  const parsed = raw ? Number(raw) : NaN;
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : 1;
}

/**
 * Bump the global MCP OAuth token version and clear tracked OAuth sessions.
 * Called on password change/clear and manual revocation so previously issued
 * OAuth access & refresh tokens become invalid immediately.
 */
export async function bumpMcpOAuthTokenVersion(
  repo: Pick<WorkflowRepository, "getSetting" | "setSetting" | "deleteSetting">,
): Promise<number> {
  const current = await getMcpOAuthTokenVersion(repo);
  const next = current + 1;
  await repo.setSetting(MCP_OAUTH_TOKEN_VERSION_KEY, String(next));
  await repo.deleteSetting(MCP_OAUTH_SESSIONS_KEY);
  return next;
}
