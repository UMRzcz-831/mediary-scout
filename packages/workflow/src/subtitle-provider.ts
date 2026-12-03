/**
 * assrt.net(伪射手)字幕 API 客户端。免费官方 API,零反爬。两段式:
 *   search(keyword) → sub/search → 候选降维成 {id, title, lang}(agent 只看这些)
 *   detail(id)      → sub/detail → 该字幕包的 filelist(文件名 + 单集直链)
 * 容错哲学(对齐 PanSou):任何非命中——空结果 / 配额超限(30900)/ invalid token
 * (20001)/ HTTP 错误 / 网络异常——一律返回空,绝不抛错,让上层软评判。
 */
const ASSRT_BASE_URL = "https://api.assrt.net/v1";
const ASSRT_FETCH_TIMEOUT_MS = 15000;

export type AssrtFetchJson = (url: string) => Promise<unknown>;

export interface AssrtCandidate {
  id: number;
  /** native_name(中文名)· videoname(发布名),给 agent 语义判断用。 */
  title: string;
  /** 语言标签,如 "英 简 双语"。空串表示未知。 */
  lang: string;
  /** 社区评分(vote_score)。API 无排序参数,这是给 agent 的"大家选择"证据。 */
  voteScore?: number;
  /** 字幕组/来源站(release_site),质量语义判断的证据。 */
  releaseSite?: string;
  /** 上传时间(upload_time),新旧判断证据。 */
  uploadTime?: string;
}

export interface AssrtSubtitleFile {
  filename: string;
  url: string;
}

/** The subtitle-provider surface the orchestrator/sandbox depend on (search +
 *  detail). AssrtSubtitleProvider implements it; tests inject a spy of the same
 *  shape. Named so the shape isn't hand-duplicated across call sites. */
export interface AssrtProviderPort {
  search(keyword: string): Promise<AssrtCandidate[]>;
  detail(id: number): Promise<AssrtSubtitleFile[]>;
}

export interface AssrtSubtitleProviderOptions {
  token: string;
  fetchJson?: AssrtFetchJson;
  sleep?: (ms: number) => Promise<void>;
  minRequestIntervalMs?: number;
  rateLimitBackoffMs?: number[];
}

class AssrtRateLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssrtRateLimitError";
  }
}

function isRateLimitError(error: unknown): boolean {
  if (error instanceof AssrtRateLimitError) return true;
  if (error instanceof Error) {
    return /\b(?:429|509|30900)\b/.test(error.message);
  }
  return false;
}

