#!/usr/bin/env node
/**
 * Antigravity ACP Stdio Lossless Fork, Rollback & Deadlock Self-Heal Proxy (V3, Cross-Platform)
 *
 * Zero external npm dependencies. Requires Node.js >= 22.5.0 (built-in `node:sqlite`).
 *
 * Usage:
 *   node acp-fork-proxy.mjs -- <path-to-real-agy> acp [agy-args...]
 *   AGY_REAL_BIN=/path/to/agy node acp-fork-proxy.mjs acp [agy-args...]
 *
 * Capabilities:
 * 1. Auto-bypassing `initialize` capability injection: injects
 *    `sessionCapabilities.fork` unless upstream `agy` natively advertises it.
 * 2. Step-boundary tracking: before forwarding each successful `session/prompt`
 *    response, reads `MAX(idx) + 1` from `conversations/<sessionId>.db` and emits
 *    a `session_info_update` carrying `_meta.antigravityProxy.{sessionId,endStepIndex}`
 *    so T3 Code records strong `nativeTurnRef` anchors.
 * 3. WAL-safe lossless `session/fork` (`backup()` on Node >= 22.16/24+, automatic
 *    `VACUUM INTO` fallback on Node 22.5–22.15):
 *    - Full lossless clone (no truncation meta)
 *    - Exact step truncation (`_meta.antigravityProxy.cutStepIndex`)
 *    - Cross-session provenance tracing (`_meta.antigravityProxy.expectedSessionId`)
 *    - Legacy trailing/keep turn truncation (`dropTrailingUserTurns` / `keepUserTurns`)
 *    - Strict validation: refuses empty-session or out-of-range rollback with `-32602`
 *      instead of silently deleting 0 rows.
 *    Rewrites `trajectory_meta` (`trajectory_id`, `cascade_id`), clones
 *    `brain/<old_id>` -> `brain/<new_id>`, and activates via native `session/resume`.
 *    Source `.db` stays untouched.
 * 4. Bounded deadlock self-heal for stuck `waiting for a permission or question answer`
 *    sessions: passes the 1st error through untouched so legitimate pending questions
 *    are never cancelled; on a repeated error for the same session sends
 *    `session/cancel`, absorbs the stale prompt response (bounded timeout), and
 *    retries the new `session/prompt` at most once.
 *
 * Non-target frames (including large base64 attachments) pass through as raw Buffers
 * with zero JSON parsing overhead.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as sqlite from "node:sqlite";

const { DatabaseSync } = sqlite;
const sqliteBackup = typeof sqlite.backup === "function" ? sqlite.backup : null;

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const INIT_NEEDLE = Buffer.from('"initialize"');
const FORK_NEEDLE = Buffer.from('"session/fork"');
const PROMPT_NEEDLE = Buffer.from('"session/prompt"');
const CANCEL_NEEDLE = Buffer.from('"session/cancel"');
const CLOSE_NEEDLE = Buffer.from('"session/close"');
const RESUME_NEEDLE = Buffer.from('"session/resume"');
const REQ_PERM_NEEDLE = Buffer.from('"session/request_permission"');
const ELICIT_NEEDLE = Buffer.from('"elicitation/');
const RESULT_NEEDLE = Buffer.from('"result"');
const ERROR_NEEDLE = Buffer.from('"error"');
const WAITING_ANSWER_ERROR_RE = /waiting for a permission or question answer/i;
const USER_INPUT_STEP_TYPE = 14;
const IS_WIN = process.platform === "win32";
const MAX_STUCK_SESSIONS = 256;
const MAX_PENDING_SERVER_REQUESTS = 512;
const MAX_ABSORBED_PROMPT_IDS = 256;
const MAX_PENDING_PROMPTS = 1024;
const SELF_HEAL_NO_OLD_PROMPT_SETTLE_MS = 150;

function parsePositiveIntEnv(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

const SELF_HEAL_CANCEL_TIMEOUT_MS = parsePositiveIntEnv("ACP_PROXY_SELF_HEAL_TIMEOUT_MS", 2000);

function boundedSetAdd(set, value, maxSize) {
  set.delete(value);
  set.add(value);
  while (set.size > maxSize) {
    const oldest = set.values().next().value;
    set.delete(oldest);
  }
}

function boundedMapSet(map, key, value, maxSize) {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

function isWaitingAnswerPromptError(errorObj) {
  if (!errorObj || typeof errorObj !== "object") return false;
  if (typeof errorObj.message === "string" && WAITING_ANSWER_ERROR_RE.test(errorObj.message)) {
    return true;
  }
  if (typeof errorObj.data === "string" && WAITING_ANSWER_ERROR_RE.test(errorObj.data)) {
    return true;
  }
  if (
    errorObj.data &&
    typeof errorObj.data === "object" &&
    typeof errorObj.data.message === "string" &&
    WAITING_ANSWER_ERROR_RE.test(errorObj.data.message)
  ) {
    return true;
  }
  return false;
}

function isExecutableFile(candidate) {
  try {
    fs.accessSync(candidate, IS_WIN ? fs.constants.F_OK : fs.constants.X_OK);
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function detectDefaultRealAgy() {
  const home = os.homedir();
  const candidates = IS_WIN
    ? [
        path.join(home, ".local", "bin", "agy.exe"),
        path.join(home, ".antigravity", "bin", "agy.exe"),
        process.env.LOCALAPPDATA
          ? path.join(process.env.LOCALAPPDATA, "Programs", "Antigravity", "bin", "agy.exe")
          : null,
      ]
    : [
        path.join(home, ".local", "bin", "agy"),
        "/opt/homebrew/bin/agy",
        "/usr/local/bin/agy",
      ];
  for (const c of candidates.filter(Boolean)) {
    if (isExecutableFile(c)) return c;
  }
  return null;
}

function parseProxyArgv(argv) {
  if (argv[0] === "-h" || argv[0] === "--help") {
    process.stdout.write(
      "Usage:\n" +
        "  node acp-fork-proxy.mjs -- <path-to-real-agy> acp [agy-args...]\n" +
        "  AGY_REAL_BIN=<path-to-real-agy> node acp-fork-proxy.mjs acp [agy-args...]\n"
    );
    process.exit(0);
  }

  let idx = 0;
  if (argv[0] === "--") {
    idx = 1;
    const realBin = argv[idx];
    const realArgs = argv.slice(idx + 1);
    if (!realBin) {
      process.stderr.write("[acp-fork-proxy] missing real agy executable path after --\n");
      process.exit(2);
    }
    return { realBin, realArgs };
  }

  // If invoked directly with subcommand args (e.g. `acp ...`), resolve binary from AGY_REAL_BIN or defaults
  const first = argv[0] || "";
  const looksLikeSubcommand = first === "acp" || first.startsWith("-");
  if (looksLikeSubcommand || argv.length === 0) {
    const envBin = (process.env.AGY_REAL_BIN || process.env.REAL_AGY || "").trim();
    const realBin = envBin || detectDefaultRealAgy();
    if (!realBin) {
      process.stderr.write(
        "[acp-fork-proxy] missing real agy executable path. Pass `-- <path-to-agy> acp ...` or set AGY_REAL_BIN.\n"
      );
      process.exit(2);
    }
    return { realBin, realArgs: argv };
  }

  return { realBin: first, realArgs: argv.slice(1) };
}

function resolveAgyDirs(realArgs) {
  let geminiDir = (process.env.GEMINI_HOME || "").trim() || ".gemini";
  let appDataDir = "antigravity-cli";

  for (let i = 0; i < realArgs.length; i++) {
    const arg = realArgs[i];
    if (arg === "--gemini-dir" || arg === "--gemini_dir") {
      if (i + 1 < realArgs.length) geminiDir = realArgs[++i];
    } else if (arg.startsWith("--gemini-dir=")) {
      geminiDir = arg.slice("--gemini-dir=".length);
    } else if (arg.startsWith("--gemini_dir=")) {
      geminiDir = arg.slice("--gemini_dir=".length);
    } else if (arg === "--app-data-dir" || arg === "--app_data_dir") {
      if (i + 1 < realArgs.length) appDataDir = realArgs[++i];
    } else if (arg.startsWith("--app-data-dir=")) {
      appDataDir = arg.slice("--app-data-dir=".length);
    } else if (arg.startsWith("--app_data_dir=")) {
      appDataDir = arg.slice("--app_data_dir=".length);
    }
  }

  const resolvedGeminiDir = path.isAbsolute(geminiDir)
    ? geminiDir
    : path.join(os.homedir(), geminiDir);
  const resolvedAppDataDir = path.isAbsolute(appDataDir)
    ? appDataDir
    : path.join(resolvedGeminiDir, appDataDir);

  return {
    conversationsDir: path.join(resolvedAppDataDir, "conversations"),
    brainDir: path.join(resolvedAppDataDir, "brain"),
  };
}

function idKey(id) {
  return `${typeof id}:${String(id)}`;
}

function isValidSessionId(sessionId) {
  return (
    typeof sessionId === "string" &&
    SAFE_SESSION_ID_RE.test(sessionId) &&
    !sessionId.includes("..") &&
    !sessionId.includes("/") &&
    !sessionId.includes("\\")
  );
}

// --- Minimal zero-dependency protobuf wire readers for gen_metadata / executor_metadata ---

function readVarint(buf, pos) {
  let value = 0;
  let shift = 0;
  while (pos < buf.length) {
    const b = buf[pos++];
    if (shift < 28) {
      value |= (b & 0x7f) << shift;
    } else {
      value += (b & 0x7f) * 2 ** shift;
    }
    if ((b & 0x80) === 0) return [value, pos];
    shift += 7;
    if (shift > 63) break;
  }
  return [value, pos];
}

function parseGenStepIndices(data) {
  if (!data || data.length === 0) return [];
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const out = [];
  let pos = 0;
  while (pos < buf.length) {
    let tag;
    [tag, pos] = readVarint(buf, pos);
    const fn = Math.floor(tag / 8);
    const wt = tag & 7;
    if (wt === 0) {
      let val;
      [val, pos] = readVarint(buf, pos);
      if (fn === 2) out.push(val);
    } else if (wt === 2) {
      let len;
      [len, pos] = readVarint(buf, pos);
      const end = Math.min(buf.length, pos + len);
      if (fn === 2) {
        let sp = pos;
        while (sp < end) {
          let val;
          [val, sp] = readVarint(buf, sp);
          out.push(val);
        }
      }
      pos = end;
    } else if (wt === 1) {
      pos += 8;
    } else if (wt === 5) {
      pos += 4;
    } else {
      break;
    }
  }
  return out;
}

function parseExecLastStepIndex(data) {
  if (!data || data.length === 0) return null;
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  let pos = 0;
  let field3 = null;
  while (pos < buf.length) {
    let tag;
    [tag, pos] = readVarint(buf, pos);
    const fn = Math.floor(tag / 8);
    const wt = tag & 7;
    if (wt === 0) {
      let val;
      [val, pos] = readVarint(buf, pos);
      if (fn === 3) field3 = val;
    } else if (wt === 2) {
      let len;
      [len, pos] = readVarint(buf, pos);
      pos = Math.min(buf.length, pos + len);
    } else if (wt === 1) {
      pos += 8;
    } else if (wt === 5) {
      pos += 4;
    } else {
      break;
    }
  }
  return field3;
}

function readEndStepIndex(dirs, sessionId) {
  if (!isValidSessionId(sessionId)) return null;
  const dbPath = path.join(dirs.conversationsDir, `${sessionId}.db`);
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
    const row = db.prepare("SELECT COALESCE(MAX(idx), -1) + 1 AS endStepIndex FROM steps").get();
    db.close();
    db = null;
    const val = row?.endStepIndex;
    return typeof val === "number" && Number.isInteger(val) && val > 0 ? val : null;
  } catch {
    if (db) {
      try {
        db.close();
      } catch {}
    }
    return null;
  }
}

function truncateClonedDb(dstDb, cutStepIndex) {
  // 1. Truncate steps >= cutStepIndex
  dstDb.prepare("DELETE FROM steps WHERE idx >= ?").run(cutStepIndex);

  // 2. Truncate gen_metadata rows referencing any step >= cutStepIndex
  const genRows = dstDb.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx").all();
  let keepGenPrefix = 0;
  for (const row of genRows) {
    const stepIdxs = parseGenStepIndices(row.data);
    if (stepIdxs.length > 0 && stepIdxs.every((s) => s < cutStepIndex)) {
      keepGenPrefix = row.idx + 1;
    } else {
      break;
    }
  }
  dstDb.prepare("DELETE FROM gen_metadata WHERE idx >= ?").run(keepGenPrefix);

  // 3. Truncate executor_metadata rows whose last_step_index (field 3) >= cutStepIndex
  const execRows = dstDb.prepare("SELECT idx, data FROM executor_metadata ORDER BY idx").all();
  let keepExecPrefix = 0;
  for (const row of execRows) {
    const lastStep = parseExecLastStepIndex(row.data);
    if (lastStep !== null && lastStep < cutStepIndex) {
      keepExecPrefix = row.idx + 1;
    } else {
      break;
    }
  }
  dstDb.prepare("DELETE FROM executor_metadata WHERE idx >= ?").run(keepExecPrefix);
}

function resolveCutStepIndex(dstDb, proxyMeta, effectiveOldId) {
  const isRollback = proxyMeta?.isRollback === true;
  const totalRow = dstDb
    .prepare("SELECT COALESCE(MAX(idx), -1) + 1 AS totalSteps FROM steps")
    .get();
  const totalSteps =
    typeof totalRow?.totalSteps === "number" &&
    Number.isInteger(totalRow.totalSteps) &&
    totalRow.totalSteps >= 0
      ? totalRow.totalSteps
      : 0;

  if (isRollback && totalSteps === 0) {
    throw Object.assign(
      new Error(`Cannot roll back from empty session ${effectiveOldId} (0 steps)`),
      { rpcCode: -32602 }
    );
  }

  if (!proxyMeta || typeof proxyMeta !== "object") {
    return null;
  }

  const explicitCut = proxyMeta.cutStepIndex;
  if (typeof explicitCut === "number" && Number.isInteger(explicitCut) && explicitCut > 0) {
    if (explicitCut > totalSteps) {
      throw Object.assign(
        new Error(
          `cutStepIndex (${explicitCut}) exceeds source session ${effectiveOldId} step count (${totalSteps})`
        ),
        { rpcCode: -32602 }
      );
    }
    return explicitCut;
  }

  const dropTrailing = proxyMeta.dropTrailingUserTurns;
  if (typeof dropTrailing === "number" && Number.isInteger(dropTrailing) && dropTrailing > 0) {
    const userSteps = dstDb
      .prepare("SELECT idx FROM steps WHERE step_type = ? ORDER BY idx")
      .all(USER_INPUT_STEP_TYPE);
    if (userSteps.length <= dropTrailing) {
      throw Object.assign(
        new Error(
          `dropTrailingUserTurns (${dropTrailing}) exceeds available user turns (${userSteps.length}) in session ${effectiveOldId}`
        ),
        { rpcCode: -32602 }
      );
    }
    return userSteps[userSteps.length - dropTrailing].idx;
  }

  const keepUserTurns = proxyMeta.keepUserTurns;
  if (typeof keepUserTurns === "number" && Number.isInteger(keepUserTurns) && keepUserTurns > 0) {
    const userSteps = dstDb
      .prepare("SELECT idx FROM steps WHERE step_type = ? ORDER BY idx")
      .all(USER_INPUT_STEP_TYPE);
    if (userSteps.length > keepUserTurns) {
      return userSteps[keepUserTurns].idx;
    }
    if (isRollback && userSteps.length < keepUserTurns) {
      throw Object.assign(
        new Error(
          `keepUserTurns (${keepUserTurns}) exceeds source session ${effectiveOldId} user turns (${userSteps.length})`
        ),
        { rpcCode: -32602 }
      );
    }
    return null;
  }

  if (isRollback) {
    throw Object.assign(
      new Error(
        `Rollback requested for session ${effectiveOldId} without valid cutStepIndex or dropTrailingUserTurns`
      ),
      { rpcCode: -32602 }
    );
  }

  return null;
}

async function cleanupArtifacts(pathsToRemove) {
  for (const target of pathsToRemove) {
    if (!target) continue;
    try {
      await fsp.rm(target, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
}

async function copyDirBestEffort(srcDir, dstDir) {
  let entries;
  try {
    entries = await fsp.readdir(srcDir, { withFileTypes: true });
  } catch {
    return;
  }
  await fsp.mkdir(dstDir, { recursive: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    try {
      if (entry.isDirectory()) {
        await copyDirBestEffort(srcPath, dstPath);
      } else if (entry.isFile()) {
        await fsp.copyFile(srcPath, dstPath);
      } else if (entry.isSymbolicLink()) {
        const linkTarget = await fsp.readlink(srcPath);
        await fsp.symlink(linkTarget, dstPath);
      }
    } catch {
      // Ignore transient/locked entries
    }
  }
}

async function snapshotSqliteDb(srcDb, tmpDbPath) {
  if (sqliteBackup) {
    await sqliteBackup(srcDb, tmpDbPath);
  } else {
    // Fallback for Node 22.5 – 22.15: SQLite native WAL-safe online snapshot
    srcDb.prepare("VACUUM INTO ?").run(tmpDbPath);
  }
}

async function cloneConversation(dirs, oldId, newId, proxyMeta) {
  let effectiveOldId = oldId;
  const expectedSessionId =
    proxyMeta &&
    typeof proxyMeta === "object" &&
    typeof proxyMeta.expectedSessionId === "string" &&
    proxyMeta.expectedSessionId.length > 0
      ? proxyMeta.expectedSessionId
      : null;

  if (expectedSessionId !== null && expectedSessionId !== oldId) {
    if (!isValidSessionId(expectedSessionId)) {
      throw Object.assign(
        new Error(`Invalid expectedSessionId for session/fork: ${expectedSessionId}`),
        { rpcCode: -32602 }
      );
    }
    const expectedDbPath = path.join(dirs.conversationsDir, `${expectedSessionId}.db`);
    let expectedStat;
    try {
      expectedStat = await fsp.stat(expectedDbPath);
    } catch {
      throw Object.assign(
        new Error(
          `Expected source session database not found: ${expectedSessionId} (active session was ${oldId})`
        ),
        { rpcCode: -32602 }
      );
    }
    if (!expectedStat.isFile()) {
      throw Object.assign(
        new Error(`Expected source session database is not a file: ${expectedSessionId}`),
        { rpcCode: -32602 }
      );
    }
    effectiveOldId = expectedSessionId;
  }

  const srcDbPath = path.join(dirs.conversationsDir, `${effectiveOldId}.db`);
  const dstDbPath = path.join(dirs.conversationsDir, `${newId}.db`);
  const tmpDbPath = path.join(
    dirs.conversationsDir,
    `${newId}.db.tmp.${process.pid}.${Date.now()}`
  );
  const srcBrainDir = path.join(dirs.brainDir, effectiveOldId);
  const dstBrainDir = path.join(dirs.brainDir, newId);

  let srcStat;
  try {
    srcStat = await fsp.stat(srcDbPath);
  } catch {
    throw Object.assign(new Error(`Source session database not found: ${effectiveOldId}`), {
      rpcCode: -32602,
    });
  }
  if (!srcStat.isFile()) {
    throw Object.assign(new Error(`Source session database is not a file: ${effectiveOldId}`), {
      rpcCode: -32602,
    });
  }

  await fsp.mkdir(dirs.conversationsDir, { recursive: true });

  const newTrajId = randomUUID();
  let srcDb = null;
  let dstDb = null;

  try {
    srcDb = new DatabaseSync(srcDbPath, { readOnly: true, timeout: 5000 });
    await snapshotSqliteDb(srcDb, tmpDbPath);
    srcDb.close();
    srcDb = null;

    dstDb = new DatabaseSync(tmpDbPath, { timeout: 5000 });
    dstDb.exec("BEGIN IMMEDIATE");
    try {
      const info = dstDb
        .prepare("UPDATE trajectory_meta SET trajectory_id = ?, cascade_id = ?")
        .run(newTrajId, newId);
      if (!info || info.changes === 0) {
        throw new Error(`trajectory_meta row missing in cloned database for ${effectiveOldId}`);
      }

      const cutStepIndex = resolveCutStepIndex(dstDb, proxyMeta, effectiveOldId);
      if (cutStepIndex !== null) {
        truncateClonedDb(dstDb, cutStepIndex);
      }

      dstDb.exec("COMMIT");
    } catch (txErr) {
      try {
        dstDb.exec("ROLLBACK");
      } catch {}
      throw txErr;
    } finally {
      dstDb.close();
      dstDb = null;
    }

    if (!IS_WIN) {
      try {
        await fsp.chmod(tmpDbPath, 0o600);
      } catch {}
    }

    await fsp.rename(tmpDbPath, dstDbPath);

    try {
      const brainStat = await fsp.stat(srcBrainDir);
      if (brainStat.isDirectory()) {
        await copyDirBestEffort(srcBrainDir, dstBrainDir);
      }
    } catch {
      // brain dir may not exist for text-only conversations
    }

    return { dstDbPath, dstBrainDir };
  } catch (err) {
    if (srcDb) {
      try {
        srcDb.close();
      } catch {}
    }
    if (dstDb) {
      try {
        dstDb.close();
      } catch {}
    }
    await cleanupArtifacts([
      tmpDbPath,
      `${tmpDbPath}-wal`,
      `${tmpDbPath}-shm`,
      dstDbPath,
      `${dstDbPath}-wal`,
      `${dstDbPath}-shm`,
      dstBrainDir,
    ]);
    throw err;
  }
}

function createLineFraming(onLine) {
  let remainder = Buffer.alloc(0);
  return {
    push(chunk) {
      let buf = remainder.length > 0 ? Buffer.concat([remainder, chunk]) : chunk;
      let start = 0;
      let nlIdx;
      while ((nlIdx = buf.indexOf(0x0a, start)) !== -1) {
        let end = nlIdx;
        if (end > start && buf[end - 1] === 0x0d) end--;
        const line = buf.subarray(start, end);
        start = nlIdx + 1;
        onLine(line);
      }
      remainder = start < buf.length ? Buffer.from(buf.subarray(start)) : Buffer.alloc(0);
    },
    flush() {
      if (remainder.length > 0) {
        let line = remainder;
        if (line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
        remainder = Buffer.alloc(0);
        onLine(line);
      }
    },
  };
}

function safeWrite(stream, data) {
  if (!stream || stream.destroyed || stream.writableEnded) return;
  try {
    stream.write(data);
  } catch {
    // Ignore EPIPE on shutdown
  }
}

function safeWriteLine(stream, lineBuf) {
  if (!stream || stream.destroyed || stream.writableEnded) return;
  try {
    stream.write(lineBuf);
    stream.write("\n");
  } catch {
    // Ignore EPIPE on shutdown
  }
}

function stripProxyMeta(meta) {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return meta;
  if (!Object.prototype.hasOwnProperty.call(meta, "antigravityProxy")) return meta;
  const { antigravityProxy: _removed, ...rest } = meta;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

function main() {
  const { realBin, realArgs } = parseProxyArgv(process.argv.slice(2));
  const dirs = resolveAgyDirs(realArgs);

  const useShell = IS_WIN && /\.(cmd|bat)$/i.test(realBin);
  const child = spawn(realBin, realArgs, {
    stdio: ["pipe", "pipe", "inherit"],
    env: process.env,
    windowsHide: true,
    shell: useShell,
  });

  process.stdout.on("error", () => {});
  child.stdin.on("error", () => {});

  let upstreamNativeFork = false;
  const pendingInitIds = new Set();
  const pendingForkResumes = new Map();
  const pendingPrompts = new Map();
  const stuckWaitingSessions = new Set();
  const pendingServerRequests = new Map();
  const absorbedPromptIds = new Map();
  const activeSelfHeals = new Map();

  function sendJsonToClient(obj) {
    safeWrite(process.stdout, `${JSON.stringify(obj)}\n`);
  }

  function sendJsonToChild(obj) {
    safeWrite(child.stdin, `${JSON.stringify(obj)}\n`);
  }

  function getSingleActivePromptSessionId() {
    let found = null;
    for (const entry of pendingPrompts.values()) {
      if (found === null) {
        found = entry.sessionId;
      } else if (found !== entry.sessionId) {
        return null;
      }
    }
    return found;
  }

  function clearPendingServerRequestsForSession(sessionId) {
    for (const [reqKey, sid] of pendingServerRequests.entries()) {
      if (sid === sessionId) {
        pendingServerRequests.delete(reqKey);
      }
    }
  }

  function clearStuckSession(sessionId, { clearServerReqs = false } = {}) {
    if (typeof sessionId !== "string" || !sessionId) return;
    stuckWaitingSessions.delete(sessionId);
    if (clearServerReqs) {
      clearPendingServerRequestsForSession(sessionId);
    }
  }

  function abortActiveSelfHeal(sessionId, { flushOriginalError = true } = {}) {
    const heal = activeSelfHeals.get(sessionId);
    if (!heal) return;
    activeSelfHeals.delete(sessionId);
    clearTimeout(heal.timer);
    if (flushOriginalError) {
      const entry = pendingPrompts.get(heal.reqKey);
      if (entry) {
        pendingPrompts.delete(heal.reqKey);
        entry.rawLine = null;
        safeWriteLine(process.stdout, heal.origErrorLine);
      }
    }
  }

  function cleanupClosedSession(sessionId) {
    if (typeof sessionId !== "string" || !sessionId) return;
    abortActiveSelfHeal(sessionId, { flushOriginalError: true });
    stuckWaitingSessions.delete(sessionId);
    clearPendingServerRequestsForSession(sessionId);
    for (const [k, entry] of pendingPrompts.entries()) {
      if (entry.sessionId === sessionId) {
        entry.rawLine = null;
        pendingPrompts.delete(k);
      }
    }
    for (const [k, sid] of absorbedPromptIds.entries()) {
      if (sid === sessionId) {
        absorbedPromptIds.delete(k);
      }
    }
  }

  function finishSelfHealAndResend(sessionId) {
    const heal = activeSelfHeals.get(sessionId);
    if (!heal) return;
    activeSelfHeals.delete(sessionId);
    clearTimeout(heal.timer);

    const entry = pendingPrompts.get(heal.reqKey);
    if (!entry) return;
    const rawToResend = entry.rawLine;
    entry.rawLine = null;

    if (
      !rawToResend ||
      child.exitCode !== null ||
      child.killed ||
      child.stdin.destroyed ||
      child.stdin.writableEnded
    ) {
      pendingPrompts.delete(heal.reqKey);
      stuckWaitingSessions.delete(sessionId);
      safeWriteLine(process.stdout, heal.origErrorLine);
      return;
    }

    safeWriteLine(child.stdin, rawToResend);
  }

  function startSelfHeal(entry, origErrorLineBuf) {
    const { sessionId, key: reqKey } = entry;
    entry.selfHealAttempted = true;
    stuckWaitingSessions.delete(sessionId);
    clearPendingServerRequestsForSession(sessionId);

    const waitingOldKeys = new Set();
    for (const [k, other] of pendingPrompts.entries()) {
      if (k !== reqKey && other.sessionId === sessionId) {
        other.rawLine = null;
        pendingPrompts.delete(k);
        boundedMapSet(absorbedPromptIds, k, sessionId, MAX_ABSORBED_PROMPT_IDS);
        waitingOldKeys.add(k);
      }
    }

    const waitMs =
      waitingOldKeys.size > 0
        ? SELF_HEAL_CANCEL_TIMEOUT_MS
        : SELF_HEAL_NO_OLD_PROMPT_SETTLE_MS;

    const heal = {
      reqKey,
      waitingOldKeys,
      origErrorLine: Buffer.from(origErrorLineBuf),
      timer: null,
    };
    heal.timer = setTimeout(() => {
      finishSelfHealAndResend(sessionId);
    }, waitMs);
    if (typeof heal.timer.unref === "function") heal.timer.unref();
    activeSelfHeals.set(sessionId, heal);

    process.stderr.write(
      `[acp-fork-proxy] self-heal: sending session/cancel for stuck session ${sessionId} (waitingOldPrompts=${waitingOldKeys.size})\n`
    );

    sendJsonToChild({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId },
    });
  }

  async function handleForkRequest(msg) {
    const reqId = msg.id;
    const params = msg.params;

    if (!params || typeof params !== "object" || Array.isArray(params)) {
      if (reqId !== undefined) {
        sendJsonToClient({
          jsonrpc: "2.0",
          id: reqId,
          error: { code: -32602, message: "Invalid params for session/fork" },
        });
      }
      return;
    }

    const oldId = params.sessionId;
    if (!isValidSessionId(oldId)) {
      if (reqId !== undefined) {
        sendJsonToClient({
          jsonrpc: "2.0",
          id: reqId,
          error: { code: -32602, message: "Invalid sessionId for session/fork" },
        });
      }
      return;
    }

    const proxyMeta = params._meta?.antigravityProxy;
    const newId = randomUUID();
    let cloned;
    try {
      cloned = await cloneConversation(dirs, oldId, newId, proxyMeta);
    } catch (err) {
      if (reqId !== undefined) {
        sendJsonToClient({
          jsonrpc: "2.0",
          id: reqId,
          error: {
            code: typeof err?.rpcCode === "number" ? err.rpcCode : -32000,
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
      return;
    }

    if (child.exitCode !== null || child.killed || child.stdin.destroyed) {
      await cleanupArtifacts([
        cloned.dstDbPath,
        `${cloned.dstDbPath}-wal`,
        `${cloned.dstDbPath}-shm`,
        cloned.dstBrainDir,
      ]);
      if (reqId !== undefined) {
        sendJsonToClient({
          jsonrpc: "2.0",
          id: reqId,
          error: { code: -32000, message: "Upstream agy process is not running" },
        });
      }
      return;
    }

    if (reqId !== undefined) {
      pendingForkResumes.set(idKey(reqId), {
        newId,
        dstDbPath: cloned.dstDbPath,
        dstBrainDir: cloned.dstBrainDir,
      });
    }

    const cleanedMeta = stripProxyMeta(params._meta);
    const resumeParams = {
      ...params,
      sessionId: newId,
    };
    if (cleanedMeta === undefined) {
      delete resumeParams._meta;
    } else {
      resumeParams._meta = cleanedMeta;
    }

    sendJsonToChild({
      jsonrpc: "2.0",
      ...(reqId !== undefined ? { id: reqId } : {}),
      method: "session/resume",
      params: resumeParams,
    });
  }

  const clientFramer = createLineFraming((lineBuf) => {
    const maybeInit = lineBuf.includes(INIT_NEEDLE);
    const maybeFork = lineBuf.includes(FORK_NEEDLE);
    const maybePrompt = lineBuf.includes(PROMPT_NEEDLE);
    const maybeCancel = lineBuf.includes(CANCEL_NEEDLE);
    const maybeClose = lineBuf.includes(CLOSE_NEEDLE);
    const maybeResume = lineBuf.includes(RESUME_NEEDLE);
    const maybeServerReply =
      pendingServerRequests.size > 0 &&
      (lineBuf.includes(RESULT_NEEDLE) || lineBuf.includes(ERROR_NEEDLE));

    if (
      !maybeInit &&
      !maybeFork &&
      !maybePrompt &&
      !maybeCancel &&
      !maybeClose &&
      !maybeResume &&
      !maybeServerReply
    ) {
      safeWriteLine(child.stdin, lineBuf);
      return;
    }

    let msg;
    try {
      msg = JSON.parse(lineBuf.toString("utf8"));
    } catch {
      safeWriteLine(child.stdin, lineBuf);
      return;
    }

    if (!msg || typeof msg !== "object") {
      safeWriteLine(child.stdin, lineBuf);
      return;
    }

    if (msg.method === "initialize" && msg.id !== undefined && msg.id !== null) {
      pendingInitIds.add(idKey(msg.id));
      safeWriteLine(child.stdin, lineBuf);
      return;
    }

    if (msg.method === "session/fork") {
      if (typeof msg.params?.sessionId === "string") {
        clearStuckSession(msg.params.sessionId);
      }
      if (!upstreamNativeFork) {
        void handleForkRequest(msg);
        return;
      }
      safeWriteLine(child.stdin, lineBuf);
      return;
    }

    if (msg.method === "session/cancel") {
      if (typeof msg.params?.sessionId === "string") {
        abortActiveSelfHeal(msg.params.sessionId, { flushOriginalError: true });
        clearStuckSession(msg.params.sessionId, { clearServerReqs: true });
      }
      safeWriteLine(child.stdin, lineBuf);
      return;
    }

    if (msg.method === "session/close") {
      if (typeof msg.params?.sessionId === "string") {
        cleanupClosedSession(msg.params.sessionId);
      }
      safeWriteLine(child.stdin, lineBuf);
      return;
    }

    if (msg.method === "session/resume") {
      if (typeof msg.params?.sessionId === "string") {
        clearStuckSession(msg.params.sessionId, { clearServerReqs: true });
      }
      safeWriteLine(child.stdin, lineBuf);
      return;
    }

    if (
      msg.method === "session/prompt" &&
      msg.id !== undefined &&
      msg.id !== null &&
      typeof msg.params?.sessionId === "string"
    ) {
      const key = idKey(msg.id);
      boundedMapSet(
        pendingPrompts,
        key,
        {
          key,
          sessionId: msg.params.sessionId,
          rawLine: Buffer.from(lineBuf),
          selfHealAttempted: false,
        },
        MAX_PENDING_PROMPTS
      );
      safeWriteLine(child.stdin, lineBuf);
      return;
    }

    if (
      msg.method === undefined &&
      msg.id !== undefined &&
      msg.id !== null &&
      pendingServerRequests.size > 0
    ) {
      const key = idKey(msg.id);
      if (pendingServerRequests.has(key)) {
        const sid = pendingServerRequests.get(key);
        pendingServerRequests.delete(key);
        if (sid) clearStuckSession(sid);
      }
      safeWriteLine(child.stdin, lineBuf);
      return;
    }

    safeWriteLine(child.stdin, lineBuf);
  });

  const serverFramer = createLineFraming((lineBuf) => {
    const maybeServerInteractiveReq =
      lineBuf.includes(REQ_PERM_NEEDLE) || lineBuf.includes(ELICIT_NEEDLE);

    if (
      pendingInitIds.size === 0 &&
      pendingForkResumes.size === 0 &&
      pendingPrompts.size === 0 &&
      absorbedPromptIds.size === 0 &&
      !maybeServerInteractiveReq
    ) {
      safeWriteLine(process.stdout, lineBuf);
      return;
    }

    let msg;
    try {
      msg = JSON.parse(lineBuf.toString("utf8"));
    } catch {
      safeWriteLine(process.stdout, lineBuf);
      return;
    }

    if (!msg || typeof msg !== "object" || msg.id === undefined || msg.id === null) {
      safeWriteLine(process.stdout, lineBuf);
      return;
    }

    if (typeof msg.method === "string") {
      if (
        msg.method === "session/request_permission" ||
        msg.method.startsWith("elicitation/")
      ) {
        const reqSessionId =
          (typeof msg.params?.sessionId === "string" && msg.params.sessionId) ||
          (typeof msg.params?._meta?.sessionId === "string" && msg.params._meta.sessionId) ||
          getSingleActivePromptSessionId();
        if (reqSessionId) {
          boundedMapSet(
            pendingServerRequests,
            idKey(msg.id),
            reqSessionId,
            MAX_PENDING_SERVER_REQUESTS
          );
        }
      }
      safeWriteLine(process.stdout, lineBuf);
      return;
    }

    const key = idKey(msg.id);

    if (absorbedPromptIds.has(key)) {
      const sid = absorbedPromptIds.get(key);
      absorbedPromptIds.delete(key);
      const heal = activeSelfHeals.get(sid);
      if (heal) {
        heal.waitingOldKeys.delete(key);
        if (heal.waitingOldKeys.size === 0) {
          finishSelfHealAndResend(sid);
        }
      }
      return;
    }

    if (pendingInitIds.has(key)) {
      pendingInitIds.delete(key);
      const caps = msg.result?.agentCapabilities;
      if (caps && typeof caps === "object") {
        const camelSession = caps.sessionCapabilities;
        const snakeSession = caps.session_capabilities;
        const hasNativeFork =
          (camelSession && typeof camelSession === "object" && camelSession.fork != null) ||
          (snakeSession && typeof snakeSession === "object" && snakeSession.fork != null);

        if (hasNativeFork) {
          upstreamNativeFork = true;
          safeWriteLine(process.stdout, lineBuf);
          return;
        }

        const forkCap = { _meta: { antigravityProxy: { forkFromTurn: true, version: 1 } } };
        if (camelSession && typeof camelSession === "object") {
          camelSession.fork = forkCap;
        } else {
          caps.sessionCapabilities = { fork: forkCap };
        }
        if (snakeSession && typeof snakeSession === "object") {
          snakeSession.fork = forkCap;
        }
        sendJsonToClient(msg);
        return;
      }
      safeWriteLine(process.stdout, lineBuf);
      return;
    }

    if (pendingPrompts.has(key)) {
      const entry = pendingPrompts.get(key);
      const { sessionId } = entry;

      if (msg.error && isWaitingAnswerPromptError(msg.error)) {
        if (entry.selfHealAttempted) {
          pendingPrompts.delete(key);
          entry.rawLine = null;
          stuckWaitingSessions.delete(sessionId);
          safeWriteLine(process.stdout, lineBuf);
          return;
        }
        if (stuckWaitingSessions.has(sessionId) && !activeSelfHeals.has(sessionId)) {
          startSelfHeal(entry, lineBuf);
          return;
        }
        pendingPrompts.delete(key);
        entry.rawLine = null;
        if (!activeSelfHeals.has(sessionId)) {
          boundedSetAdd(stuckWaitingSessions, sessionId, MAX_STUCK_SESSIONS);
        }
        safeWriteLine(process.stdout, lineBuf);
        return;
      }

      pendingPrompts.delete(key);
      entry.rawLine = null;

      if (!msg.error && msg.result && typeof msg.result === "object") {
        clearStuckSession(sessionId, { clearServerReqs: true });
        if (!upstreamNativeFork) {
          const endStepIndex = readEndStepIndex(dirs, sessionId);
          if (endStepIndex !== null) {
            sendJsonToClient({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId,
                update: {
                  sessionUpdate: "session_info_update",
                  _meta: {
                    antigravityProxy: {
                      sessionId,
                      endStepIndex,
                    },
                  },
                },
              },
            });
            const respCopy = Buffer.from(lineBuf);
            setTimeout(() => {
              safeWriteLine(process.stdout, respCopy);
            }, 30);
            return;
          }
        }
      }
      safeWriteLine(process.stdout, lineBuf);
      return;
    }

    if (pendingForkResumes.has(key)) {
      const pending = pendingForkResumes.get(key);
      pendingForkResumes.delete(key);

      if (msg.error) {
        void cleanupArtifacts([
          pending.dstDbPath,
          `${pending.dstDbPath}-wal`,
          `${pending.dstDbPath}-shm`,
          pending.dstBrainDir,
        ]);
        safeWriteLine(process.stdout, lineBuf);
        return;
      }

      if (msg.result && typeof msg.result === "object") {
        msg.result.sessionId = pending.newId;
        sendJsonToClient(msg);
        return;
      }

      safeWriteLine(process.stdout, lineBuf);
      return;
    }

    safeWriteLine(process.stdout, lineBuf);
  });

  process.stdin.on("data", (chunk) => clientFramer.push(chunk));
  process.stdin.on("end", () => {
    clientFramer.flush();
    if (!child.stdin.destroyed && !child.stdin.writableEnded) {
      child.stdin.end();
    }
  });
  process.stdin.on("error", () => {
    if (!child.stdin.destroyed && !child.stdin.writableEnded) {
      child.stdin.end();
    }
  });

  child.stdout.on("data", (chunk) => serverFramer.push(chunk));
  child.stdout.on("end", () => serverFramer.flush());

  let shuttingDown = false;
  function forwardSignal(sig) {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      if (child.exitCode === null && !child.killed) {
        child.kill(sig);
      }
    } catch {
      // ignore
    }
    const timer = setTimeout(() => {
      try {
        if (child.exitCode === null) child.kill("SIGKILL");
      } catch {}
    }, 3000);
    timer.unref();
  }

  process.on("SIGTERM", () => forwardSignal("SIGTERM"));
  process.on("SIGINT", () => forwardSignal("SIGINT"));
  if (!IS_WIN) {
    process.on("SIGHUP", () => forwardSignal("SIGHUP"));
  }

  child.on("error", (err) => {
    process.stderr.write(`[acp-fork-proxy] failed to spawn ${realBin}: ${err.message}\n`);
    process.exit(127);
  });

  child.on("exit", (code, signal) => {
    serverFramer.flush();
    for (const sessionId of Array.from(activeSelfHeals.keys())) {
      abortActiveSelfHeal(sessionId, { flushOriginalError: true });
    }
    if (signal && !IS_WIN) {
      const sigCode = os.constants.signals[signal];
      process.exit(typeof sigCode === "number" ? 128 + sigCode : 1);
    }
    process.exit(code ?? 0);
  });
}

main();
