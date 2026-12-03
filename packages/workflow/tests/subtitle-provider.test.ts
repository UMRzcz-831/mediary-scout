import { describe, expect, it } from "vitest";
import { AssrtSubtitleProvider, type AssrtFetchJson } from "../src/subtitle-provider.js";

function fakeFetch(byUrl: Record<string, unknown>): AssrtFetchJson {
  return async (url: string) => {
    for (const [needle, body] of Object.entries(byUrl)) {
      if (url.includes(needle)) return body;
    }
    throw new Error(`unexpected url ${url}`);
  };
}

describe("AssrtSubtitleProvider.search", () => {
  it("maps a hit's sub.subs[] to {id,title,lang} candidates", async () => {
    const provider = new AssrtSubtitleProvider({
      token: "T",
      fetchJson: fakeFetch({
        "sub/search": {
          status: 0,
          sub: {
            subs: [
              { id: 713570, videoname: "Breaking.Bad.S02", native_name: "绝命毒师 第二季", lang: { desc: "英 简 双语" } },
            ],
          },
        },
      }),
    });
    const out = await provider.search("绝命毒师");
    expect(out).toEqual([{ id: 713570, title: "绝命毒师 第二季 · Breaking.Bad.S02", lang: "英 简 双语" }]);
  });

  it("returns [] when sub.subs is the empty OBJECT the API sends for no results", async () => {
    const provider = new AssrtSubtitleProvider({
      token: "T",
      fetchJson: fakeFetch({ "sub/search": { status: 0, sub: { subs: {}, result: "succeed" } } }),
    });
    expect(await provider.search("庆余年")).toEqual([]);
  });

  it("returns [] on quota-exceeded (status 30900) without throwing", async () => {
    const provider = new AssrtSubtitleProvider({
      token: "T",
      fetchJson: fakeFetch({ "sub/search": { status: 30900, errmsg: "exceeding request limits" } }),
    });
    expect(await provider.search("x")).toEqual([]);
  });

  it("returns [] when the fetch itself throws (network / timeout)", async () => {
    const provider = new AssrtSubtitleProvider({
      token: "T",
      fetchJson: async () => { throw new Error("network down"); },
    });
    expect(await provider.search("x")).toEqual([]);
  });

  it("fetches page 2 (pos=15) when page 1 returns 15 items and deduplicates by id", async () => {
    const urls: string[] = [];
    const page1 = Array.from({ length: 15 }, (_, i) => ({
      id: 100 + i,
      videoname: `Show.S04E${String(15 - i).padStart(2, "0")}`,
      native_name: "足球教练",
      lang: { desc: "英 简 双语" },
    }));
    const page2 = [
      { id: 114, videoname: "Show.S04E01", native_name: "dup", lang: { desc: "英 简" } },
      { id: 201, videoname: "Show.S04E01", native_name: "足球教练", lang: { desc: "英 简 双语" } },
    ];
    const provider = new AssrtSubtitleProvider({
      token: "T",
      fetchJson: async (url: string) => {
        urls.push(url);
        if (url.includes("&pos=15")) return { status: 0, sub: { subs: page2 } };
        return { status: 0, sub: { subs: page1 } };
      },
    });
    const out = await provider.search("Ted Lasso");
    expect(urls).toHaveLength(2);
    expect(urls[0]).not.toContain("pos=");
    expect(urls[1]).toContain("&pos=15");
    expect(out).toHaveLength(16);
    expect(out.map((c) => c.id)).toContain(201);
  });

  it("does NOT fetch page 2 when page 1 has fewer than 15 items", async () => {
    const urls: string[] = [];
    const provider = new AssrtSubtitleProvider({
      token: "T",
      fetchJson: async (url: string) => {
        urls.push(url);
        return { status: 0, sub: { subs: [{ id: 1, videoname: "V", native_name: "N", lang: { desc: "简" } }] } };
      },
    });
    const out = await provider.search("x");
    expect(urls).toHaveLength(1);
    expect(out).toHaveLength(1);
  });

  it("returns page 1 when page 2 fails (soft-fail)", async () => {
    const page1 = Array.from({ length: 15 }, (_, i) => ({
      id: 10 + i,
      videoname: `V${i}`,
      native_name: "N",
      lang: { desc: "简" },
    }));
    const provider = new AssrtSubtitleProvider({
      token: "T",
      fetchJson: async (url: string) => {
        if (url.includes("&pos=15")) throw new Error("page 2 timeout");
        return { status: 0, sub: { subs: page1 } };
      },
    });
    const out = await provider.search("x");
    expect(out).toHaveLength(15);
  });
});

