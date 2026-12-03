import { describe, expect, it } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import { runAcquisitionV2, selectPresearchLatinAlias } from "../src/acquisition-v2/orchestrator.js";
import type { DeadLinkStore } from "../src/acquisition-v2/dead-links.js";
import type { ResourceSnapshot } from "../src/domain.js";
import { FakeStorageExecutor } from "../src/fakes.js";
import type { JevJudge, JevJudgeInput } from "../src/jev-judge.js";
import type { AcquisitionDriveContext, ResourceProvider } from "../src/ports.js";

const USAGE = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
} as const;

function toolCall(name: string, input: unknown, idx: number) {
  return {
    content: [{ type: "tool-call" as const, toolCallId: `c${idx}`, toolName: name, input: JSON.stringify(input) }],
    finishReason: { unified: "tool-calls" as const, raw: "tool-calls" as const },
    usage: USAGE,
    warnings: [],
  };
}

function stopText(text = "done") {
  return {
    content: [{ type: "text" as const, text }],
    finishReason: { unified: "stop" as const, raw: "stop" as const },
    usage: USAGE,
    warnings: [],
  };
}

function viewThenReportModel(onViewDoc?: (doc: string, system: string) => void) {
  let step = 0;
  return new MockLanguageModelV3({
    doGenerate: async ({ prompt }) => {
      step += 1;
      if (step === 1) {
        return toolCall("viewResourceSnapshot", {}, step);
      }
      if (step === 2) {
        const system = String(prompt.find((p) => p.role === "system")?.content ?? "");
        const toolResults = prompt.filter((p) => p.role === "tool");
        const viewText = JSON.stringify(toolResults[toolResults.length - 1]?.content ?? "");
        onViewDoc?.(viewText, system);
        return toolCall("reportNoCoverage", { reason: "inspected" }, step);
      }
      return stopText();
    },
  });
}

