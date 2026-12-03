import { episodeCodeFromFileName } from "../episode-code.js";

export interface IndexedSubtitleFile {
  key: string;
  filename: string;
  url: string;
}

const SUBTITLE_EXTENSION_SCORES: Record<string, number> = {
  ".ass": 5,
  ".ssa": 5,
  ".srt": 4,
  ".vtt": 2,
};

const BILINGUAL_SIMPLIFIED_PATTERN =
  /(?:^|[._\-\s[\]()])(?:(?:en|eng|jp|jpn|jap|kor?)&(?:chs|sc|gb)|(?:chs|sc|gb)&(?:en|eng|jp|jpn|jap|kor?)|chs[_+-]?(?:en|eng|jp|jpn)|sc[_+-]?(?:en|eng|jp|jpn)|简英|英简|简日|日简|中英|双语)(?=$|[._\-\s[\]()])/i;
const SIMPLIFIED_TOKEN_PATTERN =
  /(?:^|[._\-\s[\]()&])(?:chs|sc|gb|zh-cn|zh-hans|hans|简体|简中|简字|简)(?=$|[._\-\s[\]()&])/i;
const BILINGUAL_TRADITIONAL_PATTERN =
  /(?:^|[._\-\s[\]()])(?:(?:en|eng|jp|jpn|jap|kor?)&(?:cht|tc|big5)|(?:cht|tc|big5)&(?:en|eng|jp|jpn|jap|kor?)|cht[_+-]?(?:en|eng|jp|jpn)|tc[_+-]?(?:en|eng|jp|jpn)|繁英|英繁|繁日|日繁)(?=$|[._\-\s[\]()])/i;
const TRADITIONAL_TOKEN_PATTERN =
  /(?:^|[._\-\s[\]()&])(?:cht|tc|big5|zh-tw|zh-hk|zh-hant|hant|繁体|繁中|繁字|繁)(?=$|[._\-\s[\]()&])/i;
const GENERIC_CHINESE_TOKEN_PATTERN =
  /(?:^|[._\-\s[\]()&])(?:chi|chn|zh|中文|中字)(?=$|[._\-\s[\]()&])/i;
const FOREIGN_TOKEN_PATTERN =
  /(?:^|[._\-\s[\]()&])(?:en|eng|english|en-us|en-gb|jp|jpn|jap|japanese|ko|kor|korean|英文|英语|日文|日语|韩文|韩语)(?=$|[._\-\s[\]()&])/i;
const TRAILING_LANG_SEGMENT_PATTERN =
  /(?:[._\-\s[\]()]+)(?:(?:(?:en|eng|jp|jpn|jap|kor?)&)?(?:chs|cht|sc|tc|gb|big5|zh-cn|zh-tw|zh-hk|zh-hans|zh-hant|hans|hant|chi|chn|zh|en|eng|english|en-us|en-gb|jp|jpn|jap|japanese|ko|kor|korean|简体|繁体|简中|繁中|简字|繁字|简英|繁英|简日|繁日|中英|双语|中文|中字|英文|日文|韩文|简|繁)(?:&(?:en|eng|jp|jpn|jap|kor?|chs|cht|sc|tc))?)+[\]\)\s._-]*$/i;

function scoreSubtitleVariant(filename: string): number {
  const extMatch = /\.([a-z0-9]+)$/i.exec(filename);
  const ext = extMatch ? `.${extMatch[1]!.toLowerCase()}` : "";
  const stem = ext ? filename.slice(0, -ext.length) : filename;
  const formatScore = SUBTITLE_EXTENSION_SCORES[ext] ?? 1;

  const hasSimplified = SIMPLIFIED_TOKEN_PATTERN.test(stem);
  const hasTraditional = TRADITIONAL_TOKEN_PATTERN.test(stem);
  const hasGenericChinese = GENERIC_CHINESE_TOKEN_PATTERN.test(stem);
  const hasForeign = FOREIGN_TOKEN_PATTERN.test(stem);

  let languageScore = 10; // unmarked
  if (BILINGUAL_SIMPLIFIED_PATTERN.test(stem) || (hasSimplified && hasForeign)) {
    languageScore = 40;
  } else if (hasSimplified) {
    languageScore = 35;
  } else if (BILINGUAL_TRADITIONAL_PATTERN.test(stem) || (hasTraditional && hasForeign)) {
    languageScore = 20;
  } else if (hasTraditional) {
    languageScore = 15;
  } else if (hasGenericChinese && hasForeign) {
    languageScore = 38;
  } else if (hasGenericChinese) {
    languageScore = 30;
  } else if (hasForeign) {
    languageScore = -50;
  }

  return languageScore * 10 + formatScore;
}

