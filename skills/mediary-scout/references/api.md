# Mediary Scout Agent API & Remote MCP — 完整文档

本机或远程 Mediary Scout（自托管媒体获取 agent）的接口参考，涵盖 **Remote MCP（`POST /api/mcp`）**、**Adaptive Dual-Auth（Static Bearer + OAuth 2.1）**、**`mcp:admin` 三态门禁**、**Webhook v2** 与 **Agent REST API（`/api/agent/*`）**。

> 与 `SKILL.md` 和 `docs/agent-api.md` 同仓同版本。接口变更应同步更新本文件。

---

## 一、认证与发现

### 1. 发现文件（`~/.mediary/agent.json`）

桌面 app boot 成功后写入 `~/.mediary/agent.json`（权限 `0600`）；Docker 实例可手动创建同格式文件：

```json
{
  "baseUrl": "http://127.0.0.1:<port>",
  "mcpUrl": "http://127.0.0.1:<port>/api/mcp",
  "token": "<64位hex>",
  "version": "<app version>"
}
```

- 桌面版每次启动默认绑定 `127.0.0.1` 随机端口（可通过环境变量 `MEDIA_TRACK_DESKTOP_PORT` 固定在 `1024..65535`）。
- 退出 app **不**删除此文件；遇 `connection refused` 说明进程未启动。
- **stdio 桥接脚本**：`scripts/mediary-scout-mcp-stdio.mjs` 每次处理 JSON-RPC 消息时动态读取 `MEDIARY_MCP_URL` / `MEDIARY_AGENT_TOKEN` 或 `~/.mediary/agent.json`，无需重启客户端即可跟随桌面版端口变化。

### 2. Adaptive Dual-Auth（`POST /api/mcp`）

`POST /api/mcp` 同时支持两类 Bearer 凭据：

1. **Static Bearer Token**
   - 请求头：`Authorization: Bearer <token>`（`MEDIA_TRACK_AGENT_TOKEN` env 优先，否则读取 `app_settings["agent_api_token"]`）。
   - 使用 SHA-256 + `crypto.timingSafeEqual` 常量时间比较，直接以站主账号（`getOwnerAccountId()`）身份放行。
2. **OAuth 2.1 + PKCE（`S256`）+ DCR（RFC 7591）+ CIMD**
   - 仅当实例设置了**站主网页密码**（`hasLoginPassword() === true`）时启用；否则 `/.well-known/oauth-*` 与 `/api/mcp/oauth/*` 返回隐身 `404`。
   - 发现端点：
     - `GET /.well-known/oauth-protected-resource`
     - `GET /.well-known/oauth-protected-resource/api/mcp`
     - `GET /.well-known/oauth-authorization-server`
   - 授权流程端点：
     - `POST /api/mcp/oauth/register`：DCR 公共客户端注册（支持 `token_endpoint_auth_method: "none"` / `"client_secret_post"`，校验 `https://` 或 loopback `redirect_uri`；未授权前仅暂存内存 15 分钟，站主批准后才写入 `app_settings["mcp_oauth_clients"]`）。
     - `GET|POST /api/mcp/oauth/authorize`：强制 `response_type=code`、PKCE `code_challenge_method=S256`、`resource` 绑定 `${origin}/api/mcp`（RFC 8707）。已知客户端域名（`agent.meta.ai`、`grok.com`、`console.x.ai`、`claude.ai`、`chatgpt.com`、`127.0.0.1`、`localhost`、`[::1]`）持有效站主 session 可一键确认；未知 `redirect_uri` 域名显示红色警告并强制输入站主密码。
     - `POST /api/mcp/oauth/token`：支持 `authorization_code` 与 `refresh_token`。Access Token `ms_at_*`（1 小时）与 Refresh Token `ms_rt_*`（30 天，带会话代际 `gen` 检测，重放旧 refresh token 会立即吊销整条会话）。
   - 修改或清除站主密码、或在设置页吊销会话时，会递增 `mcp_oauth_token_version`，使历史 OAuth 令牌立即失效。

### 3. `401` / `404` / `403` 语义

