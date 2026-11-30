#!/usr/bin/env node
/**
 * T3 Code Antigravity V3 Lossless Patcher (macOS Edition)
 * (Tail Fork + Historical Turn Fork + Running-Source Fork + Lossless Rollback)
 *
 * Cross-Nightly resilient: dynamically locates target chunks inside `app.asar`
 * by semantic anchors and extracts local minified identifiers at patch time.
 * Zero hardcoded chunk hashes, variable names, or personal signing identities.
 * Zero external npm dependencies.
 *
 * Usage:
 *   node patch-t3-antigravity-mac.mjs status  [--app "/Applications/T3 Code (Nightly).app"]
 *   node patch-t3-antigravity-mac.mjs apply   [--app "..."] [--sign-identity "<cert-name-or-sha1>"] [--allow-adhoc]
 *   node patch-t3-antigravity-mac.mjs restore [--app "..."]
 *
 * Environment overrides:
 *   T3_CODESIGN_IDENTITY  Preferred macOS codesigning identity (name or 40-char SHA-1)
 *   T3_AGY_BACKUP_DIR     Backup root directory (default: ~/.t3-agy-patch/backups)
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const BACKUP_ROOT = process.env.T3_AGY_BACKUP_DIR
  ? path.resolve(process.env.T3_AGY_BACKUP_DIR)
  : path.join(os.homedir(), ".t3-agy-patch", "backups");
const PATCH_VERSION = 3;
const PATCH_MARKER = `/* __T3_AGY_LOSSLESS_PATCH_V${PATCH_VERSION}__ */`;
const PATCH_MARKER_RE = /\/\* __T3_AGY_LOSSLESS_PATCH_V(\d+)__ \*\//;
const BLOCK_SIZE = 4 * 1024 * 1024;

const DEFAULT_SAFE_ENTITLEMENTS = {
  "com.apple.security.automation.apple-events": true,
  "com.apple.security.cs.allow-jit": true,
  "com.apple.security.cs.allow-unsigned-executable-memory": true,
  "com.apple.security.cs.disable-library-validation": true,
  "com.apple.security.device.audio-input": true,
  "com.apple.security.device.camera": true,
};

function printHelp() {
  console.log(
    `T3 Code Antigravity V${PATCH_VERSION} Lossless Patcher (macOS)\n\n` +
      `Usage:\n` +
      `  node patch-t3-antigravity-mac.mjs <status|apply|restore> [options]\n\n` +
      `Options:\n` +
      `  --app <path>              Path to T3 Code .app bundle (auto-detects Nightly & Stable in /Applications)\n` +
      `  --sign-identity <id>      macOS codesigning identity name or SHA-1 (overrides T3_CODESIGN_IDENTITY)\n` +
      `  --allow-adhoc             Explicitly allow ad-hoc signing (\`codesign --sign -\`) if no cert exists\n` +
      `                            (NOT recommended on macOS: changes cdhash on each patch and can stall TCC/FDA)\n` +
      `  -h, --help                Show this help message\n\n` +
      `Environment:\n` +
      `  T3_CODESIGN_IDENTITY      Default codesigning certificate name or SHA-1\n` +
      `  T3_AGY_BACKUP_DIR         Factory backup directory (default: ~/.t3-agy-patch/backups)\n`
  );
}

function detectPatchVersion(text) {
  if (!text) return null;
  const m = PATCH_MARKER_RE.exec(text);
  return m ? Number(m[1]) : null;
}

function formatPatchVersion(ver) {
  return ver === null ? null : `V${ver}`;
}

function defaultMacAppCandidates() {
  const home = os.homedir();
  return [
    "/Applications/T3 Code (Nightly).app",
    "/Applications/T3 Code.app",
    path.join(home, "Applications", "T3 Code (Nightly).app"),
    path.join(home, "Applications", "T3 Code.app"),
  ];
}

function resolveAppPath(explicitApp) {
  if (explicitApp) {
    const resolved = path.resolve(explicitApp);
    if (fs.existsSync(path.join(resolved, "Contents", "Resources", "app.asar"))) {
      return resolved;
    }
    throw new Error(`Could not find Contents/Resources/app.asar inside: ${resolved}`);
  }
  for (const candidate of defaultMacAppCandidates()) {
    if (fs.existsSync(path.join(candidate, "Contents", "Resources", "app.asar"))) {
      return candidate;
    }
  }
  throw new Error(
    'Could not auto-detect T3 Code .app bundle in /Applications. Pass --app "/Applications/T3 Code (Nightly).app".'
  );
}

function parseArgs(argv) {
  let command = "status";
  let appArg = null;
  let signIdentity = null;
  let allowAdhoc = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "apply" || a === "restore" || a === "status") {
      command = a;
    } else if (a === "--app" && i + 1 < argv.length) {
      appArg = argv[++i];
    } else if (a.startsWith("--app=")) {
      appArg = a.slice("--app=".length);
    } else if (a === "--sign-identity" && i + 1 < argv.length) {
      signIdentity = argv[++i];
    } else if (a.startsWith("--sign-identity=")) {
      signIdentity = a.slice("--sign-identity=".length);
    } else if (a === "--allow-adhoc") {
      allowAdhoc = true;
    } else if (a === "-h" || a === "--help") {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return { command, appPath: resolveAppPath(appArg), signIdentity, allowAdhoc };
}

function appPaths(appPath) {
  const contents = path.join(appPath, "Contents");
  const infoPlist = path.join(contents, "Info.plist");
  const asarPath = path.join(contents, "Resources", "app.asar");
  const codeSigDir = path.join(contents, "_CodeSignature");
  let execName = "T3 Code (Nightly)";
  try {
    execName = execFileSync(
      "plutil",
      ["-extract", "CFBundleExecutable", "raw", "-o", "-", infoPlist],
      { encoding: "utf8" }
    ).trim();
  } catch {
    // fallback default
  }
  const mainBinary = path.join(contents, "MacOS", execName);
  return { appPath, contents, infoPlist, asarPath, codeSigDir, mainBinary, execName };
}

// --- ASAR reader / writer (pure Node, zero external deps) ---

function readAsarHeader(asarPath) {
  const fd = fs.openSync(asarPath, "r");
  try {
    const hdr16 = Buffer.alloc(16);
    fs.readSync(fd, hdr16, 0, 16, 0);
    const headerPickleSize = hdr16.readUInt32LE(4);
    const headerStrLen = hdr16.readUInt32LE(12);
    const headerBytes = Buffer.alloc(headerStrLen);
    fs.readSync(fd, headerBytes, 0, headerStrLen, 16);
    const headerSha256 = createHash("sha256").update(headerBytes).digest("hex");
    const header = JSON.parse(headerBytes.toString("utf8"));
    const dataOffset = 8 + headerPickleSize;
    return { header, headerSha256, dataOffset };
  } finally {
    fs.closeSync(fd);
  }
}

