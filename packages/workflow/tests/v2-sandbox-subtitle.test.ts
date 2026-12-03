import { describe, expect, it } from "vitest";
import { SUBTITLE_RENEWAL_CHUNK_SIZE, TaskSandbox } from "../src/acquisition-v2/sandbox.js";
import { selectPreferredSubtitleVariants } from "../src/acquisition-v2/subtitle-renewal.js";
import { FakeResourceProviderV2 } from "../src/acquisition-v2/fake-provider.js";
import { Storage115Simulator, type TransferAttemptResult } from "../src/acquisition-v2/storage-115-simulator.js";
import { Pan115AuthError } from "../src/pan115-cookie-client.js";
import type { AssrtCandidate, AssrtSubtitleFile } from "../src/subtitle-provider.js";
import { buildSandboxToolSet } from "../src/acquisition-v2/agent-loop.js";
import { STAGING_RECOVERY_PROMPT } from "../src/acquisition-v2/task-agents.js";

/** The provider object shape primeSubtitleSnapshot takes. */
type FakeAssrtProvider = {
  search(keyword: string): Promise<AssrtCandidate[]>;
  detail(id: number): Promise<AssrtSubtitleFile[]>;
};

function makeAssrtProvider(
  searchResults: AssrtCandidate[],
  detailByCandidate: Record<number, AssrtSubtitleFile[]>,
  spy?: { searchCalls?: number; detailCalls?: number },
): FakeAssrtProvider {
  return {
    search: async (_keyword: string) => {
      spy?.searchCalls !== undefined && (spy.searchCalls += 1);
      return searchResults;
    },
    detail: async (id: number) => {
      spy?.detailCalls !== undefined && (spy.detailCalls += 1);
      return detailByCandidate[id] ?? [];
    },
  };
}

/** Build a TaskSandbox wired to a fake video provider + sim storage. assrt is NOT
 *  passed at construction — it goes to primeSubtitleSnapshot per-test. */
async function createSubtitleSandbox() {
  const provider = new FakeResourceProviderV2({ results: { title: [] } });
  const storage = new Storage115Simulator({ packs: {} });
  const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
  const targetSeasonDirectoryId = await storage.createDirectory({ name: "Season 1", parentId: "root" });
  const sandbox = new TaskSandbox({
    provider,
    storage,
    stagingDirectoryId,
    targetSeasonDirectoryIds: { 1: targetSeasonDirectoryId },
    need: ["S01E01"],
  });
  return { sandbox, stagingDirectoryId, targetSeasonDirectoryId };
}

describe("subtitle snapshot pre-warming + view", () => {
  it("primeSubtitleSnapshot pre-warms assrt candidates, viewSubtitleSnapshot renders them", async () => {
    const { sandbox } = await createSubtitleSandbox();
    const provider = makeAssrtProvider(
      [{ id: 713570, title: "绝命毒师 第二季 · Breaking.Bad.S02", lang: "英 简 双语" }],
      {},
    );

    await sandbox.primeSubtitleSnapshot("绝命毒师", provider);

    const snap = sandbox.viewSubtitleSnapshot();
    expect(snap.document).toContain("713570");
    expect(snap.document).toContain("绝命毒师 第二季");
    expect(snap.candidateCount).toBe(1);
  });

  it("viewSubtitleSnapshot before any pre-warm returns an empty doc", async () => {
    const { sandbox } = await createSubtitleSandbox();
    const snap = sandbox.viewSubtitleSnapshot();
    expect(snap.candidateCount).toBe(0);
    expect(snap.document).toMatch(/no subtitle|无字幕|empty|未预热/i);
  });

  it("viewSubtitleSnapshot is free + repeatable (no provider re-hit)", async () => {
    const { sandbox } = await createSubtitleSandbox();
    const spy = { searchCalls: 0, detailCalls: 0 };
    const provider = makeAssrtProvider([{ id: 1, title: "x", lang: "" }], {}, spy);

    await sandbox.primeSubtitleSnapshot("k", provider);
    const searchCallsAfterPrime = spy.searchCalls;

    sandbox.viewSubtitleSnapshot();
    sandbox.viewSubtitleSnapshot();
    expect(spy.searchCalls).toBe(searchCallsAfterPrime); // view never re-hits search
  });
});

