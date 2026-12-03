import { afterEach, describe, expect, it, vi } from "vitest";
import type { GuangYaFetch } from "../src/guangya-client.js";
import { GuangYaAuthError, GuangYaClient } from "../src/guangya-client.js";

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function makeFetchFailedWithCause(code: string, message = "connect failed"): TypeError {
  const cause = Object.assign(new Error(message), { code });
  return Object.assign(new TypeError("fetch failed"), { cause });
}

function makeNamedError(name: string, message = "aborted"): Error {
  const err = new Error(message);
  err.name = name;
  return err;
}

function makeClient(
  fetchImpl: GuangYaFetch,
  extras?: { retryBackoffMs?: number[]; sleep?: (ms: number) => Promise<void> },
) {
  return new GuangYaClient({
    accessToken: "access-token",
    refreshToken: "refresh-token",
    deviceId: "did-test-0",
    fetchImpl,
    ...extras,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GuangYaClient transport retry", () => {
  it("retries up to 2 times (3 total attempts) on UND_ERR_CONNECT_TIMEOUT and succeeds", async () => {
    let calls = 0;
    const sleep = vi.fn(async () => {});
    const fetchImpl = vi.fn<GuangYaFetch>(async () => {
      calls += 1;
      if (calls <= 2) {
        throw makeFetchFailedWithCause("UND_ERR_CONNECT_TIMEOUT", "Connect Timeout Error");
      }
      return jsonResponse(200, {
        msg: "success",
        data: { list: [{ fileId: "f1", parentId: "0", fileName: "Show", fileSize: 0, resType: 2 }] },
      });
    });

    const client = makeClient(fetchImpl, { retryBackoffMs: [500, 1500], sleep });
    const items = await client.listFiles("0");

    expect(calls).toBe(3);
    expect(items).toHaveLength(1);
    expect(items[0]?.fileId).toBe("f1");
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenNthCalledWith(1, 500);
    expect(sleep).toHaveBeenNthCalledWith(2, 1500);
  });

  it("stops after 3 total attempts and throws when UND_ERR_CONNECT_TIMEOUT persists", async () => {
    const sleep = vi.fn(async () => {});
    const fetchImpl = vi.fn<GuangYaFetch>(async () => {
      throw makeFetchFailedWithCause("UND_ERR_CONNECT_TIMEOUT", "Connect Timeout Error");
    });

    const client = makeClient(fetchImpl, { sleep });
    await expect(client.listFiles("0")).rejects.toThrow("fetch failed");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenNthCalledWith(1, 0);
    expect(sleep).toHaveBeenNthCalledWith(2, 0);
  });

  it("uses [500, 1500] backoff by default when no custom fetchImpl is injected", async () => {
    let calls = 0;
    const globalFetch = vi.fn(async () => {
      calls += 1;
      if (calls <= 2) {
        throw makeFetchFailedWithCause("UND_ERR_CONNECT_TIMEOUT");
      }
      return jsonResponse(200, { msg: "success", data: { status: 2 } });
    });
    vi.stubGlobal("fetch", globalFetch);
    const sleep = vi.fn(async () => {});

    const client = new GuangYaClient({
      accessToken: "access-token",
      refreshToken: "refresh-token",
      deviceId: "did-test-0",
      sleep,
    });

    await expect(client.getTaskStatus("task-1")).resolves.toEqual({ status: 2 });
    expect(globalFetch).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenNthCalledWith(1, 500);
    expect(sleep).toHaveBeenNthCalledWith(2, 1500);
  });

  it("retries idempotent read paths on ECONNRESET, ETIMEDOUT, EAI_AGAIN, ECONNREFUSED, ENOTFOUND, AbortError, TimeoutError, and fetch failed", async () => {
    const readOps: Array<{ label: string; err: unknown; invoke: (c: GuangYaClient) => Promise<unknown>; okBody: unknown }> = [
      {
        label: "get_file_list + ECONNRESET cause",
        err: makeFetchFailedWithCause("ECONNRESET", "read ECONNRESET"),
        invoke: (c) => c.listFiles("0"),
        okBody: { msg: "success", data: { list: [] } },
      },
      {
        label: "get_share_access_token + ETIMEDOUT",
        err: Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }),
        invoke: (c) => c.getShareAccessToken("share1", ""),
        okBody: { msg: "success", data: { accessToken: "sat-1" } },
      },
      {
        label: "get_share_page_files_list + EAI_AGAIN",
        err: Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN" }),
        invoke: (c) => c.listShareFiles("sat-1", ""),
        okBody: { msg: "success", data: { cursor: 1 } },
      },
      {
        label: "get_task_status + ECONNREFUSED",
        err: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
        invoke: (c) => c.getTaskStatus("t1"),
        okBody: { msg: "success", data: { status: 2 } },
      },
      {
        label: "resolve_res + ENOTFOUND",
        err: Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }),
        invoke: (c) => c.resolveRes("magnet:?xt=urn:btih:abc"),
        okBody: { msg: "success", data: { resType: 4 } },
      },
      {
        label: "list_task + AbortError",
        err: makeNamedError("AbortError", "The operation was aborted"),
        invoke: (c) => c.listTask(["t1"]),
        okBody: { msg: "success", data: { list: [] } },
      },
      {
        label: "get_assets + TimeoutError",
        err: makeNamedError("TimeoutError", "The operation was aborted due to timeout"),
        invoke: (c) => c.getSpace(),
        okBody: { msg: "success", data: { totalSpaceSize: 1000, usedSpaceSize: 100 } },
      },
      {
        label: "get_res_download_url + bare fetch failed",
        err: new TypeError("fetch failed"),
        invoke: (c) => c.getDownloadUrl({ fileId: "f1" }),
        okBody: { msg: "success", data: { signedURL: "https://cdn.example.com/file.mkv" } },
      },
    ];

    for (const tc of readOps) {
      let calls = 0;
      const fetchImpl = vi.fn<GuangYaFetch>(async () => {
        calls += 1;
        if (calls === 1) {
          throw tc.err;
        }
        return jsonResponse(200, tc.okBody);
      });
      const client = makeClient(fetchImpl);
      await expect(tc.invoke(client), tc.label).resolves.toBeDefined();
      expect(fetchImpl, tc.label).toHaveBeenCalledTimes(2);
    }
  });

  it("retries getMeSub (validateToken) on transient read errors", async () => {
    let calls = 0;
    const fetchImpl = vi.fn<GuangYaFetch>(async () => {
      calls += 1;
      if (calls === 1) {
        throw makeFetchFailedWithCause("ECONNRESET", "read ECONNRESET");
      }
      return jsonResponse(200, { sub: "uid_123" });
    });

    const client = makeClient(fetchImpl);
    await expect(client.validateToken()).resolves.toBe("uid_123");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does NOT retry mutating paths on post-connect ECONNRESET / TimeoutError / bare fetch failed", async () => {
    const mutatingOps: Array<{ label: string; invoke: (c: GuangYaClient) => Promise<unknown> }> = [
      { label: "create_dir", invoke: (c) => c.createDir("0", "Show") },
      { label: "restore_share", invoke: (c) => c.restoreShare({ accessToken: "sat", fileIds: ["1"], parentId: "0" }) },
      { label: "create_task", invoke: (c) => c.createTask({ url: "magnet:?xt=urn:btih:1", parentId: "0", newName: "Show" }) },
      { label: "move_file", invoke: (c) => c.moveFiles(["1"], "2") },
      { label: "rename", invoke: (c) => c.renameFile("1", "new") },
      { label: "delete_file", invoke: (c) => c.deleteFiles(["1"]) },
    ];

    for (const op of mutatingOps) {
      for (const err of [
        makeFetchFailedWithCause("ECONNRESET", "read ECONNRESET"),
        Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
        makeNamedError("TimeoutError", "The operation was aborted due to timeout"),
        new TypeError("fetch failed"),
      ]) {
        const fetchImpl = vi.fn<GuangYaFetch>(async () => {
          throw err;
        });
        const client = makeClient(fetchImpl);
        await expect(op.invoke(client), `${op.label} (${(err as Error).message})`).rejects.toThrow();
        expect(fetchImpl, `${op.label} (${(err as Error).message})`).toHaveBeenCalledTimes(1);
      }
    }
  });

  it("DOES retry mutating paths on pre-connect errors (UND_ERR_CONNECT_TIMEOUT, ECONNREFUSED, ENOTFOUND, EAI_AGAIN)", async () => {
    const preConnectErrors = [
      makeFetchFailedWithCause("UND_ERR_CONNECT_TIMEOUT", "Connect Timeout Error"),
      makeFetchFailedWithCause("ECONNREFUSED", "connect ECONNREFUSED"),
      Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }),
      Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN" }),
    ];

    for (const err of preConnectErrors) {
      let calls = 0;
      const fetchImpl = vi.fn<GuangYaFetch>(async () => {
        calls += 1;
        if (calls === 1) {
          throw err;
        }
        return jsonResponse(200, { msg: "success", data: { fileId: "dir_1" } });
      });
      const client = makeClient(fetchImpl);
      await expect(client.createDir("0", "Tulsa King")).resolves.toBe("dir_1");
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    }
  });

  it("NEVER retries business errors (GUANGYA_API_FAILED) or GuangYaAuthError", async () => {
    const apiErrFetch = vi.fn<GuangYaFetch>(async () =>
      jsonResponse(200, { code: 201, msg: "分享已失效" }),
    );
    const apiClient = makeClient(apiErrFetch);
    await expect(apiClient.getShareAccessToken("s1", "")).rejects.toThrow(/GUANGYA_API_FAILED/);
    expect(apiErrFetch).toHaveBeenCalledTimes(1);

    const authErrFetch = vi.fn<GuangYaFetch>(async (url) => {
      if (url.endsWith("/v1/auth/token")) {
        return jsonResponse(400, { error: "invalid_grant", error_description: "expired" });
      }
      return jsonResponse(401, { msg: "unauthorized" });
    });
    const authClient = makeClient(authErrFetch);
    await expect(authClient.listFiles("0")).rejects.toBeInstanceOf(GuangYaAuthError);
    // 1 call to get_file_list (401) + 1 call to /v1/auth/token (400) = 2 total, no retries
    expect(authErrFetch).toHaveBeenCalledTimes(2);

    const directAuthFetch = vi.fn<GuangYaFetch>(async () => {
      throw new GuangYaAuthError("GUANGYA_AUTH_FAILED: direct");
    });
    const directAuthClient = makeClient(directAuthFetch);
    await expect(directAuthClient.listFiles("0")).rejects.toBeInstanceOf(GuangYaAuthError);
    expect(directAuthFetch).toHaveBeenCalledTimes(1);
  });

  it("supports retryBackoffMs: [] to disable retries", async () => {
    const fetchImpl = vi.fn<GuangYaFetch>(async () => {
      throw makeFetchFailedWithCause("UND_ERR_CONNECT_TIMEOUT");
    });
    const client = makeClient(fetchImpl, { retryBackoffMs: [] });
    await expect(client.listFiles("0")).rejects.toThrow("fetch failed");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
