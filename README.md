# Cage Plus

> 把多个 claude.ai 免费账号组成一个池子，对外提供 Anthropic / OpenAI 双协议接口。一个账号撞到额度上限，自动切到下一个，调用方无感知。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D18-brightgreen)](https://nodejs.org)
[![Dependencies](https://img.shields.io/badge/dependencies-0-blue)]()
[![Tests](https://img.shields.io/badge/tests-52%20passed-success)]()

**Cage Plus** 是为 [Claude-Cage](https://github.com/Lee-xeo/Claude-Cage) 用户设计的配套工具：账号在 Cage 里登录，调度器也跑在 Cage 里，请求全程走 Cage 的代理出口，宿主机不产生任何外部流量。

---

## 目录

- [为什么需要它](#为什么需要它)
- [特性](#特性)
- [架构](#架构)
- [快速开始](#快速开始)
- [命令](#命令)
- [对外接口](#对外接口)
- [配置](#配置)
- [工作原理](#工作原理)
- [流量与安全](#流量与安全)
- [已知限制](#已知限制)
- [常见问题](#常见问题)
- [开发](#开发)
- [贡献](#贡献)
- [License](#license)

---

## 为什么需要它

Claude Code 要求付费订阅或 API key。claude.ai 的**免费账号无法登录 Claude Code**，但网页端本身是可用的。

所以要让免费账号驱动 agent，只有一条路：**走 claude.ai 网页接口 + 协议转换**。

同时，多个免费账号轮流用会遇到两个问题：

1. **额度随时撞墙** —— 每 5 小时有消息数上限，手动切号打断工作
2. **出口 IP 必须一致** —— 账号在哪登录，请求就得从哪发出。本机直连是最容易被判异常的形态

Cage Plus 解决这两件事：账号池自动轮换，且整个调度器跑在 Cage 的隔离环境里，复用 Cage 的代理链、DNS 和出口节点。

---

## 特性

| | |
|---|---|
| **自动切号** | 撞到 429 立刻冷却该账号，透明切到下一个，客户端仍拿到 200 |
| **双协议** | Anthropic Messages + OpenAI Chat Completions，同一套账号池 |
| **浏览器级隔离** | 调度器跑在 Cage guest 内，请求走 Cage 代理出口（实测验证） |
| **环境一致性** | 时区 / UA / Accept-Language 自动对齐 guest 环境 |
| **原生工具调用** | 网页接口的纯文本 `tool_call` 转成标准 `tool_use` / `tool_calls` |
| **可视化面板** | 账号状态、冷却倒计时、切号历史、请求明细 |
| **零依赖** | 纯 Node.js 标准库，无 npm install |
| **防封默认值** | 同账号请求间隔、并发上限、保守重试 |

---

## 架构

```
┌─────────────────────────────────────────────────────────────┐
│  宿主机 (macOS)                                              │
│                                                             │
│   Claude Code / LangChain / Cline / 你的 Agent               │
│          │                                                  │
│          │  http://127.0.0.1:8787                           │
│          ▼                                                  │
│   ┌──────────────────────────────┐                          │
│   │  Lima 端口转发                │                          │
│   └──────────────┬───────────────┘                          │
└──────────────────┼──────────────────────────────────────────┘
                   │
┌──────────────────┼──────────────────────────────────────────┐
│  Claude-Cage guest (Debian 13)                              │
│                  ▼                                          │
│   ┌─────────────────────────────────────┐                   │
│   │  Cage Plus 调度器                    │                   │
│   │  ├─ 账号池 / 冷却 / 轮换             │                   │
│   │  ├─ Anthropic ⇄ claude.ai 转换层     │                   │
│   │  └─ OpenAI 兼容层                    │                   │
│   └──────────────┬──────────────────────┘                   │
│                  │                                          │
│                  ▼  Cage 透明路由（TUN/网关级）              │
│   ┌─────────────────────────────────────┐                   │
│   │  Cage 代理链 · DNS · 出口节点        │                   │
│   └──────────────┬──────────────────────┘                   │
└──────────────────┼──────────────────────────────────────────┘
                   │
                   ▼
            claude.ai 网页接口
```

**关键点**：宿主机只连本地端口，真正的请求从 guest 内发出，走 Cage 的出口。

---

## 快速开始

### 前置

- macOS
- [Claude-Cage](https://github.com/Lee-xeo/Claude-Cage) 已安装且环境可启动
- Node.js 18+（宿主机和 guest 都需要，Cage 的 Debian 镜像自带）

### 1. 克隆

```bash
git clone https://gitee.com/lancemorii-git/cage-plus.git
cd cage-plus
```

无需 `npm install` —— 本项目零依赖。

### 2. 同步 Cage 里的账号

```bash
node bin/claude-pool.js init
node bin/claude-pool.js cage
```

`cage` 会读取 `~/.claude-cage/claude-accounts.json`，把邮箱、组织 UUID、登录状态同步进池子。

### 3. 补 sessionKey

免费账号的真实凭据是 claude.ai 的 `sessionKey` cookie。它在 Cage guest 里是 v11 加密的，宿主机解不开，所以每个账号需要手动复制一次：

1. 在 Cage 浏览器里打开 `claude.ai`，确认已登录
2. `F12` → `Application` → `Cookies` → `https://claude.ai`
3. 找到 `sessionKey`，复制它的值（`sk-ant-sid01-...` 开头）
4. 回到终端：

```bash
node bin/claude-pool.js setkey <账号名>
```

粘贴后回车，会自动校验并补全组织 UUID。**每个账号只需做一次。**

### 4. 部署进 Cage

```bash
node bin/claude-pool.js deploy
```

输出示例：

```
宿主机出口  103.195.190.183
Cage 出口   118.165.17.79
↑ 两者不同：账号在 Cage 里登录，请求就必须从 Cage 出去

✓ Cage 环境在线
✓ guest: Debian GNU/Linux 13 · node v24.22.3 · 出口 118.165.17.79 · 时区 Asia/Taipei
✓ 代码已推送
✓ 配置已写入（时区 Asia/Taipei，UA 用 Linux）
✓ 调度器已在 guest 内启动，监听 0.0.0.0:8787

接口地址   http://127.0.0.1:8787
管理面板   http://127.0.0.1:8787/pool/panel
```

### 5. 接入你的 agent

```bash
# Claude Code
export ANTHROPIC_BASE_URL=http://127.0.0.1:8787
export ANTHROPIC_AUTH_TOKEN=pool
claude
```

```python
# 任何 OpenAI 客户端
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="pool")
```

---

## 命令

| 命令 | 说明 |
|---|---|
| `init [--force]` | 创建配置文件 |
| `cage` | 从 Claude-Cage 同步账号元数据 |
| `add <名称>` | 交互式添加账号 |
| `setkey <名称>` | 给账号补 sessionKey |
| `import` | 扫描本机浏览器 cookie |
| `remove <名称>` | 删除账号 |
| `list` / `status` | 查看账号状态与冷却情况 |
| `probe` | 检查所有 cookie 是否有效 |
| `revive <名称>` | 手动解除冷却/失效标记 |
| **`deploy`** | **部署进 Cage（推荐）** |
| `remote` | 查看 Cage 内的运行状态 |
| `logs [--lines N]` | 查看 Cage 内日志 |
| `stop-remote` | 停止 Cage 内的调度器 |
| `start` | 在宿主机启动（仅调试，流量走本机 IP） |
| `env` | 打印接入环境变量 |

---

## 对外接口

网关同时说两套协议，任选一种接入。

| 方法 | 路径 | 协议 |
|---|---|---|
| `POST` | `/v1/messages` | Anthropic Messages |
| `POST` | `/v1/messages/count_tokens` | Anthropic |
| `POST` | `/v1/chat/completions` | OpenAI Chat Completions |
| `GET` | `/v1/models` | 模型列表 |
| `GET` | `/pool/status` | 池状态 JSON |
| `GET` | `/pool/panel` | 可视化面板 |
| `POST` | `/pool/probe` | 重新校验账号 |
| `POST` | `/pool/revive` | 恢复某账号 |

两种协议走**同一套账号池、同一套轮换逻辑**。

### 鉴权

```jsonc
{ "apiKey": null }          // 只监听 127.0.0.1 时可以不设
{ "apiKey": "sk-pool-xxx" } // 要给局域网使用时务必设
```

设了之后，除面板外的接口需带 `Authorization: Bearer sk-pool-xxx`。

### 协议映射

| OpenAI | 内部 Anthropic |
|---|---|
| `messages[role=system]` | `system` |
| `messages[role=tool]` | `user.content[].tool_result` |
| `message.tool_calls[]` | `assistant.content[].tool_use` |
| `tools[].function.parameters` | `tools[].input_schema` |
| `finish_reason: stop` | `stop_reason: end_turn` |
| `finish_reason: length` | `stop_reason: max_tokens` |
| `finish_reason: tool_calls` | `stop_reason: tool_use` |

---

## 配置

配置文件默认在项目根目录 `config.json`（可用 `CLAUDE_POOL_CONFIG` 覆盖）。

```jsonc
{
  "bind": "127.0.0.1",
  "port": 8787,
  "claudeBase": "https://claude.ai",
  "defaultModel": null,          // null = 让服务端自己选
  "timezone": "Asia/Taipei",     // deploy 时自动按 guest 覆盖
  "userAgent": null,             // deploy 时自动填 Linux Chrome
  "acceptLanguage": null,        // deploy 时自动按 locale 生成

  "defaultCooldownSec": 1800,    // 429 后的冷却时长
  "maxRetries": 4,               // 单请求最多换几个号

  "allSpentPolicy": "hold",      // hold 挂起等解冻 / reject 直接 429
  "holdMaxMs": 300000,

  "minGapMs": 3000,              // 同账号两次请求的最小间隔
  "maxConcurrent": 2,            // 同时在途请求上限

  "apiKey": null,                // 网关自身的鉴权 key

  "accounts": [
    {
      "name": "free-1",
      "sessionKey": "sk-ant-sid01-...",
      "orgUuid": "xxxx-xxxx-xxxx-...",
      "email": "you@example.com",
      "priority": 100,
      "disabled": false,
      "note": "备注"
    }
  ]
}
```

### sessionKey 的三种给法

1. `"sessionKey": "sk-ant-sid01-..."` 直接写配置
2. `"tokenFile": "tokens/free-1.token"` 单独文件
3. 环境变量 `CLAUDE_POOL_SESSION_FREE_1`

---

## 工作原理

### 请求链路

```
Anthropic/OpenAI 请求
  → 拍平成 claude.ai 的单个 prompt 字符串
  → 选账号（排除冷却中/失效的）
  → POST /api/organizations/{org}/chat_conversations     建临时会话
  → POST /api/organizations/{org}/chat_conversations/{id}/completion
  → 解析 SSE 文本流
  → 还原成 Anthropic SSE 或 OpenAI chunk
  → DELETE 临时会话
```

### 切号判定

| 上游响应 | 动作 |
|---|---|
| 429 | 该账号冷却（读 `Retry-After`，默认 1800s），透明切下一个 |
| 401 / 403 | 标记 `dead`（cookie 失效/封禁） |
| 其他非 200 | 计数失败，切下一个 |
| 200 | 正常流式返回 |

**切号只发生在响应体开始流式输出之前。** claude.ai 的限流是在建会话和发请求时立刻返回，不会中途砍流，所以这个前提成立。

### 工具调用的处理

网页接口只会吐纯文本，没有原生 function calling。所以 prompt 里约定协议：

````
```tool_call
{"name": "Bash", "arguments": {"command": "ls"}}
```
````

转换器用状态机边流边识别 —— 包括围栏被切在两个 chunk 之间的半个 `` ```tool ``。识别到的块会被扣住，流结束后转成 `tool_use` / `tool_calls` 补发。

### 账号选择策略

同一优先级内按 `lastUsed` 最久优先排序，把请求摊开到所有账号，而不是烧穿一个再换。冷却到期自动回归，不需要定时任务。

---

## 流量与安全

这是本项目最需要注意的部分。

### 问题

账号在 Cage 里、经 Cage 代理登录。如果调度器跑在宿主机，请求就从本机真实 IP 发出：

```
宿主机出口   103.195.190.183     ← 调度器不该跑在这里
Cage 出口    118.165.17.79       ← 账号实际登录的地方
```

**登录地和请求地不一致，比频率高危险得多。**

### 现在的做法

`deploy` 把调度器整个搬进 guest。实测验证：

```
guest 里的代理环境变量     无（Cage 是透明路由，不靠 HTTP_PROXY）
node 进程出口 IP          118.165.17.79   ← 和 curl 一致
curl 出口 IP              118.165.17.79
宿主机出口 IP             103.195.190.183
```

Cage 用 TUN/网关级透明路由，任何在 guest 内运行的进程，请求自动走代理链和 DNS。

### 自动对齐的环境特征

| 维度 | 处理 |
|---|---|
| 出口 IP | 全程 guest 内，走 Cage 代理链 |
| DNS | Cage 的 `dns_url`，不泄漏本地解析 |
| 时区 | 读 guest 的 `/etc/timezone` |
| User-Agent | 按 guest 平台选 Linux Chrome |
| Accept-Language | 按 guest locale 生成 |

### 防封默认值

```jsonc
"minGapMs": 3000,      // 同账号请求间隔 ≥ 3s
"maxConcurrent": 2,    // 同时在途上限
"defaultCooldownSec": 1800
```

更保守的配置：`maxConcurrent: 1` + `minGapMs: 8000`。

### 护栏

配置带上 `deployedToCage: true` 后，宿主机直接 `start` 会被拦住，避免误用真实 IP。调试确需在宿主机跑，加 `--force`。

---

## 已知限制

| 限制 | 说明 |
|---|---|
| **无 prompt caching** | 每个请求在 claude.ai 新建临时会话，用完即删。不串号不残留，但长对话每轮都要重发全文 |
| **不支持图片** | 网页文本接口纯文本，图片替换为占位说明 |
| **模型名只是标签** | 免费档用哪个模型由服务端决定，传什么都不改变实际模型 |
| **不支持 `n>1` / `logprobs` / `response_format`** | 网页接口无对应能力，传了被忽略 |
| **工具调用靠 prompt 约定** | 复杂多步工具链的可靠性不如原生 function calling |
| **sessionKey 需手动补** | Cage 的 cookie 是 v11 加密，宿主机解不开 |
| **端口转发可能变化** | Cage 重启后先跑 `remote` 确认 |

**适用场景**：轻量补全、单文件修改、脚本任务、学习研究。

**不建议**：大型重构、多文件联动、超长会话。

---

## 常见问题

**Q: 免费账号能登录 Claude Code 吗？**

不能。Claude Code 要求付费订阅或 API key。本项目走的是 claude.ai **网页接口**，通过协议转换让免费账号驱动 agent，不依赖官方 CLI。

**Q: 为什么 sessionKey 不能自动提取？**

它在 Cage guest 的 `~/.config/Claude/Cookies` 里，是 Chromium v11 加密，密钥在 guest 的 gnome-keyring。宿主机的 Linux Chromium 兜底密钥（`peanuts`）解出来是乱码。`cage agent` 的 `browser.cookies` 需要活跃标签页，也无上下文可调。所以每个账号手动复制一次。

**Q: 会不会封号？**

这是 cookie 直连网页接口，不是官方支持的接入方式。已做的降低风险措施：出口 IP 与登录地一致（deploy 进 Cage）、请求间隔限制、并发上限、429 立即退让、不主动轮询。但无法保证零风险。

**Q: 账号显示"凭据失效"怎么办？**

浏览器重新登录该账号，复制新的 `sessionKey`：

```bash
node bin/claude-pool.js remove free-2
node bin/claude-pool.js add free-2
```

**Q: 和 Claude-Cage 冲突吗？**

不冲突。Cage 负责隔离环境、浏览器指纹、代理链；Cage Plus 负责账号池和协议转换。两者互补。

**Q: 只有 1 个账号有用吗？**

能跑，但池子没有可切换对象。撞限流后只能挂起等解冻（`hold`）或直接返回 429（`reject`）。**至少 2 个账号才能体现价值。**

---

## 开发

```bash
# 跑端到端测试（mock 完整的 claude.ai，不碰真实账号）
node test/e2e.js
```

测试覆盖 52 项断言：

```
[1] 正常请求 → 流式返回              prompt 拍平、SSE 事件完整
[2] 账号 A 撞限流 → 透明切到 B       客户端 200、A 进冷却、令牌不串号
[3] 账号 B cookie 失效 → 切走        B 标 dead、C 接手
[4] 工具调用转换                     tool_call 文本 → tool_use block
[5] 非流式请求                       JSON 结构正确
[6] 用完删掉临时会话                 DELETE 被调用
[7] 全部不可用                       429 + Retry-After
[7.5] OpenAI 兼容端点                流式 / 非流式 / tool_calls
[8] 面板 / 健康检查 / count_tokens
```

### 目录结构

```
cage-plus/
├── bin/claude-pool.js     CLI 入口
├── src/
│   ├── config.js          配置加载、sessionKey 解析
│   ├── cookies.js         从 Chrome/Firefox 提取 cookie
│   ├── cage.js            读取 Claude-Cage 注册表
│   ├── cage-deploy.js     部署到 Cage guest
│   ├── claude-web.js      claude.ai 网页接口客户端
│   ├── transform.js       Anthropic ⇄ claude.ai 转换 + 流式状态机
│   ├── oai.js             OpenAI ⇄ Anthropic 转换
│   ├── pool.js            账号池：冷却、轮询、失效标记
│   ├── server.js          代理、跨号重试、SSE 还原
│   ├── dashboard.js       单文件管理面板
│   └── util.js            原子写盘、日志、格式化
├── test/e2e.js            端到端测试
├── config.example.json
└── package.json
```

### 相关项目

- [Claude-Cage](https://github.com/Lee-xeo/Claude-Cage) —— 本项目配套的隔离环境
- [clewdr](https://github.com/Xerxes-2/clewdr) —— claude.ai cookie 池的 Rust 实现，接口细节参考来源之一

---

## 贡献

欢迎 Issue 和 PR。

- 提交前请跑 `node test/e2e.js` 确认全绿
- 涉及协议转换的改动请补充对应测试用例
- 新增功能请同步更新 README

---

## License

[MIT](LICENSE)

---

## 免责声明

本项目仅供学习研究使用。使用本工具产生的任何后果由使用者自行承担。请遵守服务提供商的服务条款。