describe("selectPresearchLatinAlias", () => {
  const baseTarget = {
    kind: "tv" as const,
    title: "塔尔萨之王",
    aliases: ["Tulsa King"],
    seasons: [4],
    missingEpisodes: ["S04E01"],
    qualityPreference: "1080p",
  };

  function makeReq(
    overrides: Partial<Omit<Parameters<typeof selectPresearchLatinAlias>[0], "storageProvider">> & {
      storageProvider?: string | undefined;
    } = {},
  ): Parameters<typeof selectPresearchLatinAlias>[0] {
    const { storageProvider, ...rest } = overrides;
    const hasOverrideStorage = "storageProvider" in overrides;
    return {
      provider: { search: async () => ({ id: "s", provider: "fake", keyword: "", candidates: [], createdAt: "" }) },
      executor: new FakeStorageExecutor(),
      model: viewThenReportModel(),
      workflowRunId: "run-1",
      target: baseTarget,
      stagingDirectoryId: "staging",
      targetSeasonDirectoryIds: { 4: "season4" },
      originCountries: ["US"],
      ...(hasOverrideStorage
        ? storageProvider !== undefined
          ? { storageProvider }
          : {}
        : { storageProvider: "guangya" }),
      ...rest,
    };
  }

  it("returns first clean Latin alias for non-CN CJK title with magnet-capable drive", () => {
    expect(selectPresearchLatinAlias(makeReq({ storageProvider: "guangya" }))).toBe("Tulsa King");
    expect(selectPresearchLatinAlias(makeReq({ storageProvider: "pan115" }))).toBe("Tulsa King");
    expect(selectPresearchLatinAlias(makeReq({ storageProvider: "pan123" }))).toBe("Tulsa King");
  });

  it("skips mixed CJK/Latin aliases and picks the first clean Latin alias", () => {
    expect(
      selectPresearchLatinAlias(
        makeReq({
          target: {
            ...baseTarget,
            aliases: ["塔尔萨之王 第四季", "塔尔萨之王 Tulsa King", "Tulsa King", "Tulsa King S04"],
          },
        }),
      ),
    ).toBe("Tulsa King");
  });

  it("works when multi-drive includes at least one magnet-capable drive", () => {
    const drives: AcquisitionDriveContext[] = [
      { storageId: "d-quark", provider: "quark", label: "夸克网盘", storage: new FakeStorageExecutor(), parents: { tv: "tv", anime: "anime", movies: "movies" }, space: { totalBytes: 2e12, usedBytes: 1e12 } },
      { storageId: "d-gy", provider: "guangya", label: "光鸭云盘", storage: new FakeStorageExecutor(), parents: { tv: "tv", anime: "anime", movies: "movies" }, space: { totalBytes: 2e12, usedBytes: 1e12 } },
    ];
    expect(selectPresearchLatinAlias(makeReq({ storageProvider: undefined, drives }))).toBe("Tulsa King");
  });

  it("returns undefined for purely CN origins", () => {
    expect(selectPresearchLatinAlias(makeReq({ originCountries: ["CN"] }))).toBeUndefined();
  });

  it("still returns Latin alias for mixed CN + foreign co-productions", () => {
    expect(selectPresearchLatinAlias(makeReq({ originCountries: ["CN", "US"] }))).toBe("Tulsa King");
  });

  it("returns undefined when only non-magnet drives are active", () => {
    expect(selectPresearchLatinAlias(makeReq({ storageProvider: "quark" }))).toBeUndefined();
    expect(selectPresearchLatinAlias(makeReq({ storageProvider: "tianyi" }))).toBeUndefined();
    expect(selectPresearchLatinAlias(makeReq({ storageProvider: undefined }))).toBeUndefined();
    const quarkOnly: AcquisitionDriveContext[] = [
      { storageId: "d-quark", provider: "quark", label: "夸克网盘", storage: new FakeStorageExecutor(), parents: { tv: "tv", anime: "anime", movies: "movies" }, space: { totalBytes: 2e12, usedBytes: 1e12 } },
    ];
    expect(selectPresearchLatinAlias(makeReq({ storageProvider: "guangya", drives: quarkOnly }))).toBeUndefined();
  });

  it("returns undefined when title has no CJK, no Latin alias exists, or stagingRecovery is true", () => {
    expect(selectPresearchLatinAlias(makeReq({ target: { ...baseTarget, title: "Tulsa King", aliases: ["King of Tulsa"] } }))).toBeUndefined();
    expect(selectPresearchLatinAlias(makeReq({ target: { ...baseTarget, aliases: ["塔尔萨之王 第一季"] } }))).toBeUndefined();
    expect(selectPresearchLatinAlias(makeReq({ stagingRecovery: true }))).toBeUndefined();
  });
});

