import { connection, NextResponse, type NextRequest } from "next/server";
import { getActivityRunDetail } from "../../../../lib/activity-detail";
import { ensureDemoSeeded, getWorkflowRepository, resolveGlobalWorkspace } from "../../../../lib/workflow-runtime";

/**
 * On-demand detail endpoint for an expanded activity card: returns stage
 * progression, persisted AgentStep timeline, transfer attempts, and audit events,
 * strictly scoped to the active account & drive (`?w`).
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ runId: string }> },
) {
  await connection();
  const { runId } = await context.params;
  const trimmedRunId = runId?.trim() ?? "";
  if (!trimmedRunId) {
    return NextResponse.json({ error: "runId required" }, { status: 400 });
  }
  const repository = getWorkflowRepository();
  await ensureDemoSeeded(repository);
  const { accountId, connectedStorageId } = await resolveGlobalWorkspace(
    request.nextUrl.searchParams.get("w") ?? undefined,
  );
  const detail = await getActivityRunDetail({
    repository,
    runId: trimmedRunId,
    accountId,
    connectedStorageId,
  });
  if (!detail) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  return NextResponse.json(detail);
}
