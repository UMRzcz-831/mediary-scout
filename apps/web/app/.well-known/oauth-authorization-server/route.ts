import { connection, NextResponse, type NextRequest } from "next/server";
import { isOAuthAvailable } from "../../../lib/mcp/oauth";
import { resolveCanonicalMcpOrigin } from "../../../lib/mcp/origin";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  await connection();
  if (!(await isOAuthAvailable())) {
    return NextResponse.json(
      { error: "not_found" },
      { status: 404, headers: { "Cache-Control": "no-store" } },
    );
  }
  const origin = await resolveCanonicalMcpOrigin(request);
  return NextResponse.json(
    {
      issuer: origin,
      authorization_endpoint: `${origin}/api/mcp/oauth/authorize`,
      token_endpoint: `${origin}/api/mcp/oauth/token`,
      registration_endpoint: `${origin}/api/mcp/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      scopes_supported: ["mcp"],
      client_id_metadata_document_supported: true,
    },
    {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    },
  );
}
