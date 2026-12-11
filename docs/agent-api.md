# Agent API 与 Remote MCP：连接巡影（Mediary Scout）

桌面版和 Docker 实例都提供两套面向个人 AI 助手与编程 agent 的接入面：

1. **Remote MCP（推荐，`POST /api/mcp`）**：标准 Streamable HTTP（JSON-first 无状态模式），支持 **Meta Muse、xAI Grok Bot、Claude.ai、ChatGPT、Claude Code、Codex、OpenClaw、Claude Desktop**，覆盖搜索、入库、洗版对话、字幕管理、运行诊断、系统状态与配置读写。
2. **本地 Agent REST API（`/api/agent/*`）**：轻量 HTTP 接口，适合 `curl` / `jq` 脚本或简单 CLI 调用。

在多用户实例中，这两套接口始终绑定**站主账号**（`isOwner`）；「立即巡检」会巡检全部账号。非站主成员请使用网页端。

---

## 一、开启与发现

### 桌面版（自动开启）

- 首次启动会自动生成 32 字节随机 token，注入子进程 `MEDIA_TRACK_AGENT_TOKEN`，并在启动后写入 `~/.mediary/agent.json`（权限 `0600`）：

```json
{
  "baseUrl": "http://127.0.0.1:<port>",
  "mcpUrl": "http://127.0.0.1:<port>/api/mcp",
  "token": "<64位hex>",
  "version": "<app version>"
}
```

- 桌面版默认绑定 `127.0.0.1` 随机空闲端口（每次重启端口可能变化）。若需通过自建隧道固定端口，可设置环境变量 `MEDIA_TRACK_DESKTOP_PORT`（范围 `1024..65535`）。
- 本地 stdio 客户端请使用仓库内的 [`scripts/mediary-scout-mcp-stdio.mjs`](../scripts/mediary-scout-mcp-stdio.mjs)，每次请求会动态重读 `~/.mediary/agent.json`，桌面端重启换端口也能无缝续连。

### Docker / NAS（推荐用于云端 Agent）

Docker 实例固定端口（默认 `WEB_PORT=3000`），可配合 Cloudflare Tunnel / Mediary Connect 提供公网 HTTPS 地址 `https://<你的域名>/api/mcp`。

1. 生成随机 token：`openssl rand -hex 32`。
2. 写入部署目录 `.env`：`MEDIA_TRACK_AGENT_TOKEN=<上一步输出>`，然后执行 `docker compose up -d`（也可在网页 **设置 → Agent 与 MCP** 卡片中生成或轮换，持久化在 DB）。
3. 若要在局域网另一台电脑使用本地 CLI / stdio 桥接，建好 `~/.mediary/agent.json`：

```bash
mkdir -p ~/.mediary && chmod 700 ~/.mediary
printf '{"baseUrl":"http://<主机IP>:3000","mcpUrl":"http://<主机IP>:3000/api/mcp","token":"<同一个 token>"}\n' > ~/.mediary/agent.json
chmod 600 ~/.mediary/agent.json
```

---

## 二、Remote MCP 认证模型（Adaptive Dual-Auth）

`POST /api/mcp` 在同一端点自适应支持两种认证方式，无需安装重型 OAuth/MCP SDK，也不需要数据库迁移：

