import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryWorkflowRepository } from "../src/repository.js";
import { createLocalSubtitleLandingPort, ingestAssrtSubtitlePackage } from "../src/local-subtitles.js";
import { selectPreferredSubtitleVariants } from "../src/subtitle-variant-selector.js";

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildTestZip(entries: Array<{ name: string; content: string }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const raw = Buffer.from(entry.content, "utf8");
    const compressed = zlib.deflateRawSync(raw);
    const crc = crc32(raw);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8
    localHeader.writeUInt16LE(8, 8); // deflate
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

describe("selectPreferredSubtitleVariants", () => {
  it("keeps 1 preferred Chinese variant per episode/movie and preserves identical twins", () => {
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
});

describe("ingestAssrtSubtitlePackage + preferSingleVariantPerEpisode", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function tempDir() {
    const dir = mkdtempSync(path.join(tmpdir(), "sub-var-"));
    dirs.push(dir);
    return dir;
  }

  it("downloads only 1 preferred variant per episode when using createLocalSubtitleLandingPort (direct files)", async () => {
    const repo = new InMemoryWorkflowRepository();
    const rootDir = tempDir();
    const downloadedUrls: string[] = [];
    const port = createLocalSubtitleLandingPort({
      repository: repo,
      accountId: "acct_1",
      tmdbId: 97546,
      mediaType: "tv",
      rootDir,
      fetchBinary: async (url) => {
        downloadedUrls.push(url);
        return Buffer.from("1\n00:00:01,000 --> 00:00:02,000\n你好\n", "utf8");
      },
    });

    const res = await port.landAssrtFiles({
      candidateId: 733847,
      files: [
        { filename: "Ted.Lasso.S04E09.CHS.ass", url: "https://assrt.test/1" },
        { filename: "Ted.Lasso.S04E09.CHT.ass", url: "https://assrt.test/2" },
        { filename: "Ted.Lasso.S04E09.EN&CHS.ass", url: "https://assrt.test/3" },
        { filename: "Ted.Lasso.S04E09.EN.srt", url: "https://assrt.test/4" },
      ],
    });

    expect(res.status).toBe("succeeded");
    expect(res.landedFilenames).toEqual(["Ted.Lasso.S04E09.EN&CHS.ass"]);
    expect(downloadedUrls).toEqual(["https://assrt.test/3"]);
  });

  it("keeps all variants when manual ingestAssrtSubtitlePackage omits preferSingleVariantPerEpisode", async () => {
    const repo = new InMemoryWorkflowRepository();
    const rootDir = tempDir();
    let idx = 0;
    const res = await ingestAssrtSubtitlePackage({
      repository: repo,
      accountId: "acct_1",
      tmdbId: 97546,
      mediaType: "tv",
      candidateId: 733847,
      rootDir,
      files: [
        { filename: "Ted.Lasso.S04E09.CHS.ass", url: "https://assrt.test/1" },
        { filename: "Ted.Lasso.S04E09.EN&CHS.ass", url: "https://assrt.test/2" },
      ],
      fetchBinary: async () => {
        idx += 1;
        return Buffer.from(`1\n00:00:01,000 --> 00:00:02,000\nsub-${idx}\n`, "utf8");
      },
    });

    expect(res.status).toBe("succeeded");
    expect(res.landedCount).toBe(2);
    expect(res.landedFilenames).toEqual([
      "Ted.Lasso.S04E09.CHS.ass",
      "Ted.Lasso.S04E09.EN&CHS.ass",
    ]);
  });

  it("filters zip-extracted variants when preferSingleVariantPerEpisode is true", async () => {
    const repo = new InMemoryWorkflowRepository();
    const rootDir = tempDir();
    const zipBuffer = buildTestZip([
      { name: "Show.S01E01.CHT.srt", content: "1\n00:00:01,000 --> 00:00:02,000\n繁\n" },
      { name: "Show.S01E01.EN&CHS.ass", content: "[Script Info]\nTitle: 双语\n" },
      { name: "Show.S01E01.EN.srt", content: "1\n00:00:01,000 --> 00:00:02,000\nEN\n" },
    ]);

    const res = await ingestAssrtSubtitlePackage({
      repository: repo,
      accountId: "acct_1",
      tmdbId: 555,
      mediaType: "tv",
      candidateId: 901,
      preferSingleVariantPerEpisode: true,
      rootDir,
      files: [{ filename: "Show.S01.zip", url: "https://assrt.test/archive.zip" }],
      fetchBinary: async () => zipBuffer,
    });

    expect(res.status).toBe("succeeded");
    expect(res.landedFilenames).toEqual(["Show.S01E01.EN&CHS.ass"]);
    expect(res.skippedCount).toBe(2);
  });
});