| 状态码 | 触发条件 | 响应特征 |
|---|---|---|
| `404` | 既未配 token 也未开启 OAuth（或端点隐身） | 端点不可用 |
| `401` | 未带或无效 Bearer | `WWW-Authenticate: Bearer`（OAuth 开启时附带 `resource_metadata` 与 `scope="mcp"`） |
| `403` | `Origin` 非同源且不在 `MEDIA_TRACK_MCP_ALLOWED_ORIGINS` / demo 模式写操作 | 拒绝访问 |

### 4. `mcp:admin` 三态门禁

高危管理能力受 `app_settings["mcp_admin_mode"]`（与 `mcp_admin_until`）控制：

- `off`（默认）：拒绝 `admin_manage_endpoints` 与 `admin_destructive_action`，返回 `ADMIN_DISABLED`。
- `timed`：开启 15 分钟限时窗口，超时自动失效回 `off`。
- `on`：常开模式。

安全约束：
- **禁止空秘钥换 URL（`URL_SWAP_REQUIRES_NEW_SECRET`）**：修改已存有密钥的 `llm.baseURL`、`prowlarr.baseURL`、`jev.baseUrl`、媒体服务器 URL 或带鉴权头/密钥的 `push.webhook` 时，必须同时传入新明文密钥或显式清空旧密钥。
- **二次覆写确认（`OVERWRITE_CONFIRMATION_REQUIRED`）**：修改或清空已有服务配置需传 `overwriteExisting: true` 与 `confirm: true`。
- **破坏性操作确认（`CONFIRMATION_REQUIRED`）**：解绑网盘、取消追更、重置 Virtual Emby Token、吊销 OAuth 会话、Docker 更新均需传 `confirm: true`。

---

## 二、Remote MCP 协议与传输（`POST /api/mcp`）

- **传输方式**：无状态 Streamable HTTP（JSON-first）。
  - `POST /api/mcp`：请求返回 `200 application/json`；通知（`notifications/initialized`、`notifications/cancelled`）返回 `202 Accepted` 空响应体；请求体上限 `128 KiB`（超限返回 `413`）。
  - `GET /api/mcp`、`DELETE /api/mcp`：返回 `405 Method Not Allowed`（`Allow: POST, OPTIONS`）。
  - 协议版本协商：`2025-11-25`、`2025-06-18`、`2025-03-26`（省略 `MCP-Protocol-Version` 默认按 `2025-03-26` 处理）。
- **Next.js Proxy 放行**：`/api/mcp`、`/api/mcp/*` 与 `/.well-known/oauth-*` 均已加入 `apps/web/proxy.ts` 白名单，远程 Cloudflare 请求与多用户模式下不会被重定向到 `/login`；`/api/mcp-unrelated` 等非 MCP 路径仍受 `/login` 门禁保护。
- **Resources & Prompts**：
  - Resources：`mediary://library/summary`、`mediary://activity/recent`、`mediary://config/current`、`mediary://title/{mediaType}/{tmdbId}`。
  - Prompts：`find-and-acquire`、`report-bad-resource`、`troubleshoot-download`。

---

## 三、Webhook v2（事件推送与签名校验）

配置项支持 DB（`PUT /api/agent/config` 的 `push.*`）与环境变量两种方式，DB 优先生效顺序为 `overrideConfig > DB > env`：

| 用途 | `config` 字段 | 环境变量 |
|---|---|---|
| 目标 URL | `push.webhook` | `MEDIA_TRACK_PUSH_WEBHOOK_URL` |
| 自定义鉴权头 | `push.webhookAuthHeader` | `MEDIA_TRACK_PUSH_WEBHOOK_AUTH_HEADER` |
| HMAC 签名密钥 | `push.webhookSecret` | `MEDIA_TRACK_PUSH_WEBHOOK_SECRET` |
| 事件过滤 | `push.webhookEvents` | `MEDIA_TRACK_PUSH_WEBHOOK_EVENTS` |

### 载荷结构（`schemaVersion: 2`）

