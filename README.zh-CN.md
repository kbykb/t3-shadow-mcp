# t3-shadow-mcp

[English](./README.md) | [简体中文](./README.zh-CN.md) | [Antigravity V3 无损补丁套件（macOS & Windows）](./antigravity-patch/README.zh-CN.md)

**专为 [T3 Code](https://github.com/pingdotgg/t3code) 打造的零依赖本地 MCP 服务**：Claude Code / Codex **无需任何补丁**开箱 100% 满血；Antigravity 搭配仓库内置的跨平台 [**`antigravity-patch/` V3 套件（macOS & Windows）**](./antigravity-patch/README.zh-CN.md) 同样 100% 满血，让所有 Agent 拥有**热记忆子 Agent 批量无损影分身并行 + SL 无损回档 + 批量侧边栏归档**能力。

---

## 为什么需要 `t3-shadow-mcp`？

T3 Code 内置 MCP 已经支持派发空白子 Agent（`delegate_task`）和单次分叉（`t3_thread_transfer`），但在多 Agent 实战编排中仍有两大痛点：

1. **缺少程序化回档（SL Rollback）**：T3 内置 MCP 没有暴露 `checkpoint.rollback`。当熟手子 Agent 或分支某一步跑偏、刷出大段废日志污染上下文时，主控无法把它的热记忆无损倒带，只能硬着头皮带着脏上下文续聊，或者弃号重开白烧 token。
2. **热记忆并行拆活繁琐且易污染侧边栏**：当一个子 Agent 已经吃透整个大项目源码，想从它身上瞬间“影分身”出 N 个并行分身同时干活时，手工串联多次调用不仅麻烦、缺少冷启动错峰保护、无法自动核验是否真走了 `native_fork`（而非有损文本摘要），干完活还会把侧边栏塞满临时分叉线程。

`t3-shadow-mcp` 直接对接本机 T3 Server 原生 WebSocket RPC（`orchestration.getThreadProjection` 与 `orchestration.dispatchCommand`），把上述能力封装成 4 个极简 MCP 工具与一份通用 [`shadow-clone` Skill](./skills/shadow-clone/SKILL.md)。

---

## 原厂 T3 开箱即用（无需魔改源码）

| Provider | 原厂 T3（`shadow_fork_batch`） | 原厂 T3（`shadow_rollback`） | 说明 |
| :--- | :--- | :--- | :--- |
| **Claude Code** | **100% 满血无损 `native_fork`**（0 `Context handoff`） | **100% 原生无损回滚**（`checkpoint.rollback`） | 原厂 T3 直接开箱满血 |
| **Codex** | **100% 满血无损 `native_fork`**（0 `Context handoff`） | **100% 原生无损回滚**（`checkpoint.rollback`） | 原厂 T3 直接开箱满血 |
| **Antigravity** | 原厂同样可用（自动降级 `portable_context` 摘要交接并显式给出 `warning`） | 适配器支持回滚时即生效 | 搭配本仓库自带的 [**`antigravity-patch/` V3 补丁套件（macOS & Windows）**](./antigravity-patch/README.zh-CN.md) 即可同样解锁 **100% 满血无损 `native_fork` + 无损 `checkpoint.rollback` + 死锁自愈** |

---

## 运行环境要求

- **Node.js >= 22.0.0**（使用内置原生 `WebSocket`，零外部 npm 依赖）
- 本机已运行 **T3 Code** 服务（存在 `~/.t3/userdata/server-runtime.json`），且本机可执行 `t3` CLI（仅用于首次签发一条可长期复用的最小权限本地 session）

---

## 安装与挂载

克隆仓库到本地任意目录：

```bash
git clone https://github.com/kbykb/t3-shadow-mcp.git ~/.local/share/t3-shadow-mcp
chmod +x ~/.local/share/t3-shadow-mcp/server.mjs
```

快速语法检查：

```bash
node --check ~/.local/share/t3-shadow-mcp/server.mjs
```

### 注册 MCP 配置

#### Antigravity（`~/.gemini/config/mcp_config.json`）

```json
{
  "mcpServers": {
    "t3-shadow": {
      "command": "node",
      "args": ["/你的绝对路径/t3-shadow-mcp/server.mjs"],
      "tools": {
        "shadow_list_checkpoints": { "eager": true },
        "shadow_fork_batch": { "eager": true },
        "shadow_rollback": { "eager": true },
        "shadow_cleanup": { "eager": true }
      }
    }
  }
}
```

#### Claude Code（`claude mcp add` 或 `.mcp.json`）

```bash
claude mcp add --transport stdio t3-shadow -- node /你的绝对路径/t3-shadow-mcp/server.mjs
```

或在 `.mcp.json` 中添加：

```json
{
  "mcpServers": {
    "t3-shadow": {
      "command": "node",
      "args": ["/你的绝对路径/t3-shadow-mcp/server.mjs"]
    }
  }
}
```

#### Codex（`~/.codex/config.toml`）

```toml
[mcp_servers.t3-shadow]
command = "node"
args = ["/你的绝对路径/t3-shadow-mcp/server.mjs"]
```

#### T3 Code 内置 MCP 设置

也可以直接在 T3 Code 的 MCP 设置中（Settings → MCP Servers，或通过内置 `t3_mcp_server_update` 工具）添加 `t3-shadow`，启动命令填 `node`，参数填 `["/你的绝对路径/t3-shadow-mcp/server.mjs"]`。

### 可选：安装配套 `shadow-clone` Skill

将仓库中的 [`skills/shadow-clone`](./skills/shadow-clone) 软链到全局 skills 目录，让主 Agent 自动掌握标准分身、回档、目录隔离与清理流程：

```bash
# Antigravity 全局 skills 目录
mkdir -p ~/.gemini/config/skills
ln -sfn ~/.local/share/t3-shadow-mcp/skills/shadow-clone ~/.gemini/config/skills/shadow-clone

# Claude Code 全局 skills 目录
mkdir -p ~/.claude/skills
ln -sfn ~/.local/share/t3-shadow-mcp/skills/shadow-clone ~/.claude/skills/shadow-clone
```

---

## 4 个核心工具说明

### 1. `shadow_list_checkpoints`

查看任意顶层线程或子 Agent 线程（`thread:delegated-task:...`）的运行态、活跃 provider 及可回滚/分叉的检查点列表（按最新倒序排列，自动过滤仓库级 scope、`stale` 检查点以及已 `rolled_back` 的历史轮次）。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :---: | :--- |
| `threadId` | `string` | 是 | — | 目标线程 ID（兼容顶层线程与 `thread:delegated-task:...` 子线程） |
| `limit` | `integer` | 否 | `15` | 返回最近检查点数量（`1..100`） |

### 2. `shadow_fork_batch`

将一个热记忆线程或子 Agent 批量影分身为 `1..16` 个并行分支，按 `staggerMs` 错峰发出各分支首轮 prompt，并自动校验每个分支的 `transferMode`（确认是否命中 `native_fork`；若降级为 `portable_context` 会返回显式 `warning`）。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :---: | :--- |
| `sourceThreadId` | `string` | 是 | — | 源线程 ID（支持顶层线程与子 Agent 线程） |
| `sourcePoint` | `object` | 否 | `{ "type": "latest_stable" }` | 分叉锚点：`{ type: "latest_stable" \| "run" \| "checkpoint", runId?, checkpointId? }` |
| `branches` | `array` | 是 | — | 1–16 个分支定义：`{ title: string, prompt?: string, model?: string }` |
| `staggerMs` | `integer` | 否 | `1800` | 相邻分支首轮启动的错峰间隔毫秒数（`0..15000`） |

> **提示**：若覆盖 `branches[i].model`，请选择**同一 provider 实例**下的模型以保持 `native_fork`。分叉线程不会自动唤醒父线程，请用 `t3_thread_wait` + `t3_thread_read` 回收结果，结束后用 `shadow_cleanup` 归档。

### 3. `shadow_rollback`

对顶层线程或子 Agent 线程执行无损 SL 回档（按倒退轮数 `lastNTurns` 或显式 `checkpointId`）。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :---: | :--- |
| `threadId` | `string` | 是 | — | 目标线程 ID |
| `lastNTurns` | `integer` | 与 `checkpointId` 二选一 | — | 撤销最近 `N` 个已完成轮次（`>= 1`） |
| `checkpointId` | `string` | 与 `lastNTurns` 二选一 | — | 从 `shadow_list_checkpoints` 获取的精确检查点 ID |
| `restoreFiles` | `boolean` | 否 | `false` | 是否同时回滚磁盘文件；共享工作区场景务必保持 `false`（纯记忆回档） |

### 4. `shadow_cleanup`

批量归档已完成的影分身线程，保持 T3 Code 侧边栏整洁。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :---: | :--- |
| `threadIds` | `string[]` | 是 | — | 要归档的线程 ID 数组 |

---

## 典型多 Agent 工作流示例

### 场景一：熟手子 Agent 热记忆并行拆活

1. 调研子 Agent（`thread:delegated-task:...`）已经通读了大型代码库的 40 个文件并完成第 1 轮。
2. 主控调用 `shadow_fork_batch`，从该子 Agent 分叉出 3 个分身（如“安全审计”、“性能分析”、“单测补充”），三者同时零冷启继承全部热记忆并行冲锋。
3. 主控通过 `t3_thread_wait` + `t3_thread_read` 汇总三路结果，再调 `shadow_cleanup` 一键归档 3 个分身。

> **写代码分身的工作区隔离**：`thread.fork` 会继承源线程的工作目录。纯只读调研/审计分身可直接共享目录并行；需要修改代码的分身务必在 prompt 中做严格互不重叠的文件分片，或让分身第一步先执行 `t3_worktree_handoff` 切出独立 worktree 再改代码。

### 场景二：子 Agent 跑偏后无损 SL 读档重来

1. 子 Agent 第 5 轮钻牛角尖写坏方案、刷出一堆报错日志污染了上下文。
2. 主控调用 `shadow_rollback({ threadId: "<子线程ID>", lastNTurns: 1, restoreFiles: false })`。
3. 主控用 `t3_thread_send` 下达修正后的指令——子 Agent 完整保留第 1–4 轮全部热记忆，彻底忘掉第 5 轮废话，轻装重试。

---

## 环境变量配置

| 变量名 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `T3_USER_DATA_DIR` | 指定 T3 Code `userdata` 目录（包含 `server-runtime.json`） | `~/.t3/userdata`（Windows 下自动回退检查 `%LOCALAPPDATA%\t3\userdata`） |
| `T3_SHADOW_STATE_DIR` | 指定本地单会话凭据 `session.json` 缓存目录（权限 `0600`） | `$XDG_DATA_HOME/t3-shadow-mcp` / `~/.local/share/t3-shadow-mcp`（Windows 为 `%LOCALAPPDATA%\t3-shadow-mcp`） |
| `T3_CLI_BIN` | 显式指定 `t3` CLI 可执行文件路径 | 自动探测（`~/.local/bin/t3`、`~/.t3/bin/t3`、Homebrew、应用包内或 `PATH`） |

---

## 安全与稳定性机制

- **单会话复用，零 `auth_sessions` 泄漏**：通过原子锁（`session.lock`）全局复用一条最小权限（`orchestration:read`、`orchestration:operate`，30 天有效期）的本地 bearer session，以 `0600` 权限落盘至 `session.json`（目录 `0700`）；续签时自动撤销旧 session，全程不在 `stdout`/`stderr` 输出任何 token 明文。
- **默认纯记忆回档（`restoreFiles: false`）**：防止回滚子 Agent 或共享目录分身时触发 T3 共享工作区保护拒绝（`SHARED_WORKSPACE_RESTORE_MESSAGE`）或误覆盖兄弟线程代码。
- **内置错峰启动（`staggerMs: 1800`）**：规避共享 app-data 目录的 provider 并发冷启动竞态。
- **严格 stdio 协议洁净**：`stdout` 仅输出标准单行 JSON-RPC 2.0 帧，绝不混入调试日志。

---

## 开源协议

[MIT](./LICENSE)