describe("transferSubtitle", () => {
  it("renews detail before each later chunk and never reuses the old URLs", async () => {
    const provider = new FakeResourceProviderV2({ results: { title: [] } });
    const storage = new Storage115Simulator({ packs: {} });
    const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
    const files = Array.from({ length: SUBTITLE_RENEWAL_CHUNK_SIZE + 1 }, (_, index) => ({
      filename: `Show.S01E${String(index + 1).padStart(2, "0")}.ass`,
      url: `https://assrt.test/old/${index}`,
    }));
    const freshFiles = files.map((file, index) => ({ ...file, url: `https://assrt.test/fresh/${index}` }));
    let detailCalls = 0;
    const batches: Array<Array<{ filename: string; url: string }>> = [];
    storage.transferSubtitleUrls = async (input) => {
      batches.push(input.files);
      return input.files.map((file, index) => ({
        filename: file.filename,
        status: "succeeded" as const,
        materializedFileIds: [`f-${batches.length}-${index}`],
      }));
    };
    const assrt = makeAssrtProvider(
      [{ id: 713570, title: "Show", lang: "简" }],
      {},
    );
    assrt.detail = async () => {
      detailCalls += 1;
      return detailCalls === 1 ? files : freshFiles;
    };
    const sandbox = new TaskSandbox({ provider, storage, stagingDirectoryId, targetSeasonDirectoryIds: {}, need: [] });
    await sandbox.primeSubtitleSnapshot("Show", assrt);

    const result = await sandbox.transferSubtitle({ candidateId: 713570 });

    expect(result.status).toBe("succeeded");
    expect(detailCalls).toBe(2);
    expect(batches).toHaveLength(2);
    expect(batches[0]).toHaveLength(SUBTITLE_RENEWAL_CHUNK_SIZE);
    expect(batches[1]).toHaveLength(1);
    expect(batches[0]!.every((file) => file.url.includes("/old/"))).toBe(true);
    expect(batches[1]![0]!.url).toBe("https://assrt.test/fresh/24");
    expect(JSON.stringify(result)).not.toContain("https://assrt.test/");
    expect(result.chunksProcessed).toBe(2);
    expect(result.chunksTotal).toBe(2);
    expect(result.chunkDiagnostics).toEqual([
      expect.objectContaining({ chunkNumber: 1, requestedCount: SUBTITLE_RENEWAL_CHUNK_SIZE, detailRefreshed: false }),
      expect.objectContaining({ chunkNumber: 2, requestedCount: 1, detailRefreshed: true }),
    ]);
  });

  it("keeps duplicate names in separate adapter calls when they straddle a chunk boundary", async () => {
    const provider = new FakeResourceProviderV2({ results: { title: [] } });
    const storage = new Storage115Simulator({ packs: {} });
    const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
    const files = [
      ...Array.from({ length: SUBTITLE_RENEWAL_CHUNK_SIZE - 1 }, (_, index) => ({
        filename: `Show.S01E${String(index + 1).padStart(2, "0")}.ass`,
        url: `https://assrt.test/old/${index}`,
      })),
      { filename: "Show.S01E24.ass", url: "https://assrt.test/old/twin-a" },
      { filename: "Show.S01E24.ass", url: "https://assrt.test/old/twin-b" },
    ];
    const batches: string[][] = [];
    storage.transferSubtitleUrls = async (input) => {
      batches.push(input.files.map((file) => file.filename));
      return input.files.map((file, index) => ({
        filename: file.filename,
        status: "succeeded" as const,
        materializedFileIds: [`f-${batches.length}-${index}`],
      }));
    };
    let detailCalls = 0;
    const assrt = makeAssrtProvider([{ id: 24, title: "Show", lang: "简" }], {});
    assrt.detail = async () => {
      detailCalls += 1;
      return files.map((file, index) => ({ ...file, url: `https://assrt.test/${detailCalls}/${index}` }));
    };
    const sandbox = new TaskSandbox({ provider, storage, stagingDirectoryId, targetSeasonDirectoryIds: {}, need: [] });
    await sandbox.primeSubtitleSnapshot("Show", assrt);

    await sandbox.transferSubtitle({ candidateId: 24 });

    expect(batches).toHaveLength(2);
    expect(batches[0]).toHaveLength(SUBTITLE_RENEWAL_CHUNK_SIZE);
    expect(batches[1]).toEqual(["Show.S01E24.ass"]);
    expect(new Set(batches[0]).size).toBe(batches[0]!.length);
    expect(batches[1]![0]).toBe("Show.S01E24.ass");
  });

  it("preserves the three-failure circuit across chunk boundaries", async () => {
    const provider = new FakeResourceProviderV2({ results: { title: [] } });
    const storage = new Storage115Simulator({ packs: {} });
    const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
    const files = Array.from({ length: SUBTITLE_RENEWAL_CHUNK_SIZE + 2 }, (_, index) => ({
      filename: `Show.S01E${String(index + 1).padStart(2, "0")}.ass`,
      url: `https://assrt.test/old/${index}`,
    }));
    const batches: string[][] = [];
    storage.transferSubtitleUrls = async (input) => {
      batches.push(input.files.map((file) => file.filename));
      return input.files.map((file, index) => ({
        filename: file.filename,
        status: batches.length === 1 && index < input.files.length - 2 ? ("succeeded" as const) : ("failed" as const),
        materializedFileIds: [],
        providerMessage: "temporary landing failure",
      }));
    };
    const assrt = makeAssrtProvider([{ id: 25, title: "Show", lang: "简" }], { 25: files });
    const sandbox = new TaskSandbox({ provider, storage, stagingDirectoryId, targetSeasonDirectoryIds: {}, need: [] });
    await sandbox.primeSubtitleSnapshot("Show", assrt);

    const result = await sandbox.transferSubtitle({ candidateId: 25 });

    expect(batches).toHaveLength(2);
    expect(batches[1]).toHaveLength(1);
    expect(result.unattemptedCount).toBe(1);
    expect(result.chunksProcessed).toBeLessThanOrEqual(result.chunksTotal);
    expect(result.error).toContain("temporary landing failure");
  });

  it("stops after a refresh has no matching pending file and keeps earlier landings", async () => {
    const provider = new FakeResourceProviderV2({ results: { title: [] } });
    const storage = new Storage115Simulator({ packs: {} });
    const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
    const files = Array.from({ length: SUBTITLE_RENEWAL_CHUNK_SIZE + 1 }, (_, index) => ({
      filename: `Show.S01E${String(index + 1).padStart(2, "0")}.ass`,
      url: `https://assrt.test/old/${index}`,
    }));
    let detailCalls = 0;
    const batches: string[][] = [];
    storage.transferSubtitleUrls = async (input) => {
      batches.push(input.files.map((file) => file.filename));
      return input.files.map((file, index) => ({
        filename: file.filename,
        status: "succeeded" as const,
        materializedFileIds: [`f-${index}`],
        landedFilename: `landed-${file.filename}`,
      }));
    };
    const assrt = makeAssrtProvider([{ id: 22, title: "Show", lang: "简" }], {});
    assrt.detail = async () => {
      detailCalls += 1;
      return detailCalls === 1 ? files : files.slice(0, SUBTITLE_RENEWAL_CHUNK_SIZE);
    };
    const sandbox = new TaskSandbox({ provider, storage, stagingDirectoryId, targetSeasonDirectoryIds: {}, need: [] });
    await sandbox.primeSubtitleSnapshot("Show", assrt);

    const result = await sandbox.transferSubtitle({ candidateId: 22 });

    expect(result.status).toBe("succeeded");
    expect(result.landedFilenames).toHaveLength(SUBTITLE_RENEWAL_CHUNK_SIZE);
    expect(batches).toHaveLength(1);
    expect(detailCalls).toBe(2);
    expect(result.unattemptedCount).toBe(1);
    expect(result.error).toMatch(/续签|刷新|refresh|未匹配|missing/i);
    expect(result.chunkDiagnostics[1]).toMatchObject({
      requestedCount: 1,
      landedCount: 0,
      unlandedCount: 1,
    });
  });

  it("keeps earlier landings when a later detail refresh throws", async () => {
    const provider = new FakeResourceProviderV2({ results: { title: [] } });
    const storage = new Storage115Simulator({ packs: {} });
    const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
    const files = Array.from({ length: SUBTITLE_RENEWAL_CHUNK_SIZE + 1 }, (_, index) => ({
      filename: `Show.S01E${String(index + 1).padStart(2, "0")}.ass`,
      url: `https://assrt.test/old/${index}`,
    }));
    let detailCalls = 0;
    const batches: string[][] = [];
    storage.transferSubtitleUrls = async (input) => {
      batches.push(input.files.map((file) => file.filename));
      return input.files.map((file, index) => ({
        filename: file.filename,
        status: "succeeded" as const,
        materializedFileIds: [`f-${index}`],
      }));
    };
    const assrt = makeAssrtProvider([{ id: 23, title: "Show", lang: "简" }], {});
    assrt.detail = async () => {
      detailCalls += 1;
      if (detailCalls > 1) throw new Error("temporary assrt outage");
      return files;
    };
    const sandbox = new TaskSandbox({ provider, storage, stagingDirectoryId, targetSeasonDirectoryIds: {}, need: [] });
    await sandbox.primeSubtitleSnapshot("Show", assrt);

    const result = await sandbox.transferSubtitle({ candidateId: 23 });

    expect(result.status).toBe("succeeded");
    expect(result.landedFilenames).toHaveLength(SUBTITLE_RENEWAL_CHUNK_SIZE);
    expect(batches).toHaveLength(1);
    expect(detailCalls).toBe(2);
    expect(result.unattemptedCount).toBe(1);
    expect(result.error).toMatch(/续签|刷新|refresh/i);
    expect(result.chunkDiagnostics[1]).toMatchObject({ detailRefreshed: false });
  });

  it("resolves the candidate's detail filelist and hands the WHOLE package to storage.transferSubtitleUrls in ONE call", async () => {
    const provider = new FakeResourceProviderV2({ results: { title: [] } });
    class CountingBatch extends Storage115Simulator {
      batches: string[][] = [];
      override async transferSubtitleUrls(input: { files: Array<{ url: string; filename: string }>; intoDirectoryId: string }) {
        this.batches.push(input.files.map((f) => f.filename));
        return super.transferSubtitleUrls(input);
      }
    }
    const storage = new CountingBatch({ packs: {} });
    const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
    const sandbox = new TaskSandbox({ provider, storage, stagingDirectoryId, targetSeasonDirectoryIds: {}, need: [] });
    const files = [
      { filename: "Breaking.Bad.S02E01.ass", url: "http://file0.assrt.net/onthefly/713570/-/1/a.ass?api=1" },
      { filename: "Breaking.Bad.S02E02.ass", url: "http://file0.assrt.net/onthefly/713570/-/2/b.ass?api=1" },
    ];
    await sandbox.primeSubtitleSnapshot("BB", makeAssrtProvider([{ id: 713570, title: "BB S02", lang: "英 简 双语" }], { 713570: files }));

    const result = await sandbox.transferSubtitle({ candidateId: 713570 });

    expect(result.status).toBe("succeeded");
    expect(result.landedFilenames).toEqual(["Breaking.Bad.S02E01.ass", "Breaking.Bad.S02E02.ass"]);
    expect(storage.batches).toEqual([["Breaking.Bad.S02E01.ass", "Breaking.Bad.S02E02.ass"]]); // one call, whole package
  });

  // Storage owns soft-failing a LANDING; a dead credential is not one. It must ride
  // out of transferSubtitle so the run fails loud (and the worker freezes the drive)
  // instead of the agent being told the subtitles merely "didn't materialize".
  it("a brand auth error propagates out of transferSubtitle untouched (dead credential ≠ subtitle miss)", async () => {
    const provider = new FakeResourceProviderV2({ results: { title: [] } });
    class AuthFailingStorage extends Storage115Simulator {
      override async transferSubtitleUrls(_input: { files: Array<{ url: string; filename: string }>; intoDirectoryId: string }): Promise<never> {
        throw new Pan115AuthError("PAN115_AUTH_FAILED: cookie dead", 990001);
      }
    }
    const storage = new AuthFailingStorage({ packs: {} });
    const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
    const sandbox = new TaskSandbox({ provider, storage, stagingDirectoryId, targetSeasonDirectoryIds: {}, need: [] });
    await sandbox.primeSubtitleSnapshot(
      "BB",
      makeAssrtProvider([{ id: 713570, title: "BB S02", lang: "简" }], {
        713570: [{ filename: "Breaking.Bad.S02E01.ass", url: "http://file0.assrt.net/onthefly/713570/-/1/a.ass?api=1" }],
      }),
    );

    await expect(sandbox.transferSubtitle({ candidateId: 713570 })).rejects.toBeInstanceOf(Pan115AuthError);
  });

  it("throws when the candidate was not in the pre-warmed snapshot (no stale ids)", async () => {
    const { sandbox } = await createSubtitleSandbox();
    const provider = makeAssrtProvider([{ id: 1, title: "x", lang: "" }], {});
    await sandbox.primeSubtitleSnapshot("k", provider);

    await expect(sandbox.transferSubtitle({ candidateId: 999 })).rejects.toThrow(
      /not in.*subtitle.*snapshot|未.*预热/i,
    );
  });

  it("returns failed when the filelist is empty (detail miss)", async () => {
    const { sandbox } = await createSubtitleSandbox();
    const provider = makeAssrtProvider([{ id: 1, title: "x", lang: "" }], {}); // detail(1) -> []
    await sandbox.primeSubtitleSnapshot("k", provider);

    const result = await sandbox.transferSubtitle({ candidateId: 1 });
    expect(result.status).toBe("failed");
    expect(result.landedFilenames).toEqual([]);
  });

  it("partial success: lands the files that succeed, reports succeeded, surfaces the failure error", async () => {
    const provider = new FakeResourceProviderV2({ results: { title: [] } });
    const storage = new Storage115Simulator({ packs: {} });
    const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
    const targetSeasonDirectoryId = await storage.createDirectory({ name: "Season 1", parentId: "root" });
    const sandbox = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId,
      targetSeasonDirectoryIds: { 1: targetSeasonDirectoryId },
      need: ["S01E01"],
    });
    // Override the sim's subtitle landing: 1st file succeeds, 2nd fails.
    let call = 0;
    storage.transferSubtitleUrl = async (
      _input: { url: string; filename: string; intoDirectoryId: string },
    ): Promise<TransferAttemptResult> => {
      call += 1;
      if (call === 1) return { status: "succeeded", materializedFileIds: ["f1"] };
      return { status: "failed", materializedFileIds: [], providerMessage: "dead link" };
    };
    const files = [
      { filename: "Show.S01E01.ass", url: "http://file0.assrt.net/onthefly/1/-/1/a.ass?api=1" },
      { filename: "Show.S01E02.ass", url: "http://file0.assrt.net/onthefly/1/-/2/b.ass?api=1" },
    ];
    const assrtProvider = makeAssrtProvider([{ id: 500, title: "Show", lang: "简体" }], { 500: files });
    await sandbox.primeSubtitleSnapshot("Show", assrtProvider);

    const result = await sandbox.transferSubtitle({ candidateId: 500 });

    expect(result.status).toBe("succeeded"); // at least one landed
    expect(result.landedFilenames).toEqual(["Show.S01E01.ass"]); // only the one that landed
    expect(result.error).toBe("dead link"); // the failure's message surfaced
  });

  it("reports the name each subtitle ACTUALLY landed under (123 lands a taken name as name(1).ext), falling back to the package filename", async () => {
    const provider = new FakeResourceProviderV2({ results: { title: [] } });
    const storage = new Storage115Simulator({ packs: {} });
    const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
    storage.transferSubtitleUrls = async (input: { files: Array<{ url: string; filename: string }>; intoDirectoryId: string }) =>
      input.files.map((file, index) => ({
        filename: file.filename,
        status: "succeeded" as const,
        materializedFileIds: [`f${index}`],
        ...(index === 0 ? { landedFilename: "Show.S01E01(1).ass" } : {}),
      }));
    const sandbox = new TaskSandbox({ provider, storage, stagingDirectoryId, targetSeasonDirectoryIds: {}, need: [] });
    const files = [
      { filename: "Show.S01E01.ass", url: "http://x/1.ass" },
      { filename: "Show.S01E02.ass", url: "http://x/2.ass" },
    ];
    await sandbox.primeSubtitleSnapshot("t", makeAssrtProvider([{ id: 9, title: "t", lang: "" }], { 9: files }));

    const result = await sandbox.transferSubtitle({ candidateId: 9 });

    expect(result.landedFilenames).toEqual(["Show.S01E01(1).ass", "Show.S01E02.ass"]);
  });

  it("surfaces the LAST failed file's providerMessage as error (the adapter's abort message rides here)", async () => {
    const provider = new FakeResourceProviderV2({ results: { title: [] } });
    class Scripted extends Storage115Simulator {
      override async transferSubtitleUrl(input: { url: string; filename: string; intoDirectoryId: string }): Promise<TransferAttemptResult> {
        if (input.filename === "E0.ass") return { status: "failed", materializedFileIds: [], providerMessage: "first" };
        if (input.filename === "E2.ass") return { status: "failed", materializedFileIds: [], providerMessage: "已连续 3 个字幕文件落盘失败,提前中止(剩余 0 个未尝试)。" };
        return super.transferSubtitleUrl(input);
      }
    }
    const storage = new Scripted({ packs: {} });
    const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
    const sandbox = new TaskSandbox({ provider, storage, stagingDirectoryId, targetSeasonDirectoryIds: {}, need: [] });
    const files = Array.from({ length: 3 }, (_, i) => ({ filename: `E${i}.ass`, url: `http://x/${i}.ass` }));
    await sandbox.primeSubtitleSnapshot("t", makeAssrtProvider([{ id: 7, title: "t", lang: "" }], { 7: files }));

    const result = await sandbox.transferSubtitle({ candidateId: 7 });

    expect(result.status).toBe("succeeded"); // E1 landed
    expect(result.landedFilenames).toEqual(["E1.ass"]);
    expect(result.error).toMatch(/连续/);
  });

  it("a landing problem never surfaces as a throw: storage reports per-file failures and the tool returns status failed", async () => {
    const provider = new FakeResourceProviderV2({ results: { title: [] } });
    class AllFailing extends Storage115Simulator {
      override async transferSubtitleUrl(): Promise<TransferAttemptResult> {
        return { status: "failed", materializedFileIds: [], providerMessage: "WRITE_SCOPE_VIOLATION: refusing to transfer subtitle outside configured write scope" };
      }
    }
    const storage = new AllFailing({ packs: {} });
    const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
    const sandbox = new TaskSandbox({ provider, storage, stagingDirectoryId, targetSeasonDirectoryIds: {}, need: [] });
    const files = [{ filename: "E1.ass", url: "http://x/1.ass" }, { filename: "E2.ass", url: "http://x/2.ass" }];
    await sandbox.primeSubtitleSnapshot("t", makeAssrtProvider([{ id: 11, title: "t", lang: "" }], { 11: files }));

    const result = await sandbox.transferSubtitle({ candidateId: 11 });

    expect(result).toEqual({
      status: "failed",
      landedFilenames: [],
      error: "WRITE_SCOPE_VIOLATION: refusing to transfer subtitle outside configured write scope",
      chunksProcessed: 1,
      chunksTotal: 1,
      unattemptedCount: 0,
      chunkDiagnostics: [
        {
          chunkNumber: 1,
          requestedCount: 2,
          detailRefreshed: false,
          landedCount: 0,
          unlandedCount: 2,
          error: "WRITE_SCOPE_VIOLATION: refusing to transfer subtitle outside configured write scope",
        },
      ],
    });
  });
});