1. **Static Bearer Token**：请求头带 `Authorization: Bearer <token>`（服务端使用 SHA-256 + `timingSafeEqual` 常量时间校验）。适合 Meta Muse 安全凭据、Grok 自定义请求头、本地 CLI 和 stdio 桥接。
2. **OAuth 2.1 + PKCE (`S256`) + DCR (`RFC 7591`) + CIMD**：
   - 发现端点：`GET /.well-known/oauth-protected-resource`、`GET /.well-known/oauth-protected-resource/api/mcp`（RFC 9728）和 `GET /.well-known/oauth-authorization-server`（RFC 8414）。
   - 授权端点：`POST /api/mcp/oauth/register`（动态客户端注册）、`GET|POST /api/mcp/oauth/authorize`（站主登录与授权确认，强制 PKCE `S256` + RFC 8707 `resource` 绑定）、`POST /api/mcp/oauth/token`（签发 `ms_at_*` 1 小时访问令牌与带重放检测的 `ms_rt_*` 30 天刷新令牌）。
   - **安全前置条件**：实例必须已设置**网页访问密码**（`hasLoginPassword() === true`）。未设密码的实例会对所有 OAuth/well-known 路径返回隐身 `404`，且在 `401 WWW-Authenticate` 中不广播 OAuth，只接受 Static Bearer。
   - **防钓鱼保护**：对未知 `redirect_uri` 域名（非 `agent.meta.ai` / `grok.com` / `console.x.ai` / `claude.ai` / `chatgpt.com` / loopback），授权页会展示红色高危提示并**强制重新输入站主密码**。
   - **隐身与 CORS**：当既未配 token 也未设网页密码时，`/api/mcp` 返回 `404`；有 Origin 头时仅允许同源或 `MEDIA_TRACK_MCP_ALLOWED_ORIGINS` 白名单，绝不返回 `*`。

---

## 三、Admin 权限门禁（`mcp:admin` 三态开关）

为防止外部片名/字幕/搜索结果中的间接提示词注入（Prompt Injection）劫持高危操作，MCP 将高危管理能力拆出为独立门禁，默认关闭：

| 状态 | 行为 |
|---|---|
| `off`（默认） | 禁用 `admin_manage_endpoints` 与 `admin_destructive_action`，调用返回 `ADMIN_DISABLED` |
| `timed` | 临时开启 **15 分钟**，到期自动恢复 `off` |
| `on` | 长期开启（仅建议在完全信任的私人客户端中使用） |

此外，`admin_manage_endpoints` 强制执行三条防呆/防窃密规则：
- 拒绝写入任何含 `***` 的脱敏占位符（`MASKED_SECRET_REJECTED`）。
- 修改已配置密钥的服务 URL（`llm.baseURL`、`prowlarr.baseURL`、`jev.baseUrl`、媒体服务器 URL、带鉴权的 `push.webhook`）时，必须同时传入新密钥或显式清空密钥（`URL_SWAP_REQUIRES_NEW_SECRET`），防止攻击者把 `baseURL` 偷换到外部服务器来盗取原密钥。
- 修改或清空已有服务配置时，必须显式传 `overwriteExisting: true` 且 `confirm: true`（`OVERWRITE_CONFIRMATION_REQUIRED`）。
- `admin_destructive_action`（解绑网盘、取消追更、重置 Virtual Emby Token、吊销全部 MCP OAuth 会话、触发 Docker 更新）必须显式传 `confirm: true`。

---

## 四、Webhook v2（事件推送闭环）

`push.webhook`（或环境变量 `MEDIA_TRACK_PUSH_WEBHOOK_URL`）已升级至 **Webhook v2**（向后兼容 v1 `title`/`text`/`markdown`/`url`/`imageUrl` 字段）：

