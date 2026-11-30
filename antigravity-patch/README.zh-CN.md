# Antigravity V3 无损 Fork / Rollback / 死锁自愈补丁套件（macOS & Windows）

[English](./README.md) | [简体中文](./README.zh-CN.md) | [返回 `t3-shadow-mcp` 主页](../README.zh-CN.md)

**为 T3 Code 中的 Antigravity 解锁 100% 无损 `native_fork`、无损 `checkpoint.rollback` 与问询死锁自愈**——让 Antigravity 达到与 Claude Code / Codex 同等级的原生无损体验，并让 [`t3-shadow-mcp`](../README.zh-CN.md) 在 Antigravity 上同样稳定命中 `transferMode: "native_fork"`（**0 `Context handoff`**）。

> **我需要打这个补丁吗？**
> - **Claude Code / Codex 用户**：**不需要。** 原厂 T3 Code 已经开箱 100% 满血支持无损 `native_fork` 与无损回滚。
> - **Antigravity 用户**：原厂 T3 Code 会把 Antigravity 的 Fork 降级为有损 `portable_context` 文本摘要，并在 Rollback 时丢弃重建会话。本 V3 套件全程不改 `agy` 二进制，即可彻底打通上述能力。

---

## V3 套件核心能力

1. **末尾无损 `native_fork`**：从最新轮次克隆独立 SQLite 会话库与 `brain/` 目录，完整继承全部热记忆（**0 `Context handoff`**）。
2. **历史中间轮次无损 `native_fork`**：基于每轮精确步数锚点（`cutStepIndex`）与跨会话溯源（`expectedSessionId`），从任意历史轮次精准截断分叉。
3. **运行中无损分叉（`canForkWhileSourceRunning`）**：源线程仍在执行新任务时，依然可以直接从其前面已完成的轮次无损分叉，不因 `sourceBusy` 降级。
4. **无损 `checkpoint.rollback`**：回撤到历史检查点时直接按步截断热记忆，不销毁重来、不触发摘要压缩；遇到空库或越界回撤时严格返回 `-32602` 错误，杜绝静默删 0 行。
5. **问询/授权死锁有界自愈**：当客户端漏发 `session/cancel` 导致会话卡死在 `waiting for a permission or question answer` 时，第 1 次报错原样透传（绝不误取消正常待答问题），同一会话再次命中时自动发 `session/cancel`、吸收陈旧响应并最多重试 1 次新 prompt。

---

## 目录文件清单

| 文件 | 作用 |
| :--- | :--- |
| [`acp-fork-proxy.mjs`](./acp-fork-proxy.mjs) | 跨平台（macOS / Linux / Windows）stdio JSON-RPC 透明代理，挂接在 T3 Code 与 `agy` 之间；零外部 npm 依赖；未来官方 `agy` 原生支持 `session/fork` 时自动旁路。 |
| [`patch-t3-antigravity-mac.mjs`](./patch-t3-antigravity-mac.mjs) | macOS V3 语义补丁器（`status` / `apply` / `restore`），动态定位 chunk 与压缩变量名，支持原厂 4 件套备份、非受限 entitlements 过滤与固定证书签名。 |
| [`patch-t3-antigravity-win.mjs`](./patch-t3-antigravity-win.mjs) | Windows V3 语义补丁器（`status` / `apply` / `restore`），自动备份原厂 `app.asar` 并提供文件锁提示。 |

### 前置要求
- **Node.js >= 22.5.0**（推荐 **Node.js >= 22.16 LTS 或 24+**，原生使用 `node:sqlite` 在线 `backup()`；Node 22.5–22.15 自动降级为 WAL 安全的 `VACUUM INTO`）。
- 零外部 npm 依赖。

---

## macOS 安装与使用指南

### 步骤 1：创建 `agy` 包装脚本

先查清本机真实 `agy` 路径（`which agy`，若由 T3 托管则在 `~/.t3/userdata/tools/` 下），创建一个可执行包装脚本（例如 `~/.local/bin/agy-proxy.sh`）：

