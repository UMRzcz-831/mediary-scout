import { connection, type NextRequest } from "next/server";
import {
  handleOAuthAuthorizeGet,
  handleOAuthAuthorizePost,
} from "../../../../../lib/mcp/oauth";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  await connection();
  return handleOAuthAuthorizeGet(request);
}

export async function POST(request: NextRequest) {
  await connection();
  return handleOAuthAuthorizePost(request);
}