function subtitleGroupKey(filename: string, index: number): string {
  const episodeCode = episodeCodeFromFileName(filename);
  if (episodeCode) {
    return `ep:${episodeCode}`;
  }
  const stem = filename.replace(/\.[a-z0-9]+$/i, "");
  const hasKnownLangTag =
    BILINGUAL_SIMPLIFIED_PATTERN.test(stem) ||
    SIMPLIFIED_TOKEN_PATTERN.test(stem) ||
    BILINGUAL_TRADITIONAL_PATTERN.test(stem) ||
    TRADITIONAL_TOKEN_PATTERN.test(stem) ||
    GENERIC_CHINESE_TOKEN_PATTERN.test(stem) ||
    FOREIGN_TOKEN_PATTERN.test(stem);
  if (hasKnownLangTag) {
    const normalizedStem = stem.replace(TRAILING_LANG_SEGMENT_PATTERN, "").toLowerCase();
    if (normalizedStem.length > 0) {
      return `movie:${normalizedStem}`;
    }
  }
  return `keep:${index}`;
}

/**
 * Filter an assrt.net subtitle package down to one preferred Chinese variant per
 * episode (or per movie/stem group), avoiding downloading 8-10 duplicate language/format
 * variants (e.g. CHS/CHT/EN&CHS/EN&CHT/EN × ass/srt) that trigger assrt onthefly rate limits.
 * Identical filenames within a group are preserved intact.
 */
export function selectPreferredSubtitleVariants<T extends { filename: string }>(files: T[]): T[] {
  if (files.length <= 1) return [...files];

  const groups = new Map<string, Array<{ index: number; file: T }>>();
  files.forEach((file, index) => {
    const key = subtitleGroupKey(file.filename, index);
    const list = groups.get(key);
    if (list) {
      list.push({ index, file });
    } else {
      groups.set(key, [{ index, file }]);
    }
  });

  const keepIndices = new Set<number>();
  for (const entries of groups.values()) {
    if (entries.length <= 1 || new Set(entries.map((entry) => entry.file.filename)).size <= 1) {
      for (const entry of entries) keepIndices.add(entry.index);
      continue;
    }
    let best = entries[0]!;
    let bestScore = scoreSubtitleVariant(best.file.filename);
    for (let i = 1; i < entries.length; i++) {
      const candidate = entries[i]!;
      const score = scoreSubtitleVariant(candidate.file.filename);
      if (score > bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
    keepIndices.add(best.index);
  }

  return files.filter((_, index) => keepIndices.has(index));
}

/** Assign a stable occurrence key so duplicate filenames remain distinct across detail refreshes. */
export function indexSubtitleFiles(files: Array<{ filename: string; url: string }>): IndexedSubtitleFile[] {
  const occurrences = new Map<string, number>();
  return files.map((file) => {
    const occurrence = occurrences.get(file.filename) ?? 0;
    occurrences.set(file.filename, occurrence + 1);
    return { ...file, key: `${file.filename.replaceAll("#", "##")}#${occurrence}` };
  });
}

/** Select the next pending chunk using only the freshly minted URLs. */
export function selectSubtitleChunk(
  initial: IndexedSubtitleFile[],
  refreshed: IndexedSubtitleFile[],
  pending: ReadonlySet<string>,
  chunkSize: number,
): { selected: IndexedSubtitleFile[]; missing: string[] } {
  const size = Math.max(1, Math.floor(chunkSize));
  const refreshedByKey = new Map(refreshed.map((file) => [file.key, file]));
  const pendingFiles = initial.filter((file) => pending.has(file.key));
  const selectedKeys = new Set<string>();
  const selectedNames = new Set<string>();
  for (const original of pendingFiles) {
    if (selectedKeys.size >= size) break;
    if (selectedNames.has(original.filename)) continue;
    selectedKeys.add(original.key);
    selectedNames.add(original.filename);
  }
  const selected: IndexedSubtitleFile[] = [];
  const missing: string[] = [];
  for (const original of pendingFiles) {
    if (!selectedKeys.has(original.key)) continue;
    const fresh = refreshedByKey.get(original.key);
    if (fresh) selected.push(fresh);
    else missing.push(original.key);
  }
  return { selected, missing };
}