```bash
#!/usr/bin/env bash
set -euo pipefail

REAL_AGY="${AGY_REAL_BIN:-/你的真实agy绝对路径}"
NODE_BIN="${NODE_BIN:-/opt/homebrew/bin/node}"
PROXY_SCRIPT="/你的绝对路径/t3-shadow-mcp/antigravity-patch/acp-fork-proxy.mjs"

# 非 acp 子命令、--login / --help 或紧急旁路开关直接直通真实 agy
if [[ "${1:-}" != "acp" ]] || [[ "${AGY_DISABLE_FORK_PROXY:-0}" == "1" ]] || [[ ! -f "$PROXY_SCRIPT" ]]; then
  exec "$REAL_AGY" "$@"
fi
for arg in "$@"; do
  case "$arg" in
    --login|-h|--help) exec "$REAL_AGY" "$@" ;;
  esac
done

exec "$NODE_BIN" "$PROXY_SCRIPT" -- "$REAL_AGY" "$@"
```

赋予可执行权限并测试透传：

```bash
chmod +x ~/.local/bin/agy-proxy.sh
~/.local/bin/agy-proxy.sh acp --help
```

在 T3 Code 中将 Antigravity 的 Binary Path 指向该包装脚本（**设置 → Providers → Antigravity → Binary Path**，或在 `~/.t3/userdata/settings.json` 中设置 `providerInstances.antigravity.config.binaryPath`）。

### 步骤 2：准备固定的本地代码签名证书（macOS 必看避坑！）

> **为什么千万不要只用 ad-hoc 无证书裸签（`codesign --sign -`）？**
> 裸签会抹掉官方 Team ID，把 macOS TCC /「完全磁盘访问权限」绑定到每次重打补丁都会变的 `cdhash`。之后系统设置界面里开关**看似还亮着**，但底层 `tccd` 校验持续失配，会暗中拦截文件访问并卡死 Electron 的 4 个 `libuv-worker` 线程，造成 T3 后端假死！

如果本机钥匙串还没有 `Apple Development` 证书，30 秒创建一个永久本地自签名代码签名证书即可：

1. 打开 macOS **钥匙串访问（Keychain Access）**；
2. 顶部菜单：**钥匙串访问 → 证书助理 → 创建证书...**；
3. 填写：
   - **名称**：例如 `T3 Local Codesign`
   - **身份类型**：`自签名根证书`（Self Signed Root）
   - **证书类型**：`代码签名`（Code Signing）
4. 点「创建」，用以下命令确认证书就绪：
   ```bash
   security find-identity -v -p codesigning
   ```

### 步骤 3：退出 T3 Code 并打上 V3 补丁

1. **完全退出 T3 Code**（`Cmd + Q`）。
2. 运行 macOS 补丁器（也可通过环境变量 `T3_CODESIGN_IDENTITY="T3 Local Codesign"` 指定）：
   ```bash
   node ./antigravity-patch/patch-t3-antigravity-mac.mjs apply \
     --sign-identity "T3 Local Codesign"
   ```
   *（脚本自动探测 `/Applications/T3 Code (Nightly).app` 与 `/Applications/T3 Code.app`，自定义路径可用 `--app` 指定；若坚持使用无证书裸签，需显式传入 `--allow-adhoc`。）*
3. 核验状态：
   ```bash
   node ./antigravity-patch/patch-t3-antigravity-mac.mjs status
   ```
   确认 `patched: true`、`patchVersion: "V3"`、`signature.valid: true`、`signature.stableIdentity: true`。
4. **首次切换证书后的一次性权限刷新**（仅首次需要）：
   - 打开 **系统设置 → 隐私与安全性 → 完全磁盘访问权限**；
   - 选中旧的 `T3 Code` 条目，点击左下角 **减号 `-` 彻底删除**（不要只开关拨动按钮）；
   - 点击 **`+`** 重新添加 `T3 Code (Nightly).app` / `T3 Code.app`，然后启动 T3 Code。
   - 后续重打补丁只要复用同一证书，Designated Requirement 永久不变，无需再次重新授权。

### macOS 遇到 T3 官方自动更新时的标准流程

更新前需先还原原厂签名让 Squirrel 正常升级：

```bash
# 1. 退出 T3 Code，还原原厂 4 件套备份
node ./antigravity-patch/patch-t3-antigravity-mac.mjs restore

# 2. 启动 T3 Code 完成官方更新，更新完毕后再次退出 T3 Code

# 3. 1 秒重打 V3 补丁（自动为新版本生成独立 SHA-256 备份）
node ./antigravity-patch/patch-t3-antigravity-mac.mjs apply --sign-identity "T3 Local Codesign"
```

---

## Windows 安装与使用指南

