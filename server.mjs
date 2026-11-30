#!/usr/bin/env node
/**
 * t3-shadow-mcp — Lightweight local stdio MCP server for T3 Code
 *
 * Gives any agent running in T3 Code:
 *   1. Lossless parallel shadow-cloning (`shadow_fork_batch`) from warm threads
 *      and delegated subagents (`thread:delegated-task:...`), with configurable
 *      startup staggering to avoid concurrent provider cold-start races.
 *   2. Lossless SL rollback (`shadow_rollback`) with safe `restoreFiles: false`
 *      default (pure conversation/hot-memory rewind for shared workspaces).
 *   3. Checkpoint inspection (`shadow_list_checkpoints`) across top-level and
 *      delegated subagent threads.
 *   4. Batch sidebar cleanup (`shadow_cleanup`) to archive finished clones.
 *
 * Zero external npm dependencies. Requires Node.js >= 22 (native WebSocket).
 *
 * Environment overrides:
 *   T3_USER_DATA_DIR    Override T3 Code userdata directory (default: ~/.t3/userdata)
 *   T3_SHADOW_STATE_DIR Override local state dir for cached session.json
 *   T3_CLI_BIN          Override path to the `t3` CLI executable
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const SERVER_NAME = "t3-shadow";
const SERVER_VERSION = "1.0.0";
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
]);
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";

const HOME = os.homedir();
const IS_WIN = process.platform === "win32";

function resolveT3UserDataDir() {
  if (process.env.T3_USER_DATA_DIR) {
    return path.resolve(process.env.T3_USER_DATA_DIR);
  }
  if (process.env.T3CODE_HOME) {
    return path.join(path.resolve(process.env.T3CODE_HOME), "userdata");
  }
  const defaultDir = path.join(HOME, ".t3", "userdata");
  if (fs.existsSync(defaultDir) || !IS_WIN) {
    return defaultDir;
  }
  const winCandidates = [
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "t3", "userdata")
      : null,
    process.env.APPDATA
      ? path.join(process.env.APPDATA, "t3", "userdata")
      : null,
  ].filter(Boolean);
  for (const candidate of winCandidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return defaultDir;
}

function resolveStateDir() {
  if (process.env.T3_SHADOW_STATE_DIR) {
    return path.resolve(process.env.T3_SHADOW_STATE_DIR);
  }
  if (process.env.T3_SHADOW_MCP_DIR) {
    return path.resolve(process.env.T3_SHADOW_MCP_DIR);
  }
  if (IS_WIN) {
    const base =
      process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local");
    return path.join(base, "t3-shadow-mcp");
  }
  const xdg =
    process.env.XDG_DATA_HOME || path.join(HOME, ".local", "share");
  return path.join(xdg, "t3-shadow-mcp");
}

const T3_USERDATA_DIR = resolveT3UserDataDir();
const SERVER_RUNTIME_PATH = path.join(T3_USERDATA_DIR, "server-runtime.json");
const ENVIRONMENT_ID_PATH = path.join(T3_USERDATA_DIR, "environment-id");

const STATE_DIR = resolveStateDir();
const SESSION_CACHE_PATH = path.join(STATE_DIR, "session.json");
const SESSION_LOCK_PATH = path.join(STATE_DIR, "session.lock");

const SESSION_LABEL = "t3-shadow-mcp";
const SESSION_SUBJECT = "t3-shadow-mcp";
const SESSION_TTL = "30d";
const SESSION_REFRESH_BUFFER_MS = 60 * 60 * 1000; // 1 hour
const WS_IDLE_CLOSE_MS = 5 * 60 * 1000; // 5 minutes
const RPC_TIMEOUT_MS = 30 * 1000;

function logErr(msg) {
  process.stderr.write(`[t3-shadow-mcp] ${msg}\n`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isExecutable(filePath) {
  try {
    fs.accessSync(filePath, IS_WIN ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveT3Binary() {
  const explicit = process.env.T3_CLI_BIN || process.env.T3_BIN;
  if (explicit) return explicit;

  const candidates = IS_WIN
    ? [
        path.join(HOME, ".t3", "bin", "t3.exe"),
        path.join(HOME, ".t3", "bin", "t3.cmd"),
        path.join(HOME, ".local", "bin", "t3.exe"),
        process.env.LOCALAPPDATA
          ? path.join(process.env.LOCALAPPDATA, "t3", "bin", "t3.exe")
          : null,
        process.env.LOCALAPPDATA
          ? path.join(
              process.env.LOCALAPPDATA,
              "Programs",
              "T3 Code (Nightly)",
              "resources",
              "app",
              "bin",
              "t3.exe",
            )
          : null,
        process.env.LOCALAPPDATA
          ? path.join(
              process.env.LOCALAPPDATA,
              "Programs",
              "T3 Code",
              "resources",
              "app",
              "bin",
              "t3.exe",
            )
          : null,
      ]
    : [
        path.join(HOME, ".local", "bin", "t3"),
        path.join(HOME, ".t3", "bin", "t3"),
        "/opt/homebrew/bin/t3",
        "/usr/local/bin/t3",
        ...(process.platform === "darwin"
          ? [
              "/Applications/T3 Code (Nightly).app/Contents/Resources/app/bin/t3",
              "/Applications/T3 Code.app/Contents/Resources/app/bin/t3",
            ]
          : []),
      ];

  for (const candidate of candidates.filter(Boolean)) {
    if (isExecutable(candidate)) return candidate;
  }
  return IS_WIN ? "t3.exe" : "t3";
}

async function execT3Cli(args, timeout = 15000) {
  const t3Bin = resolveT3Binary();
  const useShell = IS_WIN && /\.(cmd|bat)$/i.test(t3Bin);
  const fullArgs =
    process.env.T3_USER_DATA_DIR && !args.includes("--base-dir")
      ? [...args, "--base-dir", path.dirname(T3_USERDATA_DIR)]
      : args;
  return execFileAsync(t3Bin, fullArgs, {
    timeout,
    shell: useShell,
    windowsHide: true,
    env: { ...process.env, NO_COLOR: "1" },
  });
}

function readRuntimeState() {
  let raw;
  try {
    raw = fs.readFileSync(SERVER_RUNTIME_PATH, "utf8");
  } catch (err) {
    throw new Error(
      `Cannot read T3 runtime state at ${SERVER_RUNTIME_PATH}. Is T3 Code server running? (${err.message})`,
    );
  }
  const parsed = JSON.parse(raw);
  const origin =
    typeof parsed.origin === "string" && parsed.origin.length > 0
      ? parsed.origin
      : `http://127.0.0.1:${parsed.port || 3773}`;
  return {
    origin: origin.replace(/\/+$/, ""),
    port: parsed.port || 3773,
    pid: parsed.pid ?? null,
    serverVersion: parsed.serverVersion ?? null,
  };
}

function readEnvironmentId() {
  try {
    const id = fs.readFileSync(ENVIRONMENT_ID_PATH, "utf8").trim();
    if (id) return id;
  } catch {
    // fallback
  }
  return "environment";
}

function formatThreadLink(environmentId, threadId, title) {
  const safeTitle = String(title || threadId)
    .replace(/[\r\n]+/g, " ")
    .replace(/[\[\]]/g, "")
    .trim();
  return `[${safeTitle || threadId}](t3-thread://v2/${environmentId}/${threadId})`;
}

async function ensureStateDir() {
  await fsp.mkdir(STATE_DIR, { recursive: true, mode: 0o700 });
  if (!IS_WIN) {
    await fsp.chmod(STATE_DIR, 0o700).catch(() => {});
  }
}

async function withSessionLock(fn) {
  await ensureStateDir();
  const deadline = Date.now() + 15000;
  let handle = null;
  while (Date.now() < deadline) {
    try {
      handle = await fsp.open(SESSION_LOCK_PATH, "wx", 0o600);
      await handle.writeFile(`${process.pid}\n`, "utf8");
      break;
    } catch (err) {
      if (err && err.code === "EEXIST") {
        try {
          const st = await fsp.stat(SESSION_LOCK_PATH);
          if (Date.now() - st.mtimeMs > 15000) {
            await fsp.unlink(SESSION_LOCK_PATH).catch(() => {});
            continue;
          }
        } catch {
          continue;
        }
        await sleep(100);
        continue;
      }
      throw err;
    }
  }
  if (!handle) {
    throw new Error("Timed out acquiring t3-shadow-mcp session lock.");
  }
  try {
    return await fn();
  } finally {
    await handle.close().catch(() => {});
    await fsp.unlink(SESSION_LOCK_PATH).catch(() => {});
  }
}

async function readCachedSession() {
  try {
    const raw = await fsp.readFile(SESSION_CACHE_PATH, "utf8");
    const data = JSON.parse(raw);
    if (
      data &&
      typeof data.token === "string" &&
      data.token.length > 0 &&
      typeof data.sessionId === "string" &&
      typeof data.expiresAt === "string"
    ) {
      return data;
    }
  } catch {
    // cache missing or invalid
  }
  return null;
}

function isSessionFresh(session, expectedOrigin) {
  if (!session) return false;
  if (expectedOrigin && session.origin && session.origin !== expectedOrigin) {
    return false;
  }
  const expMs = Date.parse(session.expiresAt);
  if (!Number.isFinite(expMs)) return false;
  return expMs - Date.now() > SESSION_REFRESH_BUFFER_MS;
}

async function writeCachedSession(data) {
  await ensureStateDir();
  const tmp = `${SESSION_CACHE_PATH}.tmp.${process.pid}.${Date.now()}`;
  const content = `${JSON.stringify(data, null, 2)}\n`;
  await fsp.writeFile(tmp, content, { encoding: "utf8", mode: 0o600 });
  if (!IS_WIN) {
    await fsp.chmod(tmp, 0o600).catch(() => {});
  }
  await fsp.rename(tmp, SESSION_CACHE_PATH);
  if (!IS_WIN) {
    await fsp.chmod(SESSION_CACHE_PATH, 0o600).catch(() => {});
  }
}

async function revokeSessionBestEffort(sessionId) {
  if (!sessionId) return;
  try {
    await execT3Cli(["auth", "session", "revoke", sessionId], 10000);
  } catch {
    // Already expired or revoked; ignore cleanly
  }
}

async function issueNewSession(origin) {
  const { stdout } = await execT3Cli(
    [
      "auth",
      "session",
      "issue",
      "--scope",
      "orchestration:read",
      "--scope",
      "orchestration:operate",
      "--ttl",
      SESSION_TTL,
      "--label",
      SESSION_LABEL,
      "--subject",
      SESSION_SUBJECT,
      "--json",
    ],
    15000,
  );
  const trimmed = stdout.trim();
  const jsonStart = trimmed.indexOf("{");
  if (jsonStart === -1) {
    throw new Error("t3 auth session issue did not return JSON output.");
  }
  const parsed = JSON.parse(trimmed.slice(jsonStart));
  if (!parsed || typeof parsed.token !== "string" || !parsed.sessionId) {
    throw new Error("t3 auth session issue returned incomplete credentials.");
  }
  return {
    sessionId: parsed.sessionId,
    token: parsed.token,
    expiresAt:
      parsed.expiresAt ||
      new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    origin,
    issuedAt: new Date().toISOString(),
  };
}

async function getValidSession(origin, forceRefresh = false) {
  if (!forceRefresh) {
    const cached = await readCachedSession();
    if (isSessionFresh(cached, origin)) {
      return cached;
    }
  }
  return withSessionLock(async () => {
    const cached = await readCachedSession();
    if (!forceRefresh && isSessionFresh(cached, origin)) {
      return cached;
    }
    const previousSessionId = cached?.sessionId ?? null;
    const fresh = await issueNewSession(origin);
    await writeCachedSession(fresh);
    if (previousSessionId && previousSessionId !== fresh.sessionId) {
      await revokeSessionBestEffort(previousSessionId);
    }
    return fresh;
  });
}

function extractRpcFailureMessage(cause) {
  if (!cause || typeof cause !== "object") {
    return String(cause || "Unknown RPC failure");
  }
  if (typeof cause.message === "string" && cause.message.length > 0) {
    return cause.message;
  }
  if (Array.isArray(cause.reasons) && cause.reasons.length > 0) {
    const msgs = cause.reasons
      .map((r) => {
        if (!r || typeof r !== "object") return String(r);
        const inner = r.error ?? r.defect ?? r;
        if (typeof inner === "string") return inner;
        if (inner && typeof inner === "object") {
          if (typeof inner.message === "string" && inner.message) {
            return inner.message;
          }
          if (typeof inner.cause === "string" && inner.cause) {
            return inner.cause;
          }
          if (
            inner.cause &&
            typeof inner.cause === "object" &&
            typeof inner.cause.message === "string"
          ) {
            return inner.cause.message;
          }
          return JSON.stringify(inner);
        }
        return JSON.stringify(r);
      })
      .filter(Boolean);
    if (msgs.length > 0) return msgs.join("; ");
  }
  if (cause.error) return extractRpcFailureMessage(cause.error);
  if (cause.defect) return extractRpcFailureMessage(cause.defect);
  if (cause.cause) return extractRpcFailureMessage(cause.cause);
  return JSON.stringify(cause);
}

class T3WsRpcClient {
  constructor() {
    this.ws = null;
    this.origin = null;
    this.connectingPromise = null;
    this.nextReqId = 1;
    this.pending = new Map();
    this.idleTimer = null;
  }

  touchIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.close();
    }, WS_IDLE_CLOSE_MS);
    if (typeof this.idleTimer.unref === "function") {
      this.idleTimer.unref();
    }
  }

  close() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const ws = this.ws;
    this.ws = null;
    this.connectingPromise = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("WebSocket connection closed."));
      this.pending.delete(id);
    }
  }

  async ensureConnected(forceRefreshAuth = false) {
    if (typeof globalThis.WebSocket !== "function") {
      throw new Error(
        "Node.js >= 22 with native WebSocket support is required to run t3-shadow-mcp.",
      );
    }
    const runtime = readRuntimeState();
    if (
      !forceRefreshAuth &&
      this.ws &&
      this.ws.readyState === WebSocket.OPEN &&
      this.origin === runtime.origin
    ) {
      this.touchIdleTimer();
      return this.ws;
    }

    if (forceRefreshAuth || this.origin !== runtime.origin) {
      this.close();
    }

    if (this.connectingPromise) {
      return this.connectingPromise;
    }

    this.connectingPromise = (async () => {
      const session = await getValidSession(runtime.origin, forceRefreshAuth);
      const wsBase = runtime.origin
        .replace(/^http:/i, "ws:")
        .replace(/^https:/i, "wss:");
      const wsUrl = `${wsBase}/ws?orchestrationProtocol=2`;

      const ws = await new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            try {
              socket.close();
            } catch {
              // ignore
            }
            reject(
              new Error(`Timed out connecting to T3 Server WS at ${wsBase}/ws`),
            );
          }
        }, 10000);

        const socket = new WebSocket(wsUrl, {
          headers: {
            Authorization: `Bearer ${session.token}`,
          },
        });

        socket.addEventListener("open", () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(socket);
          }
        });

        socket.addEventListener("error", (ev) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            const reason =
              ev && ev.error && ev.error.message
                ? ev.error.message
                : ev && ev.message
                  ? ev.message
                  : "WebSocket connection failed";
            reject(new Error(reason));
          }
        });

        socket.addEventListener("close", (ev) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(
              new Error(
                `WebSocket closed before opening (code=${ev.code}, reason=${ev.reason || "none"})`,
              ),
            );
          }
        });
      });

      ws.addEventListener("message", (ev) => {
        this.handleMessage(ev.data);
      });
      ws.addEventListener("close", () => {
        if (this.ws === ws) {
          this.ws = null;
          for (const [id, entry] of this.pending.entries()) {
            clearTimeout(entry.timer);
            entry.reject(
              new Error("T3 Server WebSocket disconnected mid-request."),
            );
            this.pending.delete(id);
          }
        }
      });
      ws.addEventListener("error", () => {
        // close handler cleans up pending requests
      });

      this.ws = ws;
      this.origin = runtime.origin;
      this.touchIdleTimer();
      return ws;
    })();

    try {
      return await this.connectingPromise;
    } finally {
      this.connectingPromise = null;
    }
  }

  handleMessage(rawData) {
    let text;
    if (typeof rawData === "string") {
      text = rawData;
    } else if (rawData instanceof ArrayBuffer) {
      text = Buffer.from(rawData).toString("utf8");
    } else if (ArrayBuffer.isView(rawData)) {
      text = Buffer.from(
        rawData.buffer,
        rawData.byteOffset,
        rawData.byteLength,
      ).toString("utf8");
    } else {
      text = String(rawData);
    }

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }

    const frames = Array.isArray(parsed) ? parsed : [parsed];
    for (const frame of frames) {
      if (!frame || typeof frame !== "object") continue;
      if (frame._tag === "Ping") {
        try {
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({ _tag: "Pong" }));
          }
        } catch {
          // ignore
        }
        continue;
      }
      if (frame._tag === "Exit") {
        const key = String(frame.requestId);
        const entry = this.pending.get(key);
        if (!entry) continue;
        clearTimeout(entry.timer);
        this.pending.delete(key);
        if (frame.exit && frame.exit._tag === "Success") {
          entry.resolve(frame.exit.value);
        } else {
          const msg = extractRpcFailureMessage(frame.exit?.cause ?? frame.exit);
          entry.reject(new Error(msg));
        }
        continue;
      }
      if (frame._tag === "Defect") {
        const msg = extractRpcFailureMessage(frame.defect);
        for (const [id, entry] of this.pending.entries()) {
          clearTimeout(entry.timer);
          entry.reject(new Error(`RPC server defect: ${msg}`));
          this.pending.delete(id);
        }
      }
    }
  }

  async call(tag, payload) {
    let ws;
    try {
      ws = await this.ensureConnected(false);
    } catch (err) {
      // Retry once with refreshed session token in case cached session was revoked/expired
      const msg = String(err?.message || "");
      if (
        /401|403|unauth|credential|token|session|closed before opening/i.test(
          msg,
        )
      ) {
        ws = await this.ensureConnected(true);
      } else {
        throw err;
      }
    }

    const id = String(this.nextReqId++);
    this.touchIdleTimer();

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(`RPC request '${tag}' timed out after ${RPC_TIMEOUT_MS}ms`),
        );
      }, RPC_TIMEOUT_MS);

      this.pending.set(id, { resolve, reject, timer });

      const frame = {
        _tag: "Request",
        id,
        tag,
        payload,
        headers: [],
      };
      try {
        ws.send(JSON.stringify(frame));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }
}

const rpc = new T3WsRpcClient();

// ---------------------------------------------------------------------------
// Projection Helpers
// ---------------------------------------------------------------------------

const FORKABLE_RUN_STATUSES = new Set([
  "completed",
  "waiting",
  "failed",
  "interrupted",
  "cancelled",
]);

function summarizeText(text, maxLen = 120) {
  if (typeof text !== "string") return "";
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 1)}…`;
}

function getThreadOwnCheckpoints(projection) {
  const scopesById = new Map(
    (projection.checkpointScopes || []).map((s) => [s.id, s]),
  );
  const runsById = new Map((projection.runs || []).map((r) => [r.id, r]));
  const messagesById = new Map(
    (projection.messages || []).map((m) => [m.id, m]),
  );
  const userMsgByRunId = new Map();
  for (const m of projection.messages || []) {
    if (m.role === "user" && m.runId && !userMsgByRunId.has(m.runId)) {
      userMsgByRunId.set(m.runId, m);
    }
  }

  const eligible = (projection.checkpoints || [])
    .filter((cp) => {
      const scope = scopesById.get(cp.scopeId);
      // Exclude tracked repository scopes; only thread-level scopes can be rolled back to
      if (scope && typeof scope.repositoryPath === "string") return false;
      // Exclude already rolled-back checkpoints (note: missing checkpoints stay "missing" even when their run is rolled_back)
      if (cp.status === "stale") return false;
      if (cp.runId) {
        const run = runsById.get(cp.runId);
        if (run && run.status === "rolled_back") return false;
      }
      return true;
    })
    .map((cp) => {
      const run = cp.runId ? runsById.get(cp.runId) : null;
      const userMsg =
        (run?.userMessageId ? messagesById.get(run.userMessageId) : null) ||
        (cp.runId ? userMsgByRunId.get(cp.runId) : null);
      return {
        checkpointId: cp.id,
        scopeId: cp.scopeId,
        runId: cp.runId ?? null,
        ordinal: cp.appRunOrdinal ?? run?.ordinal ?? 0,
        turnCount: cp.ordinalWithinScope,
        checkpointStatus: cp.status,
        runStatus: run?.status ?? (cp.runId === null ? "baseline" : "unknown"),
        capturedAt: cp.capturedAt ?? null,
        userPromptPreview:
          cp.runId === null
            ? "(initial baseline before turn 1)"
            : summarizeText(userMsg?.text || ""),
      };
    });

  // Sort chronologically ascending by (ordinal, turnCount, capturedAt)
  eligible.sort((a, b) => {
    if (a.ordinal !== b.ordinal) return a.ordinal - b.ordinal;
    if (a.turnCount !== b.turnCount) return a.turnCount - b.turnCount;
    return String(a.capturedAt || "").localeCompare(String(b.capturedAt || ""));
  });

  return eligible;
}

function detectTransferMode(projection) {
  const transfers = projection.contextTransfers || [];
  const forkTransfer = transfers.find((t) => t.type === "fork") || transfers[0];
  if (forkTransfer?.resolution?.strategy) {
    return forkTransfer.resolution.strategy;
  }
  const providerThreads = projection.providerThreads || [];
  if (
    providerThreads.some(
      (pt) => pt.forkedFrom !== null && pt.forkedFrom !== undefined,
    )
  ) {
    return "native_fork";
  }
  const runs = projection.runs || [];
  if (
    runs.some(
      (r) => r.contextHandoffId !== null && r.contextHandoffId !== undefined,
    )
  ) {
    return "portable_context";
  }
  return forkTransfer?.status || "pending";
}

// ---------------------------------------------------------------------------
// MCP Tool Implementations
// ---------------------------------------------------------------------------

async function handleListCheckpoints(args) {
  const threadId =
    typeof args?.threadId === "string" ? args.threadId.trim() : "";
  if (!threadId) {
    throw new Error("threadId is required.");
  }
  const limitRaw = Number(args?.limit ?? 15);
  const limit = Number.isInteger(limitRaw)
    ? Math.max(1, Math.min(100, limitRaw))
    : 15;

  const projection = await rpc.call("orchestration.getThreadProjection", {
    threadId,
  });
  const envId = readEnvironmentId();
  const thread = projection.thread;
  const runs = [...(projection.runs || [])].sort(
    (a, b) => a.ordinal - b.ordinal,
  );
  const activeRuns = runs.filter((r) => r.status !== "rolled_back");
  const latestRun =
    activeRuns[activeRuns.length - 1] ?? runs[runs.length - 1] ?? null;

  const allCheckpoints = getThreadOwnCheckpoints(projection);
  const latestIndex = allCheckpoints.length - 1;
  // Return newest-first, annotated with turnsFromLatest
  const checkpointsNewestFirst = allCheckpoints
    .map((cp, idx) => ({
      turnsFromLatest: latestIndex - idx,
      ...cp,
    }))
    .reverse()
    .slice(0, limit);

  return {
    threadId: thread.id,
    title: thread.title,
    link: formatThreadLink(envId, thread.id, thread.title),
    isSubagent: thread.lineage?.relationshipToParent === "subagent",
    archived: thread.archivedAt !== null && thread.archivedAt !== undefined,
    providerInstanceId: thread.providerInstanceId,
    modelSelection: thread.modelSelection,
    activeProviderThreadId: thread.activeProviderThreadId,
    latestRun: latestRun
      ? {
          runId: latestRun.id,
          ordinal: latestRun.ordinal,
          status: latestRun.status,
          checkpointId: latestRun.checkpointId,
        }
      : null,
    totalCheckpoints: allCheckpoints.length,
    checkpoints: checkpointsNewestFirst,
    rollbackNote:
      "turnsFromLatest=0 is the current latest state. Calling shadow_rollback with lastNTurns=N rewinds to the checkpoint with turnsFromLatest=N (default restoreFiles=false keeps shared workspace files untouched).",
  };
}

async function handleForkBatch(args) {
  const sourceThreadId =
    typeof args?.sourceThreadId === "string" ? args.sourceThreadId.trim() : "";
  if (!sourceThreadId) {
    throw new Error("sourceThreadId is required.");
  }
  if (!Array.isArray(args?.branches) || args.branches.length === 0) {
    throw new Error("branches must be a non-empty array.");
  }
  if (args.branches.length > 16) {
    throw new Error("branches cannot exceed 16 per batch.");
  }

  const staggerMsRaw =
    args?.staggerMs === undefined ? 1800 : Number(args.staggerMs);
  const staggerMs =
    Number.isFinite(staggerMsRaw) && staggerMsRaw >= 0
      ? Math.min(15000, Math.round(staggerMsRaw))
      : 1800;

  // Validate sourcePoint
  const rawSp = args?.sourcePoint;
  let sourcePoint = { type: "latest_stable" };
  if (rawSp && typeof rawSp === "object") {
    if (rawSp.type === "latest_stable") {
      sourcePoint = { type: "latest_stable" };
    } else if (rawSp.type === "run") {
      if (typeof rawSp.runId !== "string" || !rawSp.runId.trim()) {
        throw new Error('sourcePoint.runId is required when type is "run".');
      }
      sourcePoint = { type: "run", runId: rawSp.runId.trim() };
    } else if (rawSp.type === "checkpoint") {
      if (
        typeof rawSp.checkpointId !== "string" ||
        !rawSp.checkpointId.trim()
      ) {
        throw new Error(
          'sourcePoint.checkpointId is required when type is "checkpoint".',
        );
      }
      sourcePoint = {
        type: "checkpoint",
        checkpointId: rawSp.checkpointId.trim(),
      };
    } else {
      throw new Error(
        `Unsupported sourcePoint.type: ${String(rawSp.type)}. Expected "latest_stable", "run", or "checkpoint".`,
      );
    }
  }

  // Validate source thread & forkable state
  const sourceProjection = await rpc.call("orchestration.getThreadProjection", {
    threadId: sourceThreadId,
  });
  if (!sourceProjection?.thread || sourceProjection.thread.deletedAt) {
    throw new Error(`Source thread ${sourceThreadId} not found or deleted.`);
  }
  const sourceRuns = sourceProjection.runs || [];
  const forkableRuns = sourceRuns.filter((r) =>
    FORKABLE_RUN_STATUSES.has(r.status),
  );
  if (forkableRuns.length === 0) {
    throw new Error(
      `Source thread ${sourceThreadId} has no completed/forkable run yet. Wait for at least one turn to finish before forking.`,
    );
  }
  if (sourcePoint.type === "run") {
    const match = sourceRuns.find((r) => r.id === sourcePoint.runId);
    if (!match) {
      throw new Error(
        `Run ${sourcePoint.runId} was not found on source thread ${sourceThreadId}.`,
      );
    }
    if (!FORKABLE_RUN_STATUSES.has(match.status)) {
      throw new Error(
        `Run ${sourcePoint.runId} has status '${match.status}' and cannot be forked.`,
      );
    }
  } else if (sourcePoint.type === "checkpoint") {
    const match = (sourceProjection.checkpoints || []).find(
      (c) => c.id === sourcePoint.checkpointId,
    );
    if (!match) {
      throw new Error(
        `Checkpoint ${sourcePoint.checkpointId} was not found on source thread ${sourceThreadId}.`,
      );
    }
  }

  const envId = readEnvironmentId();
  const baseModelSelection = sourceProjection.thread.modelSelection;

  // Phase 1: Create all forked threads via thread.fork
  const created = [];
  for (let i = 0; i < args.branches.length; i++) {
    const b = args.branches[i];
    if (!b || typeof b !== "object") {
      throw new Error(`branches[${i}] must be an object.`);
    }
    const title =
      typeof b.title === "string" && b.title.trim().length > 0
        ? b.title.trim()
        : `${sourceProjection.thread.title} clone ${i + 1}`;
    const prompt = typeof b.prompt === "string" ? b.prompt.trim() : "";
    const model =
      typeof b.model === "string" && b.model.trim().length > 0
        ? b.model.trim()
        : null;

    const commandId = `cmd:shadow-fork:${randomUUID()}`;
    const targetThreadId = `${commandId}:fork`;

    await rpc.call("orchestration.dispatchCommand", {
      type: "thread.fork",
      commandId,
      sourceThreadId,
      targetThreadId,
      sourcePoint,
      title,
      createdBy: "agent",
      creationSource: "mcp",
    });

    created.push({
      threadId: targetThreadId,
      title,
      link: formatThreadLink(envId, targetThreadId, title),
      prompt,
      model,
      runId: null,
      transferMode: "pending",
      warning: undefined,
    });
  }

  // Phase 2: Staggered first-turn prompt dispatch (avoids concurrent cold-start races)
  let dispatchedCount = 0;
  for (const item of created) {
    if (!item.prompt) continue;
    if (dispatchedCount > 0 && staggerMs > 0) {
      await sleep(staggerMs);
    }
    dispatchedCount += 1;

    const modelSelection =
      item.model && baseModelSelection
        ? { ...baseModelSelection, model: item.model }
        : undefined;

    await rpc.call("orchestration.dispatchCommand", {
      type: "message.dispatch",
      commandId: `cmd:shadow-send:${randomUUID()}`,
      threadId: item.threadId,
      messageId: `msg:shadow:${randomUUID()}`,
      text: item.prompt,
      attachments: [],
      ...(modelSelection ? { modelSelection } : {}),
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "mcp",
    });

    // Brief poll to read the created runId and confirm native_fork resolution
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      const proj = await rpc.call("orchestration.getThreadProjection", {
        threadId: item.threadId,
      });
      const latestRun = (proj.runs || [])[proj.runs.length - 1];
      if (latestRun) item.runId = latestRun.id;
      const mode = detectTransferMode(proj);
      item.transferMode = mode;
      if (item.runId && mode !== "pending") {
        break;
      }
      await sleep(250);
    }

    if (item.transferMode === "portable_context") {
      item.warning =
        "WARNING: Fork resolved as portable_context (text summary handoff) instead of native_fork. Native fork requires same-provider selection and a provider adapter that supports native session/fork.";
    }
  }

  return {
    sourceThreadId,
    sourceLink: formatThreadLink(
      envId,
      sourceProjection.thread.id,
      sourceProjection.thread.title,
    ),
    sourcePoint,
    staggerMs,
    branches: created.map(({ prompt: _p, model: _m, ...rest }) =>
      rest.warning ? rest : { ...rest, warning: undefined },
    ),
  };
}

async function handleRollback(args) {
  const threadId =
    typeof args?.threadId === "string" ? args.threadId.trim() : "";
  if (!threadId) {
    throw new Error("threadId is required.");
  }
  const restoreFiles = args?.restoreFiles === true; // strict default: false
  const explicitCheckpointId =
    typeof args?.checkpointId === "string" &&
    args.checkpointId.trim().length > 0
      ? args.checkpointId.trim()
      : null;
  const lastNTurnsRaw = args?.lastNTurns;

  if (!explicitCheckpointId && lastNTurnsRaw === undefined) {
    throw new Error(
      "Either lastNTurns (e.g. 1) or explicit checkpointId must be provided.",
    );
  }
  if (explicitCheckpointId && lastNTurnsRaw !== undefined) {
    throw new Error("Provide either lastNTurns OR checkpointId, not both.");
  }

  const beforeProjection = await rpc.call("orchestration.getThreadProjection", {
    threadId,
  });
  if (!beforeProjection?.thread || beforeProjection.thread.deletedAt) {
    throw new Error(`Thread ${threadId} not found or deleted.`);
  }

  // Ensure no run is currently active before rollback
  const activeRun = (beforeProjection.runs || []).find((r) =>
    ["preparing", "queued", "starting", "running"].includes(r.status),
  );
  if (activeRun) {
    throw new Error(
      `Thread ${threadId} has an active run (${activeRun.id}, status=${activeRun.status}). Wait for it to finish or stop it before rolling back.`,
    );
  }

  const allCheckpoints = getThreadOwnCheckpoints(beforeProjection);
  if (allCheckpoints.length === 0) {
    throw new Error(
      `Thread ${threadId} has no rollback-eligible checkpoints.`,
    );
  }

  const beforeLatest = allCheckpoints[allCheckpoints.length - 1];
  let target;

  if (explicitCheckpointId) {
    target = allCheckpoints.find(
      (cp) => cp.checkpointId === explicitCheckpointId,
    );
    if (!target) {
      throw new Error(
        `Checkpoint ${explicitCheckpointId} not found (or is stale/repository-only) on thread ${threadId}. Call shadow_list_checkpoints first.`,
      );
    }
  } else {
    const n = Number(lastNTurnsRaw);
    if (!Number.isInteger(n) || n < 1) {
      throw new Error("lastNTurns must be a positive integer (>= 1).");
    }
    const targetIdx = allCheckpoints.length - 1 - n;
    if (targetIdx < 0) {
      throw new Error(
        `Cannot roll back ${n} turn(s): thread only has ${allCheckpoints.length - 1} earlier checkpoint(s) before latest. Call shadow_list_checkpoints to inspect available checkpoints.`,
      );
    }
    target = allCheckpoints[targetIdx];
  }

  if (target.checkpointId === beforeLatest.checkpointId) {
    return {
      threadId,
      rolledBack: false,
      reason: "Target checkpoint is already the latest checkpoint.",
      restoreFiles,
      currentCheckpoint: beforeLatest,
    };
  }

  const commandId = `cmd:shadow-rollback:${randomUUID()}`;
  const dispatchResult = await rpc.call("orchestration.dispatchCommand", {
    type: "checkpoint.rollback",
    commandId,
    threadId,
    scopeId: target.scopeId,
    checkpointId: target.checkpointId,
    restoreFiles,
  });

  // Poll briefly so the async rollback effect finishes and projection reflects rolled-back runs
  let afterProjection = beforeProjection;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    afterProjection = await rpc.call("orchestration.getThreadProjection", {
      threadId,
    });
    const afterCps = getThreadOwnCheckpoints(afterProjection);
    const afterLatest = afterCps[afterCps.length - 1];
    if (afterLatest && afterLatest.checkpointId === target.checkpointId) {
      break;
    }
    await sleep(250);
  }

  const envId = readEnvironmentId();
  const afterCheckpoints = getThreadOwnCheckpoints(afterProjection);
  const afterLatest = afterCheckpoints[afterCheckpoints.length - 1] ?? null;

  return {
    threadId,
    title: afterProjection.thread.title,
    link: formatThreadLink(
      envId,
      afterProjection.thread.id,
      afterProjection.thread.title,
    ),
    rolledBack: true,
    restoreFiles,
    sequence: dispatchResult?.sequence ?? null,
    beforeCheckpoint: {
      checkpointId: beforeLatest.checkpointId,
      runId: beforeLatest.runId,
      ordinal: beforeLatest.ordinal,
      turnCount: beforeLatest.turnCount,
      userPromptPreview: beforeLatest.userPromptPreview,
    },
    targetCheckpoint: {
      checkpointId: target.checkpointId,
      scopeId: target.scopeId,
      runId: target.runId,
      ordinal: target.ordinal,
      turnCount: target.turnCount,
      userPromptPreview: target.userPromptPreview,
    },
    afterLatestCheckpoint: afterLatest
      ? {
          checkpointId: afterLatest.checkpointId,
          runId: afterLatest.runId,
          ordinal: afterLatest.ordinal,
          turnCount: afterLatest.turnCount,
        }
      : null,
    activeProviderThreadId: afterProjection.thread.activeProviderThreadId,
  };
}

async function handleCleanup(args) {
  if (!Array.isArray(args?.threadIds) || args.threadIds.length === 0) {
    throw new Error("threadIds must be a non-empty array of thread IDs.");
  }

  const archived = [];
  const alreadyArchived = [];
  const failed = [];

  for (const rawId of args.threadIds) {
    const threadId = typeof rawId === "string" ? rawId.trim() : "";
    if (!threadId) continue;
    try {
      const projection = await rpc.call("orchestration.getThreadProjection", {
        threadId,
      });
      if (projection?.thread?.archivedAt) {
        alreadyArchived.push(threadId);
        continue;
      }
      await rpc.call("orchestration.dispatchCommand", {
        type: "thread.archive",
        commandId: `cmd:shadow-archive:${randomUUID()}`,
        threadId,
      });
      archived.push(threadId);
    } catch (err) {
      failed.push({
        threadId,
        error: err?.message || String(err),
      });
    }
  }

  return {
    archived,
    alreadyArchived,
    failed,
  };
}

// ---------------------------------------------------------------------------
// MCP Tool Schemas
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: "shadow_list_checkpoints",
    description:
      "Inspect a T3 Code thread (top-level or delegated subagent `thread:delegated-task:...`) and list its rollback/fork-eligible checkpoints, active provider thread, and user prompt previews.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: {
          type: "string",
          description:
            "Target T3 thread ID (works for both top-level threads and `thread:delegated-task:...` subagent threads).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          default: 15,
          description:
            "Maximum number of recent checkpoints to return (default 15, newest first).",
        },
      },
      required: ["threadId"],
      additionalProperties: false,
    },
  },
  {
    name: "shadow_fork_batch",
    description:
      "Shadow-clone a warm T3 thread (including `thread:delegated-task:...` subagents) into N parallel branches sharing full hot memory (`native_fork` when supported by the provider). Staggers first-turn launches (default 1800ms) to avoid concurrent provider cold-start races.",
    inputSchema: {
      type: "object",
      properties: {
        sourceThreadId: {
          type: "string",
          description: "Source T3 thread ID to clone from.",
        },
        sourcePoint: {
          type: "object",
          description:
            "Optional fork point on the source thread. Defaults to `{ type: 'latest_stable' }`.",
          properties: {
            type: {
              type: "string",
              enum: ["latest_stable", "run", "checkpoint"],
            },
            runId: {
              type: "string",
              description: "Required when sourcePoint.type is 'run'.",
            },
            checkpointId: {
              type: "string",
              description: "Required when sourcePoint.type is 'checkpoint'.",
            },
          },
          required: ["type"],
          additionalProperties: false,
        },
        branches: {
          type: "array",
          minItems: 1,
          maxItems: 16,
          description: "List of shadow-clone branches to spawn.",
          items: {
            type: "object",
            properties: {
              title: {
                type: "string",
                description: "Human-readable title for the cloned branch.",
              },
              prompt: {
                type: "string",
                description:
                  "Optional first-turn prompt to send immediately (staggered by staggerMs).",
              },
              model: {
                type: "string",
                description:
                  "Optional model override within the same provider instance (preserves native_fork).",
              },
            },
            required: ["title"],
            additionalProperties: false,
          },
        },
        staggerMs: {
          type: "integer",
          minimum: 0,
          maximum: 15000,
          default: 1800,
          description:
            "Delay in milliseconds between dispatching first-turn prompts across branches (default 1800ms).",
        },
      },
      required: ["sourceThreadId", "branches"],
      additionalProperties: false,
    },
  },
  {
    name: "shadow_rollback",
    description:
      "Rewind (SL rollback) a T3 thread or delegated subagent (`thread:delegated-task:...`) back N turns or to a specific checkpointId. Defaults to `restoreFiles: false` (pure conversation/memory rewind, safe for shared workspaces).",
    inputSchema: {
      type: "object",
      properties: {
        threadId: {
          type: "string",
          description: "Target T3 thread ID to roll back.",
        },
        lastNTurns: {
          type: "integer",
          minimum: 1,
          description:
            "Number of recent turns to undo (e.g., 1 rolls back the latest completed turn). Mutually exclusive with checkpointId.",
        },
        checkpointId: {
          type: "string",
          description:
            "Explicit checkpointId (from shadow_list_checkpoints) to roll back to. Mutually exclusive with lastNTurns.",
        },
        restoreFiles: {
          type: "boolean",
          default: false,
          description:
            "Whether to also restore workspace files (default false = conversation/hot-memory rollback only; keep false when threads share a workspace).",
        },
      },
      required: ["threadId"],
      additionalProperties: false,
    },
  },
  {
    name: "shadow_cleanup",
    description:
      "Batch-archive completed shadow-clone threads so they do not clutter the T3 Code sidebar.",
    inputSchema: {
      type: "object",
      properties: {
        threadIds: {
          type: "array",
          minItems: 1,
          items: { type: "string" },
          description: "Array of thread IDs to archive.",
        },
      },
      required: ["threadIds"],
      additionalProperties: false,
    },
  },
];

// ---------------------------------------------------------------------------
// Stdio JSON-RPC 2.0 MCP Server
// ---------------------------------------------------------------------------

function writeJsonRpc(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  writeJsonRpc({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  writeJsonRpc({ jsonrpc: "2.0", id, error: err });
}

async function handleRpcMessage(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    if (msg && msg.id !== undefined) {
      sendError(msg.id, -32600, "Invalid JSON-RPC 2.0 request.");
    }
    return;
  }

  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  if (
    method === "notifications/initialized" ||
    method === "notifications/cancelled"
  ) {
    return;
  }

  if (method === "initialize") {
    const requested = params?.protocolVersion;
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
      ? requested
      : DEFAULT_PROTOCOL_VERSION;
    sendResult(id, {
      protocolVersion,
      capabilities: {
        tools: { listChanged: false },
      },
      serverInfo: {
        name: SERVER_NAME,
        version: SERVER_VERSION,
      },
    });
    return;
  }

  if (method === "ping") {
    if (!isNotification) sendResult(id, {});
    return;
  }

  if (method === "tools/list") {
    if (!isNotification) sendResult(id, { tools: TOOLS });
    return;
  }

  if (method === "tools/call") {
    const toolName = params?.name;
    const toolArgs = params?.arguments ?? {};
    try {
      let data;
      switch (toolName) {
        case "shadow_list_checkpoints":
          data = await handleListCheckpoints(toolArgs);
          break;
        case "shadow_fork_batch":
          data = await handleForkBatch(toolArgs);
          break;
        case "shadow_rollback":
          data = await handleRollback(toolArgs);
          break;
        case "shadow_cleanup":
          data = await handleCleanup(toolArgs);
          break;
        default:
          sendError(id, -32601, `Unknown tool: ${String(toolName)}`);
          return;
      }
      sendResult(id, {
        content: [
          {
            type: "text",
            text: JSON.stringify(data, null, 2),
          },
        ],
      });
    } catch (err) {
      sendResult(id, {
        isError: true,
        content: [
          {
            type: "text",
            text: `Error in ${String(toolName)}: ${err?.message || String(err)}`,
          },
        ],
      });
    }
    return;
  }

  if (!isNotification) {
    sendError(id, -32601, `Method not found: ${String(method)}`);
  }
}

// Line-delimited JSON reader (standard MCP stdio framing)
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newlineIdx;
  while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, newlineIdx).trim();
    buffer = buffer.slice(newlineIdx + 1);
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      logErr(`Malformed JSON on stdin: ${err.message}`);
      continue;
    }
    handleRpcMessage(parsed).catch((err) => {
      logErr(`Unhandled RPC error: ${err?.message || String(err)}`);
    });
  }
});

process.stdin.on("end", () => {
  rpc.close();
  process.exit(0);
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    rpc.close();
    process.exit(0);
  });
}
