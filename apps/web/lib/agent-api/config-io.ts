import {
  assertSafeWebhookUrl,
  HaisouResourceProvider,
  normalizeSelectionPreference,
  parseWebhookAuthHeader,
  SELECTION_PREFERENCE_MAX_LENGTH,
  WEBHOOK_EVENT_TYPES,
  type WebhookEventType,
} from "@media-track/workflow";
import {
  getWorkflowRepository,
  getAccountScopedSettings,
  getLlmConfig,
  getQualityPreference,
  getSelectionPreference,
  getPreferredLanguage,
  getDailySweepTime,
  getDailySweepTimes,
  getPatrolConcurrency,
  getProwlarrConfig,
  getHaisouApiKey,
  getJevConfig,
  getJevBaseUrlOverride,
  getJevInheritedBaseUrl,
  getAssrtToken,
  jevConfigFingerprint,
  LLM_BASE_URL_SETTING_KEY,
  LLM_API_KEY_SETTING_KEY,
  LLM_MODEL_ID_SETTING_KEY,
  QUALITY_PREFERENCE_SETTING_KEY,
  SELECTION_PREFERENCE_SETTING_KEY,
  PREFERRED_LANGUAGE_SETTING_KEY,
  DAILY_SWEEP_TIME_SETTING_KEY,
  DAILY_SWEEP_TIMES_SETTING_KEY,
  MAX_DAILY_SWEEP_TIMES,
  PATROL_CONCURRENCY_SETTING_KEY,
  MAX_PATROL_CONCURRENCY,
  PANSOU_BASE_URL_SETTING_KEY,
  PANSOU_HEALTH_SETTING_KEY,
  PROWLARR_BASE_URL_SETTING_KEY,
  PROWLARR_API_KEY_SETTING_KEY,
  HAISOU_API_KEY_SETTING_KEY,
  JEV_BASE_URL_SETTING_KEY,
  JEV_API_KEY_SETTING_KEY,
  JEV_PREFILTER_ENABLED_SETTING_KEY,
  JEV_HEALTH_SETTING_KEY,
  JEV_MODEL_SETTING_KEY,
  JEV_PROBED_FOR_SETTING_KEY,
  TMDB_API_KEY_SETTING_KEY,
  ASSRT_TOKEN_SETTING_KEY,
} from "../workflow-runtime";

const PUSH_CHANNEL_KEYS = ["bark", "serverchan", "wecom", "webhook"] as const;
type PushChannelKey = (typeof PUSH_CHANNEL_KEYS)[number];
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export interface AgentConfigPushView {
  bark?: string;
  serverchan?: string;
  wecom?: string;
  webhook?: string;
  webhookAuthHeader?: string;
  webhookSecret?: string;
  webhookEvents?: WebhookEventType[];
}

export interface AgentConfigView {
  llm: { baseURL: string | null; modelId: string | null; apiKey: string | null };
  qualityPreference: string | undefined;
  selectionPreference: string | undefined;
  preferredLanguage: string | undefined;
  dailySweepTime: string;
  dailySweepTimes: string[];
  patrolConcurrency: number;
  pansouBaseUrl: string | null;
  prowlarr: { baseURL: string; apiKey: string | null } | null;
  haisou: { apiKey: string | null };
  jev: { baseUrl: string | null; apiKey: string | null; prefilterEnabled: boolean };
  tmdbApiKey: string | null;
  assrtToken: string | null;
  push: AgentConfigPushView;
  storages: Array<{ id: string; brand: string; name: string | null }>;
}

/** Mask a secret: keep last 4 chars if long enough, else full mask. */
export function maskSecret(value: string | null | undefined): string | null {
  const v = value?.trim();
  if (!v) {
    return null;
  }
  return v.length > 8 ? `***${v.slice(-4)}` : "***";
}

/** True when a write value looks like a masked placeholder being echoed back. */
export function isMaskedPlaceholder(value: string): boolean {
  return value.includes("***");
}

function parseWebhookEventsSetting(raw: string | null | undefined): WebhookEventType[] | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      const valid = parsed.filter(
        (v): v is WebhookEventType => typeof v === "string" && (WEBHOOK_EVENT_TYPES as readonly string[]).includes(v),
      );
      return valid.length > 0 ? valid : undefined;
    }
  } catch {
    // fallback to comma-separated
  }
  const split = trimmed
    .split(",")
    .map((s) => s.trim())
    .filter((v): v is WebhookEventType => (WEBHOOK_EVENT_TYPES as readonly string[]).includes(v));
  return split.length > 0 ? split : undefined;
}