describe("AssrtSubtitleProvider.detail", () => {
  it("maps sub.subs[0].filelist to {filename,url} entries", async () => {
    const provider = new AssrtSubtitleProvider({
      token: "T",
      fetchJson: fakeFetch({
        "sub/detail": {
          status: 0,
          sub: {
            subs: [
              {
                filename: "Breaking.Bad.S02.zip",
                url: "http://file0.assrt.net/download/713570/x.zip?api=1",
                filelist: [
                  { f: "Breaking.Bad.S02E01.ass", s: "718KB", url: "http://file0.assrt.net/onthefly/713570/-/1/x.ass?api=1" },
                  { f: "Breaking.Bad.S02E02.ass", s: "708KB", url: "http://file0.assrt.net/onthefly/713570/-/2/y.ass?api=1" },
                ],
              },
            ],
          },
        },
      }),
    });
    const out = await provider.detail(713570);
    expect(out).toEqual([
      { filename: "Breaking.Bad.S02E01.ass", url: "http://file0.assrt.net/onthefly/713570/-/1/x.ass?api=1" },
      { filename: "Breaking.Bad.S02E02.ass", url: "http://file0.assrt.net/onthefly/713570/-/2/y.ass?api=1" },
    ]);
  });

  it("falls back to the whole-package zip when filelist is absent", async () => {
    const provider = new AssrtSubtitleProvider({
      token: "T",
      fetchJson: fakeFetch({
        "sub/detail": {
          status: 0,
          sub: { subs: [{ filename: "pack.zip", url: "http://file0.assrt.net/download/1/pack.zip?api=1" }] },
        },
      }),
    });
    expect(await provider.detail(1)).toEqual([
      { filename: "pack.zip", url: "http://file0.assrt.net/download/1/pack.zip?api=1" },
    ]);
  });

  it("returns [] on a malformed / error detail response", async () => {
    const provider = new AssrtSubtitleProvider({
      token: "T",
      fetchJson: fakeFetch({ "sub/detail": { status: 20001, errmsg: "invalid token" } }),
    });
    expect(await provider.detail(1)).toEqual([]);
  });

  it("strips nested folder paths and drops __MACOSX / ._ entries in filelist", async () => {
    const provider = new AssrtSubtitleProvider({
      token: "T",
      fetchJson: fakeFetch({
        "sub/detail": {
          status: 0,
          sub: {
            subs: [
              {
                filename: "Show.S04E09.zip",
                url: "http://file0.assrt.net/download/1/x.zip",
                filelist: [
                  { f: "Show.S04E09/Show.S04E09.CHS.ass", url: "http://file0.assrt.net/1.ass" },
                  { f: "Show.S04E09\\Show.S04E09.CHT.srt", url: "http://file0.assrt.net/2.srt" },
                  { f: "__MACOSX/Show.S04E09/._Show.S04E09.CHS.ass", url: "http://file0.assrt.net/3.ass" },
                  { f: "._hidden.ass", url: "http://file0.assrt.net/4.ass" },
                ],
              },
            ],
          },
        },
      }),
    });
    expect(await provider.detail(1)).toEqual([
      { filename: "Show.S04E09.CHS.ass", url: "http://file0.assrt.net/1.ass" },
      { filename: "Show.S04E09.CHT.srt", url: "http://file0.assrt.net/2.srt" },
    ]);
  });
});