```json
{
  "title": "热辣滚烫 (2024)",
  "text": "已获取入库",
  "markdown": "- 已获取入库",
  "url": "https://app.example.com/show/1184918",
  "imageUrl": "https://image.tmdb.org/t/p/w500/abc.jpg",
  "schemaVersion": 2,
  "event": "run.completed",
  "occurredAt": "2026-12-11T12:00:00.000Z",
  "data": {
    "notificationId": "n_1",
    "runId": "r_1",
    "kind": "movie_init",
    "status": "acquired",
    "tmdbId": 1184918,
    "mediaType": "movie",
    "driveLabels": ["115 网盘"],
    "newlyObtained": [],
    "realMissing": []
  }
}
```

- `event` 取值：`"run.completed"` | `"run.failed"` | `"replace.replied"` | `"patrol.digest"` | `"test"`。
- **Standard Webhooks 签名头**（配置了 `webhookSecret` 时发送）：
  - `webhook-id`: `msg_<uuid>`
  - `webhook-timestamp`: Unix 秒级时间戳字符串
  - `webhook-signature`: `v1,<base64(HMAC-SHA256(key, "${webhook-id}.${webhook-timestamp}.${rawBody}"))>`（密钥以 `whsec_` 开头时按 Base64 解码，否则按 UTF-8 字节）
- **SSRF 防护**：支持公网与 RFC1918 局域网地址（如 `http://192.168.1.50:8080/hook`），禁止 `localhost`、`127.0.0.1`、`::1`、`169.254.169.254`、`metadata.google.internal`、URL 内嵌账号密码、CRLF 与 3xx 重定向。

---

## 四、Agent REST API 端点（`/api/agent/*`）

### 错误码总表

| 状态码 | 触发条件 | 响应要点 | agent 应对 |
|---|---|---|---|
| `404` | 未配置 agent token（端点隐身） | 端点不可用 | 提示启动桌面 app 或配置 `MEDIA_TRACK_AGENT_TOKEN` |
| `404` | `acquire` TMDB 无匹配 | 无 `candidates`、无 `matched` | 建议换关键词或补 `type` |
| `401` | token 错误或缺失 | `WWW-Authenticate: Bearer` | 核对 `~/.mediary/agent.json` 与服务端 token |
| `409` | `acquire` 多个高分候选 | `{ "candidates": [top5] }` | 列候选给用户挑，带 `tmdbId` 重发。**绝不瞎猜** |
| `403` | demo 模式 | 全端点拒绝 | 告知用户当前为只读 demo |
| `400` | 校验失败 / 回写 `***` | `{ "error": { "field", "message" } }` | 修正 body 后重试；含 `***` 的值禁止回写 |

---

### `GET /api/agent/config`

导出配置 JSON，秘密字段脱敏。

```bash
curl -H "Authorization: Bearer $TOKEN" "$BASE/api/agent/config"
```

**响应 200**

```json
{
  "llm": { "baseURL": "…", "modelId": "…", "apiKey": "sk-***7f2a" },
  "qualityPreference": "high",
  "selectionPreference": "…",
  "preferredLanguage": "zh",
  "dailySweepTime": "09:30",
  "dailySweepTimes": ["09:30", "21:30"],
  "patrolConcurrency": 2,
  "pansouBaseUrl": "…",
  "prowlarr": { "baseURL": "…", "apiKey": "***" },
  "haisou": { "apiKey": "***" },
  "jev": { "baseUrl": "…", "apiKey": "***", "prefilterEnabled": true },
  "tmdbApiKey": "***",
  "assrtToken": "***",
  "push": {
    "bark": "…",
    "serverchan": "***",
    "webhook": "***",
    "webhookAuthHeader": "***",
    "webhookSecret": "***",
    "webhookEvents": ["run.completed", "run.failed"]
  },
  "storages": [ { "id": "cs_…", "brand": "pan115", "name": "…" } ]
}
```

**字段说明**

