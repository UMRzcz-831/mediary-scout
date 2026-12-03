import { describe, expect, it, vi } from "vitest";
import { TaskSandbox } from "../src/acquisition-v2/sandbox.js";
import { Storage115Simulator } from "../src/acquisition-v2/storage-115-simulator.js";
import { FakeResourceProviderV2 } from "../src/acquisition-v2/fake-provider.js";
import { buildSandboxToolSet } from "../src/acquisition-v2/agent-loop.js";
import type { AssrtCandidate, AssrtProviderPort, AssrtSubtitleFile } from "../src/subtitle-provider.js";
import type { LocalSubtitleLandResult, LocalSubtitleLandingPort } from "../src/local-subtitles.js";

function makeProvider(options: {
  candidates?: AssrtCandidate[];
  filesById?: Record<number, AssrtSubtitleFile[]>;
  detailThrows?: boolean;
}): AssrtProviderPort {
  return {
    search: vi.fn(async () => options.candidates ?? []),
    detail: vi.fn(async (id: number) => {
      if (options.detailThrows) throw new Error("assrt detail down");
      return options.filesById?.[id] ?? [];
    }),
  };
}

function makeLocalPort(
  handler?: (input: { candidateId: number; files: AssrtSubtitleFile[] }) => Promise<LocalSubtitleLandResult>,
): { port: LocalSubtitleLandingPort; calls: Array<{ candidateId: number; files: AssrtSubtitleFile[] }> } {
  const calls: Array<{ candidateId: number; files: AssrtSubtitleFile[] }> = [];
  const port: LocalSubtitleLandingPort = {
    landAssrtFiles: async (input) => {
      calls.push(input);
      if (handler) return handler(input);
      return {
        status: "succeeded",
        landedCount: input.files.length,
        deduplicatedCount: 0,
        skippedCount: 0,
        landedFilenames: input.files.map((f) => f.filename),
        episodes: ["S01E01"],
        savedSubtitles: [],
      };
    },
  };
  return { port, calls };
}