function readAsarEntry(asarPath, dataOffset, node) {
  const fd = fs.openSync(asarPath, "r");
  try {
    const size = Number(node.size);
    const offset = Number(node.offset);
    const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, dataOffset + offset);
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

function computeFileIntegrity(buf) {
  const fullHash = createHash("sha256").update(buf).digest("hex");
  const blocks = [];
  if (buf.length === 0) {
    blocks.push(createHash("sha256").update(Buffer.alloc(0)).digest("hex"));
  } else {
    for (let i = 0; i < buf.length; i += BLOCK_SIZE) {
      blocks.push(createHash("sha256").update(buf.subarray(i, i + BLOCK_SIZE)).digest("hex"));
    }
  }
  return { algorithm: "SHA256", hash: fullHash, blockSize: BLOCK_SIZE, blocks };
}

function repackAsarAtomically(sourceAsarPath, targetAsarPath, replacementsMap) {
  const { header, dataOffset } = readAsarHeader(sourceAsarPath);
  const packedFiles = [];
  function collect(node, prefix = "") {
    for (const [k, v] of Object.entries(node.files || {})) {
      const rel = prefix ? `${prefix}/${k}` : k;
      if (v.files) {
        collect(v, rel);
      } else if (v.offset !== undefined && !v.unpacked) {
        packedFiles.push({
          origOff: Number(v.offset),
          origSz: Number(v.size),
          rel,
          node: v,
        });
      }
    }
  }
  collect(header);
  packedFiles.sort((a, b) => a.origOff - b.origOff);

  const tmpBodyPath = `${targetAsarPath}.body.${process.pid}.tmp`;
  const tmpAsarPath = `${targetAsarPath}.new.${process.pid}.tmp`;
  const inFd = fs.openSync(sourceAsarPath, "r");
  const bodyFd = fs.openSync(tmpBodyPath, "w");
  const copyBuf = Buffer.allocUnsafe(BLOCK_SIZE);

  let newOffset = 0;
  try {
    for (const item of packedFiles) {
      const replacement = replacementsMap.get(item.rel);
      if (replacement !== undefined) {
        item.node.size = replacement.length;
        item.node.offset = String(newOffset);
        item.node.integrity = computeFileIntegrity(replacement);
        fs.writeSync(bodyFd, replacement, 0, replacement.length);
        newOffset += replacement.length;
      } else {
        item.node.offset = String(newOffset);
        let remaining = item.origSz;
        let readPos = dataOffset + item.origOff;
        while (remaining > 0) {
          const toRead = Math.min(remaining, copyBuf.length);
          const bytesRead = fs.readSync(inFd, copyBuf, 0, toRead, readPos);
          if (bytesRead <= 0) throw new Error(`Unexpected EOF reading ${item.rel}`);
          fs.writeSync(bodyFd, copyBuf, 0, bytesRead);
          readPos += bytesRead;
          remaining -= bytesRead;
        }
        newOffset += item.origSz;
      }
    }
  } finally {
    fs.closeSync(inFd);
    fs.closeSync(bodyFd);
  }

  const headerJsonBytes = Buffer.from(JSON.stringify(header), "utf8");
  const newHeaderSha256 = createHash("sha256").update(headerJsonBytes).digest("hex");
  const pad = (4 - (headerJsonBytes.length % 4)) % 4;
  const headerPayloadLen = 4 + headerJsonBytes.length + pad;
  const headerPickleLen = 4 + headerPayloadLen;

  const prefixBuf = Buffer.alloc(16);
  prefixBuf.writeUInt32LE(4, 0);
  prefixBuf.writeUInt32LE(headerPickleLen, 4);
  prefixBuf.writeUInt32LE(headerPayloadLen, 8);
  prefixBuf.writeUInt32LE(headerJsonBytes.length, 12);

  const outFd = fs.openSync(tmpAsarPath, "w");
  const bodyInFd = fs.openSync(tmpBodyPath, "r");
  try {
    fs.writeSync(outFd, prefixBuf);
    fs.writeSync(outFd, headerJsonBytes);
    if (pad > 0) fs.writeSync(outFd, Buffer.alloc(pad));
    let pos = 0;
    while (true) {
      const n = fs.readSync(bodyInFd, copyBuf, 0, copyBuf.length, pos);
      if (n <= 0) break;
      fs.writeSync(outFd, copyBuf, 0, n);
      pos += n;
    }
    fs.fsyncSync(outFd);
  } finally {
    fs.closeSync(bodyInFd);
    fs.closeSync(outFd);
    try {
      fs.unlinkSync(tmpBodyPath);
    } catch {}
  }

  const origMode = fs.statSync(targetAsarPath).mode & 0o777;
  fs.chmodSync(tmpAsarPath, origMode);
  fs.renameSync(tmpAsarPath, targetAsarPath);
  return newHeaderSha256;
}

// --- Lexer-aware balanced delimiter scanner (ignores strings/templates/comments) ---

function findMatchingDelimiter(src, openIdx, openChar, closeChar) {
  let depth = 0;
  let i = openIdx;
  const len = src.length;
  while (i < len) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i++;
      while (i < len) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (quote === "`" && src[i] === "$" && src[i + 1] === "{") {
          const endExpr = findMatchingDelimiter(src, i + 1, "{", "}");
          if (endExpr === -1) return -1;
          i = endExpr + 1;
          continue;
        }
        if (src[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl === -1 ? len : nl + 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const endC = src.indexOf("*/", i + 2);
      i = endC === -1 ? len : endC + 2;
      continue;
    }
    if (ch === openChar) {
      depth++;
    } else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function prependPatchMarker(src) {
  if (src.startsWith("#!")) {
    const nl = src.indexOf("\n");
    if (nl !== -1) {
      return src.slice(0, nl + 1) + `${PATCH_MARKER}\n` + src.slice(nl + 1);
    }
  }
  return `${PATCH_MARKER}\n${src}`;
}

// --- Semantic Patch 1: Antigravity server chunk ---

function patchAntigravityServerChunk(src) {
  const existingVer = detectPatchVersion(src);
  if (existingVer !== null) {
    throw new Error(`Antigravity server chunk is already patched (V${existingVer})`);
  }

  const capRe = /const\s+AntigravityProviderCapabilitiesV2\s*=\s*\{/;
  const capMatch = capRe.exec(src);
  if (!capMatch) {
    throw new Error("Semantic anchor not found: const AntigravityProviderCapabilitiesV2 = {");
  }
  const capOpenBrace = capMatch.index + capMatch[0].length - 1;
  const capCloseBrace = findMatchingDelimiter(src, capOpenBrace, "{", "}");
  if (capCloseBrace === -1) {
    throw new Error("Could not balance braces for AntigravityProviderCapabilitiesV2");
  }
  const capBody = src.slice(capOpenBrace, capCloseBrace + 1);
  const baseCapMatch = /\.\.\.([A-Za-z0-9_$]+)\s*,/.exec(capBody);
  if (!baseCapMatch) {
    throw new Error(
      "Could not extract base capabilities identifier from AntigravityProviderCapabilitiesV2"
    );
  }
  const baseCapId = baseCapMatch[1];

  const injectedCapFields =
    `,\n\tthreads: {\n\t\t...${baseCapId}.threads,\n\t\tcanForkThread: true,\n\t\tcanForkFromTurn: true,\n\t\tcanForkWhileSourceRunning: true\n\t},\n\tcheckpointing: {\n\t\t...${baseCapId}.checkpointing,\n\t\tproviderCanRollbackConversation: true\n\t}\n`;

  const patchedCapBody =
    capBody.slice(0, capBody.length - 1).trimEnd() + injectedCapFields + "}";

  let out = src.slice(0, capOpenBrace) + patchedCapBody + src.slice(capCloseBrace + 1);

  const flavorAnchor = 'runtimeHarness: "Antigravity",';
  const flavorIdx = out.indexOf(flavorAnchor);
  if (flavorIdx === -1) {
    throw new Error('Semantic anchor not found: runtimeHarness: "Antigravity",');
  }
  if (out.slice(flavorIdx, flavorIdx + 3000).includes("forkFromTurn:")) {
    throw new Error("Antigravity flavor already defines forkFromTurn; aborting to avoid conflict");
  }

  const forkFromTurnProp =
    `\n\t\tforkFromTurn: {\n` +
    `\t\t\tsupported: (initializeResult) => initializeResult?.agentCapabilities?.sessionCapabilities?.fork != null,\n` +
    `\t\t\tnativeTurnId: (notification) => {\n` +
    `\t\t\t\tif (notification?.update?.sessionUpdate !== "session_info_update") return void 0;\n` +
    `\t\t\t\tconst meta = notification?.update?._meta?.antigravityProxy;\n` +
    `\t\t\t\tconst idx = meta?.endStepIndex;\n` +
    `\t\t\t\tif (typeof idx !== "number" || !Number.isInteger(idx) || idx <= 0) return void 0;\n` +
    `\t\t\t\tconst sid = typeof meta?.sessionId === "string" && meta.sessionId ? meta.sessionId : (typeof notification?.sessionId === "string" && notification.sessionId ? notification.sessionId : null);\n` +
    `\t\t\t\treturn sid ? \`\${sid}:\${idx}\` : String(idx);\n` +
    `\t\t\t},\n` +
    `\t\t\tforkMeta: (nativeId, extra) => {\n` +
    `\t\t\t\tlet expectedSessionId = null;\n` +
    `\t\t\t\tlet stepNum = NaN;\n` +
    `\t\t\t\tif (typeof nativeId === "string") {\n` +
    `\t\t\t\t\tconst colonIdx = nativeId.lastIndexOf(":");\n` +
    `\t\t\t\t\tif (colonIdx > 0) {\n` +
    `\t\t\t\t\t\texpectedSessionId = nativeId.slice(0, colonIdx);\n` +
    `\t\t\t\t\t\tstepNum = Number(nativeId.slice(colonIdx + 1));\n` +
    `\t\t\t\t\t} else {\n` +
    `\t\t\t\t\t\tstepNum = Number(nativeId);\n` +
    `\t\t\t\t\t}\n` +
    `\t\t\t\t} else {\n` +
    `\t\t\t\t\tstepNum = Number(nativeId);\n` +
    `\t\t\t\t}\n` +
    `\t\t\t\tif (!expectedSessionId && typeof extra?.turnId === "string") {\n` +
    `\t\t\t\t\tlet decoded = extra.turnId;\n` +
    `\t\t\t\t\ttry { decoded = decodeURIComponent(extra.turnId); } catch {}\n` +
    `\t\t\t\t\tconst m = /:([A-Za-z0-9][A-Za-z0-9._-]{0,127}):turn:\\d+$/i.exec(decoded);\n` +
    `\t\t\t\t\tif (m) expectedSessionId = m[1];\n` +
    `\t\t\t\t}\n` +
    `\t\t\t\tif (!expectedSessionId && typeof extra?.expectedSessionId === "string" && extra.expectedSessionId) {\n` +
    `\t\t\t\t\texpectedSessionId = extra.expectedSessionId;\n` +
    `\t\t\t\t}\n` +
    `\t\t\t\treturn {\n` +
    `\t\t\t\t\tantigravityProxy: {\n` +
    `\t\t\t\t\t\tcutStepIndex: stepNum,\n` +
    `\t\t\t\t\t\t...(expectedSessionId ? { expectedSessionId } : {}),\n` +
    `\t\t\t\t\t\t...(extra?.isRollback ? { isRollback: true } : {})\n` +
    `\t\t\t\t\t}\n` +
    `\t\t\t\t};\n` +
    `\t\t\t},\n` +
    `\t\t\tforkDropMeta: (dropTrailingUserTurns, isRollback) => ({\n` +
    `\t\t\t\tantigravityProxy: {\n` +
    `\t\t\t\t\tdropTrailingUserTurns,\n` +
    `\t\t\t\t\t...(isRollback ? { isRollback: true } : {})\n` +
    `\t\t\t\t}\n` +
    `\t\t\t})\n` +
    `\t\t},`;

  return prependPatchMarker(
    out.slice(0, flavorIdx + flavorAnchor.length) +
      forkFromTurnProp +
      out.slice(flavorIdx + flavorAnchor.length)
  );
}

// --- Semantic Patch 2: ACP adapter runtimeLayer chunk ---

function patchAcpRuntimeChunk(src) {
  const existingVer = detectPatchVersion(src);
  if (existingVer !== null) {
    throw new Error(`ACP runtimeLayer chunk is already patched (V${existingVer})`);
  }

  const fnAnchor = "function forkFromTurnMetaFor(input)";
  const fnIdx = src.indexOf(fnAnchor);
  if (fnIdx === -1) {
    throw new Error("Semantic anchor not found: function forkFromTurnMetaFor(input)");
  }
  const fnOpenBrace = src.indexOf("{", fnIdx);
  const fnCloseBrace = findMatchingDelimiter(src, fnOpenBrace, "{", "}");
  if (fnCloseBrace === -1) {
    throw new Error("Could not balance braces for forkFromTurnMetaFor");
  }
  const fnBody = src.slice(fnOpenBrace, fnCloseBrace + 1);
  const returnMetaRe = /return\s+input\.flavor\.forkFromTurn\.forkMeta\(ref\.nativeId\);/;
  if (!returnMetaRe.test(fnBody)) {
    throw new Error("Unexpected forkFromTurnMetaFor body shape");
  }
  const nullGuardRe =
    /if\s*\(\s*input\.flavor\.forkFromTurn\s*===\s*void 0\s*\|\|\s*!input\.canForkFromTurn\s*\|\|\s*ref\s*===\s*null\s*\|\|\s*ref\.driver\s*!==\s*input\.driver\s*\|\|\s*ref\.strength\s*!==\s*"strong"\s*\|\|\s*ref\.nativeId\s*===\s*null\s*\)\s*return\s+null;/;
  if (!nullGuardRe.test(fnBody)) {
    throw new Error("Could not match ref null-guard inside forkFromTurnMetaFor");
  }

  const newNullGuard =
    `if (input.flavor.forkFromTurn === void 0 || !input.canForkFromTurn) return null;\n` +
    `\tif (ref === null || ref.driver !== input.driver || ref.strength !== "strong" || ref.nativeId === null) {\n` +
    `\t\tif (typeof input.flavor.forkFromTurn.forkDropMeta === "function") {\n` +
    `\t\t\tconst __extractSid = (t) => {\n` +
    `\t\t\t\tconst nid = t?.nativeTurnRef?.nativeId;\n` +
    `\t\t\t\tif (typeof nid === "string") {\n` +
    `\t\t\t\t\tconst ci = nid.lastIndexOf(":");\n` +
    `\t\t\t\t\tif (ci > 0) return nid.slice(0, ci);\n` +
    `\t\t\t\t}\n` +
    `\t\t\t\tif (typeof t?.id === "string") {\n` +
    `\t\t\t\t\tlet dec = t.id;\n` +
    `\t\t\t\t\ttry { dec = decodeURIComponent(t.id); } catch {}\n` +
    `\t\t\t\t\tconst m = /:([A-Za-z0-9][A-Za-z0-9._-]{0,127}):turn:\\d+$/i.exec(dec);\n` +
    `\t\t\t\t\tif (m) return m[1];\n` +
    `\t\t\t\t}\n` +
    `\t\t\t\treturn null;\n` +
    `\t\t\t};\n` +
    `\t\t\tconst curSid = forkInput.sourceProviderThread?.nativeThreadRef?.nativeId ?? null;\n` +
    `\t\t\tconst targetSid = __extractSid(target);\n` +
    `\t\t\tif (curSid !== null && targetSid === curSid) {\n` +
    `\t\t\t\tconst dropCount = turns.filter((turn) => turn.ordinal > target.ordinal && turn.status === "completed" && __extractSid(turn) === curSid).length;\n` +
    `\t\t\t\tif (dropCount > 0) return input.flavor.forkFromTurn.forkDropMeta(dropCount, false);\n` +
    `\t\t\t}\n` +
    `\t\t}\n` +
    `\t\treturn null;\n` +
    `\t}`;

  const patchedFnBody = fnBody
    .replace(nullGuardRe, newNullGuard)
    .replace(
      returnMetaRe,
      "return input.flavor.forkFromTurn.forkMeta(ref.nativeId, { turnId: target.id });"
    );
  let out = src.slice(0, fnOpenBrace) + patchedFnBody + src.slice(fnCloseBrace + 1);

  const rbErrAnchor = "Cannot roll back ACP provider thread ";
  const rbErrIdx = out.indexOf(rbErrAnchor);
  if (rbErrIdx === -1) {
    throw new Error("Semantic anchor not found: Cannot roll back ACP provider thread");
  }
  const rbStartIdx = out.lastIndexOf("rollbackThread:", rbErrIdx);
  if (rbStartIdx === -1 || rbErrIdx - rbStartIdx > 600) {
    throw new Error("Could not locate rollbackThread: header before anchor");
  }
  const genMatch = /([A-Za-z0-9_$]+)\(function\*\s*\(\)\s*\{/.exec(out.slice(rbStartIdx, rbErrIdx));
  if (!genMatch) {
    throw new Error("Could not capture Effect.gen helper inside rollbackThread");
  }
  const genFn = genMatch[1];
  const genOpenBrace = rbStartIdx + genMatch.index + genMatch[0].length - 1;
  const genCloseBrace = findMatchingDelimiter(out, genOpenBrace, "{", "}");
  if (genCloseBrace === -1) {
    throw new Error("Could not balance braces for rollbackThread generator");
  }

  const rbGenBody = out.slice(genOpenBrace, genCloseBrace + 1);
  const forkSlice = out.slice(genCloseBrace, genCloseBrace + 2500);
  const setMatch = /yield\*\s*([A-Za-z0-9_$]+)\(activeSessionId,\s*forked\.sessionId\)/.exec(
    forkSlice
  );
  if (!setMatch) {
    throw new Error("Could not capture Ref.set helper from adjacent AcpAdapterV2.forkThread");
  }
  const setFn = setMatch[1];

  const nowMatch = /const\s+([A-Za-z0-9_$]+)\s*=\s*yield\*\s*([A-Za-z0-9_$]+);/.exec(rbGenBody);
  if (!nowMatch) {
    throw new Error("Could not capture DateTime.now binding inside rollbackThread");
  }
  const nowFn = nowMatch[2];

  let catchFn = null;
  let logWarnFn = null;
  const catchWarnAnchor1 =
    /([A-Za-z0-9_$]+)\(\(error\)\s*=>\s*([A-Za-z0-9_$]+)\("Could not write the ACP terminal tool launcher\."/.exec(
      out
    );
  if (catchWarnAnchor1) {
    catchFn = catchWarnAnchor1[1];
    logWarnFn = catchWarnAnchor1[2];
  } else {
    const catchWarnAnchor2 =
      /([A-Za-z0-9_$]+)\(\(\)\s*=>\s*([A-Za-z0-9_$]+)\("Could not remove leftover ACP agent temp files\."/.exec(
        out
      );
    if (catchWarnAnchor2) {
      catchFn = catchWarnAnchor2[1];
      logWarnFn = catchWarnAnchor2[2];
    } else {
      const catchCauseAnchor = new RegExp(
        `\\.pipe\\(([A-Za-z0-9_$]+)\\(\\(cause\\)\\s*=>\\s*${genFn.replace("$", "\\$")}\\(function\\*\\s*\\(\\)\\s*\\{\\s*if\\s*\\(\\(yield\\*\\s*[A-Za-z0-9_$]+\\(runtimeTeardownState\\)\\)`
      ).exec(out);
      if (catchCauseAnchor) {
        catchFn = catchCauseAnchor[1];
      }
    }
  }
  if (!catchFn) {
    throw new Error("Could not capture Effect catch helper inside ACP runtimeLayer chunk");
  }
  if (!logWarnFn) {
    const warnFallback = /([A-Za-z0-9_$]+)\(containOrphanRuntime\s*\?\s*"ACP Stop raced/.exec(out);
    if (warnFallback) logWarnFn = warnFallback[1];
  }

  const teardownAnchor = "yield* awaitRuntimeTeardown();";
  const tdIdx = rbGenBody.indexOf(teardownAnchor);
  if (tdIdx === -1) {
    throw new Error("Could not find awaitRuntimeTeardown() inside rollbackThread");
  }

  const warnStmt = logWarnFn
    ? `yield* ${logWarnFn}("Lossless ACP rollback fork rejected; falling back to replacement session.", forkErr);`
    : `console.warn("[t3-agy-patch] Lossless ACP rollback fork rejected; falling back to replacement session:", forkErr);`;

  const losslessRollbackBranch =
    `\n\t\t\t\t\tif (capabilities.checkpointing.providerCanRollbackConversation && capabilities.threads.canForkThread && rollbackInput.target.type === "provider_turn") {\n` +
    `\t\t\t\t\t\tconst targetTurn = rollbackInput.target.providerTurn;\n` +
    `\t\t\t\t\t\tconst ref = targetTurn.nativeTurnRef;\n` +
    `\t\t\t\t\t\tconst __extractSid = (t) => {\n` +
    `\t\t\t\t\t\t\tconst nid = t?.nativeTurnRef?.nativeId;\n` +
    `\t\t\t\t\t\t\tif (typeof nid === "string") {\n` +
    `\t\t\t\t\t\t\t\tconst ci = nid.lastIndexOf(":");\n` +
    `\t\t\t\t\t\t\t\tif (ci > 0) return nid.slice(0, ci);\n` +
    `\t\t\t\t\t\t\t}\n` +
    `\t\t\t\t\t\t\tif (typeof t?.id === "string") {\n` +
    `\t\t\t\t\t\t\t\tlet dec = t.id;\n` +
    `\t\t\t\t\t\t\t\ttry { dec = decodeURIComponent(t.id); } catch {}\n` +
    `\t\t\t\t\t\t\t\tconst m = /:([A-Za-z0-9][A-Za-z0-9._-]{0,127}):turn:\\d+$/i.exec(dec);\n` +
    `\t\t\t\t\t\t\t\tif (m) return m[1];\n` +
    `\t\t\t\t\t\t\t}\n` +
    `\t\t\t\t\t\t\treturn null;\n` +
    `\t\t\t\t\t\t};\n` +
    `\t\t\t\t\t\tconst curSid = rollbackInput.providerThread.nativeThreadRef?.nativeId ?? null;\n` +
    `\t\t\t\t\t\tlet rollbackMeta;\n` +
    `\t\t\t\t\t\tif (flavor.forkFromTurn !== void 0 && ref !== null && ref.driver === driver && ref.strength === "strong" && ref.nativeId !== null) {\n` +
    `\t\t\t\t\t\t\trollbackMeta = flavor.forkFromTurn.forkMeta(ref.nativeId, { turnId: targetTurn.id, isRollback: true });\n` +
    `\t\t\t\t\t\t} else if (typeof flavor.forkFromTurn?.forkDropMeta === "function") {\n` +
    `\t\t\t\t\t\t\tconst targetSid = __extractSid(targetTurn);\n` +
    `\t\t\t\t\t\t\tif (curSid !== null && targetSid === curSid) {\n` +
    `\t\t\t\t\t\t\t\tconst turns = (rollbackInput.providerThreadTurns ?? []).filter((t) => t.providerThreadId === rollbackInput.providerThread.id);\n` +
    `\t\t\t\t\t\t\t\tconst dropCount = turns.filter((t) => t.ordinal > targetTurn.ordinal && t.status === "completed" && __extractSid(t) === curSid).length;\n` +
    `\t\t\t\t\t\t\t\tif (dropCount > 0) rollbackMeta = flavor.forkFromTurn.forkDropMeta(dropCount, true);\n` +
    `\t\t\t\t\t\t\t}\n` +
    `\t\t\t\t\t\t}\n` +
    `\t\t\t\t\t\tif (rollbackMeta !== void 0) {\n` +
    `\t\t\t\t\t\t\tconst forked = yield* ${genFn}(function* () {\n` +
    `\t\t\t\t\t\t\t\tuseProviderThreadIdentity(rollbackInput.providerThread);\n` +
    `\t\t\t\t\t\t\t\tyield* restartRuntimeAfterTeardownIfRequired(rollbackInput.providerThread.appThreadId);\n` +
    `\t\t\t\t\t\t\t\tconst sourceSessionId = yield* nativeThreadId(driver, rollbackInput.providerThread);\n` +
    `\t\t\t\t\t\t\t\tconst mcpContext = yield* readMcpContext(rollbackInput.providerThread.appThreadId);\n` +
    `\t\t\t\t\t\t\t\tprepareTerminalEnvironment(mcpContext);\n` +
    `\t\t\t\t\t\t\t\treturn yield* runtime.forkSession(sourceSessionId, acpMcpActivation(mcpContext), rollbackMeta);\n` +
    `\t\t\t\t\t\t\t}).pipe(${catchFn}((forkErr) => ${genFn}(function* () {\n` +
    `\t\t\t\t\t\t\t\t${warnStmt}\n` +
    `\t\t\t\t\t\t\t\treturn null;\n` +
    `\t\t\t\t\t\t\t})));\n` +
    `\t\t\t\t\t\t\tif (forked !== null) {\n` +
    `\t\t\t\t\t\t\t\trememberTerminalEnvironment(forked.sessionId, yield* readMcpContext(rollbackInput.providerThread.appThreadId));\n` +
    `\t\t\t\t\t\t\t\tyield* ${setFn}(activeSessionId, forked.sessionId);\n` +
    `\t\t\t\t\t\t\t\tyield* setActiveSessionSetup(forked);\n` +
    `\t\t\t\t\t\t\t\tyield* ${setFn}(activeSelection, null);\n` +
    `\t\t\t\t\t\t\t\tyield* ${setFn}(activeInteractionMode, null);\n` +
    `\t\t\t\t\t\t\t\titemIdentityVersion = 2;\n` +
    `\t\t\t\t\t\t\t\tconst rbNow = yield* ${nowFn};\n` +
    `\t\t\t\t\t\t\t\treturn {\n` +
    `\t\t\t\t\t\t\t\t\tproviderThread: {\n` +
    `\t\t\t\t\t\t\t\t\t\t...rollbackInput.providerThread,\n` +
    `\t\t\t\t\t\t\t\t\t\tnativeThreadRef: {\n` +
    `\t\t\t\t\t\t\t\t\t\t\tdriver,\n` +
    `\t\t\t\t\t\t\t\t\t\t\tnativeId: forked.sessionId,\n` +
    `\t\t\t\t\t\t\t\t\t\t\tstrength: "strong"\n` +
    `\t\t\t\t\t\t\t\t\t\t},\n` +
    `\t\t\t\t\t\t\t\t\t\tnativeConversationHeadRef: targetTurn.nativeTurnRef ?? { driver, nativeId: forked.sessionId, strength: "weak" },\n` +
    `\t\t\t\t\t\t\t\t\t\tnativeMetadata: {\n` +
    `\t\t\t\t\t\t\t\t\t\t\t...rollbackInput.providerThread.nativeMetadata,\n` +
    `\t\t\t\t\t\t\t\t\t\t\titemIdentityVersion: 2\n` +
    `\t\t\t\t\t\t\t\t\t\t},\n` +
    `\t\t\t\t\t\t\t\t\t\tstatus: "idle",\n` +
    `\t\t\t\t\t\t\t\t\t\tupdatedAt: rbNow\n` +
    `\t\t\t\t\t\t\t\t\t},\n` +
    `\t\t\t\t\t\t\t\t\tmessages: [],\n` +
    `\t\t\t\t\t\t\t\t\truntimeRequests: []\n` +
    `\t\t\t\t\t\t\t\t};\n` +
    `\t\t\t\t\t\t\t}\n` +
    `\t\t\t\t\t\t}\n` +
    `\t\t\t\t\t}`;

  const patchedRbBody =
    rbGenBody.slice(0, tdIdx + teardownAnchor.length) +
    losslessRollbackBranch +
    rbGenBody.slice(tdIdx + teardownAnchor.length);

  out = out.slice(0, genOpenBrace) + patchedRbBody + out.slice(genCloseBrace + 1);

  const lacksKeptTurnsRe =
    /const\s+nativeSessionLacksKeptTurns\s*=\s*!session\.providerSession\.capabilities\.checkpointing\.providerCanRollbackConversation\s*&&\s*nativeSessionMissesKeptTurns\(projection,\s*providerThread,\s*run\);/;
  if (!lacksKeptTurnsRe.test(out)) {
    throw new Error("Semantic anchor not found: nativeSessionLacksKeptTurns check in runtimeLayer");
  }
  out = out.replace(
    lacksKeptTurnsRe,
    "const nativeSessionLacksKeptTurns = (!session.providerSession.capabilities.checkpointing.providerCanRollbackConversation || providerThread.nativeConversationHeadRef === null) && nativeSessionMissesKeptTurns(projection, providerThread, run);"
  );

  return prependPatchMarker(out);
}

// --- Chunk discovery & syntax verification ---

function locateTargetChunks(asarPath) {
  const { header, headerSha256, dataOffset } = readAsarHeader(asarPath);
  const distFiles = header?.files?.apps?.files?.server?.files?.dist?.files;
  if (!distFiles) {
    throw new Error("Could not find apps/server/dist in app.asar");
  }

  let antigravityChunk = null;
  let acpRuntimeChunk = null;

  for (const [name, node] of Object.entries(distFiles)) {
    if (!name.endsWith(".mjs") || Number(node.size || 0) < 100_000) continue;
    const text = readAsarEntry(asarPath, dataOffset, node).toString("utf8");
    const rel = `apps/server/dist/${name}`;
    if (
      text.includes("AntigravityProviderCapabilitiesV2") &&
      text.includes('runtimeHarness: "Antigravity"')
    ) {
      antigravityChunk = { rel, name, text };
    }
    if (
      text.includes("function forkFromTurnMetaFor(") &&
      text.includes("Cannot roll back ACP provider thread ")
    ) {
      acpRuntimeChunk = { rel, name, text };
    }
  }

  return { headerSha256, antigravityChunk, acpRuntimeChunk };
}

function syntaxCheckJs(label, content) {
  const tmpFile = path.join(
    os.tmpdir(),
    `t3-patch-check-${process.pid}-${Date.now()}-${label}.mjs`
  );
  fs.writeFileSync(tmpFile, content, "utf8");
  try {
    execFileSync(process.execPath, ["--check", tmpFile], { stdio: "pipe" });
  } catch (err) {
    const stderr = err?.stderr ? err.stderr.toString("utf8") : err.message;
    throw new Error(`Syntax check failed for ${label}: ${stderr}`);
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch {}
  }
}

// --- Backup & index helpers ---

function copyDirRecursiveSync(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursiveSync(s, d);
    } else if (entry.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(s), d);
    } else {
      fs.copyFileSync(s, d);
    }
  }
}

function readIndex() {
  const idxPath = path.join(BACKUP_ROOT, "index.json");
  try {
    return JSON.parse(fs.readFileSync(idxPath, "utf8"));
  } catch {
    return { byPatchedHash: {} };
  }
}

function writeIndex(index) {
  fs.mkdirSync(BACKUP_ROOT, { recursive: true });
  const idxPath = path.join(BACKUP_ROOT, "index.json");
  const tmp = `${idxPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(index, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, idxPath);
}

function createFactoryBackup(paths, origHeaderSha256) {
  const dir = path.join(BACKUP_ROOT, origHeaderSha256);
  const manifestPath = path.join(dir, "manifest.json");
  if (fs.existsSync(manifestPath)) {
    return dir;
  }
  const tmpDir = `${dir}.tmp.${process.pid}`;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    fs.copyFileSync(paths.asarPath, path.join(tmpDir, "app.asar"));
    fs.copyFileSync(paths.infoPlist, path.join(tmpDir, "Info.plist"));
    fs.copyFileSync(paths.mainBinary, path.join(tmpDir, paths.execName));
    copyDirRecursiveSync(paths.codeSigDir, path.join(tmpDir, "_CodeSignature"));
    fs.writeFileSync(
      path.join(tmpDir, "manifest.json"),
      JSON.stringify(
        {
          origHeaderSha256,
          execName: paths.execName,
          backedUpAt: new Date().toISOString(),
          sourceApp: paths.appPath,
        },
        null,
        2
      ) + "\n",
      "utf8"
    );
    fs.renameSync(tmpDir, dir);
    return dir;
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

function restoreFromBackupDir(paths, backupDir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(backupDir, "manifest.json"), "utf8"));
  const execName = manifest.execName || paths.execName;
  const binTarget = path.join(paths.contents, "MacOS", execName);

  for (const [srcName, dst] of [
    ["app.asar", paths.asarPath],
    ["Info.plist", paths.infoPlist],
    [execName, binTarget],
  ]) {
    const src = path.join(backupDir, srcName);
    const tmp = `${dst}.restore.${process.pid}.tmp`;
    fs.copyFileSync(src, tmp);
    const mode = fs.statSync(src).mode & 0o777;
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, dst);
  }

  const tmpSig = `${paths.codeSigDir}.restore.${process.pid}.tmp`;
  fs.rmSync(tmpSig, { recursive: true, force: true });
  copyDirRecursiveSync(path.join(backupDir, "_CodeSignature"), tmpSig);
  fs.rmSync(paths.codeSigDir, { recursive: true, force: true });
  fs.renameSync(tmpSig, paths.codeSigDir);
}

function updatePlistIntegrityAtomically(sourcePlistPath, targetPlistPath, newHeaderSha256) {
  const tmpPlist = `${targetPlistPath}.new.${process.pid}.tmp`;
  fs.copyFileSync(sourcePlistPath, tmpPlist);
  try {
    execFileSync(
      "plutil",
      [
        "-replace",
        "ElectronAsarIntegrity.Resources/app\\.asar.hash",
        "-string",
        newHeaderSha256,
        tmpPlist,
      ],
      { stdio: "pipe" }
    );
    const mode = fs.statSync(targetPlistPath).mode & 0o777;
    fs.chmodSync(tmpPlist, mode);
    fs.renameSync(tmpPlist, targetPlistPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPlist);
    } catch {}
    throw err;
  }
}

function resolveSigningIdentity(cliIdentity, allowAdhoc) {
  const explicit = (
    cliIdentity ||
    process.env.T3_CODESIGN_IDENTITY ||
    process.env.T3_AGY_SIGN_IDENTITY ||
    ""
  ).trim();
  if (explicit) {
    return {
      identity: explicit,
      label: explicit === "-" ? "adhoc (explicitly requested)" : explicit,
      source: cliIdentity ? "cli" : "env",
      isStableCert: explicit !== "-",
    };
  }

  try {
    const out = execFileSync("security", ["find-identity", "-v", "-p", "codesigning"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const identities = [];
    const re = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"/gm;
    let m;
    while ((m = re.exec(out)) !== null) {
      identities.push({ sha1: m[1].toUpperCase(), name: m[2] });
    }
    if (identities.length > 0) {
      const preferred =
        identities.find((x) => x.name.startsWith("Apple Development:")) || identities[0];
      return {
        identity: preferred.sha1,
        label: preferred.name,
        source: "keychain-auto",
        isStableCert: true,
      };
    }
  } catch {
    // Keychain query failed
  }

  if (allowAdhoc) {
    return {
      identity: "-",
      label: "adhoc (--allow-adhoc opt-in)",
      source: "allow-adhoc",
      isStableCert: false,
    };
  }

  return {
    identity: null,
    label: "none (no valid codesigning certificate found)",
    source: "missing",
    isStableCert: false,
  };
}

function assertSigningAvailable(signing) {
  if (signing.identity) return;
  throw new Error(
    "No valid macOS code signing certificate found in Keychain.\n\n" +
      "Why ad-hoc signing (`codesign --sign -`) is NOT enabled by default:\n" +
      "  Ad-hoc signatures bind TCC/Full Disk Access permissions to a volatile cdhash.\n" +
      "  After patching, macOS Privacy & Security may still appear enabled while `tccd`\n" +
      "  silently blocks file access and stalls Electron's libuv worker threads.\n\n" +
      "Recommended fix (takes ~30 seconds, permanent):\n" +
      "  1. Open macOS `Keychain Access` -> menu `Keychain Access` -> `Certificate Assistant` -> `Create a Certificate...`\n" +
      "  2. Name: e.g. `T3 Local Codesign`, Identity Type: `Self Signed Root`, Certificate Type: `Code Signing`.\n" +
      "  3. Re-run with `--sign-identity \"T3 Local Codesign\"` (or set `T3_CODESIGN_IDENTITY=\"T3 Local Codesign\"`).\n\n" +
      "If you explicitly accept the ad-hoc TCC trade-off, re-run with `--allow-adhoc`."
  );
}

function isRestrictedEntitlementKey(key) {
  return (
    key === "com.apple.application-identifier" ||
    key === "keychain-access-groups" ||
    key === "aps-environment" ||
    key === "com.apple.security.application-groups" ||
    key.startsWith("com.apple.developer.")
  );
}

function buildSafeEntitlementsObject(factoryBinaryPath) {
  const safe = { ...DEFAULT_SAFE_ENTITLEMENTS };
  if (!factoryBinaryPath || !fs.existsSync(factoryBinaryPath)) {
    return safe;
  }
  try {
    const raw = execFileSync(
      "codesign",
      ["-d", "--entitlements", "-", "--xml", factoryBinaryPath],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    const xmlStart = raw.indexOf("<?xml");
    if (xmlStart === -1) return safe;
    const xml = raw.slice(xmlStart);
    const jsonText = execFileSync("plutil", ["-convert", "json", "-o", "-", "-"], {
      input: xml,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    const parsed = JSON.parse(jsonText);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const filtered = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (!isRestrictedEntitlementKey(k)) {
          filtered[k] = v;
        }
      }
      return {
        ...DEFAULT_SAFE_ENTITLEMENTS,
        ...filtered,
        "com.apple.security.cs.allow-jit": true,
        "com.apple.security.cs.allow-unsigned-executable-memory": true,
        "com.apple.security.cs.disable-library-validation": true,
      };
    }
  } catch {
    // Fall back to default safe Electron entitlements
  }
  return safe;
}

function writeTempEntitlementsPlist(entObj) {
  const tmpPlist = path.join(
    os.tmpdir(),
    `t3-agy-entitlements-${process.pid}-${Date.now()}.plist`
  );
  const xml = execFileSync("plutil", ["-convert", "xml1", "-o", "-", "-"], {
    input: JSON.stringify(entObj),
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
  fs.writeFileSync(tmpPlist, xml, "utf8");
  return tmpPlist;
}

function signAppBundle(appPath, factoryBinaryPath, signing) {
  execFileSync("xattr", ["-cr", appPath], { stdio: "pipe" });
  if (signing.isStableCert) {
    const entObj = buildSafeEntitlementsObject(factoryBinaryPath);
    const tmpEntPlist = writeTempEntitlementsPlist(entObj);
    try {
      execFileSync(
        "codesign",
        [
          "--force",
          "--sign",
          signing.identity,
          "--options",
          "runtime",
          "--entitlements",
          tmpEntPlist,
          appPath,
        ],
        { stdio: "pipe" }
      );
    } finally {
      try {
        fs.unlinkSync(tmpEntPlist);
      } catch {}
    }
  } else {
    execFileSync("codesign", ["--force", "--sign", "-", appPath], { stdio: "pipe" });
  }
  execFileSync("codesign", ["--verify", "--deep", "--strict", appPath], { stdio: "pipe" });
}

function inspectSignature(appPath) {
  let valid = false;
  let verifyDetail = "";
  try {
    execFileSync("codesign", ["--verify", "--deep", "--strict", appPath], { stdio: "pipe" });
    valid = true;
  } catch (err) {
    verifyDetail = (err?.stderr || "").toString("utf8").trim();
  }
  let authority = "unknown";
  let teamId = "not set";
  let designatedRequirement = null;
  try {
    const out = execFileSync(
      "/bin/sh",
      ["-c", 'codesign -dv --verbose=2 "$1" 2>&1', "_", appPath],
      { encoding: "utf8" }
    );
    const authMatch = /^Authority=(.+)$/m.exec(out);
    const sigMatch = /^Signature=(.+)$/m.exec(out);
    const teamMatch = /^TeamIdentifier=(.+)$/m.exec(out);
    authority = authMatch ? authMatch[1] : sigMatch ? sigMatch[1] : "unknown";
    teamId = teamMatch ? teamMatch[1] : "not set";
  } catch {}
  try {
    const drOut = execFileSync("/bin/sh", ["-c", 'codesign -dr - "$1" 2>&1', "_", appPath], {
      encoding: "utf8",
    });
    const drMatch = /^(?:#\s*)?designated =>\s*(.+)$/m.exec(drOut);
    if (drMatch) {
      designatedRequirement = drMatch[1].trim();
    }
  } catch {}
  const usesCdhash = Boolean(designatedRequirement && /\bcdhash\b/.test(designatedRequirement));
  const stableIdentity =
    valid &&
    authority !== "adhoc" &&
    authority !== "unknown" &&
    Boolean(designatedRequirement) &&
    !usesCdhash;
  const requirementKind = !designatedRequirement
    ? "unknown"
    : usesCdhash
      ? "cdhash"
      : "certificate";
  return {
    valid,
    verifyDetail,
    authority,
    teamId,
    designatedRequirement,
    requirementKind,
    stableIdentity,
  };
}

// --- Commands ---

function cmdStatus(appPath, signIdentity, allowAdhoc) {
  const paths = appPaths(appPath);
  if (!fs.existsSync(paths.asarPath)) {
    throw new Error(`app.asar not found at ${paths.asarPath}`);
  }
  const { headerSha256, antigravityChunk, acpRuntimeChunk } = locateTargetChunks(paths.asarPath);
  const srvVersion = detectPatchVersion(antigravityChunk?.text);
  const rtVersion = detectPatchVersion(acpRuntimeChunk?.text);
  const srvPatched = srvVersion !== null;
  const rtPatched = rtVersion !== null;
  const patchVersion =
    srvVersion !== null && srvVersion === rtVersion
      ? formatPatchVersion(srvVersion)
      : srvVersion !== null || rtVersion !== null
        ? `mixed(antigravity=${formatPatchVersion(srvVersion) ?? "none"},acpRuntime=${formatPatchVersion(rtVersion) ?? "none"})`
        : null;
  const upToDate = srvVersion === PATCH_VERSION && rtVersion === PATCH_VERSION;
  const index = readIndex();
  const origHash = index.byPatchedHash[headerSha256] || null;
  const backupDir = origHash
    ? path.join(BACKUP_ROOT, origHash)
    : fs.existsSync(path.join(BACKUP_ROOT, headerSha256, "manifest.json"))
      ? path.join(BACKUP_ROOT, headerSha256)
      : null;
  const sig = inspectSignature(appPath);
  const preferredSign = resolveSigningIdentity(signIdentity, allowAdhoc);

  console.log(
    JSON.stringify(
      {
        appPath,
        patched: srvPatched && rtPatched,
        patchVersion,
        targetPatchVersion: formatPatchVersion(PATCH_VERSION),
        upToDate,
        chunks: {
          antigravity: antigravityChunk
            ? {
                file: antigravityChunk.rel,
                patched: srvPatched,
                patchVersion: formatPatchVersion(srvVersion),
              }
            : null,
          acpRuntime: acpRuntimeChunk
            ? {
                file: acpRuntimeChunk.rel,
                patched: rtPatched,
                patchVersion: formatPatchVersion(rtVersion),
              }
            : null,
        },
        asarHeaderSha256: headerSha256,
        factoryBackup: backupDir && fs.existsSync(backupDir) ? backupDir : null,
        signature: sig,
        signingTarget: {
          identity: preferredSign.identity,
          label: preferredSign.label,
          source: preferredSign.source,
          isStableCert: preferredSign.isStableCert,
        },
      },
      null,
      2
    )
  );
}

function cmdApply(appPath, signIdentity, allowAdhoc) {
  const paths = appPaths(appPath);
  if (!fs.existsSync(paths.asarPath)) {
    throw new Error(`app.asar not found at ${paths.asarPath}`);
  }

  const t0 = Date.now();
  const signing = resolveSigningIdentity(signIdentity, allowAdhoc);
  assertSigningAvailable(signing);

  const curLocated = locateTargetChunks(paths.asarPath);
  if (!curLocated.antigravityChunk) {
    throw new Error("Could not locate Antigravity server chunk inside app.asar");
  }
  if (!curLocated.acpRuntimeChunk) {
    throw new Error("Could not locate ACP runtimeLayer chunk inside app.asar");
  }

  const curSrvVer = detectPatchVersion(curLocated.antigravityChunk.text);
  const curRtVer = detectPatchVersion(curLocated.acpRuntimeChunk.text);

  if (curSrvVer === PATCH_VERSION && curRtVer === PATCH_VERSION) {
    const sig = inspectSignature(appPath);
    const needsResignForStableCert = (!sig.valid || !sig.stableIdentity) && signing.isStableCert;
    if (!needsResignForStableCert) {
      console.log(
        `[t3-agy-patch] Already patched at V${PATCH_VERSION} (header=${curLocated.headerSha256.slice(0, 12)}, sigValid=${sig.valid}, authority="${sig.authority}", stableIdentity=${sig.stableIdentity}). Nothing to do.`
      );
      return;
    }

    const index = readIndex();
    const mappedOrigHash = index.byPatchedHash[curLocated.headerSha256];
    let factoryBinaryPath = null;
    if (mappedOrigHash) {
      const bDir = path.join(BACKUP_ROOT, mappedOrigHash);
      const manifestPath = path.join(bDir, "manifest.json");
      if (fs.existsSync(manifestPath)) {
        try {
          const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
          const candidateBin = path.join(bDir, manifest.execName || paths.execName);
          if (fs.existsSync(candidateBin)) factoryBinaryPath = candidateBin;
        } catch {}
      }
    }

    console.log(
      `[t3-agy-patch] App is already at V${PATCH_VERSION} with "${sig.authority}" signature; re-signing outer bundle with stable certificate "${signing.label}"...`
    );
    signAppBundle(appPath, factoryBinaryPath, signing);
    const newSig = inspectSignature(appPath);
    const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
    console.log(
      `[t3-agy-patch] Re-signed V${PATCH_VERSION} bundle with stable certificate in ${elapsed}s\n` +
        `  app:         ${appPath}\n` +
        `  header:      ${curLocated.headerSha256}\n` +
        `  authority:   ${newSig.authority}\n` +
        `  teamId:      ${newSig.teamId}\n` +
        `  requirement: ${newSig.designatedRequirement}\n` +
        `  codesign:    valid (--verify --deep --strict PASS, stableIdentity=${newSig.stableIdentity})`
    );
    return;
  }
  if (
    (curSrvVer !== null && curSrvVer > PATCH_VERSION) ||
    (curRtVer !== null && curRtVer > PATCH_VERSION)
  ) {
    throw new Error(
      `App has newer patch version (antigravity=${formatPatchVersion(curSrvVer)}, acpRuntime=${formatPatchVersion(curRtVer)}) than script V${PATCH_VERSION}; refusing to downgrade.`
    );
  }

  let origHeaderSha256;
  let sourceAsarPath;
  let sourcePlistPath;
  let antigravityChunk;
  let acpRuntimeChunk;
  let backupDir;
  let upgradedFrom = null;

  if (curSrvVer !== null || curRtVer !== null) {
    const index = readIndex();
    const mappedOrigHash = index.byPatchedHash[curLocated.headerSha256];
    const candidateBackupDir = mappedOrigHash ? path.join(BACKUP_ROOT, mappedOrigHash) : null;
    const backupAsarPath = candidateBackupDir ? path.join(candidateBackupDir, "app.asar") : null;
    const backupPlistPath = candidateBackupDir
      ? path.join(candidateBackupDir, "Info.plist")
      : null;

    if (
      !candidateBackupDir ||
      !fs.existsSync(path.join(candidateBackupDir, "manifest.json")) ||
      !fs.existsSync(backupAsarPath) ||
      !fs.existsSync(backupPlistPath)
    ) {
      throw new Error(
        `Detected existing patch (antigravity=${formatPatchVersion(curSrvVer) ?? "none"}, acpRuntime=${formatPatchVersion(curRtVer) ?? "none"}) without a valid factory backup for header ${curLocated.headerSha256}. Run \`restore\` or reinstall factory app first.`
      );
    }

    upgradedFrom =
      curSrvVer !== null && curSrvVer === curRtVer
        ? formatPatchVersion(curSrvVer)
        : `mixed(${formatPatchVersion(curSrvVer) ?? "none"}/${formatPatchVersion(curRtVer) ?? "none"})`;
    console.log(
      `[t3-agy-patch] Detected ${upgradedFrom} patch; upgrading cleanly to V${PATCH_VERSION} from factory backup ${candidateBackupDir}...`
    );

    const baseLocated = locateTargetChunks(backupAsarPath);
    if (!baseLocated.antigravityChunk || !baseLocated.acpRuntimeChunk) {
      throw new Error(`Factory backup app.asar is missing target chunks: ${backupAsarPath}`);
    }
    if (
      detectPatchVersion(baseLocated.antigravityChunk.text) !== null ||
      detectPatchVersion(baseLocated.acpRuntimeChunk.text) !== null
    ) {
      throw new Error(`Factory backup app.asar appears already patched: ${backupAsarPath}`);
    }

    origHeaderSha256 = baseLocated.headerSha256;
    sourceAsarPath = backupAsarPath;
    sourcePlistPath = backupPlistPath;
    antigravityChunk = baseLocated.antigravityChunk;
    acpRuntimeChunk = baseLocated.acpRuntimeChunk;
    backupDir = candidateBackupDir;
  } else {
    origHeaderSha256 = curLocated.headerSha256;
    sourceAsarPath = paths.asarPath;
    sourcePlistPath = paths.infoPlist;
    antigravityChunk = curLocated.antigravityChunk;
    acpRuntimeChunk = curLocated.acpRuntimeChunk;
  }

  const patchedSrv = patchAntigravityServerChunk(antigravityChunk.text);
  const patchedRt = patchAcpRuntimeChunk(acpRuntimeChunk.text);
  syntaxCheckJs("antigravity-server", patchedSrv);
  syntaxCheckJs("acp-runtime", patchedRt);

  if (!backupDir) {
    backupDir = createFactoryBackup(paths, origHeaderSha256);
  }

  let factoryBinaryPath = null;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(backupDir, "manifest.json"), "utf8"));
    const candidateBin = path.join(backupDir, manifest.execName || paths.execName);
    if (fs.existsSync(candidateBin)) factoryBinaryPath = candidateBin;
  } catch {}

  try {
    const replacements = new Map([
      [antigravityChunk.rel, Buffer.from(patchedSrv, "utf8")],
      [acpRuntimeChunk.rel, Buffer.from(patchedRt, "utf8")],
    ]);
    const newHeaderSha256 = repackAsarAtomically(sourceAsarPath, paths.asarPath, replacements);
    updatePlistIntegrityAtomically(sourcePlistPath, paths.infoPlist, newHeaderSha256);

    signAppBundle(appPath, factoryBinaryPath, signing);
    const sig = inspectSignature(appPath);

    const index = readIndex();
    index.byPatchedHash[newHeaderSha256] = origHeaderSha256;
    writeIndex(index);

    const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
    console.log(
      `[t3-agy-patch] Applied lossless patch V${PATCH_VERSION} in ${elapsed}s\n` +
        (upgradedFrom ? `  upgradedFrom: ${upgradedFrom}\n` : "") +
        `  app:          ${appPath}\n` +
        `  chunks:       ${antigravityChunk.rel}, ${acpRuntimeChunk.rel}\n` +
        `  origHeader:   ${origHeaderSha256}\n` +
        `  newHeader:    ${newHeaderSha256}\n` +
        `  backup:       ${backupDir}\n` +
        `  authority:    ${sig.authority}\n` +
        `  teamId:       ${sig.teamId}\n` +
        `  requirement:  ${sig.designatedRequirement}\n` +
        `  codesign:     valid (--verify --deep --strict PASS, stableIdentity=${sig.stableIdentity})`
    );
  } catch (err) {
    console.error(
      `[t3-agy-patch] Patch failed (${err.message}); auto-rolling back from ${backupDir}...`
    );
    try {
      restoreFromBackupDir(paths, backupDir);
      console.error("[t3-agy-patch] Auto-rollback completed.");
    } catch (rbErr) {
      console.error(`[t3-agy-patch] Auto-rollback error: ${rbErr.message}`);
    }
    throw err;
  }
}

function cmdRestore(appPath) {
  const paths = appPaths(appPath);
  if (!fs.existsSync(paths.asarPath)) {
    throw new Error(`app.asar not found at ${paths.asarPath}`);
  }
  const { headerSha256 } = readAsarHeader(paths.asarPath);
  const index = readIndex();
  const origHash = index.byPatchedHash[headerSha256];
  if (!origHash) {
    const sig = inspectSignature(appPath);
    if (sig.valid && sig.authority.includes("Developer ID Application")) {
      console.log(`[t3-agy-patch] Already at factory Apple signature (${sig.authority}).`);
      return;
    }
    throw new Error(`No factory backup recorded for current app.asar header hash ${headerSha256}`);
  }
  const backupDir = path.join(BACKUP_ROOT, origHash);
  if (!fs.existsSync(path.join(backupDir, "manifest.json"))) {
    throw new Error(`Factory backup directory missing: ${backupDir}`);
  }

  restoreFromBackupDir(paths, backupDir);
  execFileSync("codesign", ["--verify", "--deep", "--strict", appPath], { stdio: "pipe" });
  const sig = inspectSignature(appPath);
  console.log(
    `[t3-agy-patch] Restored factory Apple bundle\n` +
      `  app:       ${appPath}\n` +
      `  backup:    ${backupDir}\n` +
      `  authority: ${sig.authority}\n` +
      `  teamId:    ${sig.teamId}\n` +
      `  codesign:  valid (--verify --deep --strict PASS)`
  );
}

try {
  const { command, appPath, signIdentity, allowAdhoc } = parseArgs(process.argv.slice(2));
  if (command === "apply") cmdApply(appPath, signIdentity, allowAdhoc);
  else if (command === "restore") cmdRestore(appPath);
  else cmdStatus(appPath, signIdentity, allowAdhoc);
} catch (err) {
  console.error(`[t3-agy-patch] ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
