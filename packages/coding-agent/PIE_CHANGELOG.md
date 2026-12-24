# Pie changelog

## [Unreleased]

### Breaking Changes

- `bg_run` requires `timeoutSeconds`. Pass `0` to run without a timeout.
- `pi.appendUsage` now takes `{ kind, provider, model, usage, note? }` instead of positional arguments, matching upstream's extension API.

### Added

- Native subagents and agy ACP sessions with HTTP MCP support can send a progress report or question to the main session with `send_parent_message` before finishing.
- `/swarm <objective>` coordinates named native agents with channel-aware handoffs, saved sessions, read-only verification, model changes, forks, dependent tasks and optional Git worktrees or independent clones. Waiting releases execution slots without model polling.
- Swarm supports unlimited wakeups and broadcasts, deterministic stall checks, explicit recovery and group stop. The TUI shows Overview, Board, Members and Graph with post links and timeline replay.
- Swarm ships six guides, a unified `swarm` tool, numbered groups, cross-channel handoffs, direct helpers, outcome plans and an optional narrator. Teams start directly.
- `swarm_finish` checks verifier reports against current Git workspace contents. `/swarm status` and `/swarm triage [member]` show progress and offer targeted intervention after missed handoffs or repeated tool failures.
- Built-in `agy` subagent type and `backend: agy-acp` profiles, with streamed text/thinking, saved sessions, task tracking, cancellation, and timeouts. All agy profiles run `agy acp --dangerously-skip-permissions` and can edit files and run commands without approval. Native subagent permissions stay unchanged. With agy 1.5.0 or later, `steer_subagent` and `/agents` → **Send steering** can guide a running agent in the same ACP session.
- Session-owned cron notifications with descriptions, `schedule_create`/`schedule_delete` tools, durable schedules, and injected follow-up messages that trigger a turn when idle. Cron work appears as `Cron` rows in the shared Background panel.
- Searchable **Compaction model** picker in `/settings`, with a **Follow current model** choice and persistent configuration.
- Built-in `compact-model` plugin with a `compactModel` setting for using a separate model for manual and automatic compaction, preserving the default summary behavior and falling back on failure.
- Replaceable `retry` plugin that owns automatic retry while loaded, retrying every failed turn except context overflow, continuing output-limited responses, nudging empty ones, supporting a per-session subagent policy through a system-prompt matcher, and adding `/retry status|reset`. Adapted from pi-retry.
- `pi.setNativeRetryEnabled()` extension action, so a plugin that owns retry can disable the built-in agent-turn scheduler without patching private methods.
- Browser Web UI (`apps/web`): multi-workspace sessions with one agent RPC process per workspace, streaming chat, tool cards, extension dialogs, and an event-by-event trajectory ledger.
- `bg_run` accepts `taskId` and `Agent` accepts `task_id` to keep a linked task's status in step with a background job or a single delegated run. Both reject tasks that are not pending, and blocked tasks are rejected before the work starts
- `Agent` and `TaskExecute` accept `timeout_seconds` for each subagent. The default is 1,800 seconds after leaving the queue, and `0` disables the deadline. On timeout, Pie cancels the run and reports the failure to the parent.
- Background jobs and subagents send the parent an actionable notice after five minutes without observable progress. A notice wakes an idle parent or queues a follow-up, and the work stays active for inspection.
- Added extension UI requests to `RpcClient.onEvent()` and `RpcClient.respondExtensionUI()` for RPC hosts that implement custom dialog interfaces.
- Added **Watchdog model** to `/settings`, persisted as `watchdogModel` in `settings.json` and applied to the next private decision. It overrides the optional `model` in `pi-continue-watchdog.json`; both accept a thinking-level suffix and default to the main session model when unset.
- Subagent panel rows and completion notifications show current/max turns before elapsed time.
- Added a floating task-details view when opening a Todo item in the TUI.
- Added the continue watchdog as a built-in extension: after a run settles and stays idle for ten seconds it asks the model in a private forked session whether to continue or stop, then continues in the main session within a shared budget. It is off by default and enabled per session with `/lock-continue-watchdog`; `/unlock-continue-watchdog` never aborts a running continuation. See [Continue watchdog](docs/continue-watchdog.md)
- `/fork-sub <task>` starts a background worker with the current branch's history. `/fork-sub-nohis <task>` starts with a fresh conversation. Both keep the main session active and report back through `/agents`.
- `/settings` now offers **Swarm coordinator model**, **Swarm member model** and a natural-language **Swarm model pool** without manual settings JSON editing. The coordinator uses the pool preferences and live model IDs when assigning tasks. A per-member request can override the default for just that subagent. Running members can switch models without losing their transcript, workspace or task.
- A Swarm member that exhausts its five model retries now waits for a coordinator decision. The task remains assigned, mentions do not restart it, and the coordinator can switch model, retry the same model or retire the member.
- Swarm shows assignments, handoffs, changed files and outcomes directly in the conversation. Overview shows goals, member states, elapsed time, task dependencies and linked agents or background jobs.
- Saved child sessions stay resident between assignments. Swarm wakeups reuse the native session and `Agent.resume` can reuse a live agy ACP process. Idle sessions release their execution slot and close with the parent.
- `/swarm <objective>` keeps a persistent user goal across phase changes. Delivery requires completed tasks and an independent check of the final outcome. Idle coordinators receive progress-based reminders. Use `/swarm goal`, `/swarm pause` and `/swarm resume` to manage the goal.