describe("renameSubtitle (batch, per-item guards)", () => {
  it("renames a landed subtitle to match its video (the ONE rename exception)", async () => {
    const { sandbox, storage, stagingDirectoryId } = await createSubtitleSandboxFull();
    const landed = (await storage.transferSubtitleUrl({ url: "http://x/a.ass", filename: "raw.ass", intoDirectoryId: stagingDirectoryId })).materializedFileIds[0]!;
    const out = await sandbox.renameSubtitle({ renames: [{ fileId: landed, newName: "The.Video.S02E01.ass" }] });
    expect(out.renamed).toEqual(["The.Video.S02E01.ass"]);
    expect(out.errors).toBeUndefined();
  });

  it("collects a per-item error for a fileId not in staging", async () => {
    const { sandbox } = await createSubtitleSandbox();
    const out = await sandbox.renameSubtitle({ renames: [{ fileId: "not-in-staging", newName: "x.ass" }] });
    expect(out.renamed).toEqual([]);
    expect(out.errors![0]!.error).toMatch(/NOT_IN_STAGING/i);
  });

  it("collects a per-item error for path separators in newName", async () => {
    const { sandbox, storage, stagingDirectoryId } = await createSubtitleSandboxFull();
    const landed = (await storage.transferSubtitleUrl({ url: "http://x/a.ass", filename: "raw.ass", intoDirectoryId: stagingDirectoryId })).materializedFileIds[0]!;
    const out = await sandbox.renameSubtitle({ renames: [{ fileId: landed, newName: "sub/Show.S01E01.ass" }] });
    expect(out.renamed).toEqual([]);
    expect(out.errors![0]!.error).toMatch(/path separator|INVALID_SUBTITLE_NAME/i);
  });

  it("collects a per-item error when newName drops the subtitle extension (disguise guard)", async () => {
    const { sandbox, storage, stagingDirectoryId } = await createSubtitleSandboxFull();
    const landed = (await storage.transferSubtitleUrl({ url: "http://x/a.ass", filename: "raw.ass", intoDirectoryId: stagingDirectoryId })).materializedFileIds[0]!;
    const out = await sandbox.renameSubtitle({ renames: [{ fileId: landed, newName: "Show.S01E01.mkv" }] });
    expect(out.renamed).toEqual([]);
    expect(out.errors![0]!.error).toMatch(/INVALID_SUBTITLE_NAME|subtitle extension/i);
  });

  it("collects a per-item error when the SOURCE is not a subtitle (videos stay un-renameable)", async () => {
    const { sandbox, storage, stagingDirectoryId } = await createSubtitleSandboxFull();
    const video = (await storage.transferSubtitleUrl({ url: "http://x/v.mkv", filename: "video.mkv", intoDirectoryId: stagingDirectoryId })).materializedFileIds[0]!;
    const out = await sandbox.renameSubtitle({ renames: [{ fileId: video, newName: "Show.S01E01.ass" }] });
    expect(out.renamed).toEqual([]);
    expect(out.errors![0]!.error).toMatch(/NOT_A_SUBTITLE|only subtitles/i);
  });
});

