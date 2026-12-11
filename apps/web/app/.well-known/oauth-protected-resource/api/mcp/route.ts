import { connection, NextResponse, type NextRequest } from "next/server";
import { isOAuthAvailable } from "../../../../../lib/mcp/oauth";
import { canonicalMcpResourceUri, resolveCanonicalMcpOrigin } from "../../../../../lib/mcp/origin";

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
      resource: canonicalMcpResourceUri(origin),
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp"],
    },
    {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    },
  );
}