Windows 无需处理 `codesign`、`xattr` 或 `Info.plist`，只需注意：**执行 `apply` / `restore` 前必须完全退出 T3 Code**（包括系统托盘），释放 `resources\app.asar` 的文件锁。

### 步骤 1：创建 `agy-proxy.cmd` 包装脚本

在 PowerShell 查出真实 `agy.exe` 路径（`where.exe agy`），然后在 `acp-fork-proxy.mjs` 同级目录保存 `agy-proxy.cmd`（例如 `C:\tools\t3-shadow-mcp\antigravity-patch\agy-proxy.cmd`）：

```bat
@echo off
setlocal EnableExtensions

rem === 将 REAL_AGY 改为你本机真实的 agy.exe 路径 ===
if not defined REAL_AGY set "REAL_AGY=%USERPROFILE%\.local\bin\agy.exe"
if not defined NODE_BIN set "NODE_BIN=node"
set "PROXY_SCRIPT=%~dp0acp-fork-proxy.mjs"

if /I not "%~1"=="acp" goto :direct
if "%AGY_DISABLE_FORK_PROXY%"=="1" goto :direct
if not exist "%PROXY_SCRIPT%" goto :direct

for %%A in (%*) do (
  if /I "%%~A"=="--login" goto :direct
  if /I "%%~A"=="-h" goto :direct
  if /I "%%~A"=="--help" goto :direct
)

"%NODE_BIN%" "%PROXY_SCRIPT%" -- "%REAL_AGY%" %*
exit /b %ERRORLEVEL%

:direct
"%REAL_AGY%" %*
exit /b %ERRORLEVEL%
```

在 PowerShell 验证透传：

```powershell
C:\tools\t3-shadow-mcp\antigravity-patch\agy-proxy.cmd acp --help
```

在 T3 Code 设置中（**Settings → Providers → Antigravity → Binary Path** 或 `%USERPROFILE%\.t3\userdata\settings.json`）指向该 `.cmd`：

```json
{
  "providerInstances": {
    "antigravity": {
      "driver": "antigravity",
      "displayName": "Antigravity",
      "enabled": true,
      "config": {
        "binaryPath": "C:\\tools\\t3-shadow-mcp\\antigravity-patch\\agy-proxy.cmd"
      }
    }
  }
}
```

### 步骤 2：完全退出 T3 Code 并应用 V3 补丁

```powershell
# 确认无 T3 Code 残留进程锁住 app.asar
Get-Process "*T3 Code*" -ErrorAction SilentlyContinue

# 应用 V3 补丁（自动探测 %LOCALAPPDATA%\Programs\T3 Code*；自定义路径可传 --app）
node C:\tools\t3-shadow-mcp\antigravity-patch\patch-t3-antigravity-win.mjs apply

# 查看状态确认 patched: true
node C:\tools\t3-shadow-mcp\antigravity-patch\patch-t3-antigravity-win.mjs status
```

完成后正常重开 T3 Code 即可。未来 T3 官方升级后，退出 T3 重新执行一次 `apply` 即可 1 秒完成重打（或执行 `restore` 一键还原原厂 `app.asar`）。

---

## 验收检查清单

1. 新建一个 Antigravity 对话，Turn 1 种下暗号 `ALPHA-7391`，Turn 2 种下暗号 `BETA-4826`。
2. **末尾无损 Fork**：从 Turn 2 分叉（或调 `shadow_fork_batch`）追问两个暗号 → 无工具精准复述两者，且 **`transferMode: "native_fork"`**（0 `Context handoff`）。
3. **历史轮次无损 Fork**：从 Turn 1 分叉 → 准确记住 `ALPHA-7391`、明确不知 `BETA-4826`，0 `Context handoff`。
4. **无损 Rollback**：回撤至 Turn 1（或调 `shadow_rollback({ lastNTurns: 1, restoreFiles: false })`）→ 保留 `ALPHA-7391`、彻底忘掉 `BETA-4826`，0 `Context handoff`。

---

## 紧急旁路与一键还原

- **不改 T3 安装包、临时关闭 ACP 代理**：设置环境变量 `AGY_DISABLE_FORK_PROXY=1`。
- **一键还原原厂 T3**：完全退出 T3 Code 后执行 `patch-t3-antigravity-mac.mjs restore`（macOS）或 `patch-t3-antigravity-win.mjs restore`（Windows）。原厂备份统一存放在 `~/.t3-agy-patch/backups/`（可通过 `T3_AGY_BACKUP_DIR` 覆盖）。