/** Like createSubtitleSandbox but also returns the storage + staging handle. */
async function createSubtitleSandboxFull() {
  const provider = new FakeResourceProviderV2({ results: { title: [] } });
  const storage = new Storage115Simulator({ packs: {} });
  const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
  const targetSeasonDirectoryId = await storage.createDirectory({ name: "Season 1", parentId: "root" });
  const sandbox = new TaskSandbox({
    provider,
    storage,
    stagingDirectoryId,
    targetSeasonDirectoryIds: { 1: targetSeasonDirectoryId },
    need: ["S01E01"],
  });
  return { sandbox, storage, stagingDirectoryId };
}

describe("buildSandboxToolSet renameSubtitle registration", () => {
  it("registers renameSubtitle only when options.subtitle is true", () => {
    const provider = new FakeResourceProviderV2({ results: { title: [] } });
    const storage = new Storage115Simulator({ packs: {} });
    const sandbox = new TaskSandbox({ provider, storage, stagingDirectoryId: "s", need: ["S01E01"] });
    expect("renameSubtitle" in buildSandboxToolSet(sandbox)).toBe(false);
    expect("renameSubtitle" in buildSandboxToolSet(sandbox, { subtitle: true })).toBe(true);
  });

  it("a recovery exposes renameSubtitle only, and a run without subtitles exposes none of the three", async () => {
    const provider = new FakeResourceProviderV2({ results: { title: [] } });
    const storage = new Storage115Simulator({ packs: {} });
    const stagingDirectoryId = await storage.createDirectory({ name: "staging-old", parentId: "root" });
    const landed = (
      await storage.transferSubtitleUrl({
        url: "http://x/a.ass",
        filename: "mismatch.ass",
        intoDirectoryId: stagingDirectoryId,
      })
    ).materializedFileIds[0]!;
    const sandbox = new TaskSandbox({ provider, storage, stagingDirectoryId, need: ["S01E05"] });
    const recovery = buildSandboxToolSet(sandbox, { stagingRecovery: true });
    expect("renameSubtitle" in recovery).toBe(true);
    expect("viewSubtitleSnapshot" in recovery).toBe(false);
    expect("transferSubtitle" in recovery).toBe(false);
    expect("searchResources" in recovery).toBe(false);
    expect("transferCandidate" in recovery).toBe(false);
    const plain = buildSandboxToolSet(sandbox);
    expect("renameSubtitle" in plain).toBe(false);
    expect("viewSubtitleSnapshot" in plain).toBe(false);
    expect("transferSubtitle" in plain).toBe(false);
    expect(STAGING_RECOVERY_PROMPT).toContain("renameSubtitle");

    const renamed = await (
      recovery["renameSubtitle"] as { execute: (args: { renames: Array<{ fileId: string; newName: string }> }) => Promise<{ renamed: string[] }> }
    ).execute({ renames: [{ fileId: landed, newName: "Show.S01E05.ass" }] });
    expect(renamed.renamed).toEqual(["Show.S01E05.ass"]);
    const tree = await storage.listTree({ directoryId: stagingDirectoryId });
    expect(tree.map((file) => file.path)).toEqual(["Show.S01E05.ass"]);
  });
});