export async function readAgentConfig(accountId: string): Promise<AgentConfigView> {
  const settings = getAccountScopedSettings(accountId);
  const repository = getWorkflowRepository();
  const [
    llm,
    quality,
    selectionPreference,
    language,
    sweepTime,
    sweepTimes,
    patrolConcurrency,
    prowlarr,
    haisouApiKey,
    jev,
    assrtToken,
    storageRows,
  ] = await Promise.all([
    getLlmConfig(settings),
    getQualityPreference(settings),
    getSelectionPreference(settings),
    getPreferredLanguage(settings),
    getDailySweepTime(repository),
    getDailySweepTimes(repository),
    getPatrolConcurrency(repository),
    getProwlarrConfig(settings),
    getHaisouApiKey(settings),
    getJevConfig(settings),
    getAssrtToken(settings),
    repository.listConnectedStorages(accountId),
  ]);
  const pansou = (await settings.getSetting(PANSOU_BASE_URL_SETTING_KEY))?.trim() || null;
  const tmdbKey = (await settings.getSetting(TMDB_API_KEY_SETTING_KEY))?.trim() || null;

  const push: AgentConfigPushView = {};
  for (const key of PUSH_CHANNEL_KEYS) {
    const value = (await settings.getSetting(`push_${key}`))?.trim();
    if (value) {
      const masked = maskSecret(value);
      if (masked) {
        push[key] = masked;
      }
    }
  }
  const webhookAuthHeader = (await settings.getSetting("push_webhook_auth_header"))?.trim();
  if (webhookAuthHeader) {
    const masked = maskSecret(webhookAuthHeader);
    if (masked) push.webhookAuthHeader = masked;
  }
  const webhookSecret = (await settings.getSetting("push_webhook_secret"))?.trim();
  if (webhookSecret) {
    const masked = maskSecret(webhookSecret);
    if (masked) push.webhookSecret = masked;
  }
  const webhookEvents = parseWebhookEventsSetting(await settings.getSetting("push_webhook_events"));
  if (webhookEvents) {
    push.webhookEvents = webhookEvents;
  }

  return {
    llm: {
      baseURL: llm.baseURL ?? null,
      modelId: llm.modelId ?? null,
      apiKey: maskSecret(llm.apiKey),
    },
    qualityPreference: quality,
    selectionPreference,
    preferredLanguage: language,
    dailySweepTime: sweepTimes[0] ?? sweepTime,
    dailySweepTimes: sweepTimes,
    patrolConcurrency,
    pansouBaseUrl: pansou,
    prowlarr: prowlarr.baseURL
      ? { baseURL: prowlarr.baseURL, apiKey: maskSecret(prowlarr.apiKey) }
      : null,
    haisou: { apiKey: maskSecret(haisouApiKey) },
    jev: {
      baseUrl: jev.baseUrl ?? null,
      apiKey: maskSecret(jev.apiKey),
      prefilterEnabled: jev.enabled,
    },
    tmdbApiKey: maskSecret(tmdbKey),
    assrtToken: maskSecret(assrtToken),
    push,
    storages: storageRows.map((row) => ({
      id: row.id,
      brand: row.provider,
      name: row.label,
    })),
  };
}

export interface AgentConfigWriteInput {
  llm?: { baseURL?: string; modelId?: string; apiKey?: string };
  qualityPreference?: string;
  selectionPreference?: string;
  preferredLanguage?: string;
  dailySweepTime?: string;
  dailySweepTimes?: string[];
  patrolConcurrency?: number;
  pansouBaseUrl?: string;
  prowlarr?: { baseURL?: string; apiKey?: string };
  haisou?: { apiKey?: string };
  jev?: { baseUrl?: string; apiKey?: string; prefilterEnabled?: boolean };
  tmdbApiKey?: string;
  assrtToken?: string;
  push?: Partial<Record<PushChannelKey, string>> & {
    webhookAuthHeader?: string;
    webhookSecret?: string;
    webhookEvents?: string[];
  };
}

export type AgentConfigWriteResult =
  | { ok: true; updated: string[] }
  | { ok: false; field: string; message: string };

const QUALITY_VALUES = ["high", "medium"];

/**
 * Partial update: only provided fields are written. Secret fields reject
 * masked placeholders ("***…") so an agent echoing back a read value can
 * never destroy the real secret.
 */