### Changed

- Swarm coordinator plans proceed directly to assignment by default. The coordinator asks for confirmation only when the user explicitly requests approval before execution.
- Synced Pi upstream through `e2e2288af` (SDK 1.10.0), preserving Pie's workflow plugins, combined panels and responsive floating-widget visibility.
- Installation, updates, release metadata and project links now use the renamed `chocotan/pie` GitHub repository.
- Todo keeps its task status order and removes the oldest completed tasks above ten records while preserving unfinished work. The combined Background panel retains the existing subagent completion cleanup.
- Background shell jobs and subagents share one `Background` floating panel, with `BG`/`Agent` labels, a combined five-row limit, and shared overflow and dismissal. All entries sort strictly by start time, newest first; `/jobs`, `/agents`, `bg_status`, and `list_subagents` follow the same time order.
- The default model prompt asks Pie to track tasks and dependencies for multi-step work and delegate suitable independent work.
- Background shell jobs now send a notice every five minutes without output, up to four notices per job. New output restarts the countdown without resetting the notice count; the job and its completion notification are unaffected by the cap.
- Compaction summaries now include how long they took.
- Tool and thinking headers, user messages, and subagent rows show their time on the right edge (`HH:MM` today, `Nh ago`/`Nd ago` earlier); subagent panel rows and details pair the start time with the elapsed time.
- Changed thinking and tool rows: a thought stays collapsed with a one-line preview of its latest content while it streams, one click anywhere in an expanded tool or thought collapses it while a drag still selects text, and user messages, assistant messages, thinking headers, and tool headers show when they happened (`HH:MM` for today, `Nh ago` or `Nd ago` for earlier days).
- Todo and the combined Background floating panel each show at most five items, with a view-all entrance for the remaining records.
- The right-hand floating widget stack hides automatically when its width exceeds 60% or its full height exceeds 50% of the terminal. It returns when space permits, preserving manually closed panels; detail overlays and other dialogs are unaffected.
- Background task and subagent completion notifications now show compact, expandable status summaries instead of transport type names and raw JSON.
- Background task and subagent completion notifications now steer active runs so the parent can adapt its next step, and `steeringMode` defaults to `all` so simultaneous steering messages are delivered in one model request.
- `/swarm graph` draws assignments, handoffs, returns and verification reports in one chronological diagram. Crowded teams can page through member columns while keeping the coordinator and timeline visible. Narrow terminals show text routes.
- `/swarm` opens Board with one line per post in chronological order. Click a row to expand or collapse its full text. `/swarm overview`, `/swarm members` and `/swarm graph` remain available as explicit views.

### Fixed

- Swarm coordinators retain all tools enabled in the main session and can work directly. Swarm tools require an explicit user `/swarm` command; agent delegation and board tools cannot activate the mode. Restart, reload and `/swarm stop` leave Swarm tools disabled until the user enables them again.
- Swarm tracks posts read through channel filters and lookups. Waiting uses the saved cursor even when a model supplies a stale post number.