describe("buildSandboxToolSet subtitle tool registration", () => {
  it("does NOT include viewSubtitleSnapshot/transferSubtitle by default", () => {
    const provider = new FakeResourceProviderV2({ results: { title: [] } });
    const storage = new Storage115Simulator({ packs: {} });
    const sandbox = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId: "s",
      need: ["S01E01"],
    });
    const tools = buildSandboxToolSet(sandbox);
    expect("viewSubtitleSnapshot" in tools).toBe(false);
    expect("transferSubtitle" in tools).toBe(false);
  });

  it("includes viewSubtitleSnapshot/transferSubtitle when options.subtitle is true", () => {
    const provider = new FakeResourceProviderV2({ results: { title: [] } });
    const storage = new Storage115Simulator({ packs: {} });
    const sandbox = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId: "s",
      need: ["S01E01"],
    });
    const tools = buildSandboxToolSet(sandbox, { subtitle: true });
    expect("viewSubtitleSnapshot" in tools).toBe(true);
    expect("transferSubtitle" in tools).toBe(true);
  });
});

describe("subtitle snapshot evidence", () => {
  it("viewSubtitleSnapshot renders vote score + release site so the agent can pick the community favorite", async () => {
    const { sandbox } = await createSubtitleSandbox();
    const provider = makeAssrtProvider(
      [{ id: 2, title: "BB S02", lang: "简", voteScore: 50, releaseSite: "YYeTs", uploadTime: "2023-05-01 12:00:00" }],
      {},
    );
    await sandbox.primeSubtitleSnapshot("BB", provider);
    const snap = sandbox.viewSubtitleSnapshot();
    expect(snap.document).toContain("★50");
    expect(snap.document).toContain("YYeTs");
  });
});

describe("transferSubtitle — non-subtitle files are filtered at the boundary", () => {
  it("lands only subtitle-extension files from a mixed filelist (readme/fonts skipped, no budget waste)", async () => {
    const provider = new FakeResourceProviderV2({ results: { title: [] } });
    class CountingStorage extends Storage115Simulator {
      calls: string[] = [];
      override async transferSubtitleUrl(input: { url: string; filename: string; intoDirectoryId: string }): Promise<TransferAttemptResult> {
        this.calls.push(input.filename);
        return super.transferSubtitleUrl(input);
      }
    }
    const storage = new CountingStorage({ packs: {} });
    const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
    const sandbox = new TaskSandbox({ provider, storage, stagingDirectoryId, targetSeasonDirectoryIds: {}, need: [] });
    const assrt = makeAssrtProvider(
      [{ id: 9, title: "t", lang: "简" }],
      { 9: [
        { filename: "Show.S01E01.ass", url: "http://x/1.ass" },
        { filename: "readme.txt", url: "http://x/readme.txt" },
        { filename: "fonts.zip", url: "http://x/fonts.zip" },
      ] },
    );
    await sandbox.primeSubtitleSnapshot("t", assrt);

    const result = await sandbox.transferSubtitle({ candidateId: 9 });

    expect(result.status).toBe("succeeded");
    expect(result.landedFilenames).toEqual(["Show.S01E01.ass"]);
    expect(storage.calls).toEqual(["Show.S01E01.ass"]); // txt/zip never hit 115
  });

  it("drops macOS AppleDouble `._*` twins (真机 2026-09-21: assrt 包里的 `._The Matrix Reloaded.2003.ass` 384B 落盘成垃圾)", async () => {
    const provider = new FakeResourceProviderV2({ results: { title: [] } });
    class Counting extends Storage115Simulator {
      seen: string[] = [];
      override async transferSubtitleUrls(input: { files: Array<{ url: string; filename: string }>; intoDirectoryId: string }) {
        this.seen.push(...input.files.map((f) => f.filename));
        return super.transferSubtitleUrls(input);
      }
    }
    const storage = new Counting({ packs: {} });
    const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
    const sandbox = new TaskSandbox({ provider, storage, stagingDirectoryId, targetSeasonDirectoryIds: {}, need: [] });
    await sandbox.primeSubtitleSnapshot(
      "t",
      makeAssrtProvider([{ id: 12, title: "t", lang: "简" }], {
        12: [
          { filename: "The Matrix Reloaded.2003.ass", url: "http://x/1.ass" },
          { filename: "._The Matrix Reloaded.2003.ass", url: "http://x/2.ass" },
        ],
      }),
    );

    const result = await sandbox.transferSubtitle({ candidateId: 12 });

    expect(result.status).toBe("succeeded");
    expect(result.landedFilenames).toEqual(["The Matrix Reloaded.2003.ass"]);
    expect(storage.seen).toEqual(["The Matrix Reloaded.2003.ass"]);
  });

  it("whole-package zip fallback → failed WITHOUT any storage call (a zip in staging is unusable junk)", async () => {
    const { sandbox } = await createSubtitleSandbox();
    const assrt = makeAssrtProvider(
      [{ id: 10, title: "t", lang: "简" }],
      { 10: [{ filename: "pack.zip", url: "http://x/pack.zip" }] },
    );
    await sandbox.primeSubtitleSnapshot("t", assrt);

    const result = await sandbox.transferSubtitle({ candidateId: 10 });

    expect(result.status).toBe("failed");
    expect(result.landedFilenames).toEqual([]);
    expect(result.error).toMatch(/压缩包|zip|字幕文件/i);
  });
});

describe("renameSubtitle — batch shape (压测发现:77 集逐文件改名导致规模崩塌)", () => {
  it("renames a whole batch in ONE call, per-item guards still enforced, one listTree for all", async () => {
    const provider = new FakeResourceProviderV2({ results: { title: [] } });
    class CountingListStorage extends Storage115Simulator {
      listTreeCalls = 0;
      override async listTree(input: { directoryId: string }) {
        this.listTreeCalls += 1;
        return super.listTree(input);
      }
    }
    const storage = new CountingListStorage({ packs: {} });
    const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
    // 直接放 3 个文件进 staging:2 个字幕 + 1 个视频
    const subA = (await storage.transferSubtitleUrl({ url: "http://x/a", filename: "ep01.ass", intoDirectoryId: stagingDirectoryId })).materializedFileIds[0]!;
    const subB = (await storage.transferSubtitleUrl({ url: "http://x/b", filename: "ep02.ass", intoDirectoryId: stagingDirectoryId })).materializedFileIds[0]!;
    const vid = (await storage.transferSubtitleUrl({ url: "http://x/v", filename: "ep01.mkv", intoDirectoryId: stagingDirectoryId })).materializedFileIds[0]!;
    const sandbox = new TaskSandbox({ provider, storage, stagingDirectoryId, targetSeasonDirectoryIds: {}, need: [] });
    storage.listTreeCalls = 0;

    const result = await sandbox.renameSubtitle({
      renames: [
        { fileId: subA, newName: "Show.S01E01.ass" },
        { fileId: subB, newName: "Show.S01E02.ass" },
        { fileId: vid, newName: "Show.S01E01.mkv" }, // 视频:守卫必须拦
      ],
    });

    expect(result.renamed).toEqual(["Show.S01E01.ass", "Show.S01E02.ass"]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors![0]!.error).toMatch(/NOT_A_SUBTITLE|only subtitles/i);
    expect(storage.listTreeCalls).toBe(1); // 整批一次 listTree,不逐文件烧预算
  });

  it("empty renames array is rejected loudly (agent must decide pairings first)", async () => {
    const { sandbox } = await createSubtitleSandbox();
    await expect(sandbox.renameSubtitle({ renames: [] })).rejects.toThrow(/empty|至少/i);
  });
});

