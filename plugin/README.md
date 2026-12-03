# cage-scheduler —— Claude 账号调度器（Cage 插件）

把多个 claude.ai 免费账号组成一个池子，对外提供 Anthropic / OpenAI 双协议接口，撞到额度上限自动无感切号。这是 `cage-plus` 项目的 **Cage 插件形态**：侧栏新增「调度器」菜单，可视化管理 + 内置 HTTP 反向代理。

## 内置更新

插件自带更新功能，直接走本仓库的 Gitee Release：

- 首页「检查更新」或标题旁 `↑ x.y.z` 徽标 → 查最新 Release
- 点击更新 → 自动下载 `claude-scheduler-<version>.tar.gz` 并覆盖代码（不动账号/日志数据）
- 完成后到 **插件** 页点「重新加载」生效

也可以手动下载 Release 资产，解压到 `~/.claude-cage/plugins/claude-scheduler/` 覆盖。

## 核心能力

- **浏览器 API 读凭据（支持无痕）**：通过浏览器控制服务（`127.0.0.1:18500/cookies`）直接读取当前标签的 sessionKey 明文，绕过 Chromium v10/v11 cookie 加密和 keyring 锁定，**连无痕（incognito）标签的登录账号也能自动识别**；失败自动回退旧的 cookie 文件解密方式。
- **6 种调度策略**：默认（健康度）/ 优先剩余量多 / 优先用得最少 / 按导入时间 / 按优先级 / 严格轮询，可在首页下拉切换并持久化。
- **TLS 指纹模拟**：内置 curl_cffi sidecar（`lib/tls_sidecar.py`），用 Chrome 的 TLS/HTTP2 指纹发请求，降低被 Cloudflare 识别为机器人的概率；sidecar 不可用时自动回退 Node 原生。
- **智能调度**：不只按时间轮询。综合账号优先级、上游 5h 用量百分比、连续失败次数计算健康度评分，优先用「额度充裕、近期稳定」的账号。
- **撞线无感切换**：429 / 401 / 403 / 503 / 529 及 SSE 中段 `error` 事件分级处理——限流进冷却、凭据失效标记 dead、过载退避，请求失败后在**尚未向客户端写出内容前**换号重试，客户端无感知。
- **会话亲和（sticky）**：同一会话（按 system + 前缀哈希）优先命中同一账号，保住 prompt cache，避免重复 token 计费；账号撞线后自动解除绑定、换号接管。
- **上下文压缩**：历史超过阈值时把早期消息压缩成摘要，只保留「摘要 + 最近 N 条」，避免上下文越滚越长、切号时把完整历史重复投喂给下一个账号；摘要调用失败自动降级为滑动窗口，绝不阻塞主请求。
- **真实用量读取**：从 `GET /usage` 接口和聊天响应的 `message_limit` 事件解析 5h / 7d 用量与重置时间；Free 账号返回 null 时显示「暂无读数」，不伪装成 0%。本地观测用量（请求数 / token 估算）独立统计，不与官方额度混淆。
- **完整调用日志**：最近 300 条请求 + 调度事件，跨重启保留；支持按账号 / 结果筛选、错误详情展开、CSV 导出。

## 与 CLI 形态的关系

| 形态 | 位置 | 用途 |
|---|---|---|
| **CLI**（仓库根目录） | 宿主机 / guest | 命令行管理、部署到 guest |
| **插件**（本目录 `plugin/`） | Cage 侧栏 | 侧栏「调度器」菜单，可视化管理 + 内置 HTTP 反向代理 |

两者共享同一套核心逻辑（`lib/` 下的账号池、转换层、claude.ai 客户端、OpenAI 转换、用量解析、上下文压缩）。

## 插件做了什么

`kind: guest`，跑在 Cage 环境内：

- **MCP 服务**（`server.js`）：管理工具（状态、连接信息、添加/删除/启停账号、切换、检查、恢复、刷新用量、清空日志），同时内置 HTTP 反向代理
- **视图页面**（`view/`）：侧栏「调度器」页面，账号状态卡片（用量进度条、冷却倒计时、健康度）、调用日志、连接信息、添加账号对话框
- **HTTP 代理**：监听 guest 内 `0.0.0.0:8787`，提供 Anthropic + OpenAI 双协议接口，Lima 自动转发到宿主机 `127.0.0.1:8787`

## 安装

### 方式一：手动安装

```bash
# 把插件目录放进 Cage 的插件目录（目录名必须与 plugin.json 的 name 一致）
cp -r plugin ~/.claude-cage/plugins/claude-scheduler

# 在 Cage 侧栏「插件」页点「重新加载」，或重启环境
```

侧栏就会出现「调度器」菜单。

### 方式二：打包分发

```bash
cd plugin
tar czf claude-scheduler-0.1.0.tar.gz plugin.json i18n.json icon.svg server.js lib view
```

把 `claude-scheduler-0.1.0.tar.gz` 分发给用户，解压到 `~/.claude-cage/plugins/claude-scheduler/` 即可。

### 方式三：上架插件市场

提交到 [cage-plugins](https://github.com/Lee-xeo/cage-plugins)，需满足：
- `i18n.json` 覆盖 15 种界面语言（已覆盖）
- 在市场仓库根目录 `authors.json` 登记贡献者
- PR 附带真实运行效果图

## 接入外部 agent

插件跑起来后，宿主机任何 agent 接入：

```bash
# Claude Code
export ANTHROPIC_BASE_URL=http://127.0.0.1:8787
claude
```

```python
# OpenAI 客户端
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="pool")
```

## 调度与上下文压缩参数

在 `server.js` 的 `CFG` 里可调（默认值已针对免费账号调优）：

| 参数 | 默认 | 说明 |
|---|---|---|
| `defaultCooldownSec` | 1800 | 无重试信息时撞线后的兜底冷却（秒），有 `resets_at` 时优先用真实重置时间 |
| `maxRetries` | 4 | 撞线后换号重试上限 |
| `minGapMs` | 3000 | 同账号两次请求最小间隔（防 burst 打爆单号） |
| `maxConcurrent` | 2 | 全局并发上限 |
| `context.maxContextTokens` | 16000 | 上下文窗口上限 |
| `context.summarizeThreshold` | 0.6 | 超过窗口 60% 触发摘要压缩 |
| `context.keepRecentMessages` | 6 | 压缩后保留的最近消息条数 |
| `context.minMessagesToCompress` | 12 | 少于这个条数不压缩 |

## 测试

```bash
node test/scheduler.test.js
```

覆盖用量解析、上下文压缩（摘要成功/失败降级/缓存）、健康度评分、sticky 会话亲和、选号、窗口统计等 27 个用例。

## 目录

```
plugin/
├── plugin.json       清单（guest / network 权限 / 1 个 MCP 服务 + 1 个视图）
├── i18n.json         15 语言
├── icon.svg
├── server.js         MCP stdio + HTTP 代理入口
├── lib/              核心逻辑（pool / proxy / claude-web / transform / usage / context / oai / util）
├── view/             侧栏页面（index.html / app.js / style.css）
└── test/             单元测试
```