- **秘密字段脱敏**：`apiKey` / `tmdbApiKey` / `assrtToken` / `push.*`（除 `webhookEvents`）只露尾 4 位或显示 `***`，**不可用于回写**。
- `qualityPreference`：`"high"` | `"medium"`（不再使用 `"4K"`）。
- `dailySweepTimes`：1~`MAX_DAILY_SWEEP_TIMES` 个 `HH:MM`（`00:00~23:59`），`dailySweepTime` 为兼容主时间点。
- `patrolConcurrency`：`1..MAX_PATROL_CONCURRENCY` 的整数。
- `storages`：只读列出 `id` / `brand` / `name`（不含凭据）。

---

### `PUT /api/agent/config`

部分更新配置：body 传哪些字段就改哪些字段。

```bash
curl -X PUT \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"qualityPreference":"high","preferredLanguage":"zh","dailySweepTimes":["09:30","21:30"]}' \
  "$BASE/api/agent/config"
```

**响应 200**

```json
{ "updated": ["qualityPreference", "preferredLanguage", "dailySweepTimes"], "config": { "…": "脱敏后的新全量配置" } }
```

**校验规则**

- **拒绝脱敏占位值回写**：`llm.apiKey`、`prowlarr.apiKey`、`haisou.apiKey`、`jev.apiKey`、`tmdbApiKey`、`assrtToken`、`push.{bark,serverchan,wecom,webhook,webhookAuthHeader,webhookSecret}` 若包含 `***` 一律返回 `400`。
- `qualityPreference`：仅允许 `"high"` 或 `"medium"`。
- `push.webhook`：校验 SSRF（允许局域网 IP，拦截 `127.0.0.1` / `localhost` / `169.254.169.254` / CRLF / 内嵌凭据）。
- `push.webhookAuthHeader`：拒绝 `\r\n\0`，要求 `"Bearer <token>"` 或 `"Header-Name: <value>"`。
- `push.webhookEvents`：必须是合法事件名数组（`run.completed`、`run.failed`、`replace.replied`、`patrol.digest`、`test`）。
- 不接受 `storages`。

---

### `POST /api/agent/acquire`

服务端 TMDB 搜索 → 打分选最佳匹配 → 与 UI 同路入队（多用户/远程场景已显式绑定站主 `accountId`）。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `query` | string | 是 | 片名关键词 |
| `type` | `"tv"` / `"movie"` / `null` | 否 | 缺省由服务端判断 |
| `season` | number / `null` | 否 | 剧集季号 |
| `storageId` | `"cs_…"` / `null` | 否 | 缺省用 primary drive |
| `tmdbId` | number / `null` | 否 | 消歧重发时带上用户所选候选的 tmdbId |

- **200**：`{ "status": "requested" | "already_tracked" | "reserved", "matched": { "tmdbId", "title", "year" }, "message" }`
- **409**：`{ "candidates": [top5] }` — 列出候选让用户选，带 `tmdbId` 重发，**绝不替用户拍板**。
- **404**：TMDB 无匹配。

---

### `POST /api/agent/patrol`

手动触发一次全量巡检（`runScheduledType3({ force: true })`）。

```bash
curl -X POST -H "Authorization: Bearer $TOKEN" "$BASE/api/agent/patrol"
```

---

### `GET /api/agent/library`

返回追踪的剧/影列表及缺集状态，支持可选 `?storageId=cs_…`。

---

### `GET /api/agent/activity`

返回队列中 / 运行中任务及最近完成通知摘要，支持可选 `?limit=20`。

---

## 五、客户端配置模板

- **Claude Code / Codex / OpenClaw / Claude Desktop（stdio 动态端口桥接）**：运行 `node /path/to/mediary-scout/scripts/mediary-scout-mcp-stdio.mjs`。
- **Meta Muse / xAI Grok Bot / Claude.ai / ChatGPT（远程 Streamable HTTP）**：连接 `https://<你的域名>/api/mcp`，优先使用 OAuth 2.1（需设站主密码），Meta Muse 与 Grok Bot 亦支持静态 `Authorization: Bearer <token>`。
- **xAI Grok Bot Webhook Routine 闭环**：配置 `push.webhook` + `push.webhookAuthHeader: "Bearer <ROUTINE_KEY>"`（可选配 `push.webhookSecret` + `push.webhookEvents`），收到 `schemaVersion: 2` 事件后回调 `/api/mcp` 诊断或回复用户。
