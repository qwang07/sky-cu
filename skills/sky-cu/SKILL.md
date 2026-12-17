---
name: sky-cu
description: Operate macOS desktop apps safely through the local sky-cu MCP bridge (Codex Sky Computer Use) with per-app fail-closed policy intersection, structured batch actions, native in-memory screenshots, and ownership-verified session release. Use when inspecting or interacting with native macOS desktop applications.
---

# Sky CU (`sky-cu`)

`sky-cu` exposes 11 structured MCP tools over a local Unix-socket daemon (`list_apps`, `inspect_app`, `screenshot`, `click`, `type_text`, `press_key`, `scroll`, `batch`, `wait_for`, `release`, `status`) with zero Codex model token usage and no arbitrary JS execution.

## Standard Workflow

1. **Check status or allowed running apps first**:
   - Call `status` (does not start Sky) or `list_apps` (returns only allowed, running apps).
   - Never guess bundle IDs or assume an app is authorized.
2. **Inspect before acting**:
   - Call `inspect_app({ app_id })` to read the accessibility tree and obtain a fresh `snapshotId`.
   - Pass that `snapshot_id` whenever an action targets `element_index`.
3. **Prefer `batch` for multi-step sequences in one app**:
   - Combine 2–20 sequential steps (`click`, `type_text`, `press_key`, `scroll`, `sleep`, plus at most one `inspect_app` and one `screenshot`) into a single `batch` call to minimize round trips.
   - Use `ctrl`, `super` (aliases `cmd` and `command`), `alt`, or `shift` as `press_key` modifiers, as in `super+n`.
   - Reuse `snapshot_id` across multiple `element_index` clicks only on static controls (e.g. calculator keypad, static form fields). Split into a new `inspect_app` when dialogs, tabs, or dynamic lists change.
   - Never place `element_index` after `verify: true`, `scroll`, `inspect_app`, or `screenshot`.
   - End with `inspect_app` if you want `batch` to issue a new `snapshotId`.
4. **Always call `release` when finished**:
   - Call `release` at the end of a desktop task so the isolated `codex app-server` process group terminates and cleans up its run-scoped `tmp/run-<uuid>` directory.

## Policy & Error Handling

- **Fail-closed default**: Unconfigured apps return `POLICY_DENIED`. Do not edit `~/.config/sky-cu/policy.json` manually; ask the user to authorize the app explicitly via the CLI:
  - Read-only: `sky-cu policy set <bundleId> read-only` (add `--screenshot=true` to allow screenshots)
  - Interactive: `sky-cu policy set <bundleId> interactive`
  - Revoke immediately (cancels queued and in-flight work): `sky-cu policy set <bundleId> deny`
- **`STALE_SNAPSHOT`**: Call `inspect_app` again to obtain a fresh `snapshotId`.
- **`OUTCOME_UNKNOWN`**: A write may already have occurred. **Never blindly replay** the write or batch — call `inspect_app` or `screenshot` first to inspect the real UI state.
- **`USER_INTERRUPTED`**: The user explicitly stopped the session. Stop desktop actions immediately and report to the user.
