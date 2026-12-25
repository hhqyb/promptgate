# PromptGate · 大模型提示词注入网关

[![build](https://github.com/hhqyb/promptgate/actions/workflows/docker.yml/badge.svg)](https://github.com/hhqyb/promptgate/actions/workflows/docker.yml)
[![ghcr](https://img.shields.io/badge/ghcr.io-hhqyb%2Fpromptgate-2496ed?logo=docker&logoColor=white)](https://github.com/hhqyb/promptgate/pkgs/container/promptgate)

把「提示词」从业务代码里抽出来，做成一个可以热更新、可组合、可审计的网关层。
对上游是 OpenAI 兼容的代理，对下游是同一套 `/v1/chat/completions` 接口，中间自动完成提示词注入。

**零依赖**：只用 Node 22 内置的 `node:sqlite` 与原生 `fetch`，`npm install` 都不用跑。

---

## 快速开始

```bash
cd promptgate
node server/index.js
# 控制台 http://127.0.0.1:8787  默认口令 admin123
```

首次启动会自动建库、写入演示通道 / 提示词 / 上游 / 接入点，并在终端打印演示密钥。

环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | 8787 | 监听端口 |
| `HOST` | 127.0.0.1 | 监听地址，对外提供时改 `0.0.0.0` |
| `PG_ADMIN_PASSWORD` | admin123 | 控制台口令 |
| `PG_DATA_DIR` | ./data | 数据库与主密钥目录 |
| `PG_LOG_KEEP` | 3000 | 日志保留条数 |

---

## Docker 部署

多平台镜像（`linux/amd64` + `linux/arm64`）由 GitHub Actions 在打标签时自动构建并推送到 GHCR。

```bash
docker run -d --name promptgate \
  -p 8787:8787 \
  -v $(pwd)/data:/data \
  -e PG_ADMIN_PASSWORD=改成你的口令 \
  ghcr.io/hhqyb/promptgate:v1.01
```

或者用 compose：

```bash
docker compose up -d
```

镜像内已内置健康检查（`/api/health`），数据目录 `/data` 需要挂载持久化，否则重启会丢配置。

本地自己构建：

```bash
docker build -t promptgate:dev .
docker run -p 8787:8787 -v $(pwd)/data:/data promptgate:dev
```

### 关于数据目录权限

镜像入口会先以 root 修正挂载目录归属，再降权到 `node`（uid 1000）运行，所以下面两种情况都能直接跑：

```bash
docker run -d --name promptgate -p 8787:8787 \
  -v $(pwd)/data:/data \                       # bind mount：自动 chown 1000:1000
  ghcr.io/hhqyb/promptgate:v1.01

docker run -d --name promptgate -p 8787:8787 \
  -v promptgate-data:/data \                   # 命名卷：初始化时继承镜像内的权限
  ghcr.io/hhqyb/promptgate:v1.01
```

如果挂载目录连 root 也改不动（NFS、只读挂载、SELinux 强制模式），启动时会打印明确提示而不是 `unable to open database file`。
手动修复宿主机目录即可：

```bash
mkdir -p ./data && chown -R 1000:1000 ./data
```

`v1.00` 之前的镜像以固定 `node` 用户启动，bind mount 时必须先手动 chown，建议直接用 `v1.01` 及以上。

---

## 两种接入模式

### 1. 中转模式（平台持有上游密钥）

客户端只拿到平台签发的 `pg_` 密钥，真实上游 Key 加密存在平台侧。

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer pg_xxxxxxxx" \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek-chat","messages":[{"role":"user","content":"你好"}]}'
```

适合：对外统一出口、统一计费与审计、给前端或小程序下发短期凭证。

### 2. Key 透传模式（客户端自带密钥）

路径带上接入点 slug，密钥用调用方自己的上游 Key，平台不落库、不写日志。

```bash
curl http://127.0.0.1:8787/pt/demo/v1/chat/completions \
  -H "Authorization: Bearer sk-你的上游Key" \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek-chat","messages":[{"role":"user","content":"你好"}]}'
```

也支持用 `X-Upstream-Key` 头传密钥；中转模式下带这个头则会优先使用客户端提供的 Key。

适合：已有客户自带额度，只想复用你的提示词治理能力。

### Responses API（`/v1/responses`，兼容 Codex CLI）

Codex CLI 等走 OpenAI Responses API 的客户端可以直接接入，路径与上面两种模式一一对应：

```bash
# 透传模式（客户端自带上游 Key）
curl http://127.0.0.1:8787/pt/demo/v1/responses \
  -H "Authorization: Bearer sk-你的上游Key" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-6-sol","input":"你好"}'

# 中转模式（平台签发的 pg_ 密钥）
curl http://127.0.0.1:8787/v1/responses \
  -H "Authorization: Bearer pg_xxxxxxxx" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-6-sol","input":"你好"}'

# 旧版远程压缩（Codex 长会话）
curl http://127.0.0.1:8787/pt/demo/v1/responses/compact \
  -H "Authorization: Bearer sk-你的上游Key" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-6-sol","input":[...]}'
```

语义要点（按 OpenAI Responses API 文档与 Codex CLI 行为）：

- **不改写 `input` 项**：`reasoning`（含 `encrypted_content`）、`function_call`、`function_call_output`、`custom_tool_call(_output)`、`local_shell_call`、`additional_tools`、`compaction` 等非消息项逐项原样透传，不重排、不合并、不改 `role`；`store:false`、`stream:true`、`include`、`reasoning`、`tools`、`prompt_cache_key` 等参数同样原样透传。
- **注入位置**：`prepend` 提示词排在原始 system/developer 指导之前，`append` 排在原始 `instructions` 与 `input` 前导 developer/system 消息（Codex 把 base instructions 放在这里）之后；原 `instructions` 是字符串就仍为字符串，是数组就仍为数组。没有 system 层时写入顶层 `instructions`。
- **通道未命中**（未绑定通道 / 提示词被 `model_filter` 过滤）时请求体不做任何改写。
- **不注入压缩请求**：`/v1/responses/compact` 与 input 中带 `compaction_trigger` 的请求原样转发，避免干扰 Codex 远程压缩。
- **流式**：上游返回 `text/event-stream` 时逐字节透传 SSE；上游忽略 `stream:true` 直接返回完整 JSON 时，自动合成标准的 `response.created` → `response.output_item.done` → `response.completed` 事件序列。Mock 上游同样返回符合 schema 的完整 Response 对象。
- **响应头透传**：转发上游响应头（`openai-model`、`x-reasoning-included`、`x-codex-*`、`x-request-id`、`retry-after` 等），并透传客户端语义头（`OpenAI-Beta`、`Originator`、`session_id`、`conversation_id`、`x-client-request-id`、`x-codex-*`）。
- **WebSocket 传输**：网关不实现 Responses WebSocket（零依赖，无 WS 服务端）。收到 `Upgrade: websocket` 请求时统一返回 `426 Upgrade Required`，Codex CLI 收到 426 会自动禁用 WebSocket 并在当前会话改用 HTTP SSE，无需手动配置；也可在 `~/.codex/config.toml` 的 provider 段加 `supports_websockets = false` 直接跳过探测。
- `anthropic` 协议上游不支持 Responses API，返回 400 `protocol_unsupported`。

### 直接用 OpenAI SDK

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:8787/v1",          # 透传模式：http://127.0.0.1:8787/pt/demo/v1
    api_key="pg_xxxxxxxx",                         # 透传模式：填上游自己的 Key
)
```

---

## 提示词通道

一个接入点可以绑定多个通道，按 `priority` 从小到大依次执行、叠加注入。

| 类型 | 说明 | 关键配置 |
| --- | --- | --- |
| **内置模板库** | 提示词存在平台 SQLite，带变量、版本、启停 | 无 |
| **远程 HTTP** | 从任意 URL 拉取提示词，可带鉴权头，支持缓存外的超时控制 | `url` `json_path` `headers` `timeout_ms` |
| **本地文件 / 目录** | 读目录下的 `.md/.txt`，按文件名排序，一个文件一条提示词 | `path` `extensions` |
| **Webhook** | 平台把 `{app, model, messages, vars}` POST 给外部服务，由外部实时决定注入什么 | `url` `headers` |

任一通道拉取失败默认**不影响请求**，只会在注入报告里记一条错误；开启 `strict` 才会中断。

### 注入合并规则

```
[prepend 通道内容] + [原始 system] + [append 通道内容]
```

多条 system 消息会被合并成一条放到队首，兼容所有 OpenAI 风格的模型。
单条提示词也可以设 `position = prepend | append`，并可用 `model_filter` 按模型名做过滤（如只给 `gpt-4` 系注入）。

### 变量

提示词里写 `{{变量名}}`，运行时按上下文渲染：

| 变量 | 取值 |
| --- | --- |
| `{{model}}` `{{date}}` `{{time}}` | 本次请求的模型与时间 |
| `{{app.name}}` `{{app.slug}}` | 接入点信息 |
| `{{vars.xxx}}` | 调用方通过 `pg_vars` 传入的业务变量 |
| `{{last_user_message}}` | 最后一条用户消息（截断 500 字） |

传变量两种方式（会合并）：

```jsonc
// 请求体
{ "messages": [...], "pg_vars": { "scene": "售后", "hotline": "400-800" } }
```
```bash
# 或者请求头
-H 'X-PG-Vars: {"scene":"售后"}'
```

未解析的变量会原样保留，并在注入报告的 `warnings` 里列出来。

### 运行时覆盖（需在接入点开启）

| 头 / 字段 | 作用 |
| --- | --- |
| `X-PG-Channels: ch_xxx,ch_yyy` 或 `pg_channels` | 只使用指定通道 |
| `pg_strategy: "replace"` | 用注入内容直接替换原始 system |
| `X-PG-Upstream: <上游名称或 id>` | 临时切换上游 |

---

## 可观测

每次请求都会记录：接入点、模式、模型、命中通道及条数、注入字符数、Token、耗时、状态、错误。
响应头也会带上注入信息，方便调用方排查：

```
X-PG-Mode: relay
X-PG-Model: deepseek-chat
X-PG-Injected: 3
X-PG-Injected-Chars: 289
X-PG-Channels: %E5%9F%BA%E7%A1%80%E4%BA%BA%E6%A0%BC%E9%80%9A%E9%81%93%2C...
```

控制台「调试台」可以直观看到注入前后的完整 messages，并直接调用模型验证效果。

---

## 目录结构

```
promptgate/
├── server/
│   ├── index.js       HTTP 服务、路由、静态资源
│   ├── gateway.js     网关主流程：鉴权 → 限流 → 注入 → 转发 → 记日志
│   ├── injector.js    注入引擎（合并策略、位置、优先级）
│   ├── channels.js    四种通道解析器 + 变量渲染
│   ├── proxy.js       上游转发（OpenAI / Anthropic / Mock）、SSE 流式
│   ├── api.js         管理端 REST API
│   ├── db.js          SQLite schema 与种子数据
│   ├── secret.js      AES-256-GCM 加密、HMAC token
│   └── config.js      配置常量
├── public/            控制台（原生 JS，无构建）
└── data/              SQLite 与主密钥（自动生成，勿提交）
```

---

## 上游配置示例

| 服务 | Base URL | 协议 |
| --- | --- | --- |
| DeepSeek | `https://api.deepseek.com/v1` | openai |
| 阿里云百炼（通义） | `https://dashscope.aliyuncs.com/compatible-mode/v1` | openai |
| 月之暗面 Kimi | `https://api.moonshot.cn/v1` | openai |
| 智谱 GLM | `https://open.bigmodel.cn/api/paas/v4` | openai |
| OpenAI | `https://api.openai.com/v1` | openai |
| Anthropic | `https://api.anthropic.com` | anthropic |

平台会自动拼接 `/chat/completions` 或 `/v1/messages`，协议选 `anthropic` 时会把 messages 自动拆成 system + messages 并转换回 OpenAI 格式的响应。

控制台新建上游时，填好 Base URL 与 API Key 后点 **「从上游拉取模型」**，会直接请求该服务的 `/models` 得到可用模型列表，点选即可；也可以手动补输入。默认模型的下拉候选来自已选模型。

未配置 Key 的上游自动使用内置 Mock，方便在没有任何密钥的情况下跑通整条链路。

---

## 安全设计

- 上游 API Key 用 **AES-256-GCM** 加密落库，密钥文件 `data/secret.key` 权限 `0600`
- 平台接入密钥只存 **SHA-256 摘要**，可按需轮换
- 透传模式的上游 Key 全程不落库、不写日志
- 管理端使用 HMAC 签名的短期 token（12h）
- 支持按接入点限流（次/分钟）
- 请求体上限 12MB，通道拉取均有超时

生产部署建议：置于反向代理之后启用 HTTPS、修改默认口令、把 `HOST` 收紧到内网、定期备份 `data/`。