- **结构化载荷**：新增 `schemaVersion: 2`、`event`、`occurredAt` 与 `data`（含 `notificationId`、`runId`、`kind`、`status`、`tmdbId`、`mediaType`、`driveLabels`、`newlyObtained`、`realMissing`）。
- **自定义鉴权头**（`push.webhookAuthHeader` / `MEDIA_TRACK_PUSH_WEBHOOK_AUTH_HEADER`）：支持 `"Bearer <token>"` 或 `"Header-Name: <value>"`（拒绝 `\r\n\0` 控制字符）。
- **Standard Webhooks 签名**（`push.webhookSecret` / `MEDIA_TRACK_PUSH_WEBHOOK_SECRET`）：支持 `whsec_<base64>` 或明文密钥，自动附带 `webhook-id`（`msg_<uuid>`）、`webhook-timestamp`（Unix 秒）与 `webhook-signature: v1,<base64(HMAC-SHA256(key, "${id}.${timestamp}.${rawBody}"))>`。
- **事件过滤**（`push.webhookEvents` / `MEDIA_TRACK_PUSH_WEBHOOK_EVENTS`）：可选订阅 `run.completed`、`run.failed`、`replace.replied`、`patrol.digest`、`test`。
- **SSRF 防护**：允许公网地址和局域网 RFC1918 地址（如 `http://192.168.1.50:5678/...` 供内网 OpenClaw / n8n 使用），无条件拦截回环地址（`127.0.0.1`、`::1`、`localhost`）、云元数据地址（`169.254.169.254`、`metadata.google.internal`）、内嵌凭据与 HTTP 重定向。

---

## 五、各客户端接入指南

### 1. Meta Muse（`agent.meta.ai` / Muse App / Muse Code）

- **方式 A（OAuth 2.1，推荐）**：确保巡影实例已启用公网 HTTPS（如 `https://<slug>.mediaryconnect.app`）且已设置站主登录密码。在 Meta Muse 添加 MCP Server：`https://<你的域名>/api/mcp`，点击登录卡片完成站主授权即可。
- **方式 B（Static Bearer）**：若暂不设置网页密码或使用 Muse Secure Credentials Store / `~/.config/muse/settings.json`，配置：
  - URL：`https://<你的域名>/api/mcp`
  - Header：`Authorization: Bearer <MEDIA_TRACK_AGENT_TOKEN>`

### 2. xAI Grok Bot（MCP + Webhook Routine 闭环）

1. **MCP 连接**：在 `grok.com/connectors` 添加自定义 MCP Connector `https://<你的域名>/api/mcp`。既可直接走 OAuth 2.1 登录，也可配置自定义 Header `Authorization: Bearer <MEDIA_TRACK_AGENT_TOKEN>`。
2. **异步通知闭环（Webhook Routine）**：
   - 在 Grok 创建一个 Webhook Routine，取得 Routine Trigger URL 与 Bearer Token（或签名密钥）。
   - 在巡影设置（或通过 `PUT /api/agent/config`）配置：
     - `push.webhook`: Grok Routine Webhook URL
     - `push.webhookAuthHeader`: `"Bearer <GROK_ROUTINE_KEY>"`
     - `push.webhookEvents`: `["run.completed", "run.failed", "replace.replied", "patrol.digest"]`
   - 当任务完成、失败或洗版回复到达时，巡影发送 `schemaVersion: 2` 载荷唤醒 Grok；Grok 根据 `data.runId` / `data.tmdbId` 回调 `/api/mcp`（例如调用 `get_activity(runId)` 诊断失败原因或 `inspect_title` 查看 `oldFiles`）并向用户汇报。

### 3. Claude.ai / ChatGPT（Web & Mobile）

Claude.ai 与 ChatGPT 的自定义远程 Connector 均**强制要求 OAuth 2.1 + PKCE**：

1. 确认巡影部署在公网 HTTPS（Docker + Cloudflare Tunnel / 反向代理），且已在网页端设置**站主密码**。
2. 若走反向代理（非 Cloudflare Tunnel），需设 `MEDIA_TRACK_TRUST_PROXY=1` 或 `MEDIA_TRACK_PUBLIC_BASE_URL=https://<你的域名>`，保证 `issuer` 与 `aud` 一致。
3. 在 Claude.ai（Settings → Connectors → Add custom connector）或 ChatGPT（Connectors / Developer Mode）填入 `https://<你的域名>/api/mcp`，留空额外 secret，按弹窗完成 OAuth 登录授权。

### 4. Claude Code / Codex / OpenClaw / Claude Desktop（本地与 stdio 桥接）

#### 方式 A：`stdio` 桥接脚本（推荐给桌面版与 stdio-only 客户端）