describe("AssrtSubtitleProvider.search — community-pick evidence fields", () => {
  it("carries vote_score / release_site / upload_time when the API sends them", async () => {
    const provider = new AssrtSubtitleProvider({
      token: "T",
      fetchJson: fakeFetch({
        "sub/search": {
          status: 0,
          sub: {
            subs: [
              {
                id: 5, videoname: "V", native_name: "N", lang: { desc: "简" },
                vote_score: 50, release_site: "YYeTs", upload_time: "2023-05-01 12:00:00",
              },
            ],
          },
        },
      }),
    });
    const out = await provider.search("k");
    expect(out[0]).toMatchObject({ voteScore: 50, releaseSite: "YYeTs", uploadTime: "2023-05-01 12:00:00" });
  });

  it("omits the evidence keys entirely when absent (keeps the lean shape)", async () => {
    const provider = new AssrtSubtitleProvider({
      token: "T",
      fetchJson: fakeFetch({
        "sub/search": { status: 0, sub: { subs: [{ id: 6, videoname: "V", native_name: "", lang: { desc: "" } }] } },
      }),
    });
    const out = await provider.search("k");
    expect(Object.keys(out[0]!).sort()).toEqual(["id", "lang", "title"]);
  });

  it("parses alternate assrt search schema (fileid string, video_chinese_name, m_lang, score, m_source, uploadtime)", async () => {
    const provider = new AssrtSubtitleProvider({
      token: "T",
      fetchJson: fakeFetch({
        "sub/search": {
          status: 0,
          sub: {
            subs: [
              {
                fileid: "733889",
                video_chinese_name: "足球教练 第四季 Ted Lasso (2026)",
                videoname: "",
                m_videoname: "不知道",
                m_lang: "英&nbsp;简&nbsp;繁&nbsp;双语",
                score: "12",
                m_source: "原创翻译",
                uploadtime: "2026-10-11 12:45:37",
              },
              {
                fileid: "801934",
                video_chinese_name: "Ted Lasso S04E09/足球教练",
                videoname: "Ted.Lasso.S04E09.1080p.WEBRip",
                m_videoname: "Ted.Lasso.S04E09.1080p.WEBRip",
                m_lang: "英&nbsp;简",
                score: "0",
                m_source: "官方译本",
                uploadtime: "2026-10-03 04:37:16",
              },
            ],
          },
        },
      }),
    });
    const out = await provider.search("Ted Lasso");
    expect(out).toEqual([
      {
        id: 733889,
        title: "足球教练 第四季 Ted Lasso (2026)",
        lang: "英 简 繁 双语",
        voteScore: 12,
        releaseSite: "原创翻译",
        uploadTime: "2026-10-11 12:45:37",
      },
      {
        id: 801934,
        title: "Ted Lasso S04E09/足球教练 · Ted.Lasso.S04E09.1080p.WEBRip",
        lang: "英 简",
        voteScore: 0,
        releaseSite: "官方译本",
        uploadTime: "2026-10-03 04:37:16",
      },
    ]);
  });

  it("retries detail() on status 30900 and HTTP 509 errors using rateLimitBackoffMs", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const provider = new AssrtSubtitleProvider({
      token: "T",
      minRequestIntervalMs: 0,
      rateLimitBackoffMs: [100, 200],
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      fetchJson: async () => {
        calls += 1;
        if (calls === 1) {
          return { status: 30900, errmsg: "you are exceeding request limits" };
        }
        if (calls === 2) {
          throw new Error("assrt rate-limited with HTTP 509");
        }
        return {
          status: 0,
          sub: {
            subs: [
              {
                filelist: [{ f: "Show.S01E01.CHS.ass", url: "http://file0.assrt.net/1" }],
              },
            ],
          },
        };
      },
    });
    const out = await provider.detail(800532);
    expect(calls).toBe(3);
    expect(sleeps).toEqual([100, 200]);
    expect(out).toEqual([{ filename: "Show.S01E01.CHS.ass", url: "http://file0.assrt.net/1" }]);
  });

  it("retries search() on status 30900 and returns candidates once recovered", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const provider = new AssrtSubtitleProvider({
      token: "T",
      minRequestIntervalMs: 0,
      rateLimitBackoffMs: [50],
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      fetchJson: async () => {
        calls += 1;
        if (calls === 1) {
          return { status: 30900, errmsg: "you are exceeding request limits" };
        }
        return {
          status: 0,
          sub: {
            subs: [{ id: 101, videoname: "Show.S01E01", native_name: "剧集", lang: { desc: "简" } }],
          },
        };
      },
    });
    const out = await provider.search("Show");
    expect(calls).toBe(2);
    expect(sleeps).toEqual([50]);
    expect(out).toEqual([{ id: 101, title: "剧集 · Show.S01E01", lang: "简" }]);
  });
});
