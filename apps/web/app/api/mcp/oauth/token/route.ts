import { connection, type NextRequest } from "next/server";
import { handleOAuthToken } from "../../../../../lib/mcp/oauth";

export const runtime = "nodejs";

export async function POST(request: NextRequest) {
  await connection();
  return handleOAuthToken(request);
}