使用零依赖桥接脚本 `scripts/mediary-scout-mcp-stdio.mjs`，每次请求动态读取 `~/.mediary/agent.json` 中的 `mcpUrl` 与 `token`（也支持环境变量 `MEDIARY_MCP_URL` / `MEDIARY_AGENT_TOKEN` 覆盖）：

- **Claude Desktop / Claude Code**（`claude_desktop_config.json` 或 `.mcp.json`）：

```json
{
  "mcpServers": {
    "mediary-scout": {
      "command": "node",
      "args": ["/path/to/mediary-scout/scripts/mediary-scout-mcp-stdio.mjs"]
    }
  }
}
```

- **Claude Code CLI 一键添加**：

```bash
claude mcp add mediary-scout -- node /path/to/mediary-scout/scripts/mediary-scout-mcp-stdio.mjs
```

- **Codex CLI（`~/.codex/config.toml`）**：

```toml
[mcp_servers.mediary_scout]
command = "node"
args = ["/path/to/mediary-scout/scripts/mediary-scout-mcp-stdio.mjs"]
```

- **OpenClaw**：可直接使用上述 `stdio` 命令，或配置远程 Streamable HTTP 端点 + Webhook v2（配置 `push.webhook` 指向 OpenClaw 局域网/公网 hook 地址，并启用 `push.webhookSecret` 做 Standard Webhooks HMAC-SHA256 验签）。

#### 方式 B：直连 Streamable HTTP（Docker 固定端口或远程 HTTPS）

如果客户端原生支持 HTTP MCP（如 Claude Code `--transport http` 或 Codex HTTP 配置），可直接指向 `https://<你的域名>/api/mcp`（或 `http://<主机IP>:3000/api/mcp`）并附带 `Authorization: Bearer <token>`。

---

## 六、安装 Skill（供不支持 MCP 或偏好 REST 的客户端使用）

skill 位于本仓库 `skills/mediary-scout`：

```bash
git clone --depth 1 https://github.com/fancydirty/mediary-scout /tmp/mediary-scout
mkdir -p ~/.claude/skills/ && cp -r /tmp/mediary-scout/skills/mediary-scout ~/.claude/skills/      # 或 ~/.codex/skills/、~/.config/opencode/skills/
```

Windows 上可在 Git Bash 运行相同命令，或复制 `skills/mediary-scout` 到 `%USERPROFILE%\.claude\skills\`。skill 内部脚本使用 `curl` 与 `jq`（Windows 可用 `winget install jqlang.jq` 安装）。

示例：`PUT /api/agent/config` 更新画质偏好时请使用 `"high"` 或 `"medium"`（不再使用 `"4K"`）：

```bash
curl -X PUT \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"qualityPreference":"high"}' \
  "$BASE/api/agent/config"
```

---

## 七、Agent REST 接口速查（`/api/agent/*`）

| 方法 | 路径 | 作用 |
|---|---|---|
| `GET` | `/api/agent/config` | 读设置（密钥打码；含 `dailySweepTimes`、`patrolConcurrency`、`assrtToken`、`push.webhook*` 等） |
| `PUT` | `/api/agent/config` | 改部分设置（拒绝写回打码的 `***`；校验 `push.webhook` SSRF 与 `webhookAuthHeader` CRLF） |
| `POST` | `/api/agent/acquire` | 查 TMDB 后入队获取（有歧义返回 409） |
| `POST` | `/api/agent/patrol` | 立即巡检一轮 |
| `GET` | `/api/agent/library` | 在追的作品和缺的集 |
| `GET` | `/api/agent/activity` | 正在跑的任务和最近的通知 |

全部要带 `Authorization: Bearer <token>`。未配 token 时返回 404（隐身）；token 不对或缺失返回 401。详细协议与字段说明见 [`skills/mediary-scout/references/api.md`](../skills/mediary-scout/references/api.md)。