describe("SANDBOX_CHECK_SUBTITLES_FIRST guard in multi-drive mode", () => {
  it("refuses transferring non-subtitle-capable channel (quark) before viewSubtitleSnapshot, allows magnet, and allows quark after viewing", async () => {
    const provider = new FakeResourceProviderV2({
      results: {
        Ted: [
          { id: "c_quark", title: "足球教练 第四季 中字", drive: "quark", driveLabel: "夸克" },
          { id: "c_magnet", title: "Ted.Lasso.S04.2160p", drive: "magnet", driveLabel: "磁力" },
        ],
      },
    });
    const storage = new Storage115Simulator({
      packs: {
        c_quark: { files: [{ path: "S04E01.mkv", sizeBytes: 100 }] },
        c_magnet: { files: [{ path: "Ted.Lasso.S04E01.mkv", sizeBytes: 100 }] },
      },
    });
    const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
    const seasonDir = await storage.createDirectory({ name: "Season 4", parentId: "root" });
    const sandbox = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId,
      targetSeasonDirectoryIds: { 4: seasonDir },
      need: ["S04E01"],
      subtitleCapableChannels: new Set(["guangya", "magnet"]),
    });
    const assrt = makeAssrtProvider([{ id: 733889, title: "足球教练 第四季", lang: "英 简 双语" }], {});
    await sandbox.primeSubtitleSnapshot("Ted Lasso", assrt);
    // System probe ({ recordViewed: false }) must NOT mark subtitle snapshot as viewed by agent.
    expect(sandbox.viewSubtitleSnapshot({ recordViewed: false }).candidateCount).toBe(1);

    const searchRes = await sandbox.searchResources("Ted");
    const snapId = searchRes.snapshot!.id;

    // Non-subtitle-capable channel (quark) is refused before viewSubtitleSnapshot()
    await expect(
      sandbox.transferCandidate({ snapshotId: snapId, candidateId: "c_quark" }),
    ).rejects.toThrow(/SANDBOX_CHECK_SUBTITLES_FIRST/);

    // Subtitle-capable channel (magnet) is NOT blocked
    const magRes = await sandbox.transferCandidate({ snapshotId: snapId, candidateId: "c_magnet" });
    expect(magRes.attempt.status).toBe("succeeded");

    // Once agent calls viewSubtitleSnapshot(), quark transfer is allowed (fallback path works)
    sandbox.viewSubtitleSnapshot();
    const quarkRes = await sandbox.transferCandidate({ snapshotId: snapId, candidateId: "c_quark" });
    expect(quarkRes.attempt.status).toBe("succeeded");
  });
});

