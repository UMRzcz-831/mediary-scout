import { describe, expect, it } from "vitest";
import { GuangYaStorageExecutor, type GuangYaStorageClient, type GuangYaStorageItem } from "../src/guangya-storage-executor.js";
import type { GuangYaTaskStatus } from "../src/guangya-client.js";

function createFakeGuangYaClient(options?: {
  onCreateTask?: (input: { url: string; parentId: string; newName: string }) => string | Promise<string>;
  onListTask?: (taskIds: string[], pollCount: number) => GuangYaTaskStatus[] | Promise<GuangYaTaskStatus[]>;
  filesByDir?: Record<string, GuangYaStorageItem[]>;
}) {
  let taskCounter = 0;
  let pollCounter = 0;
  let listFilesCalls = 0;
  const listTaskCalls: string[][] = [];
  const createTaskCalls: Array<{ url: string; parentId: string; newName: string }> = [];
  const filesByDir = options?.filesByDir ?? {};

  const client: GuangYaStorageClient = {
    listFiles: async (parentId) => {
      listFilesCalls += 1;
      return filesByDir[parentId] ?? [];
    },
    createDir: async () => "dir_new",
    renameFile: async () => {},
    deleteFiles: async () => {},
    moveFiles: async () => {},
    resolveRes: async () => ({ fileTree: [], infoHash: "" }),
    createTask: async (input) => {
      createTaskCalls.push({ url: input.url, parentId: input.parentId, newName: input.newName });
      if (options?.onCreateTask) {
        return options.onCreateTask(input);
      }
      taskCounter += 1;
      return `task_${taskCounter}`;
    },
    listTask: async (taskIds) => {
      pollCounter += 1;
      listTaskCalls.push([...taskIds]);
      if (options?.onListTask) {
        return options.onListTask(taskIds, pollCounter);
      }
      return taskIds.map((taskId, idx) => ({
        taskId,
        status: 2,
        fileId: `file_${idx + 1}`,
      }));
    },
  };

  return {
    client,
    stats: () => ({ listFilesCalls, listTaskCalls, createTaskCalls }),
  };
}

describe("GuangYaStorageExecutor.transferSubtitleUrls", () => {
  it("submits all valid files, polls listTask together, confirms with one listFiles call, and preserves input order", async () => {
    const filesInDir: GuangYaStorageItem[] = [
      { fileId: "f_ep1", parentId: "staging", fileName: "ep1.ass", fileSize: 1024, resType: 1 },
      { fileId: "f_ep3", parentId: "staging", fileName: "ep3.srt", fileSize: 1024, resType: 1 },
    ];
    const { client, stats } = createFakeGuangYaClient({
      filesByDir: { staging: filesInDir },
      onCreateTask: ({ newName }) => {
        if (newName === "ep2_fail.ass") throw new Error("create rejected");
        return `task_${newName}`;
      },
      onListTask: (taskIds, pollCount) => {
        if (pollCount === 1) {
          return [
            { taskId: "task_ep1.ass", status: 2, fileId: "f_ep1" },
            { taskId: "task_ep3.srt", status: 1, fileId: "" },
          ];
        }
        return taskIds.map((taskId) =>
          taskId === "task_ep3.srt" ? { taskId, status: 2, fileId: "f_ep3" } : { taskId, status: 2, fileId: "" },
        );
      },
    });

    const executor = new GuangYaStorageExecutor({
      client,
      writeScopeDirectoryIds: ["staging"],
      subtitleTaskPollMaxPolls: 3,
      subtitleTaskPollIntervalMs: 0,
    });

    const attempts = await executor.transferSubtitleUrls({
      directoryId: "staging",
      workflowRunId: "run_1",
      files: [
        { url: "https://assrt.net/1.ass", filename: "ep1.ass" },
        { url: "https://assrt.net/bad.ass", filename: "dir/bad.ass" },
        { url: "https://assrt.net/2.ass", filename: "ep2_fail.ass" },
        { url: "https://assrt.net/3.srt", filename: "ep3.srt" },
      ],
    });

    expect(attempts).toHaveLength(4);
    expect(attempts[0]).toMatchObject({
      id: "run_1_subtitle_1",
      candidateId: "subtitle:ep1.ass",
      status: "succeeded",
      materializedFileIds: ["f_ep1"],
    });
    expect(attempts[1]).toMatchObject({
      id: "run_1_subtitle_2",
      candidateId: "subtitle:invalid_name_2",
      status: "failed",
    });
    expect(attempts[1]!.providerMessage).toContain("SUBTITLE_INVALID_FILENAME");
    expect(attempts[2]).toMatchObject({
      id: "run_1_subtitle_3",
      candidateId: "subtitle:ep2_fail.ass",
      status: "failed",
      providerMessage: "create rejected",
    });
    expect(attempts[3]).toMatchObject({
      id: "run_1_subtitle_4",
      candidateId: "subtitle:ep3.srt",
      status: "succeeded",
      materializedFileIds: ["f_ep3"],
    });

    const s = stats();
    expect(s.listFilesCalls).toBe(1);
    expect(s.listTaskCalls).toEqual([
      ["task_ep1.ass", "task_ep3.srt"],
      ["task_ep3.srt"],
    ]);
  });

  it("fails invalid filenames softly without calling assertWithinWriteScope when all filenames are invalid", async () => {
    const { client, stats } = createFakeGuangYaClient();
    const executor = new GuangYaStorageExecutor({
      client,
      writeScopeDirectoryIds: ["only_scope"],
      subtitleTaskPollMaxPolls: 2,
      subtitleTaskPollIntervalMs: 0,
    });

    const attempts = await executor.transferSubtitleUrls({
      directoryId: "outside_scope",
      workflowRunId: "run_2",
      files: [{ url: "https://assrt.net/a.ass", filename: "sub/a.ass" }],
    });

    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.status).toBe("failed");
    expect(attempts[0]!.providerMessage).toContain("SUBTITLE_INVALID_FILENAME");
    expect(stats().createTaskCalls).toHaveLength(0);
  });

  it("reports no_target_change when task finishes with fileId missing from target directory", async () => {
    const { client } = createFakeGuangYaClient({
      filesByDir: { staging: [] },
      onListTask: () => [{ taskId: "task_1", status: 2, fileId: "missing_id" }],
    });
    const executor = new GuangYaStorageExecutor({
      client,
      writeScopeDirectoryIds: ["staging"],
      subtitleTaskPollMaxPolls: 2,
      subtitleTaskPollIntervalMs: 0,
    });

    const single = await executor.transferSubtitleUrl({
      url: "https://assrt.net/1.ass",
      filename: "1.ass",
      directoryId: "staging",
      workflowRunId: "run_3",
    });

    expect(single.status).toBe("no_target_change");
    expect(single.providerMessage).toContain("fileId 不在目标目录");
    expect(single.materializedFileIds).toEqual([]);
  });
});
