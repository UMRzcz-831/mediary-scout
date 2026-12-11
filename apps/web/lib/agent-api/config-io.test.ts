import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockGlobalSettings, mockAccountSettings, mockStorages } = vi.hoisted(() => ({
  mockGlobalSettings: new Map<string, string>(),
  mockAccountSettings: new Map<string, string>(),
  mockStorages: [{ id: "cs_1", provider: "pan115", label: "主盘" }],
}));

vi.mock("../workflow-runtime", () => {
  const acctKey = (accountId: string, key: string) => `${accountId}::${key}`;
  const repository = {
    getSetting: vi.fn(async (key: string) => mockGlobalSettings.get(key) ?? null),
    setSetting: vi.fn(async (key: string, value: string) => {
      mockGlobalSettings.set(key, value);
    }),
    getAccountSetting: vi.fn(async (accountId: string, key: string) => {
      return mockAccountSettings.get(acctKey(accountId, key)) ?? null;
    }),
    setAccountSetting: vi.fn(async (accountId: string, key: string, value: string) => {
      mockAccountSettings.set(acctKey(accountId, key), value);
    }),
    listConnectedStorages: vi.fn(async () => mockStorages),
  };
  return {
    getWorkflowRepository: vi.fn(() => repository),
    getAccountScopedSettings: vi.fn((accountId: string) => ({
      getSetting: async (key: string) => mockAccountSettings.get(acctKey(accountId, key)) ?? null,
    })),
    getLlmConfig: vi.fn(async (settings: { getSetting: (k: string) => Promise<string | null> }) => ({
      baseURL: await settings.getSetting("llm_base_url"),
      modelId: await settings.getSetting("llm_model_id"),
      apiKey: await settings.getSetting("llm_api_key"),
    })),
    getQualityPreference: vi.fn(async (settings: { getSetting: (k: string) => Promise<string | null> }) =>
      (await settings.getSetting("quality_preference")) ?? undefined,
    ),
    getSelectionPreference: vi.fn(async (settings: { getSetting: (k: string) => Promise<string | null> }) =>
      (await settings.getSetting("selection_preference")) ?? undefined,
    ),
    getPreferredLanguage: vi.fn(async (settings: { getSetting: (k: string) => Promise<string | null> }) =>
      (await settings.getSetting("preferred_language")) ?? undefined,
    ),
    getDailySweepTime: vi.fn(async () => mockGlobalSettings.get("daily_sweep_time") ?? "09:30"),
    getDailySweepTimes: vi.fn(async () => {
      const raw = mockGlobalSettings.get("daily_sweep_times");
      return raw ? (JSON.parse(raw) as string[]) : [mockGlobalSettings.get("daily_sweep_time") ?? "09:30"];
    }),
    getPatrolConcurrency: vi.fn(async () => {
      const raw = mockGlobalSettings.get("patrol_max_concurrent_runs");
      return raw ? Number(raw) : 2;
    }),
    getProwlarrConfig: vi.fn(async () => ({ baseURL: "", apiKey: null })),
    getHaisouApiKey: vi.fn(async (settings: { getSetting: (k: string) => Promise<string | null> }) =>
      await settings.getSetting("haisou_api_key"),
    ),
    getJevConfig: vi.fn(async (settings: { getSetting: (k: string) => Promise<string | null> }) => ({
      baseUrl: await settings.getSetting("jev_base_url"),
      apiKey: await settings.getSetting("jev_api_key"),
      enabled: (await settings.getSetting("jev_prefilter_enabled")) === "1",
    })),
    getJevBaseUrlOverride: vi.fn(async () => ""),
    getJevInheritedBaseUrl: vi.fn(async () => "https://jev.example.com"),
    getAssrtToken: vi.fn(async (settings: { getSetting: (k: string) => Promise<string | null> }) =>
      await settings.getSetting("assrt_token"),
    ),
    jevConfigFingerprint: vi.fn(() => "fp"),
    LLM_BASE_URL_SETTING_KEY: "llm_base_url",
    LLM_API_KEY_SETTING_KEY: "llm_api_key",
    LLM_MODEL_ID_SETTING_KEY: "llm_model_id",
    QUALITY_PREFERENCE_SETTING_KEY: "quality_preference",
    SELECTION_PREFERENCE_SETTING_KEY: "selection_preference",
    PREFERRED_LANGUAGE_SETTING_KEY: "preferred_language",
    DAILY_SWEEP_TIME_SETTING_KEY: "daily_sweep_time",
    DAILY_SWEEP_TIMES_SETTING_KEY: "daily_sweep_times",
    MAX_DAILY_SWEEP_TIMES: 6,
    PATROL_CONCURRENCY_SETTING_KEY: "patrol_max_concurrent_runs",
    MAX_PATROL_CONCURRENCY: 5,
    PANSOU_BASE_URL_SETTING_KEY: "pansou_base_url",
    PANSOU_HEALTH_SETTING_KEY: "pansou_health",
    PROWLARR_BASE_URL_SETTING_KEY: "prowlarr_base_url",
    PROWLARR_API_KEY_SETTING_KEY: "prowlarr_api_key",
    HAISOU_API_KEY_SETTING_KEY: "haisou_api_key",
    JEV_BASE_URL_SETTING_KEY: "jev_base_url",
    JEV_API_KEY_SETTING_KEY: "jev_api_key",
    JEV_PREFILTER_ENABLED_SETTING_KEY: "jev_prefilter_enabled",
    JEV_HEALTH_SETTING_KEY: "jev_health",
    JEV_MODEL_SETTING_KEY: "jev_model",
    JEV_PROBED_FOR_SETTING_KEY: "jev_probed_for",
    TMDB_API_KEY_SETTING_KEY: "tmdb_api_key",
    ASSRT_TOKEN_SETTING_KEY: "assrt_token",
  };
});