describe("SANDBOX_TRY_PRIMARY_DRIVE_FIRST gate in multi-drive mode", () => {
  it("refuses jumping to quark without reason or with convenience excuse when matching primary-drive candidates exist", async () => {
    const provider = new FakeResourceProviderV2({
      results: {
        Ted: [
          { id: "c_quark", title: "足球教练 第四季 中字", drive: "quark", driveLabel: "夸克" },
          { id: "c_magnet", title: "Ted.Lasso.S04.2160p", drive: "magnet", driveLabel: "磁力", sizeBytes: 20 * 1024 ** 3 },
        ],
      },
    });
    const storage = new Storage115Simulator({
      packs: {
        c_quark: { files: [{ path: "S04E01.mkv", sizeBytes: 100 }] },
        c_magnet: { files: [{ path: "Ted.Lasso.S04E01.mkv", sizeBytes: 100 }] },
      },
    });
    const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
    const seasonDir = await storage.createDirectory({ name: "Season 4", parentId: "root" });
    const sandbox = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId,
      targetSeasonDirectoryIds: { 4: seasonDir },
      need: ["S04E01"],
      titleTerms: ["Ted Lasso", "足球教练"],
      subtitleCapableChannels: new Set(["guangya", "magnet"]),
      primaryDriveChannels: new Set(["guangya", "magnet"]),
      primaryDriveLabel: "光鸭云盘",
    });
    const assrt = makeAssrtProvider([{ id: 733889, title: "足球教练 第四季", lang: "英 简 双语" }], {});
    await sandbox.primeSubtitleSnapshot("Ted Lasso", assrt);
    sandbox.viewSubtitleSnapshot();
    const searchRes = await sandbox.searchResources("Ted");
    const snapId = searchRes.snapshot!.id;

    // 1. Jumping to quark without fallbackReason is refused
    await expect(
      sandbox.transferCandidate({ snapshotId: snapId, candidateId: "c_quark" }),
    ).rejects.toThrow(/SANDBOX_TRY_PRIMARY_DRIVE_FIRST/);

    // 2. Convenience excuse ("夸克自带内封字幕更方便") is also refused while assrt subs exist
    await expect(
      sandbox.transferCandidate({
        snapshotId: snapId,
        candidateId: "c_quark",
        fallbackReason: "夸克自带内封中字更方便一步到位",
      }),
    ).rejects.toThrow(/SANDBOX_TRY_PRIMARY_DRIVE_FIRST/);

    // 3. Trying the primary-drive candidate succeeds and unlocks fallback afterward
    const magRes = await sandbox.transferCandidate({ snapshotId: snapId, candidateId: "c_magnet" });
    expect(magRes.attempt.status).toBe("succeeded");

    const quarkAfter = await sandbox.transferCandidate({ snapshotId: snapId, candidateId: "c_quark" });
    expect(quarkAfter.attempt.status).toBe("succeeded");
  });

  it("allows genuine non-convenience fallbackReason and skips gate when no primary-drive candidate matches titleTerms", async () => {
    const provider = new FakeResourceProviderV2({
      results: {
        WithNoise: [
          { id: "c_quark", title: "足球教练 第四季 中字", drive: "quark", driveLabel: "夸克" },
          { id: "c_magnet_noise", title: "Unrelated.Show.S01.1080p", drive: "magnet", driveLabel: "磁力" },
        ],
        WithMatch: [
          { id: "c_quark2", title: "足球教练 第四季 中字", drive: "quark", driveLabel: "夸克" },
          { id: "c_magnet2", title: "Ted.Lasso.S03.1080p", drive: "magnet", driveLabel: "磁力" },
        ],
      },
    });
    const storage = new Storage115Simulator({
      packs: {
        c_quark: { files: [{ path: "S04E01.mkv", sizeBytes: 100 }] },
        c_quark2: { files: [{ path: "S04E02.mkv", sizeBytes: 100 }] },
      },
    });
    const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
    const seasonDir = await storage.createDirectory({ name: "Season 4", parentId: "root" });
    const sandbox = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId,
      targetSeasonDirectoryIds: { 4: seasonDir },
      need: ["S04E01", "S04E02"],
      titleTerms: ["Ted Lasso", "足球教练"],
      primaryDriveChannels: new Set(["guangya", "magnet"]),
      primaryDriveLabel: "光鸭云盘",
    });

    // No primary-drive candidate matches titleTerms -> gate does not fire
    const noiseSnap = await sandbox.searchResources("WithNoise");
    const r1 = await sandbox.transferCandidate({ snapshotId: noiseSnap.snapshot!.id, candidateId: "c_quark" });
    expect(r1.attempt.status).toBe("succeeded");

    // Genuine fallbackReason (e.g. wrong season on magnet) is allowed
    const matchSnap = await sandbox.searchResources("WithMatch");
    const r2 = await sandbox.transferCandidate({
      snapshotId: matchSnap.snapshot!.id,
      candidateId: "c_quark2",
      fallbackReason: "磁力候选中只有第3季资源，不包含第4季",
    });
    expect(r2.attempt.status).toBe("succeeded");
  });

  it("does NOT unlock Quark when primary drive throws a transport/setup error", async () => {
    const provider = new FakeResourceProviderV2({
      results: {
        Tulsa: [
          { id: "g1", title: "塔尔萨之王 S04", drive: "guangya", driveLabel: "光鸭" },
          { id: "m1", title: "Tulsa.King.S04.2160p", drive: "magnet", driveLabel: "磁力" },
          { id: "q1", title: "塔尔萨之王 第四季 中字", drive: "quark", driveLabel: "夸克" },
        ],
      },
    });
    const storage = new Storage115Simulator({
      packs: {
        q1: { files: [{ path: "S04E01.mkv", sizeBytes: 100 }] },
      },
    });
    const origTransfer = storage.transferCandidate.bind(storage);
    storage.transferCandidate = async (input) => {
      if (input.candidateId === "g1") {
        throw new Error("fetch failed");
      }
      return origTransfer(input);
    };
    const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
    const seasonDir = await storage.createDirectory({ name: "Season 4", parentId: "root" });
    const sandbox = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId,
      targetSeasonDirectoryIds: { 4: seasonDir },
      need: ["S04E01"],
      titleTerms: ["塔尔萨之王", "Tulsa King"],
      subtitleCapableChannels: new Set(["guangya", "magnet"]),
      primaryDriveChannels: new Set(["guangya", "magnet"]),
      primaryDriveLabel: "光鸭云盘",
    });
    const assrt = makeAssrtProvider([{ id: 800001, title: "塔尔萨之王 第四季", lang: "英 简 双语" }], {});
    await sandbox.primeSubtitleSnapshot("Tulsa King", assrt);
    sandbox.viewSubtitleSnapshot();
    const searchRes = await sandbox.searchResources("Tulsa");
    const snapId = searchRes.snapshot!.id;

    // Transport error thrown on g1
    await expect(
      sandbox.transferCandidate({ snapshotId: snapId, candidateId: "g1" }),
    ).rejects.toThrow("fetch failed");

    // Quark is still locked without a valid fallbackReason (and g1 remains in untriedPrimary)
    let gateError = "";
    try {
      await sandbox.transferCandidate({ snapshotId: snapId, candidateId: "q1" });
    } catch (err) {
      gateError = err instanceof Error ? err.message : String(err);
    }
    expect(gateError).toMatch(/SANDBOX_TRY_PRIMARY_DRIVE_FIRST/);
    expect(gateError).toContain("[g1]");
    expect(gateError).toContain("[m1]");

    // Convenience reason is also still refused
    await expect(
      sandbox.transferCandidate({
        snapshotId: snapId,
        candidateId: "q1",
        fallbackReason: "夸克自带内封字幕更省事",
      }),
    ).rejects.toThrow(/SANDBOX_TRY_PRIMARY_DRIVE_FIRST/);
  });

  it("after 1 failed primary attempt, still requires a 2nd untried primary attempt or a non-convenience fallbackReason", async () => {
    const provider = new FakeResourceProviderV2({
      results: {
        Tulsa: [
          { id: "g1", title: "塔尔萨之王 S04 分享1", drive: "guangya", driveLabel: "光鸭" },
          { id: "g2", title: "塔尔萨之王 S04 分享2", drive: "guangya", driveLabel: "光鸭" },
          { id: "m1", title: "Tulsa.King.S04.2160p", drive: "magnet", driveLabel: "磁力" },
          { id: "q1", title: "塔尔萨之王 第四季 中字", drive: "quark", driveLabel: "夸克" },
        ],
      },
    });
    const makeStorage = async () => {
      const storage = new Storage115Simulator({
        packs: {
          q1: { files: [{ path: "S04E01.mkv", sizeBytes: 100 }] },
        },
        failureMessages: {
          g1: "分享链接已过期",
          g2: "分享链接已取消",
        },
      });
      const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
      const seasonDir = await storage.createDirectory({ name: "Season 4", parentId: "root" });
      const sandbox = new TaskSandbox({
        provider,
        storage,
        stagingDirectoryId,
        targetSeasonDirectoryIds: { 4: seasonDir },
        need: ["S04E01"],
        titleTerms: ["塔尔萨之王", "Tulsa King"],
        subtitleCapableChannels: new Set(["guangya", "magnet"]),
        primaryDriveChannels: new Set(["guangya", "magnet"]),
        primaryDriveLabel: "光鸭云盘",
      });
      const assrt = makeAssrtProvider([{ id: 800001, title: "塔尔萨之王 第四季", lang: "英 简 双语" }], {});
      await sandbox.primeSubtitleSnapshot("Tulsa King", assrt);
      sandbox.viewSubtitleSnapshot();
      const searchRes = await sandbox.searchResources("Tulsa");
      return { sandbox, snapId: searchRes.snapshot!.id };
    };

    // Case A: 1 failed primary attempt -> retrying same id still leaves size=1, quark still blocked
    // until a 2nd distinct primary candidate is attempted
    {
      const { sandbox, snapId } = await makeStorage();
      const firstFail = await sandbox.transferCandidate({ snapshotId: snapId, candidateId: "g1" });
      expect(firstFail.attempt.status).toBe("failed");

      // Retrying the exact same g1 does not satisfy the 2-distinct-candidates threshold
      const retrySame = await sandbox.transferCandidate({ snapshotId: snapId, candidateId: "g1" });
      expect(retrySame.attempt.status).toBe("failed");

      let gateError = "";
      try {
        await sandbox.transferCandidate({ snapshotId: snapId, candidateId: "q1" });
      } catch (err) {
        gateError = err instanceof Error ? err.message : String(err);
      }
      expect(gateError).toMatch(/SANDBOX_TRY_PRIMARY_DRIVE_FIRST/);
      expect(gateError).not.toContain("[g1]");
      expect(gateError).toContain("[g2]");
      expect(gateError).toContain("[m1]");

      // Convenience excuse still refused
      await expect(
        sandbox.transferCandidate({
          snapshotId: snapId,
          candidateId: "q1",
          fallbackReason: "杜比DV一步到位",
        }),
      ).rejects.toThrow(/SANDBOX_TRY_PRIMARY_DRIVE_FIRST/);

      // Trying a 2nd untried primary candidate (g2) unlocks Quark even without fallbackReason
      const secondFail = await sandbox.transferCandidate({ snapshotId: snapId, candidateId: "g2" });
      expect(secondFail.attempt.status).toBe("failed");

      const quarkAfterTwo = await sandbox.transferCandidate({ snapshotId: snapId, candidateId: "q1" });
      expect(quarkAfterTwo.attempt.status).toBe("succeeded");
    }

    // Case B: 1 failed primary attempt + valid non-convenience fallbackReason is allowed
    {
      const { sandbox, snapId } = await makeStorage();
      const firstFail = await sandbox.transferCandidate({ snapshotId: snapId, candidateId: "g1" });
      expect(firstFail.attempt.status).toBe("failed");

      const quarkWithReason = await sandbox.transferCandidate({
        snapshotId: snapId,
        candidateId: "q1",
        fallbackReason: "g1光鸭分享已过期，其余优先盘候选均缺少第4季全集",
      });
      expect(quarkWithReason.attempt.status).toBe("succeeded");
    }
  });

  it("selectPreferredSubtitleVariants keeps 1 preferred variant per episode/movie and preserves identical twins", () => {
    const nineVariants = [
      { filename: "Ted.Lasso.S04E09.1080p.WEB.h264-ETHEL.CHS.ass" },
      { filename: "Ted.Lasso.S04E09.1080p.WEB.h264-ETHEL.CHS.srt" },
      { filename: "Ted.Lasso.S04E09.1080p.WEB.h264-ETHEL.CHT.ass" },
      { filename: "Ted.Lasso.S04E09.1080p.WEB.h264-ETHEL.CHT.srt" },
      { filename: "Ted.Lasso.S04E09.1080p.WEB.h264-ETHEL.EN&CHS.ass" },
      { filename: "Ted.Lasso.S04E09.1080p.WEB.h264-ETHEL.EN&CHS.srt" },
      { filename: "Ted.Lasso.S04E09.1080p.WEB.h264-ETHEL.EN&CHT.ass" },
      { filename: "Ted.Lasso.S04E09.1080p.WEB.h264-ETHEL.EN&CHT.srt" },
      { filename: "Ted.Lasso.S04E09.1080p.WEB.h264-ETHEL.EN.srt" },
    ];
    expect(selectPreferredSubtitleVariants(nineVariants).map((item) => item.filename)).toEqual([
      "Ted.Lasso.S04E09.1080p.WEB.h264-ETHEL.EN&CHS.ass",
    ]);

    const multiEpisode = [
      { filename: "Show.S01E01.CHT.ass" },
      { filename: "Show.S01E01.CHS.srt" },
      { filename: "Show.S01E02.EN.srt" },
      { filename: "Show.S01E02.EN&CHS.srt" },
      { filename: "Show.S01E02.EN&CHS.ass" },
    ];
    expect(selectPreferredSubtitleVariants(multiEpisode).map((item) => item.filename)).toEqual([
      "Show.S01E01.CHS.srt",
      "Show.S01E02.EN&CHS.ass",
    ]);

    const movieVariants = [
      { filename: "The.Matrix.1999.EN.srt" },
      { filename: "The.Matrix.1999.CHT.ass" },
      { filename: "The.Matrix.1999.CHS.ass" },
    ];
    expect(selectPreferredSubtitleVariants(movieVariants).map((item) => item.filename)).toEqual([
      "The.Matrix.1999.CHS.ass",
    ]);

    const identicalTwins = [
      { filename: "Show.S01E24.ass", url: "u1" },
      { filename: "Show.S01E24.ass", url: "u2" },
    ];
    expect(selectPreferredSubtitleVariants(identicalTwins)).toHaveLength(2);
  });

  it("sandbox.transferSubtitle transfers only 1 preferred variant from a 9-variant assrt episode package", async () => {
    const provider = new FakeResourceProviderV2({ results: { title: [] } });
    const storage = new Storage115Simulator({ packs: {} });
    const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
    const sentFilenames: string[] = [];
    storage.transferSubtitleUrls = async (input) => {
      sentFilenames.push(...input.files.map((file) => file.filename));
      return input.files.map((file, index) => ({
        filename: file.filename,
        status: "succeeded" as const,
        materializedFileIds: [`sub-${index}`],
      }));
    };
    const assrt = makeAssrtProvider(
      [{ id: 733847, title: "Ted.Lasso.S04E09", lang: "简繁英" }],
      {
        733847: [
          { filename: "Ted.Lasso.S04E09.1080p.WEB.h264-ETHEL.CHS.ass", url: "https://assrt.test/1" },
          { filename: "Ted.Lasso.S04E09.1080p.WEB.h264-ETHEL.CHS.srt", url: "https://assrt.test/2" },
          { filename: "Ted.Lasso.S04E09.1080p.WEB.h264-ETHEL.CHT.ass", url: "https://assrt.test/3" },
          { filename: "Ted.Lasso.S04E09.1080p.WEB.h264-ETHEL.CHT.srt", url: "https://assrt.test/4" },
          { filename: "Ted.Lasso.S04E09.1080p.WEB.h264-ETHEL.EN&CHS.ass", url: "https://assrt.test/5" },
          { filename: "Ted.Lasso.S04E09.1080p.WEB.h264-ETHEL.EN&CHS.srt", url: "https://assrt.test/6" },
          { filename: "Ted.Lasso.S04E09.1080p.WEB.h264-ETHEL.EN&CHT.ass", url: "https://assrt.test/7" },
          { filename: "Ted.Lasso.S04E09.1080p.WEB.h264-ETHEL.EN&CHT.srt", url: "https://assrt.test/8" },
          { filename: "Ted.Lasso.S04E09.1080p.WEB.h264-ETHEL.EN.srt", url: "https://assrt.test/9" },
        ],
      },
    );
    const sandbox = new TaskSandbox({ provider, storage, stagingDirectoryId, targetSeasonDirectoryIds: {}, need: [] });
    await sandbox.primeSubtitleSnapshot("Ted Lasso", assrt);

    const result = await sandbox.transferSubtitle({ candidateId: 733847 });
    expect(result.status).toBe("succeeded");
    expect(sentFilenames).toEqual(["Ted.Lasso.S04E09.1080p.WEB.h264-ETHEL.EN&CHS.ass"]);
  });

  it("serializes concurrent transferSubtitle calls so they run strictly one after another", async () => {
    const provider = new FakeResourceProviderV2({ results: { title: [] } });
    const storage = new Storage115Simulator({ packs: {} });
    const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
    const events: string[] = [];
    storage.transferSubtitleUrls = async (input) => {
      const tag = input.files[0]?.filename.includes("E01") ? "1" : "2";
      events.push(`start:${tag}`);
      await new Promise((resolve) => setTimeout(resolve, tag === "1" ? 25 : 5));
      events.push(`end:${tag}`);
      return input.files.map((file, index) => ({
        filename: file.filename,
        status: "succeeded" as const,
        materializedFileIds: [`sub-${tag}-${index}`],
      }));
    };
    const assrt = makeAssrtProvider(
      [
        { id: 1, title: "Show.S01E01", lang: "简" },
        { id: 2, title: "Show.S01E02", lang: "简" },
      ],
      {
        1: [{ filename: "Show.S01E01.CHS.ass", url: "https://assrt.test/e01" }],
        2: [{ filename: "Show.S01E02.CHS.ass", url: "https://assrt.test/e02" }],
      },
    );
    const sandbox = new TaskSandbox({ provider, storage, stagingDirectoryId, targetSeasonDirectoryIds: {}, need: [] });
    await sandbox.primeSubtitleSnapshot("Show", assrt);

    const [r1, r2] = await Promise.all([
      sandbox.transferSubtitle({ candidateId: 1 }),
      sandbox.transferSubtitle({ candidateId: 2 }),
    ]);

    expect(r1.status).toBe("succeeded");
    expect(r2.status).toBe("succeeded");
    expect(events).toEqual(["start:1", "end:1", "start:2", "end:2"]);
  });
});