describe("TaskSandbox — local persistent-volume subtitle flow", () => {
  it("primes and renders subtitle snapshot with community evidence", async () => {
    const { port } = makeLocalPort();
    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({ results: {} }),
      localSubtitlePort: port,
    });
    const assrt = makeProvider({
      candidates: [
        { id: 101, title: "绝命毒师 · Breaking.Bad.S01", lang: "简英 双语", voteScore: 95, releaseSite: "人人影视", uploadTime: "2026-01-01" },
      ],
    });
    await sandbox.primeSubtitleSnapshot("绝命毒师", assrt);
    const view = sandbox.viewSubtitleSnapshot();
    expect(view.candidateCount).toBe(1);
    expect(view.document).toContain("[101]");
    expect(view.document).toContain("★95");
    expect(view.document).toContain("组:人人影视");
  });

  it("transfers assrt subtitle package (including zip fallback) straight to localSubtitlePort without touching cloud storage", async () => {
    const { port, calls } = makeLocalPort(async (input) => ({
      status: "succeeded",
      landedCount: 2,
      deduplicatedCount: 0,
      skippedCount: 0,
      landedFilenames: ["Show.S01E01.chs.ass", "Show.S01E02.chs.ass"],
      episodes: ["S01E01", "S01E02"],
      savedSubtitles: [],
    }));
    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({ results: {} }),
      localSubtitlePort: port,
    });
    const assrt = makeProvider({
      candidates: [{ id: 202, title: "Show S01 ZIP", lang: "简体" }],
      filesById: {
        202: [{ filename: "Show.S01.zip", url: "https://assrt.test/download/202.zip" }],
      },
    });
    await sandbox.primeSubtitleSnapshot("Show", assrt);

    const res = await sandbox.transferSubtitle({ candidateId: 202 });
    expect(res).toEqual({
      status: "succeeded",
      landedCount: 2,
      deduplicatedCount: 0,
      skippedCount: 0,
      landedFilenames: ["Show.S01E01.chs.ass", "Show.S01E02.chs.ass"],
      episodes: ["S01E01", "S01E02"],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.candidateId).toBe(202);
    // Local subtitle landing does not fabricate cloud staging transfer evidence.
    expect(await sandbox.hasTransferEvidence()).toBe(false);
  });

  it("refuses unknown candidateId not in snapshot", async () => {
    const { port } = makeLocalPort();
    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({ results: {} }),
      localSubtitlePort: port,
    });
    await sandbox.primeSubtitleSnapshot("Show", makeProvider({ candidates: [{ id: 101, title: "A", lang: "简" }] }));
    await expect(sandbox.transferSubtitle({ candidateId: 999 })).rejects.toThrow("SANDBOX_SUBTITLE_NOT_IN_SNAPSHOT");
  });

  it("soft-fails cleanly on empty detail, provider error, or landing error", async () => {
    const { port } = makeLocalPort(async () => {
      throw new Error("zip corrupt");
    });
    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({ results: {} }),
      localSubtitlePort: port,
    });

    await sandbox.primeSubtitleSnapshot("Show", makeProvider({ candidates: [{ id: 1, title: "A", lang: "简" }], detailThrows: true }));
    expect((await sandbox.transferSubtitle({ candidateId: 1 })).status).toBe("failed");

    await sandbox.primeSubtitleSnapshot("Show", makeProvider({ candidates: [{ id: 2, title: "B", lang: "简" }], filesById: { 2: [] } }));
    expect((await sandbox.transferSubtitle({ candidateId: 2 })).status).toBe("failed");

    await sandbox.primeSubtitleSnapshot(
      "Show",
      makeProvider({
        candidates: [{ id: 3, title: "C", lang: "简" }],
        filesById: { 3: [{ filename: "bad.zip", url: "https://assrt.test/bad.zip" }] },
      }),
    );
    const bad = await sandbox.transferSubtitle({ candidateId: 3 });
    expect(bad.status).toBe("failed");
    expect(bad.error).toContain("zip corrupt");
  });

  it("registers viewSubtitleSnapshot + transferSubtitle and omits obsolete renameSubtitle", () => {
    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({ results: {} }),
    });
    const toolsWithSub = buildSandboxToolSet(sandbox, { subtitle: true });
    expect("viewSubtitleSnapshot" in toolsWithSub).toBe(true);
    expect("transferSubtitle" in toolsWithSub).toBe(true);
    expect("renameSubtitle" in toolsWithSub).toBe(false);

    const toolsWithoutSub = buildSandboxToolSet(sandbox, { subtitle: false });
    expect("viewSubtitleSnapshot" in toolsWithoutSub).toBe(false);
    expect("transferSubtitle" in toolsWithoutSub).toBe(false);
    expect("renameSubtitle" in toolsWithoutSub).toBe(false);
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
      primaryDriveChannels: new Set(["guangya", "magnet"]),
      primaryDriveLabel: "光鸭云盘",
    });
    const assrt = makeProvider({
      candidates: [{ id: 733889, title: "足球教练 第四季", lang: "英 简 双语" }],
    });
    await sandbox.primeSubtitleSnapshot("Ted Lasso", assrt);
    // System probe ({ recordViewed: false }) must NOT mark subtitle snapshot as viewed by agent.
    expect(sandbox.viewSubtitleSnapshot({ recordViewed: false }).candidateCount).toBe(1);

    const searchRes = await sandbox.searchResources("Ted");
    const snapId = searchRes.snapshot!.id;

    // Non-primary channel (quark) is refused before viewSubtitleSnapshot()
    await expect(
      sandbox.transferCandidate({ snapshotId: snapId, candidateId: "c_quark" }),
    ).rejects.toThrow(/SANDBOX_CHECK_SUBTITLES_FIRST/);

    // Primary-drive channel (magnet) is NOT blocked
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
      primaryDriveChannels: new Set(["guangya", "magnet"]),
      primaryDriveLabel: "光鸭云盘",
    });
    const assrt = makeProvider({
      candidates: [{ id: 733889, title: "足球教练 第四季", lang: "英 简 双语" }],
    });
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
      primaryDriveChannels: new Set(["guangya", "magnet"]),
      primaryDriveLabel: "光鸭云盘",
    });
    const assrt = makeProvider({
      candidates: [{ id: 800001, title: "塔尔萨之王 第四季", lang: "英 简 双语" }],
    });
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
        primaryDriveChannels: new Set(["guangya", "magnet"]),
        primaryDriveLabel: "光鸭云盘",
      });
      const assrt = makeProvider({
        candidates: [{ id: 800001, title: "塔尔萨之王 第四季", lang: "英 简 双语" }],
      });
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

  it("serializes concurrent transferSubtitle calls so they run strictly one after another", async () => {
    const events: string[] = [];
    const { port } = makeLocalPort(async (input) => {
      const tag = input.candidateId === 1 ? "1" : "2";
      events.push(`start:${tag}`);
      await new Promise((resolve) => setTimeout(resolve, tag === "1" ? 25 : 5));
      events.push(`end:${tag}`);
      return {
        status: "succeeded",
        landedCount: input.files.length,
        deduplicatedCount: 0,
        skippedCount: 0,
        landedFilenames: input.files.map((f) => f.filename),
        episodes: [`S01E0${tag}`],
        savedSubtitles: [],
      };
    });
    const assrt = makeProvider({
      candidates: [
        { id: 1, title: "Show.S01E01", lang: "简" },
        { id: 2, title: "Show.S01E02", lang: "简" },
      ],
      filesById: {
        1: [{ filename: "Show.S01E01.CHS.ass", url: "https://assrt.test/e01" }],
        2: [{ filename: "Show.S01E02.CHS.ass", url: "https://assrt.test/e02" }],
      },
    });
    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({ results: { title: [] } }),
      localSubtitlePort: port,
    });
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
