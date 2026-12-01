# cage-scheduler —— Claude 账号调度器（Cage 插件）

这是 `cage-plus` 项目的 **Cage 插件形态**：把多账号调度器做进 Claude-Cage 本体，在侧栏新增「调度器」菜单入口。

## 和 CLI 形态的关系

| 形态 | 位置 | 用途 |
|---|---|---|
| **CLI**（仓库根目录） | 宿主机 / guest | 命令行管理、部署到 guest |
| **插件**（本目录 `plugin/`） | Cage 侧栏 | 侧栏「调度器」菜单，可视化管理 + 内置 HTTP 反向代理 |

两者共享同一套核心逻辑（`lib/` 下的账号池、转换层、claude.ai 客户端、OpenAI 转换）。

## 插件做了什么

`kind: guest`，跑在 Cage 环境内：

- **MCP 服务**（`server.js`）：提供 7 个管理工具（状态、连接信息、添加/删除账号、切换、检查、恢复），同时内置 HTTP 反向代理
- **视图页面**（`view/`）：侧栏「调度器」页面，账号状态卡片、冷却倒计时、连接信息复制、添加账号对话框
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

## 目录

```
plugin/
├── plugin.json       清单（guest / network 权限 / 1 个 MCP 服务 + 1 个视图）
├── i18n.json         15 语言
├── icon.svg
├── server.js         MCP stdio + HTTP 代理入口
├── lib/              核心逻辑（复用仓库根目录 src/）
└── view/             侧栏页面（index.html / app.js / style.css）
```