export async function writeAgentConfig(
  accountId: string,
  input: AgentConfigWriteInput,
): Promise<AgentConfigWriteResult> {
  const repository = getWorkflowRepository();
  const updated: string[] = [];

  const setAccount = (key: string, value: string) =>
    repository.setAccountSetting(accountId, key, value);

  const secretFields: Array<[string | undefined, string]> = [
    [input.llm?.apiKey, "llm.apiKey"],
    [input.prowlarr?.apiKey, "prowlarr.apiKey"],
    [input.haisou?.apiKey, "haisou.apiKey"],
    [input.jev?.apiKey, "jev.apiKey"],
    [input.tmdbApiKey, "tmdbApiKey"],
    [input.assrtToken, "assrtToken"],
    [input.push?.bark, "push.bark"],
    [input.push?.serverchan, "push.serverchan"],
    [input.push?.wecom, "push.wecom"],
    [input.push?.webhook, "push.webhook"],
    [input.push?.webhookAuthHeader, "push.webhookAuthHeader"],
    [input.push?.webhookSecret, "push.webhookSecret"],
  ];
  for (const [value, field] of secretFields) {
    if (value !== undefined && isMaskedPlaceholder(value)) {
      return {
        ok: false,
        field,
        message: `拒绝写入脱敏占位值（含 ***）。请提供完整的新值，或不传该字段保持不变。`,
      };
    }
  }

  if (input.qualityPreference !== undefined) {
    if (!QUALITY_VALUES.includes(input.qualityPreference)) {
      return {
        ok: false,
        field: "qualityPreference",
        message: `无效画质偏好，可选：${QUALITY_VALUES.join(" / ")}`,
      };
    }
    await setAccount(QUALITY_PREFERENCE_SETTING_KEY, input.qualityPreference);
    updated.push("qualityPreference");
  }

  if (input.selectionPreference !== undefined) {
    const normalized = normalizeSelectionPreference(input.selectionPreference);
    if (normalized.length > SELECTION_PREFERENCE_MAX_LENGTH) {
      return {
        ok: false,
        field: "selectionPreference",
        message: `选源要求最多 ${SELECTION_PREFERENCE_MAX_LENGTH} 字`,
      };
    }
    await setAccount(SELECTION_PREFERENCE_SETTING_KEY, normalized);
    updated.push("selectionPreference");
  }

  if (input.preferredLanguage !== undefined) {
    await setAccount(PREFERRED_LANGUAGE_SETTING_KEY, input.preferredLanguage.trim());
    updated.push("preferredLanguage");
  }

  if (input.dailySweepTimes !== undefined) {
    if (!Array.isArray(input.dailySweepTimes) || input.dailySweepTimes.length === 0) {
      return { ok: false, field: "dailySweepTimes", message: "至少需要 1 个巡检时间点" };
    }
    if (input.dailySweepTimes.length > MAX_DAILY_SWEEP_TIMES) {
      return { ok: false, field: "dailySweepTimes", message: `最多设置 ${MAX_DAILY_SWEEP_TIMES} 个巡检时间点` };
    }
    const normalizedTimes = [...new Set(input.dailySweepTimes.map((t) => t.trim()))];
    for (const slot of normalizedTimes) {
      if (!HHMM_RE.test(slot)) {
        return { ok: false, field: "dailySweepTimes", message: `无效时间格式 ${slot}，应为 00:00~23:59` };
      }
    }
    normalizedTimes.sort();
    await repository.setSetting(DAILY_SWEEP_TIMES_SETTING_KEY, JSON.stringify(normalizedTimes));
    await repository.setSetting(DAILY_SWEEP_TIME_SETTING_KEY, normalizedTimes[0]!);
    updated.push("dailySweepTimes");
  } else if (input.dailySweepTime !== undefined) {
    if (!HHMM_RE.test(input.dailySweepTime)) {
      return { ok: false, field: "dailySweepTime", message: "时间格式应为 HH:MM（00:00~23:59）" };
    }
    await repository.setSetting(DAILY_SWEEP_TIME_SETTING_KEY, input.dailySweepTime);
    await repository.setSetting(DAILY_SWEEP_TIMES_SETTING_KEY, JSON.stringify([input.dailySweepTime]));
    updated.push("dailySweepTime");
  }

  if (input.patrolConcurrency !== undefined) {
    if (
      !Number.isInteger(input.patrolConcurrency) ||
      input.patrolConcurrency < 1 ||
      input.patrolConcurrency > MAX_PATROL_CONCURRENCY
    ) {
      return {
        ok: false,
        field: "patrolConcurrency",
        message: `巡检并发需为 1~${MAX_PATROL_CONCURRENCY} 的整数`,
      };
    }
    await repository.setSetting(PATROL_CONCURRENCY_SETTING_KEY, String(input.patrolConcurrency));
    updated.push("patrolConcurrency");
  }

  if (input.llm) {
    if (input.llm.baseURL !== undefined) {
      const trimmed = input.llm.baseURL.trim();
      if (trimmed && !/^https?:\/\//.test(trimmed)) {
        return { ok: false, field: "llm.baseURL", message: "baseURL 需以 http(s):// 开头" };
      }
      await setAccount(LLM_BASE_URL_SETTING_KEY, trimmed);
      updated.push("llm.baseURL");
    }
    if (input.llm.modelId !== undefined) {
      await setAccount(LLM_MODEL_ID_SETTING_KEY, input.llm.modelId.trim());
      updated.push("llm.modelId");
    }
    if (input.llm.apiKey !== undefined) {
      await setAccount(LLM_API_KEY_SETTING_KEY, input.llm.apiKey.trim());
      updated.push("llm.apiKey");
    }
  }

  if (input.pansouBaseUrl !== undefined) {
    const trimmed = input.pansouBaseUrl.trim();
    if (trimmed) {
      const { probePanSou, validatePanSouBaseUrlFormat } = await import("../pansou-probe");
      const format = validatePanSouBaseUrlFormat(trimmed);
      if (!format.ok) {
        return { ok: false, field: "pansouBaseUrl", message: format.message };
      }
      const probe = await probePanSou(trimmed);
      if (!probe.ok) {
        return { ok: false, field: "pansouBaseUrl", message: probe.message };
      }
    }
    await setAccount(PANSOU_BASE_URL_SETTING_KEY, trimmed);
    await setAccount(PANSOU_HEALTH_SETTING_KEY, trimmed ? "ok" : "");
    updated.push("pansouBaseUrl");
  }

  if (input.prowlarr) {
    if (input.prowlarr.baseURL !== undefined) {
      const trimmed = input.prowlarr.baseURL.trim();
      if (trimmed && !/^https?:\/\//.test(trimmed)) {
        return { ok: false, field: "prowlarr.baseURL", message: "baseURL 需以 http(s):// 开头" };
      }
      await setAccount(PROWLARR_BASE_URL_SETTING_KEY, trimmed);
      updated.push("prowlarr.baseURL");
    }
    if (input.prowlarr.apiKey !== undefined) {
      await setAccount(PROWLARR_API_KEY_SETTING_KEY, input.prowlarr.apiKey.trim());
      updated.push("prowlarr.apiKey");
    }
  }

  if (input.haisou?.apiKey !== undefined) {
    const trimmed = input.haisou.apiKey.trim();
    if (trimmed) {
      const probe = new HaisouResourceProvider({ apiKey: trimmed });
      const snapshot = await probe.search({ keyword: "沙丘" });
      if (snapshot.sourceHealth && snapshot.sourceHealth.status !== "healthy") {
        return { ok: false, field: "haisou.apiKey", message: "海搜 API Key 无效或额度不足" };
      }
    }
    await setAccount(HAISOU_API_KEY_SETTING_KEY, trimmed);
    updated.push("haisou.apiKey");
  }

  if (input.jev) {
    if (input.jev.baseUrl !== undefined || input.jev.apiKey !== undefined) {
      const scoped = getAccountScopedSettings(accountId, repository);
      const effective = await getJevConfig(scoped);
      const typedUrl =
        input.jev.baseUrl !== undefined
          ? input.jev.baseUrl.trim()
          : await getJevBaseUrlOverride(accountId, repository);
      const typedKey = input.jev.apiKey !== undefined ? input.jev.apiKey.trim() : "";
      const clearing = input.jev.apiKey === "" && (input.jev.baseUrl === undefined || input.jev.baseUrl === "");
      if (clearing) {
        await setAccount(JEV_API_KEY_SETTING_KEY, "");
        await setAccount(JEV_BASE_URL_SETTING_KEY, "");
        await setAccount(JEV_HEALTH_SETTING_KEY, "");
        await setAccount(JEV_PROBED_FOR_SETTING_KEY, "");
        await setAccount(JEV_MODEL_SETTING_KEY, "");
        await setAccount(JEV_PREFILTER_ENABLED_SETTING_KEY, "0");
        updated.push("jev");
      } else {
        const ownKey = typedKey || (await repository.getAccountSetting(accountId, JEV_API_KEY_SETTING_KEY))?.trim() || "";
        const apiKey = typedKey || effective.apiKey || "";
        if (!apiKey) {
          return { ok: false, field: "jev.apiKey", message: "需要 Jev API Key" };
        }
        if (typedUrl && !ownKey) {
          return { ok: false, field: "jev.baseUrl", message: "自定义 Jev Base URL 需要同时提供你自己的 Jev API Key" };
        }
        const baseUrl = typedUrl || (await getJevInheritedBaseUrl(repository));
        const { probeJev, validateJevBaseUrlFormat } = await import("../jev-probe");
        if (typedUrl) {
          const format = validateJevBaseUrlFormat(typedUrl);
          if (!format.ok) {
            return { ok: false, field: "jev.baseUrl", message: format.message };
          }
        }
        const probe = await probeJev({ apiKey, baseUrl });
        if (!probe.ok) {
          return { ok: false, field: "jev", message: probe.message };
        }
        if (typedKey) await setAccount(JEV_API_KEY_SETTING_KEY, typedKey);
        if (input.jev.baseUrl !== undefined) await setAccount(JEV_BASE_URL_SETTING_KEY, typedUrl);
        await setAccount(JEV_HEALTH_SETTING_KEY, "ok");
        await setAccount(JEV_PROBED_FOR_SETTING_KEY, jevConfigFingerprint(apiKey, baseUrl));
        await setAccount(JEV_MODEL_SETTING_KEY, probe.model);
        await setAccount(JEV_PREFILTER_ENABLED_SETTING_KEY, input.jev.prefilterEnabled === false ? "0" : "1");
        updated.push("jev");
      }
    } else if (input.jev.prefilterEnabled !== undefined) {
      await setAccount(JEV_PREFILTER_ENABLED_SETTING_KEY, input.jev.prefilterEnabled ? "1" : "0");
      updated.push("jev.prefilterEnabled");
    }
  }

  if (input.tmdbApiKey !== undefined) {
    await setAccount(TMDB_API_KEY_SETTING_KEY, input.tmdbApiKey.trim());
    updated.push("tmdbApiKey");
  }

  if (input.assrtToken !== undefined) {
    await setAccount(ASSRT_TOKEN_SETTING_KEY, input.assrtToken.trim());
    updated.push("assrtToken");
  }

  if (input.push) {
    for (const key of PUSH_CHANNEL_KEYS) {
      const value = input.push[key];
      if (value !== undefined) {
        const trimmed = value.trim();
        if (key === "webhook" && trimmed) {
          try {
            assertSafeWebhookUrl(trimmed, "push.webhook");
          } catch (err) {
            return {
              ok: false,
              field: "push.webhook",
              message: err instanceof Error ? err.message : "无效的 Webhook URL",
            };
          }
        }
        await setAccount(`push_${key}`, trimmed);
        updated.push(`push.${key}`);
      }
    }
    if (input.push.webhookAuthHeader !== undefined) {
      const rawAuth = input.push.webhookAuthHeader;
      try {
        parseWebhookAuthHeader(rawAuth);
      } catch (err) {
        return {
          ok: false,
          field: "push.webhookAuthHeader",
          message: err instanceof Error ? err.message : "无效的 Webhook Auth Header",
        };
      }
      await setAccount("push_webhook_auth_header", rawAuth.trim());
      updated.push("push.webhookAuthHeader");
    }
    if (input.push.webhookSecret !== undefined) {
      if (/[\r\n\0]/.test(input.push.webhookSecret)) {
        return { ok: false, field: "push.webhookSecret", message: "Webhook Secret 含非法控制字符" };
      }
      await setAccount("push_webhook_secret", input.push.webhookSecret.trim());
      updated.push("push.webhookSecret");
    }
    if (input.push.webhookEvents !== undefined) {
      if (!Array.isArray(input.push.webhookEvents)) {
        return { ok: false, field: "push.webhookEvents", message: "webhookEvents 必须是字符串数组" };
      }
      const valid = input.push.webhookEvents.filter(
        (e): e is WebhookEventType => (WEBHOOK_EVENT_TYPES as readonly string[]).includes(e),
      );
      if (valid.length !== input.push.webhookEvents.length) {
        return {
          ok: false,
          field: "push.webhookEvents",
          message: `不支持的事件类型，可选：${WEBHOOK_EVENT_TYPES.join(", ")}`,
        };
      }
      await setAccount("push_webhook_events", valid.length > 0 ? JSON.stringify([...new Set(valid)]) : "");
      updated.push("push.webhookEvents");
    }
  }

  return { ok: true, updated };
}
