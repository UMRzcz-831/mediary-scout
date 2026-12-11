---
name: mediary-scout
description: >-
  操作本机或远程运行的 Mediary Scout（自托管媒体获取 agent）——支持 Remote MCP（POST /api/mcp）与本地 HTTP API（/api/agent/*），可查片、入库、洗版对话、管字幕、诊断任务与改配置。
  Use when the user wants to find, download, or track movies / TV shows / anime through Mediary Scout, check download progress, inspect their tracked library, request source replacement, manage subtitles, change Mediary settings (quality / language / LLM / webhook / sweep schedule), or trigger a patrol sweep.
  触发词：「帮我找 XX」「帮我下 XX」「XX 下好了吗」「XX 下载到哪了」「我在追哪些剧」「我的库存」「缺哪几集」「把画质改成 high」「把画质改成中等」「改成中文字幕优先」「触发一次巡检」「跑一遍巡检」「帮我换个清晰度」「搜一下字幕」。
  Triggers: find/download a movie/show/anime, check download or acquisition progress, list what I'm tracking, show missing episodes, change quality preference to high or medium, set preferred language, request replacement, manage subtitles, diagnose run, trigger/force a patrol, read or update Mediary Scout config.
---

# Mediary Scout — Agent 操作面

你可以通过 **Remote MCP（`POST /api/mcp`，推荐）** 或 **本地 HTTP API（`/api/agent/*`）** 操作用户的 Mediary Scout。完整端点 schema、MCP 协议、OAuth 2.1、`mcp:admin` 三态门禁与 Webhook v2 细节见 `references/api.md`。

## 1. 连接与发现

发现文件在 `~/.mediary/agent.json`（权限 0600），内容：
`{ "baseUrl": "http://127.0.0.1:<port>", "mcpUrl": "http://127.0.0.1:<port>/api/mcp", "token": "<hex>", "version": "<app version>" }`

```bash
cat ~/.mediary/agent.json
```

- **文件不存在** → 桌面版用户：让用户打开 **Mediary Scout 桌面 app**（首启自动生成 token 并写入该文件），然后重试。Docker 用户：按 `docs/agent-api.md` 配置 `MEDIA_TRACK_AGENT_TOKEN` 并创建 `~/.mediary/agent.json`。
- **文件存在但 connection refused** → 桌面版：app 未运行（桌面版每次重启可能更换端口，注意不要缓存旧端口）。Docker：检查 `docker compose ps` 和网络可达性。
- **stdio MCP 桥接** → 若客户端使用 stdio MCP（Claude Desktop / Claude Code / Codex / OpenClaw），直接运行仓库脚本 `node /path/to/mediary-scout/scripts/mediary-scout-mcp-stdio.mjs`，每次请求都会重读 `~/.mediary/agent.json` 的最新 `mcpUrl` 和 `token`。

HTTP 脚本调用时每次读取最新发现文件：

```bash
TOKEN=$(jq -r .token ~/.mediary/agent.json)
BASE=$(jq -r .baseUrl ~/.mediary/agent.json)
MCP_URL=$(jq -r '.mcpUrl // "\(.baseUrl)/api/mcp"' ~/.mediary/agent.json)
```

请求统一带 `-H "Authorization: Bearer $TOKEN"`。

## 2. 能力速查（REST API vs MCP）

### A. REST API 速查（`/api/agent/*`）

| 用户意图 | 端点 | curl |
|---|---|---|
| 查当前配置（画质/语言/巡检/推送…） | `GET /api/agent/config` | `curl -H "Authorization: Bearer $TOKEN" "$BASE/api/agent/config"` |
| 改配置（画质用 `"high"` / `"medium"`） | `PUT /api/agent/config` | `curl -X PUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"qualityPreference":"high"}' "$BASE/api/agent/config"` |
| 「帮我找/下 XX」 | `POST /api/agent/acquire` | `curl -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"query":"进击的巨人","type":"tv","season":2}' "$BASE/api/agent/acquire"` |
| 「触发一次巡检」「跑一遍巡检」 | `POST /api/agent/patrol` | `curl -X POST -H "Authorization: Bearer $TOKEN" "$BASE/api/agent/patrol"` |
| 「我在追哪些剧」「缺哪几集」「我的库存」 | `GET /api/agent/library` | `curl -H "Authorization: Bearer $TOKEN" "$BASE/api/agent/library"` |
| 「XX 下好了吗」「下载到哪了」「最近在忙啥」 | `GET /api/agent/activity` | `curl -H "Authorization: Bearer $TOKEN" "$BASE/api/agent/activity?limit=20"` |

`acquire` body 字段：`query`(必填)、`type`(`"tv"`/`"movie"`/`null`)、`season`(数字/`null`)、`storageId`(`"cs_…"`/`null`，缺省用 primary drive)、`tmdbId`(数字/`null`，用于消歧重发)。

### B. Remote MCP 能力（`POST /api/mcp`）

除上述 6 项外，MCP 还直接覆盖：
- **只读搜索与详情**：搜索候选（含自然语言描述找片）、查看单部剧/电影的多盘落盘状态、消息线程与缺集详情。
- **洗版 / 换源对话**：发起换源留言、编辑/撤回未认领留言、立即触发洗版、确认保留现状或恢复待处理。
- **字幕管理**：列本地字幕、搜索 assrt、安装字幕（assrt 或文本上传）、删除本地字幕。
- **任务诊断与控制**：查看运行时间线/失败原因（已脱敏）、重试失败任务、取消排队任务。
- **高危管理（`mcp:admin` 门禁）**：默认 `off`（可设 `timed` 15 分钟或 `on`），用于端点 URL/密钥修改与解绑网盘/取消追更/吊销 OAuth 会话等破坏性操作。

## 3. 关键规则（必须遵守）

1. **409 歧义 / `AMBIGUOUS_MATCH` → 交给用户挑，绝不瞎猜。** `acquire` 命中多个高分候选时返回 `409 { "candidates": [top5] }`（MCP 返回 `AMBIGUOUS_MATCH`）。把候选（标题/年份/tmdbId）列给用户选择，再带 `tmdbId` 重发。禁止自行拍板。
2. **画质偏好只有 `"high"` / `"medium"`。** `qualityPreference` 不接受 `"4K"` 或 `"1080p"`，用户说「改最高画质/4K」时映射为 `"high"`，说「省空间/中等」时映射为 `"medium"`。
3. **脱敏值绝不回写。** `GET config` 里秘密字段只露尾 4 位或显示为 `***`（如 `"apiKey": "sk-***7f2a"`、`"tmdbApiKey": "***"`、`"assrtToken": "***"`）。**任何含 `***` 的值都禁止写回 `PUT config` 或 MCP 配置接口**——服务端会拒绝。
4. **秘密字段只在用户明确给出新值时才写。** 用户没提就别碰密钥字段；若更改带密钥服务的 URL（如 `llm.baseURL`、`prowlarr.baseURL`、`jev.baseUrl`），MCP Admin 会强制要求同时提供新密钥（防 BaseURL 替换窃密）。
5. **storages 只读。** `GET config` 的 `storages` 仅用于查看盘 ID，不可通过 `PUT config` 修改；解绑盘需在网页端或开启 `mcp:admin` 并显式确认。
6. **未运行 / 未配置 / Admin 关闭。** 返回隐身 `404` 多半是 app 未运行或未配 token；MCP 返回 `ADMIN_DISABLED` 时提示用户在设置页开启 `mcp:admin`（建议选择 15 分钟限时开启）。