const DEFAULT_MIN_REQUEST_INTERVAL_MS = 1500;
const DEFAULT_RATE_LIMIT_BACKOFF_MS = [4000, 8000, 12000];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}
function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function parseAssrtId(entry: Record<string, unknown>): number | null {
  const raw = entry["id"] ?? entry["fileid"];
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function parseOptionalNumber(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : undefined;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

const ASSRT_SEARCH_PAGE_SIZE = 15;

function normalizeAssrtFilename(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return "";
  if (/(?:^|[\\/])__MACOSX(?:[\\/]|$)/i.test(trimmed)) return "";
  const base = trimmed.split(/[\\/]/).pop()?.trim() ?? "";
  if (!base || base.startsWith("._")) return "";
  return base;
}

export class AssrtSubtitleProvider {
  private readonly token: string;
  private readonly fetchJson: AssrtFetchJson;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly minRequestIntervalMs: number;
  private readonly rateLimitBackoffMs: number[];
  private requestChain: Promise<void> = Promise.resolve();
  private lastRequestAt = 0;

  constructor(options: AssrtSubtitleProviderOptions) {
    this.token = options.token;
    this.fetchJson = options.fetchJson ?? defaultAssrtFetchJson;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const hasCustomFetch = options.fetchJson !== undefined;
    this.minRequestIntervalMs =
      options.minRequestIntervalMs ?? (hasCustomFetch ? 0 : DEFAULT_MIN_REQUEST_INTERVAL_MS);
    this.rateLimitBackoffMs =
      options.rateLimitBackoffMs ?? (hasCustomFetch ? [0, 0, 0] : DEFAULT_RATE_LIMIT_BACKOFF_MS);
  }

  private enqueueRequest<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.requestChain.then(async () => {
      if (this.minRequestIntervalMs > 0 && this.lastRequestAt > 0) {
        const waitMs = this.minRequestIntervalMs - (Date.now() - this.lastRequestAt);
        if (waitMs > 0) {
          await this.sleep(waitMs);
        }
      }
      return fn();
    });
    this.requestChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async fetchJsonWithRetry(url: string): Promise<unknown> {
    return this.enqueueRequest(async () => {
      for (let attempt = 0; attempt <= this.rateLimitBackoffMs.length; attempt += 1) {
        let rateLimited = false;
        let body: unknown;
        try {
          body = await this.fetchJson(url);
        } catch (err) {
          if (!isRateLimitError(err)) {
            return null;
          }
          rateLimited = true;
        } finally {
          this.lastRequestAt = Date.now();
        }
        if (!rateLimited && isRecord(body) && body["status"] === 30900) {
          rateLimited = true;
        }
        if (!rateLimited) {
          return body;
        }
        if (attempt < this.rateLimitBackoffMs.length) {
          const backoffMs = this.rateLimitBackoffMs[attempt]!;
          if (backoffMs > 0) {
            await this.sleep(backoffMs);
          }
          continue;
        }
        return null;
      }
      return null;
    });
  }

  private async fetchSearchPage(keyword: string, pos: number): Promise<AssrtCandidate[]> {
    const posParam = pos > 0 ? `&pos=${pos}` : "";
    const url = `${ASSRT_BASE_URL}/sub/search?token=${encodeURIComponent(this.token)}&q=${encodeURIComponent(keyword)}&cnt=${ASSRT_SEARCH_PAGE_SIZE}${posParam}`;
    const body = await this.fetchJsonWithRetry(url);
    if (!isRecord(body) || body["status"] !== 0) return [];
    const sub = body["sub"];
    if (!isRecord(sub)) return [];
    const subs = sub["subs"];
    // No-result sends an empty OBJECT {}, a hit sends an ARRAY — so guard on Array.
    if (!Array.isArray(subs)) return [];
    const out: AssrtCandidate[] = [];
    for (const entry of subs) {
      if (!isRecord(entry)) continue;
      const id = parseAssrtId(entry);
      if (id === null) continue;
      const nativeName =
        str(entry["native_name"]).trim() ||
        str(entry["video_chinese_name"]).trim() ||
        str(entry["m_title"]).trim();
      const rawVideoName = str(entry["videoname"]).trim();
      const fallbackVideoName = str(entry["m_videoname"]).trim();
      const videoName =
        rawVideoName ||
        (fallbackVideoName && fallbackVideoName !== "不知道" ? fallbackVideoName : "");
      const title =
        nativeName && videoName && nativeName !== videoName
          ? `${nativeName} · ${videoName}`
          : nativeName || videoName || `assrt #${id}`;
      const rawLang =
        (isRecord(entry["lang"]) ? str(entry["lang"]["desc"]) : "") || str(entry["m_lang"]);
      const lang = rawLang.replace(/&nbsp;/gi, " ").replace(/\s+/g, " ").trim();
      // Community-pick evidence: the API can't sort by votes/downloads, so we
      // surface what search already returns (vote_score/release_site/upload_time)
      // and let the agent weigh it semantically. Keys omitted when absent.
      const voteScore = parseOptionalNumber(entry["vote_score"] ?? entry["score"]);
      const releaseSite =
        str(entry["release_site"]).trim() || str(entry["m_source"]).trim();
      const uploadTime =
        str(entry["upload_time"]).trim() || str(entry["uploadtime"]).trim();
      out.push({
        id,
        title,
        lang,
        ...(voteScore === undefined ? {} : { voteScore }),
        ...(releaseSite ? { releaseSite } : {}),
        ...(uploadTime ? { uploadTime } : {}),
      });
    }
    return out;
  }

  /** Search assrt for a keyword (up to 2 pages). Returns [] on ANY miss/error (never throws). */
  async search(keyword: string): Promise<AssrtCandidate[]> {
    const page1 = await this.fetchSearchPage(keyword, 0);
    if (page1.length < ASSRT_SEARCH_PAGE_SIZE) {
      return page1;
    }
    let page2: AssrtCandidate[] = [];
    try {
      page2 = await this.fetchSearchPage(keyword, ASSRT_SEARCH_PAGE_SIZE);
    } catch {
      return page1;
    }
    if (page2.length === 0) {
      return page1;
    }
    const seenIds = new Set(page1.map((c) => c.id));
    const merged = [...page1];
    for (const candidate of page2) {
      if (!seenIds.has(candidate.id)) {
        seenIds.add(candidate.id);
        merged.push(candidate);
      }
    }
    return merged;
  }

  /** Fetch one subtitle package's downloadable files. Prefers the per-episode
   *  filelist; falls back to the whole-package zip. [] on any miss/error. */
  async detail(id: number): Promise<AssrtSubtitleFile[]> {
    const url = `${ASSRT_BASE_URL}/sub/detail?token=${encodeURIComponent(this.token)}&id=${id}`;
    const body = await this.fetchJsonWithRetry(url);
    if (!isRecord(body) || body["status"] !== 0) return [];
    const sub = body["sub"];
    if (!isRecord(sub) || !Array.isArray(sub["subs"]) || sub["subs"].length === 0) return [];
    const record = sub["subs"][0];
    if (!isRecord(record)) return [];
    const filelist = record["filelist"];
    if (Array.isArray(filelist) && filelist.length > 0) {
      const files: AssrtSubtitleFile[] = [];
      for (const item of filelist) {
        if (!isRecord(item)) continue;
        const filename = normalizeAssrtFilename(str(item["f"]));
        const fileUrl = str(item["url"]).trim();
        if (filename && fileUrl) files.push({ filename, url: fileUrl });
      }
      if (files.length > 0) return files;
    }
    // Fallback: the whole-package zip.
    const zipName = normalizeAssrtFilename(str(record["filename"]));
    const zipUrl = str(record["url"]).trim();
    return zipName && zipUrl ? [{ filename: zipName, url: zipUrl }] : [];
  }
}

async function defaultAssrtFetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, { method: "GET", signal: AbortSignal.timeout(ASSRT_FETCH_TIMEOUT_MS) });
  if (response.status === 509 || response.status === 429) {
    throw new AssrtRateLimitError(`assrt rate-limited with HTTP ${response.status}`);
  }
  if (!response.ok) {
    throw new Error(`assrt request failed with HTTP ${response.status}`);
  }
  return response.json();
}