describe("runAcquisitionV2 — Latin alias supplementary presearch", () => {
  it("merges unique magnet candidates from Latin alias presearch into pre-warmed snapshot without burning search budget", async () => {
    const searchedKeywords: string[] = [];
    const hashDup = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const hashDupViaUrl = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const hashUnique1 = "cccccccccccccccccccccccccccccccccccccccc";
    const hashUnique2 = "dddddddddddddddddddddddddddddddddddddddd";

    const provider: ResourceProvider = {
      search: async ({ keyword }): Promise<ResourceSnapshot> => {
        searchedKeywords.push(keyword);
        if (keyword === "塔尔萨之王") {
          return {
            id: "snap_cjk",
            provider: "composite",
            keyword,
            createdAt: "2026-12-03T00:00:00.000Z",
            candidates: [
              {
                id: "snap_cjk_candidate_1",
                snapshotId: "snap_cjk",
                index: 0,
                title: "塔尔萨之王 S04 夸克",
                type: "quark",
                source: "pansou",
                providerPayload: { url: "https://pan.quark.cn/s/abc123" },
              },
              {
                id: "snap_cjk_candidate_2",
                snapshotId: "snap_cjk",
                index: 1,
                title: "塔尔萨之王 S04E01",
                type: "magnet",
                source: "pansou",
                providerPayload: { url: `magnet:?xt=urn:btih:${hashDup}`, infoHash: hashDup },
              },
              {
                id: "snap_cjk_candidate_3",
                snapshotId: "snap_cjk",
                index: 2,
                title: "塔尔萨之王 S04E02",
                type: "magnet",
                source: "pansou",
                // Uppercase btih + tracker, no infoHash field — should still dedupe against lowercase infoHash
                providerPayload: { url: `magnet:?xt=urn:btih:${hashDupViaUrl.toUpperCase()}&tr=udp://tracker.example:80` },
              },
            ],
          };
        }
        if (keyword === "Tulsa King") {
          return {
            id: "snap_latin",
            provider: "composite",
            keyword,
            createdAt: "2026-12-03T00:00:00.000Z",
            candidates: [
              // Non-magnet from Latin search must NOT be appended
              {
                id: "snap_latin_candidate_1",
                snapshotId: "snap_latin",
                index: 0,
                title: "Tulsa King S04 Quark Share",
                type: "quark",
                source: "pansou",
                providerPayload: { url: "https://pan.quark.cn/s/zzz999" },
              },
              // Duplicate by infoHash (case-insensitive)
              {
                id: "snap_latin_candidate_2",
                snapshotId: "snap_latin",
                index: 1,
                title: "Tulsa King S04E01 DUP",
                type: "magnet",
                source: "prowlarr",
                providerPayload: { url: `magnet:?xt=urn:btih:${hashDup.toUpperCase()}`, infoHash: hashDup.toUpperCase() },
              },
              // Duplicate by btih extracted from url
              {
                id: "snap_latin_candidate_3",
                snapshotId: "snap_latin",
                index: 2,
                title: "Tulsa King S04E02 DUP",
                type: "magnet",
                source: "prowlarr",
                providerPayload: { url: `magnet:?xt=urn:btih:${hashDupViaUrl}`, infoHash: hashDupViaUrl },
              },
              // Two genuinely new magnets from Prowlarr
              {
                id: "snap_latin_candidate_4",
                snapshotId: "snap_latin",
                index: 3,
                title: "Tulsa King S04E01 2160p WEB-DL",
                type: "magnet",
                source: "prowlarr",
                providerPayload: { url: `magnet:?xt=urn:btih:${hashUnique1}`, infoHash: hashUnique1, sizeBytes: 4_000_000_000 },
              },
              {
                id: "snap_latin_candidate_5",
                snapshotId: "snap_latin",
                index: 4,
                title: "Tulsa King S04E02 1080p WEB-DL",
                type: "magnet",
                source: "prowlarr",
                providerPayload: { url: `magnet:?xt=urn:btih:${hashUnique2}`, infoHash: hashUnique2, sizeBytes: 1_500_000_000 },
              },
            ],
          };
        }
        return { id: "snap_other", provider: "composite", keyword, candidates: [], createdAt: "2026-12-03T00:00:00.000Z" };
      },
    };

    const deadHash = hashUnique2;
    const deadLinkStore: DeadLinkStore = {
      recordDeadLink: async () => undefined,
      listDeadLinkKeys: async () => [`magnet:${deadHash}`],
    };

    let viewedDoc = "";
    let systemPrompt = "";
    let step = 0;
    const executor = new FakeStorageExecutor({
      directories: { staging: [], season4: [] },
      transferOutcomes: {
        [`magnet:?xt=urn:btih:${hashUnique1}`]: {
          status: "succeeded",
          providerMessage: "ok",
          files: [
            {
              id: "f1",
              storageDirectoryId: "staging",
              name: "Tulsa.King.S04E01.2160p.mkv",
              sizeBytes: 4_000_000_000,
              episodeCode: "S04E01",
              providerFileId: "pf1",
            },
          ],
        },
      },
    });

    const model = new MockLanguageModelV3({
      doGenerate: async ({ prompt }) => {
        step += 1;
        if (step === 1) {
          systemPrompt = String(prompt.find((p) => p.role === "system")?.content ?? "");
          return toolCall("viewResourceSnapshot", {}, step);
        }
        if (step === 2) {
          const toolResults = prompt.filter((p) => p.role === "tool");
          viewedDoc = JSON.stringify(toolResults[toolResults.length - 1]?.content ?? "");
          // Also verify agent can search a different keyword normally (wrapper passes through)
          return toolCall("searchResources", { keyword: "Tulsa King S04" }, step);
        }
        if (step === 3) {
          // Transfer the alias-sourced magnet candidate (s1-4) directly via registry
          return toolCall("transferCandidate", { snapshotId: "s1", candidateId: "s1-4" }, step);
        }
        if (step === 4) {
          return toolCall("moveToSeason", { moves: [{ season: 4, fileIds: ["f1"] }] }, step);
        }
        if (step === 5) {
          return toolCall("markObtained", { codes: ["S04E01"] }, step);
        }
        if (step === 6) {
          return toolCall("discardStaging", {}, step);
        }
        if (step === 7) {
          return toolCall("finish", {}, step);
        }
        return stopText();
      },
    });

    const result = await runAcquisitionV2({
      provider,
      executor,
      model,
      workflowRunId: "run-tulsa",
      target: {
        kind: "tv",
        title: "塔尔萨之王",
        aliases: ["Tulsa King"],
        seasons: [4],
        missingEpisodes: ["S04E01"],
        qualityPreference: "1080p",
      },
      originCountries: ["US"],
      storageProvider: "guangya",
      deadLinkStore,
      stagingDirectoryId: "staging",
      targetSeasonDirectoryIds: { 4: "season4" },
      searchBudget: 1,
    });

    // Pre-warm ran both CJK and Latin alias; agent search ran only "Tulsa King S04" (budget 1 not burned by pre-warm)
    expect(searchedKeywords).toEqual(["塔尔萨之王", "Tulsa King", "Tulsa King S04"]);
    // 5 raw merged (1 quark + 2 cjk magnet + 1 unique latin magnet + 1 dead latin magnet) -> deadLinkStore filtered hashUnique2 -> 4 kept
    expect(systemPrompt).toContain("4");
    expect(viewedDoc).toContain("Tulsa King S04E01 2160p WEB-DL");
    expect(viewedDoc).not.toContain("Tulsa King S04E02 1080p WEB-DL"); // deadLinkStore filtered alias magnet
    expect(viewedDoc).not.toContain("Tulsa King S04 Quark Share"); // non-magnet from Latin search not appended
    expect(viewedDoc).not.toContain("DUP");
    expect(result.coverage.coverageMet).toBe(true);
    // Persisted snapshot contains the transferred alias-sourced candidate with matching snapshotId
    const prewarmSnap = result.outcome.resourceSnapshots.find((s) => s.id === "snap_cjk");
    expect(prewarmSnap).toBeDefined();
    expect(prewarmSnap?.candidates.every((c) => c.snapshotId === "snap_cjk")).toBe(true);
    expect(result.outcome.transferAttempts[0]?.candidateId).toBe("snap_cjk_alias_1");
  });

  it("filters merged pre-warm snapshot through jevJudge in one pass", async () => {
    const judgeCalls: JevJudgeInput[] = [];
    const jevJudge: JevJudge = {
      judgeCandidates: async (input) => {
        judgeCalls.push(input);
        return {
          scores: Object.fromEntries(
            input.candidates.map((c) => [c.id, c.title.includes("Photoshop") ? 0.05 : 0.95]),
          ),
          model: "m",
        };
      },
    };
    const provider: ResourceProvider = {
      search: async ({ keyword }): Promise<ResourceSnapshot> => ({
        id: `snap_${keyword}`,
        provider: "composite",
        keyword,
        createdAt: "2026-12-03T00:00:00.000Z",
        candidates:
          keyword === "塔尔萨之王"
            ? []
            : [
                {
                  id: "m1",
                  snapshotId: `snap_${keyword}`,
                  index: 0,
                  title: "Tulsa King S04E01 1080p",
                  type: "magnet",
                  source: "prowlarr",
                  providerPayload: { url: "magnet:?xt=urn:btih:1111111111111111111111111111111111111111" },
                },
                {
                  id: "m2",
                  snapshotId: `snap_${keyword}`,
                  index: 1,
                  title: "Random Photoshop Tutorial",
                  type: "magnet",
                  source: "prowlarr",
                  providerPayload: { url: "magnet:?xt=urn:btih:2222222222222222222222222222222222222222" },
                },
              ],
      }),
    };

    const result = await runAcquisitionV2({
      provider,
      executor: new FakeStorageExecutor({ directories: { staging: [], season4: [] } }),
      model: viewThenReportModel(),
      workflowRunId: "run-jev-alias",
      target: {
        kind: "tv",
        title: "塔尔萨之王",
        aliases: ["Tulsa King"],
        year: 2022,
        seasons: [4],
        missingEpisodes: ["S04E01"],
        qualityPreference: "1080p",
      },
      originCountries: ["US"],
      storageProvider: "pan115",
      jevJudge,
      stagingDirectoryId: "staging",
      targetSeasonDirectoryIds: { 4: "season4" },
    });

    expect(judgeCalls).toHaveLength(1);
    expect(judgeCalls[0]!.candidates).toHaveLength(2);
    expect(result.outcome.resourceSnapshots[0]?.candidates.map((c) => c.title)).toEqual([
      "Tulsa King S04E01 1080p",
    ]);
  });

  it("keeps primary CJK pre-warm working if supplementary Latin search fails", async () => {
    const provider: ResourceProvider = {
      search: async ({ keyword }): Promise<ResourceSnapshot> => {
        if (keyword === "Tulsa King") {
          throw new Error("prowlarr timeout");
        }
        return {
          id: "snap_cjk",
          provider: "pansou",
          keyword,
          createdAt: "2026-12-03T00:00:00.000Z",
          candidates: [
            { id: "c1", snapshotId: "snap_cjk", index: 0, title: "塔尔萨之王 S04", type: "115", source: "pansou", providerPayload: {} },
          ],
        };
      },
    };

    let viewed = "";
    const result = await runAcquisitionV2({
      provider,
      executor: new FakeStorageExecutor({ directories: { staging: [], season4: [] } }),
      model: viewThenReportModel((doc) => {
        viewed = doc;
      }),
      workflowRunId: "run-alias-fail",
      target: {
        kind: "tv",
        title: "塔尔萨之王",
        aliases: ["Tulsa King"],
        seasons: [4],
        missingEpisodes: ["S04E01"],
        qualityPreference: "1080p",
      },
      originCountries: ["US"],
      storageProvider: "pan115",
      stagingDirectoryId: "staging",
      targetSeasonDirectoryIds: { 4: "season4" },
    });

    expect(viewed).toContain("塔尔萨之王 S04");
    expect(result.outcome.resourceSnapshots[0]?.candidates).toHaveLength(1);
  });

  it("skips supplementary Latin search for CN-origin titles and non-magnet drives", async () => {
    const searched: string[] = [];
    const provider: ResourceProvider = {
      search: async ({ keyword }): Promise<ResourceSnapshot> => {
        searched.push(keyword);
        return { id: `s_${searched.length}`, provider: "pansou", keyword, candidates: [], createdAt: "2026-12-03T00:00:00.000Z" };
      },
    };

    await runAcquisitionV2({
      provider,
      executor: new FakeStorageExecutor({ directories: { staging: [], movie: [] } }),
      model: viewThenReportModel(),
      workflowRunId: "run-cn",
      target: { kind: "movie", title: "流浪地球", aliases: ["The Wandering Earth"], year: 2019, qualityPreference: "4K" },
      originCountries: ["CN"],
      storageProvider: "guangya",
      stagingDirectoryId: "staging",
      targetMovieDirectoryId: "movie",
    });
    expect(searched).toEqual(["流浪地球"]);

    searched.length = 0;
    await runAcquisitionV2({
      provider,
      executor: new FakeStorageExecutor({ directories: { staging: [], movie: [] } }),
      model: viewThenReportModel(),
      workflowRunId: "run-quark",
      target: { kind: "movie", title: "沙丘", aliases: ["Dune"], year: 2021, qualityPreference: "4K" },
      originCountries: ["US"],
      storageProvider: "quark",
      stagingDirectoryId: "staging",
      targetMovieDirectoryId: "movie",
    });
    expect(searched).toEqual(["沙丘"]);
  });
});