- Swarm ignores old token limits and keeps member usage in the child transcript. Cached input and other token counts can no longer stop a group or prevent new runs.
- Swarm accepts coordinator context for new members and explicit `inherit` for ordinary tasks. New independent workspaces include local OpenSpec documents and allow reading trusted skills through the parent.
- Esc cancellation now forms a shared submission barrier: Enter and Alt+Enter wait for the active abort to settle instead of leaving new messages stranded in steering/follow-up queues, including with custom editors, retry cancellation, and repeated Esc presses.
- Duplicate idle reports and presentation-only messages preserve the continue watchdog countdown. Redundant idle reports from other sessions also preserve a private decision already in progress.
- Continue watchdog now tracks activity only in the current process and no longer reads or writes `PI_EXTENSION_UTILS_PROCESS_DOMAIN`. This removes the startup failure `Continue watchdog process domain failed (CONNECTION_UNAVAILABLE)` after a stale declaration survived in a shell or tmux server.
- Subagents that reach their turn limit are now asked to wrap up and get ten more turns to return a final answer; only then are they stopped. A wrap-up that finishes is reported as `Subagent wrapped up at turn limit`.
- Subagent provider failures are retried in the same child session up to five times with 1, 2, 4, 8, and 16 second delays. The run is marked failed only after every retry fails.
- Built-in background, task, and subagent schemas use the coding agent's TypeBox `StringEnum` again after the upstream pi-ai helper moved to pi-schema, so the coding-agent build succeeds.
- Restored `truncateMiddle` for inherited and returned subagent text after an upstream refactor removed the helper while its subagent callers remained, which stopped source checkouts from starting.
- Fixed the `ask_user_question` terminal panel covering conversation messages. It now appears in the editor area below the chat, with its height limited to 12 lines.
- Time labels in tool and thinking headers, appended message times, and user messages now end one column short of the right edge, so the fullscreen auto scrollbar no longer hides their last digit.
- Settled tool rows keep their rendered lines when the transcript only re-evaluates their spacing; the spacing was applied on every frame and invalidated every row's cache, so long transcripts re-rendered continuously.
- The transcript caches whether a child's rendered lines are blank per rendered array instead of scanning every line of every row on every frame; at 8000 rows a frame dropped from about 4ms to under 1ms.
- Streaming thinking and answer text now redraw at most every 100ms instead of rebuilding the accumulated Markdown on every delta.
- Settled tool rows, assistant messages, and user messages reuse their rendered lines across frame redraws instead of re-measuring the whole transcript every frame; spinners and streaming content still redraw.
- Restored tool calls that never recorded a result no longer keep their spinner running; the 80ms timer re-rendered the whole transcript and pinned a CPU core in long sessions.
- Thinking headers now end their time on the same right column as tool headers.
- Fixed subagent turn-limit stops and their cancellation diagnostics being displayed as red execution errors, while preserving the existing abort and completion notification flow.

## [0.1.1]

### Added

- Interactive startup offers to import Pi's `models.json` when Pie has none; importing requires confirmation and never overwrites an existing file.
- Replaceable built-in `/usage` dashboard, adapted from pi-usage, with day, week, month, all-time and calendar views of recorded tokens and costs.
- Replaceable background shell tools with bounded logs, process-tree cleanup, completion notifications and a top-right floating panel, adapted from pi-background-tasks.

### Fixed

- Startup now uses a two-row block-letter PIE logo.
- Todo and Subagents retain up to five visible entries and hide only overflow, including when all work has finished.

## [0.1.0]

### Added

- Replaceable built-in Todo, Subagent and structured user-question plugins.
- Floating task and subagent panels with independent child conversation views.
- Purpose-based tool titles, animated loading dots and colored completion dots.
- Clickable tool titles and hover feedback, including a transparent-theme fallback.

### Changed

- Pie uses the `pie` command and `.pie` global/project configuration directories.
- Pie has its own version, startup wordmark and update source.
- Tool output stays selectable; full commands and arguments remain available on expansion.

Pie is based on Pi by Mario Zechner. Upstream SDK packages and their release history retain their original authorship and versions.
