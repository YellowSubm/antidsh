---
name: dsh-worker
description: >-
  Delegate bounded coding, debugging, and test-iteration tasks from Antigravity
  (Neon) to live DeepSeek Harness (dsh Desktop / dsh) sessions via antidsh
  with cache-warm reuse, event-driven waiting, and auto-review presets.
  Activate when delegating work to DeepSeek / dsh, managing multi-lane
  execution, or reviewing dsh output.
---

# DSH Worker Delegation (`antidsh`)

Orchestrate **DeepSeek (`deepseek-flash`)** inside the user's live `dsh Desktop` / `dsh` process while keeping Antigravity's context clean and DeepSeek's prefix cache warm (~97%–99% hit rate).

## 1. Session Setup & Workspace Discipline

1. **Reuse warm sessions**: Call `dsh_session(action="list")` (filter with `workspace_id` or `running_only` when needed) and reuse the active session for the same repository/subsystem. Use `dsh_session(action="fork", at_seq=...)` only to branch off a clean checkpoint.
2. **Keep parallel worktrees inside the main Workspace**: Call `dsh_session(action="workspaces")` to find the main repo's `workspace_id`, create lane sessions with `workspace_id` (not the temporary worktree `cwd`), and name the target git worktree path inside the prompt. Creating sessions with a worktree `cwd` spawns unwanted sidebar projects.
3. **Configure model & permissions for unattended runs**: Call `dsh_session(action="catalog")` to inspect live models and presets. For unattended coding/test runs, pass `permission_preset="auto"` (Auto Review) on `dsh_session(action="create")` or `dsh_session(action="configure", session_id=...)`.

## 2. Bounded Prompts

Include four items in every `dsh_send` prompt:
- **Goal**: Concrete change or fix for this step.
- **Scope**: Exact allowed directories/files (`owned_paths`) and branch/worktree path.
- **Verification**: Exact test, lint, and build commands to run and report.
- **Stop condition**: Stop and report if blocked on permissions or ambiguous requirements.

## 3. Event-Driven Tracking (Zero Polling)

After dispatching with `dsh_send(session_id, prompt, mode="queue", wait_ms=0)` (save `cursor_before`), pick the matching branch:

- **Branch A — Short single task (≤ 2 min)**: Pass `wait_ms=15000` on `dsh_send`, or call `dsh_wait(session_id, after_seq=cursor_before, timeout_ms=110000)`.
- **Branch B — Orchestrator has local work to do**: Keep working locally and piggyback `dsh_inspect(session_id, view="summary", after_seq=cursor_before)` between local steps.
- **Branch C — Long or multi-lane wait (default for unattended runs)**: Run the zero-token event watcher in the background (`WaitMsBeforeAsync=500`, `BypassSandbox=true`) and end the turn to wake immediately (< 1s) when any lane hits `idle` or `input-required`:
  ```powershell
  C:\Users\GeFan\.gemini\config\plugins\antidsh\bin\antidsh-watch.cmd --timeout 1800 <sid1>:<cursor1> <sid2>:<cursor2>
  ```
  - Pass each lane's initial `cursor_before` so the watcher returns the complete turn reply across slices.
  - Pure-MCP fallback (when shell commands outside sandbox are unwanted): call `dsh_wait(session_ids=[...], after_cursors={...}, timeout_ms=110000)` directly or inside a `flash_lite` MCP subagent.

## 4. Handling `input-required`, Failures, and Review

- **`input-required`**: Read `pending_context` first. If DeepSeek triggered a redundant probe outside its scope, call `dsh_control(action="cancel")` and steer it forward. If genuine human approval/input is needed, pause that lane, tell the user what is waiting in `dsh`, and drop that `session_id` from subsequent `antidsh-watch` runs while keeping other lanes moving.
- **Retryable failure** (`failure.retryable === true`, e.g. HTTP 502/429/timeout): Call `dsh_control(action="continue")` to resume the same cached session.
- **Code-as-truth review**: Read `latest_reply` (`final` > `progress`) + `dsh_inspect(view="diff", cwd=...)` (or local `git diff`) and independent verification outputs before accepting. Prose summaries and self-written mocks can hide bugs; send crisp line-referenced feedback back to the same session when fixes are needed.