import { isMaskedPlaceholder, maskSecret, readAgentConfig, writeAgentConfig } from "./config-io";

describe("maskSecret", () => {
  it("masks a long secret keeping the last 4 chars", () => {
    expect(maskSecret("sk-abcdefghijklmnop")).toBe("***mnop");
  });

  it("fully masks a short secret", () => {
    expect(maskSecret("abc123")).toBe("***");
  });

  it("returns null for empty / whitespace / nullish", () => {
    expect(maskSecret(null)).toBeNull();
    expect(maskSecret(undefined)).toBeNull();
    expect(maskSecret("")).toBeNull();
    expect(maskSecret("   ")).toBeNull();
  });
});

describe("isMaskedPlaceholder", () => {
  it("detects a masked value being echoed back", () => {
    expect(isMaskedPlaceholder("***mnop")).toBe(true);
    expect(isMaskedPlaceholder("sk-***7f2a")).toBe(true);
    expect(isMaskedPlaceholder("***")).toBe(true);
  });

  it("passes a genuine new secret", () => {
    expect(isMaskedPlaceholder("sk-realkey123456")).toBe(false);
    expect(isMaskedPlaceholder("https://api.example.com")).toBe(false);
  });
});

describe("readAgentConfig / writeAgentConfig", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGlobalSettings.clear();
    mockAccountSettings.clear();
  });

  it("validates, normalizes, and persists dailySweepTimes and patrolConcurrency", async () => {
    const okRes = await writeAgentConfig("acct_1", {
      dailySweepTimes: ["21:30", "09:30", "09:30"],
      patrolConcurrency: 4,
    });
    expect(okRes).toEqual({ ok: true, updated: ["dailySweepTimes", "patrolConcurrency"] });
    expect(mockGlobalSettings.get("daily_sweep_times")).toBe(JSON.stringify(["09:30", "21:30"]));
    expect(mockGlobalSettings.get("daily_sweep_time")).toBe("09:30");
    expect(mockGlobalSettings.get("patrol_max_concurrent_runs")).toBe("4");

    const view = await readAgentConfig("acct_1");
    expect(view.dailySweepTimes).toEqual(["09:30", "21:30"]);
    expect(view.dailySweepTime).toBe("09:30");
    expect(view.patrolConcurrency).toBe(4);

    expect(await writeAgentConfig("acct_1", { dailySweepTimes: [] })).toMatchObject({
      ok: false,
      field: "dailySweepTimes",
    });
    expect(await writeAgentConfig("acct_1", { dailySweepTimes: ["25:00"] })).toMatchObject({
      ok: false,
      field: "dailySweepTimes",
    });
    expect(
      await writeAgentConfig("acct_1", {
        dailySweepTimes: ["01:00", "02:00", "03:00", "04:00", "05:00", "06:00", "07:00"],
      }),
    ).toMatchObject({ ok: false, field: "dailySweepTimes" });

    expect(await writeAgentConfig("acct_1", { patrolConcurrency: 0 })).toMatchObject({
      ok: false,
      field: "patrolConcurrency",
    });
    expect(await writeAgentConfig("acct_1", { patrolConcurrency: 6 })).toMatchObject({
      ok: false,
      field: "patrolConcurrency",
    });
    expect(await writeAgentConfig("acct_1", { patrolConcurrency: 1.5 })).toMatchObject({
      ok: false,
      field: "patrolConcurrency",
    });
  });

  it("persists and masks assrtToken", async () => {
    const res = await writeAgentConfig("acct_1", { assrtToken: "assrt_live_token_9876" });
    expect(res).toEqual({ ok: true, updated: ["assrtToken"] });
    expect(mockAccountSettings.get("acct_1::assrt_token")).toBe("assrt_live_token_9876");

    const view = await readAgentConfig("acct_1");
    expect(view.assrtToken).toBe("***9876");
  });

  it("enforces push.webhook SSRF protection while allowing LAN RFC1918 IPs", async () => {
    expect(await writeAgentConfig("acct_1", { push: { webhook: "http://127.0.0.1:8080/hook" } })).toMatchObject({
      ok: false,
      field: "push.webhook",
    });
    expect(
      await writeAgentConfig("acct_1", { push: { webhook: "http://169.254.169.254/latest/meta-data/" } }),
    ).toMatchObject({
      ok: false,
      field: "push.webhook",
    });

    const lanRes = await writeAgentConfig("acct_1", {
      push: { webhook: "http://192.168.1.50:5678/webhook" },
    });
    expect(lanRes).toEqual({ ok: true, updated: ["push.webhook"] });
    expect(mockAccountSettings.get("acct_1::push_webhook")).toBe("http://192.168.1.50:5678/webhook");
  });

  it("validates push.webhookAuthHeader (CRLF/format) and push.webhookEvents", async () => {
    expect(
      await writeAgentConfig("acct_1", { push: { webhookAuthHeader: "Bearer tok\r\nX-Evil: 1" } }),
    ).toMatchObject({
      ok: false,
      field: "push.webhookAuthHeader",
    });
    expect(
      await writeAgentConfig("acct_1", { push: { webhookAuthHeader: "invalid" } }),
    ).toMatchObject({
      ok: false,
      field: "push.webhookAuthHeader",
    });
    expect(
      await writeAgentConfig("acct_1", { push: { webhookEvents: ["run.completed", "bogus.event"] } }),
    ).toMatchObject({
      ok: false,
      field: "push.webhookEvents",
    });

    const okRes = await writeAgentConfig("acct_1", {
      push: {
        webhookAuthHeader: "Bearer routine_secret_abcd",
        webhookSecret: "whsec_c2VjcmV0MTIzNA==",
        webhookEvents: ["run.completed", "run.failed", "run.completed"],
      },
    });
    expect(okRes).toEqual({
      ok: true,
      updated: ["push.webhookAuthHeader", "push.webhookSecret", "push.webhookEvents"],
    });

    const view = await readAgentConfig("acct_1");
    expect(view.push.webhookAuthHeader).toBe("***abcd");
    expect(view.push.webhookSecret).toBe("***NA==");
    expect(view.push.webhookEvents).toEqual(["run.completed", "run.failed"]);
  });

  it("rejects *** masked placeholders on all new secret fields", async () => {
    const cases: Array<[Parameters<typeof writeAgentConfig>[1], string]> = [
      [{ assrtToken: "***1234" }, "assrtToken"],
      [{ haisou: { apiKey: "***" } }, "haisou.apiKey"],
      [{ jev: { apiKey: "jev-***9999" } }, "jev.apiKey"],
      [{ push: { webhook: "https://***" } }, "push.webhook"],
      [{ push: { webhookAuthHeader: "***abcd" } }, "push.webhookAuthHeader"],
      [{ push: { webhookSecret: "***" } }, "push.webhookSecret"],
    ];
    for (const [input, expectedField] of cases) {
      const res = await writeAgentConfig("acct_1", input);
      expect(res).toMatchObject({ ok: false, field: expectedField });
    }
  });
});
