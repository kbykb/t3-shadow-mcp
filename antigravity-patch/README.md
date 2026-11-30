# Antigravity V3 Lossless Patch Suite (macOS & Windows)

[English](./README.md) | [简体中文](./README.zh-CN.md) | [Back to `t3-shadow-mcp`](../README.md)

**Unlock 100% lossless `native_fork`, lossless `checkpoint.rollback`, and interactive deadlock self-healing for Antigravity inside T3 Code** — bringing Antigravity up to full feature parity with Claude Code and Codex, and making [`t3-shadow-mcp`](../README.md) hit `transferMode: "native_fork"` with **0 `Context handoff`**.

> **Do you need this patch?**
> - **Claude Code / Codex users**: **No.** Stock T3 Code already gives you 100% lossless `native_fork` and `checkpoint.rollback` out of the box.
> - **Antigravity users**: Stock T3 Code downgrades forks to lossy `portable_context` text summaries and replaces sessions on rollback. This V3 suite removes both bottlenecks without modifying the `agy` binary.

---

## What V3 Unlocks

1. **Tail lossless `native_fork`** — Fork from the latest turn with full native SQLite conversation & `brain/` state (0 `Context handoff`).
2. **Historical mid-turn lossless `native_fork`** — Fork from any earlier completed turn with exact step-index truncation (`cutStepIndex`) and cross-session provenance tracing (`expectedSessionId`).
3. **Fork while source is running (`canForkWhileSourceRunning`)** — Branch off an earlier completed turn even while the source thread is busy running a newer turn.
4. **Lossless `checkpoint.rollback`** — Rewind conversation memory to an earlier turn without wiping the session or injecting a `Context handoff` summary; refuses empty/out-of-range rollbacks cleanly (`-32602`) instead of silently deleting 0 rows.
5. **Bounded deadlock self-heal** — Automatically recovers sessions stuck on `waiting for a permission or question answer` when a client missed `session/cancel` (passes the 1st error untouched so real user questions are never cancelled; cancels and retries once on a repeated error).

---

## Files in This Directory

| File | Role |
| :--- | :--- |
| [`acp-fork-proxy.mjs`](./acp-fork-proxy.mjs) | Cross-platform (macOS / Linux / Windows) stdio JSON-RPC proxy placed between T3 Code and `agy`. Zero external npm dependencies. Auto-bypasses if upstream `agy` adds native `session/fork`. |
| [`patch-t3-antigravity-mac.mjs`](./patch-t3-antigravity-mac.mjs) | macOS V3 semantic `app.asar` patcher (`status` / `apply` / `restore`) with 4-item factory backup, sanitized Hardened Runtime entitlements, and stable local certificate signing. |
| [`patch-t3-antigravity-win.mjs`](./patch-t3-antigravity-win.mjs) | Windows V3 semantic `app.asar` patcher (`status` / `apply` / `restore`) with factory backup and file-lock guard. |

### Requirements
- **Node.js >= 22.5.0** (recommended **Node.js >= 22.16 LTS or 24+**, which uses native `node:sqlite` online `backup()`; Node 22.5–22.15 automatically falls back to WAL-safe `VACUUM INTO`).
- Zero external `npm` dependencies.

---

## macOS Setup Guide

### Step 1: Create the `agy` proxy wrapper

Find your real `agy` binary (`which agy`, or inside `~/.t3/userdata/tools/` if managed by T3), then create an executable wrapper script (e.g. `~/.local/bin/agy-proxy.sh`):

