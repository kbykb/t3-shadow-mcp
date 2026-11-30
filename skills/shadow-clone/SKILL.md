---
name: shadow-clone
description: Shadow-clone warm T3 Code threads or delegated subagents into parallel branches sharing full hot memory (`native_fork`), and rewind (SL rollback) off-track turns via `t3-shadow` MCP.
---

# Shadow Clone & Lossless SL Rollback (`t3-shadow` MCP)

Use the `t3-shadow` MCP tools (`shadow_list_checkpoints`, `shadow_fork_batch`, `shadow_rollback`, `shadow_cleanup`) whenever:
1. **Parallel Fan-Out from Warm Memory**: A main thread or delegated subagent (`thread:delegated-task:...`) has already explored a large codebase, long logs, or complex design context, and you want 2+ parallel branches to split work from that exact hot memory without paying cold-start token/time cost or degrading into lossy summaries.
2. **SL Rollback (Rewind Off-Track Turns)**: A subagent or branch went down a dead end or polluted its recent turns with noisy output, and you want to rewind its hot memory back `N` turns (or to a specific checkpoint) before re-prompting cleanly.

## Prerequisites
- Requires `t3-shadow-mcp` registered as an MCP server and a running local T3 Code server (`server-runtime.json`).
- Works with stock T3 Code out of the box (zero T3 source modifications):
  - **Claude Code & Codex**: 100% lossless `native_fork` and `checkpoint.rollback`.
  - **Antigravity**: works on stock T3 Code (falls back to `portable_context` summary handoff with an explicit warning); achieves 100% lossless `native_fork` and step-level rollback when paired with an Antigravity lossless `session/fork` proxy/patch.

## Standard Workflows

### Workflow 1: Parallel Shadow-Clone Fan-Out
1. **Inspect source (optional, or when forking from a historical turn)**:
   Call `shadow_list_checkpoints({ threadId: "<sourceThreadId>" })` to verify the thread has a forkable run and pick a specific `runId` or `checkpointId` if you do not want `latest_stable`.
2. **Spawn staggered clones**:
   Call `shadow_fork_batch`:
   ```json
   {
     "sourceThreadId": "<main-or-delegated-thread-id>",
     "sourcePoint": { "type": "latest_stable" },
     "staggerMs": 1800,
     "branches": [
       { "title": "Clone A: Backend audit", "prompt": "..." },
       { "title": "Clone B: Frontend audit", "prompt": "..." }
     ]
   }
   ```
   - Inspect each returned branch's `transferMode`: `"native_fork"` confirms 0-handoff hot-memory cloning; `"portable_context"` emits a `warning`.
   - Keep `staggerMs >= 1500` (default `1800`) when cloning providers sensitive to concurrent cold-start races (such as Antigravity `postAuthInit`).
3. **Collect results**:
   Forked branches do **not** auto-wake the parent thread. Use `t3_thread_wait({ threadId })` + `t3_thread_read({ threadId })` on each branch to harvest results.
4. **Clean up the sidebar**:
   After collecting results, ALWAYS call `shadow_cleanup({ threadIds: ["<cloneA>", "<cloneB>"] })` to archive completed clones so they do not clutter the T3 Code sidebar.

### Workflow 2: Lossless SL Rollback (Rewind Subagent or Branch)
1. **Inspect checkpoints**:
   Call `shadow_list_checkpoints({ threadId: "<targetThreadId>" })` to see `turnsFromLatest`, `checkpointId`, and `userPromptPreview`.
2. **Rewind hot memory**:
   Call `shadow_rollback`:
   ```json
   {
     "threadId": "<targetThreadId>",
     "lastNTurns": 1,
     "restoreFiles": false
   }
   ```
   (Or specify an explicit `checkpointId` instead of `lastNTurns`.)
3. **Continue cleanly**:
   Send your revised prompt via `t3_thread_send` — the agent retains all prior hot memory while discarding the rewound turn(s).

## Hard Safety Rules
- **Read-only / research / audit clones**: Safe to share the source working directory directly.
- **Code-writing clones**: `thread.fork` inherits the source thread's checkout directory (it does NOT auto-create a fresh git worktree). Before parallel clones edit code, you MUST either:
  1. Enforce **strict non-overlapping file/directory sharding** in each branch's prompt, OR
  2. Instruct each editing clone to switch into its own git worktree (`t3_worktree_handoff`) before modifying files.
- **Rollback safety**: Keep `restoreFiles: false` (the default) whenever rolling back a delegated subagent or shared-workspace branch so T3 does not reject the rollback (`SHARED_WORKSPACE_RESTORE_MESSAGE`) or overwrite sibling branches' edits.
- **Model overrides**: When setting `branches[i].model`, choose a model on the **same** provider instance; switching providers forces lossy `portable_context`.