```bash
#!/usr/bin/env bash
set -euo pipefail

REAL_AGY="${AGY_REAL_BIN:-/path/to/real/agy}"
NODE_BIN="${NODE_BIN:-/opt/homebrew/bin/node}"
PROXY_SCRIPT="/absolute/path/to/t3-shadow-mcp/antigravity-patch/acp-fork-proxy.mjs"

# Bypass proxy for non-acp subcommands, --login, --help, or emergency disable flag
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

Make it executable and test passthrough:

```bash
chmod +x ~/.local/bin/agy-proxy.sh
~/.local/bin/agy-proxy.sh acp --help
```

Point T3 Code's Antigravity provider to this wrapper (**Settings → Providers → Antigravity → Binary Path**, or `providerInstances.antigravity.config.binaryPath` in `~/.t3/userdata/settings.json`).

### Step 2: Create a Permanent Local Code Signing Certificate (CRITICAL on macOS!)

> **Why NOT ad-hoc signing (`codesign --sign -`)?**
> Re-signing `T3 Code.app` ad-hoc strips its stable identity and binds macOS TCC / Full Disk Access (FDA) permissions to a volatile `cdhash` that changes on every patch. macOS *Privacy & Security* may still visually show T3 Code enabled while `tccd` silently mismatches the old identity, blocking file operations and stalling Electron's 4 `libuv` worker threads.

If you don't already have an `Apple Development` certificate in your Keychain, create a free permanent local self-signed Code Signing certificate once (~30 seconds):

1. Open **Keychain Access** (`Keychain Access.app`).
2. Menu bar: **Keychain Access → Certificate Assistant → Create a Certificate...**
3. Set:
   - **Name**: `T3 Local Codesign`
   - **Identity Type**: `Self Signed Root`
   - **Certificate Type**: `Code Signing`
4. Click **Create** and confirm it appears in:
   ```bash
   security find-identity -v -p codesigning
   ```

### Step 3: Quit T3 Code & Apply the V3 Patch

1. **Quit T3 Code completely** (`Cmd + Q`).
2. Run the macOS patcher with your certificate (or export `T3_CODESIGN_IDENTITY="T3 Local Codesign"`):
   ```bash
   node ./antigravity-patch/patch-t3-antigravity-mac.mjs apply \
     --sign-identity "T3 Local Codesign"
   ```
   *(Auto-detects `/Applications/T3 Code (Nightly).app` and `/Applications/T3 Code.app`; pass `--app "/path/to/T3 Code.app"` to override. To explicitly opt into ad-hoc signing despite the TCC caveat, pass `--allow-adhoc`.)*
3. Check status:
   ```bash
   node ./antigravity-patch/patch-t3-antigravity-mac.mjs status
   ```
   Verify `patched: true`, `patchVersion: "V3"`, `signature.valid: true`, and `signature.stableIdentity: true`.
4. **One-time Full Disk Access refresh** (only needed the first time you switch from Apple's factory Team ID to your local certificate):
   - Open **System Settings → Privacy & Security → Full Disk Access**.
   - Select the old `T3 Code` entry and click the **`-` (minus)** button to delete it (do not just toggle the switch off/on).
   - Click **`+`**, re-add `T3 Code (Nightly).app` / `T3 Code.app`, and launch T3 Code.
   - Because your local certificate's Designated Requirement stays identical across future re-patches, you will never need to redo this step after updates.

### macOS T3 Update Workflow

Before accepting an official T3 Code auto-update (Squirrel verifies Apple's original signature):

```bash
# 1. Quit T3 Code, then restore the pristine 4-item factory bundle
node ./antigravity-patch/patch-t3-antigravity-mac.mjs restore

# 2. Launch T3 Code and let it install the official update, then quit T3 Code

# 3. Re-apply V3 patch (~1 second; automatically creates a fresh SHA-256 backup)
node ./antigravity-patch/patch-t3-antigravity-mac.mjs apply --sign-identity "T3 Local Codesign"
```

---

## Windows Setup Guide

Windows does not require `codesign`, `xattr`, or `Info.plist` updates. The only requirement is **fully quitting T3 Code** (including the system tray) before running `apply` or `restore` so Windows releases its lock on `resources\app.asar`.

### Step 1: Create `agy-proxy.cmd`

Find your real `agy.exe` (`where.exe agy`), then save `agy-proxy.cmd` next to `acp-fork-proxy.mjs` (for example in `C:\tools\t3-shadow-mcp\antigravity-patch\agy-proxy.cmd`):

```bat
@echo off
setlocal EnableExtensions

rem === Set REAL_AGY to your real agy.exe path ===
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

Test passthrough in PowerShell:

```powershell
C:\tools\t3-shadow-mcp\antigravity-patch\agy-proxy.cmd acp --help
```

Set T3 Code's Antigravity binary path (**Settings → Providers → Antigravity → Binary Path**, or `%USERPROFILE%\.t3\userdata\settings.json`):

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

### Step 2: Quit T3 Code & Apply the V3 Patch

```powershell
# Confirm no T3 Code process holds app.asar open
Get-Process "*T3 Code*" -ErrorAction SilentlyContinue

# Apply V3 patch (auto-detects %LOCALAPPDATA%\Programs\T3 Code*; pass --app to override)
node C:\tools\t3-shadow-mcp\antigravity-patch\patch-t3-antigravity-win.mjs apply

# Verify status
node C:\tools\t3-shadow-mcp\antigravity-patch\patch-t3-antigravity-win.mjs status
```

Relaunch T3 Code. After any future T3 Code update, quit T3 Code and re-run `apply` (or `restore` to revert to the backed-up factory `app.asar`).

---

## Verification Checklist

1. Start an Antigravity thread and plant two distinct secrets across Turn 1 (`ALPHA-7391`) and Turn 2 (`BETA-4826`).
2. **Tail fork**: Fork from Turn 2 (or call `shadow_fork_batch`) and ask for both secrets without tools → recalls both `ALPHA-7391` and `BETA-4826`, with **`transferMode: "native_fork"`** (0 `Context handoff`).
3. **Historical turn fork**: Fork from Turn 1 → recalls `ALPHA-7391`, confirms it does **not** know `BETA-4826`, 0 `Context handoff`.
4. **Lossless rollback**: Roll back the thread to Turn 1 (or call `shadow_rollback({ lastNTurns: 1, restoreFiles: false })`) → retains `ALPHA-7391`, forgets `BETA-4826`, 0 `Context handoff`.

---

## Emergency Bypass & Rollback

- **Disable ACP proxy immediately without touching T3**: set `AGY_DISABLE_FORK_PROXY=1` in your environment.
- **Restore factory T3 Code bundle**: quit T3 Code and run `patch-t3-antigravity-mac.mjs restore` (macOS) or `patch-t3-antigravity-win.mjs restore` (Windows). Factory backups are stored under `~/.t3-agy-patch/backups/` (override via `T3_AGY_BACKUP_DIR`).
