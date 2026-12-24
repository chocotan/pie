# Pie built-in plugins

Pie ships task tracking, subagents, background shell jobs and cron notifications, structured user questions, Ponytail and a usage dashboard as built-in plugins. The terminal provides a rounded composer and dismissible Todo and Background panels stacked at the top right. It is a fork of [Pi](https://github.com/earendil-works/pi), originally created by Mario Zechner; the original MIT license is preserved.

## Configuration directory

Global configuration and runtime data live directly under `~/.pie`, with no `agent` subdirectory:

- `auth.json`, `models.json`, `settings.json`, `keybindings.json`
- `extensions/`, `skills/`, `prompts/`, `themes/`, `agents/`
- `sessions/`, `subagents/` and `swarm/`

Project configuration lives in `<cwd>/.pie`. The workspace remains the session's current directory. Previous Pi and pi-ext directories are not automatically copied or loaded.

Override the directory with `PIE_CODING_AGENT_DIR`; override session storage with `PIE_CODING_AGENT_SESSION_DIR`. Old command names, directory names, and directory override variables have no compatibility fallback.

Reference documentation copied from upstream may still use `pi`, `~/.pi/agent`, `.pi`, `PI_CODING_AGENT_DIR`, or `PI_CODING_AGENT_SESSION_DIR`. Use the corresponding Pie command and locations above. SDK imports and internal npm package names remain `@earendil-works/*`; the package author remains Mario Zechner.

Run from a source checkout after installing dependencies with `npm install --ignore-scripts`:

```sh
./pi-test.sh
```

The CLI binary is only `pie`. The source helper keeps its `pi-test.sh` filename. See the [root README](../../../README.md#run-from-source) for source setup and local package installation. Upstream installers and upstream npm releases do not install this fork.

## Provider configuration

Run `/login` to configure a supported subscription or API key, then `/model` to choose a model. Provider API-key environment variables also work. Credentials are stored in `~/.pie/auth.json`; compatible endpoints and custom model definitions belong in `~/.pie/models.json`. Opening `/model` reloads that configuration.

See [Providers](providers.md) for authentication, [Models](models.md) for compatible endpoints and local models, and [Custom Providers](custom-provider.md) for extension-based integrations. Keep credentials private.

## Enable, disable, or replace plugins

Built-ins load by default in the CLI:

- `builtin:tasks`
- `builtin:subagents`
- `builtin:ask-user-question`
- `builtin:ponytail`
- `builtin:usage`
- `builtin:background`
- `builtin:retry`
- `builtin:compact-model`

Disable individual plugins in `~/.pie/settings.json`:

```json
{
  "extensions": ["-builtin:subagents", "-builtin:ask-user-question"]
}
```

`--no-extensions` disables built-in plugins as well. `-e builtin:tasks` explicitly loads a built-in. A file or package plugin registering a conflicting tool or command replaces the corresponding replaceable built-in, using the existing resource loader diagnostics.

The SDK follows the existing built-in extension pattern: add the factories explicitly to a `DefaultResourceLoader`, then bind extensions before running. Exports include `tasksExtension`, `createSubagentsExtension`, and `createAskUserExtension`.

## First-start model import

When interactive startup finds no Pie `models.json` but detects Pi's model configuration, it asks whether to import it. The prompt shows source and destination paths. Confirmation copies only `models.json` with private permissions; existing Pie files are never overwritten. Skip or Escape continues startup. Headless, help, version and model-list commands never prompt. Pi's `~/.pi/agent/models.json`, `~/.pi/models.json`, or an explicit `PI_CODING_AGENT_DIR` may be used as the import source; normal Pie operation still reads only `.pie`.

## Todo

Tools: `TaskCreate`, `TaskList`, `TaskGet`, `TaskUpdate`.

Tasks start as `pending`; use `in_progress` during work and `completed` only once the work is complete. `status: "deleted"` deletes a task. Dependencies must exist and cannot form a cycle. A blocked task cannot enter progress or complete. Metadata merges; a null value deletes that metadata key.

State is stored as session custom entries and reconstructed from the active branch. Tree navigation restores the tasks belonging to that point; compaction does not erase the task state. In-memory sessions remain in memory.

`/tasks` and `/todos` open the floating Todo panel in the TUI and show task details in other modes. The panel appears at the top right when tasks exist without taking keyboard focus. The panel stays hidden when the task list is empty; the automatic size limits below can also hide it temporarily. Lists show at most five entries, ordered as in progress, pending, then completed. When more than ten records exist, the oldest completed tasks are removed and their dependency links are cleared. Unfinished tasks are never removed automatically; overflow remains accessible with `view all` when more entries exist than the panel shows. It shows task subjects; click a task for its saved requirements or `[x]` to close. Task updates do not reopen a dismissed panel; `/tasks` reopens it.

## Subagents

Tools:

- `Agent`: start a bounded delegated run, defaulting to `worker`. Pass `task_id` to link a pending task to the run.
- `list_subagents`: available definitions and session runs.
- `get_subagent_result`: retrieve a run, optionally joining it.
- `steer_subagent`: guide a running agent. Native agents receive messages at a tool boundary.
- `stop_subagent`: stop queued or running work, or retire a waiting Swarm member.
- `TaskExecute`, `TaskOutput`, `TaskStop`: connect a task with an `agentType` to a delegated run.

In a TUI or RPC session, start a worker directly while keeping the current conversation open. Omit the task to enter it in a prompt. Cancelling the prompt starts nothing.

- `/fork-sub Check the proposed fix against the earlier test output` copies the current branch through the last complete exchange, including tool results. The history is fixed when you submit the command, even if the worker queues.
- `/fork-sub-nohis Review src/parser.ts for empty input` starts a fresh conversation with only the new task. Include all necessary context in the task.

Both commands use the native worker profile, the current project directory and the parent's permitted tools. They share files with the parent. Inspect, steer or stop the worker with `/agents`. Results return to the parent automatically. `/fork` still switches the foreground conversation to a new branch.

TUI and RPC sessions default to background execution and receive completion notifications. Print and JSON invocations default to foreground execution; they cannot leave a child running after their process exits. Set `run_in_background: false` explicitly to join an Agent run. Four runs execute concurrently; additional runs queue. For native agents, the default turn limit is 30; at the limit the subagent is asked to wrap up and gets ten more turns to return a final answer before it is stopped. Native-agent provider failures are retried up to five times with 1, 2, 4, 8, and 16 second delays; the run is marked failed only after every retry fails. Errors, cancellation, or truncated output do not complete linked tasks.

`Agent` and `TaskExecute` accept `timeout_seconds`, with a default of 1,800 seconds per subagent. The clock starts when the subagent leaves the queue and includes tool execution and provider retries. Set `timeout_seconds: 0` for unlimited runtime. On timeout Pie cancels the run, returns its latest available text with the timeout error, and returns a linked task to `pending`. Background runs send their usual completion notification to the parent.

After five minutes without model output or tool progress, Pie sends the parent an inactivity notice with the subagent ID and the last known activity. In TUI and RPC it starts a turn if the parent is idle or queues a follow-up if it is busy. There is one notice per quiet period, including for runs with `timeout_seconds: 0`. The run stays active so the parent can inspect it and decide how to proceed.

Blocking `get_subagent_result` and `TaskOutput` calls also return the current state when the subagent reports inactivity. `TaskOutput` has its own wait timeout in milliseconds. It defaults to 30,000 and accepts up to 600,000. `block: false` or `timeout: 0` returns current state immediately.

Each native subagent uses its own `AgentSession`, inherits the parent's selected model and reasoning level unless overridden, and can only use parent-provided coding tools. Calls go through the parent's tool hooks. `researcher` and `reviewer` are instructed not to write but can run shell commands. `verifier` is restricted to the parent's built-in `read`, `grep`, `find` and `ls` plus native communication tools. It cannot run a test command or delegate. This is a tool boundary, not an operating-system sandbox. When the user asks for a particular model for one subagent, `Agent` and `TaskExecute` accept `model` for that run; resume a settled agent with `model` to continue it on another model.

Runs belong to the parent session. In a saved session, waiting Swarm members and completed agents release their execution slots but keep their child sessions in memory. Address the same member or use `Agent.resume` to reuse its session. A fresh assignment creates a different child. Idle children consume memory and do not poll the model. A change of native profile, working directory or trust can require reopening the transcript. Explicit stops and removal of the last retained run for a transcript release its resources. Quit, reload, session replacement and tree navigation close idle sessions and stop active work. Unfinished restored runs are marked interrupted. Saved child sessions can be continued with `Agent.resume`; in-memory runs cannot be resumed after disposal. Results stored in parent records are bounded to 32KiB; saved child sessions retain the complete transcript. `inherit_context` passes at most 50KiB of text history and omits image attachments.

Ordinary native subagent usage is recorded through `pi.appendUsage()` once. Swarm members keep provider usage in their own transcripts. Pie does not add their tokens or costs to the parent session totals. Provider billing still applies.

The `Agent` tool row shows its invocation description rather than listing prompt, model, and execution options. Result queries use the saved run's description; expand either row to inspect all parameters. Subagents and shell jobs share one `Background` panel below Todo. Each row has an `Agent`, `BG`, or `Cron` label, a description, and a status icon. Agent and shell rows show start time and elapsed time; agent rows also show current/max turns, and cron rows show their expression. All entries sort by start time, newest first, regardless of status or type. Empty lists stay hidden; the panel has one close button, and either `/agents` or `/jobs` reopens it. Tool calls stay on separate rows. Click an agent row to open its own conversation, including instructions, Thinking, tool calls, and answers; close or press Escape to return to the parent. The combined list shows at most five rows, with a `view all` entrance for the remaining entries; smaller terminals show fewer. The overflow list preserves agent result, stop and steering actions. `/agents` and `list_subagents` also sort all agents by start time, newest first. Above ten subagent records, the oldest successful completions are removed from the active list. Running, queued and unsuccessful runs are preserved, along with the latest run for each live agy ACP process. Cleanup is saved on the session branch; it does not delete child-session files or change recorded usage. `/agents` retains result, stop, and steering actions.

### Messages to the parent

Native children and agy sessions with HTTP MCP support can call `send_parent_message({ message: "Which API version should I use?" })` before finishing. Pie supplies the sender ID and profile. The visible `pie.subagent-message` steers a busy parent at a tool boundary or starts a turn when idle. Treat it as a child report. Sending returns immediately and leaves the task active. The usual completion notice still follows.

For a two-way exchange, start the child in the background. While the child is running, the parent can reply with `steer_subagent({ agent_id: "<sender ID>", message: "Use v2" })`. If the child finishes first, continue its saved session with `Agent.resume`.

### Swarm

Swarm tools start disabled. In a saved TUI or RPC session, only a user `/swarm` command enables them; tool calls, ordinary `Agent` runs and `TaskExecute` cannot start Swarm. `/swarm <objective>` asks the main agent to coordinate named native members. Optional templates include `/swarm investigate <problem>`, `/swarm implement <change>` and `/swarm write <topic>`. Bare `/swarm` enables the tools and opens Board without starting a goal or model turn. The board belongs to the parent session. A new objective does not free previous names. Use a new session for a separate board.

#### Final goal and phases

`/swarm <objective>` saves the user's final goal on the session branch. `swarm` actions `title` and `plan` can change the current phase while preserving that goal. `/swarm overview` and `/swarm status` show both. For an older conversation, use `/swarm goal <full outcome>` to establish the goal explicitly. Pie cannot infer it from a prior phase title.

| Command | Effect |
|---|---|
| `/swarm goal` | Show the full goal, status and blocker without starting a model turn |
| `/swarm goal <new outcome>` | Replace the goal with a new ID and start a fresh acceptance period |
| `/swarm pause` | Suspend new dispatch and automatic continuation. Already running workers can finish their current assignments |
| `/swarm resume` | Continue the same open goal after a pause, blocker or restart |
| `/swarm stop` | Stop the team and end the goal without recording success |

The coordinator records stages and dependencies in Todo. Tasks created while the goal is active count toward delivery, including the final acceptance step. Earlier tasks and tasks created while paused are excluded. An idle coordinator gets a continuation request when no worker is making progress and the goal remains open. A repeated idle response with no new progress yields a warning instead of a polling loop. Reopening the session alone does not launch workers. To continue, use `/swarm resume`.

Both `swarm_finish` and a direct `[done]` require completed stages, current workspace checks and independent acceptance of the user goal. The verifier uses the same `goal_id` from status on `review` and `verify`, cites a current author post and describes the results against each requirement. A later author result invalidates the verdict. The verifier judges the evidence. Pie checks its provenance and freshness and does not independently compute project metrics. A `[blocked]` outcome preserves the unfinished goal. Low-level teams created without a goal retain their original workspace checks.

The main conversation shows who assigned each brief, handed off work, changed the plan or model, verified a result, paused, stopped or finished. Each Swarm row includes a short summary and a post number when available. Click its heading to expand. Waiting and completion rows list files changed by successful `edit` and `write` calls during that activation. Shell-only changes are visible when workers report them. Display entries are saved with the conversation and never request a model turn or add text to model context. Addressed posts still wake recipients as usual.

`/swarm` opens Board, a list of posts. `/swarm overview` puts the goal, session task progress and assignments first. Each member shows its current task, state, elapsed time, active tool and latest board reference when available. Elapsed time covers the current activation, excludes queued time and freezes on settlement. A linked task supplies the title, followed by the outcome plan or the original brief as fallbacks. `/swarm graph` shows assignments, handoffs and returns together in board order. Read down the member columns. Each row starts with the clickable post number. A dot marks the sender and arrowheads point to the addressed members. Dashed arrows show direct returns to the coordinator, the assigning member or a peer who previously handed work over. A return describes the direction of a message and does not imply acceptance. `Verified` and `Rejected` identify verifier reports. On narrow screens each step names its sender and recipients inline.

Graph shows only the sequence. When the participants exceed the available width, click `[◀]` or `[▶]` beside the member page number, or press Alt+Left / Alt+Right or Ctrl+Left / Ctrl+Right. Each page keeps the coordinator column when present and shows the same posts in the same order. The `…` column represents off-page members. The summary identifies the off-page endpoint, and a route with both ends off-page appears as text. Click the post number to see the full message. Plain Left and Right still control replay. Use `/swarm overview` for task dependencies, executors and background jobs. `T2 ← T1` means T2 depends on T1. Independent agents and shell jobs appear under Unbound. Only the active session's jobs are shown.

`/swarm board`, `/swarm members`, `/swarm overview` and `/swarm graph` open the corresponding tab. Board shows one line per post in chronological order, with local time, post number, author and preview. Newest posts appear at the bottom. Click a row to expand the full message or click it again to collapse. Ctrl+O toggles the selected post or the first visible one. Clicking a reference to another post still jumps to it.

Tab and Shift+Tab switch views, `#` followed by the post number and Enter jumps to a post, and clicking a reference does the same. Left and right step through actual post numbers, End returns to live updates, and Escape closes the overlay. Replay reconstructs assignments and handoffs from posts up to the selected point. Live job states, elapsed time and later assignments stay out of replay. Repeated handoffs keep their own rows. A count such as `×2` marks a repeated route. Channel management events are visible on Board. RPC shows a roster and recent-post preview. Viewing does not change cursors or invoke a model.

To change a running Swarm, send the coordinator a normal message in the same session. For example, “Add a researcher to investigate caching. Post the evidence to the board and revise the plan before changing any code.” Ask the coordinator to relay scope changes to affected workers. Workers started with `/fork-sub` or `/fork-sub-nohis` report to the parent and have no board tools.

`/swarm status` shows current members without starting a turn. The coordinator evaluates evidence, allocates work and reports results. It retains every tool enabled in the main session and can inspect files, edit code, run commands and use plugins directly. It chooses direct work or delegation and keeps one writer per area. The default is to report the plan and start ready work in the same turn. The coordinator handles scope and permission choices within the request without seeking confirmation unless the user explicitly requests it. Existing session permissions still apply. Delivery or a recorded blocker ends coordinator mode; `/swarm stop` also disables Swarm tools. For instance, these two calls start two authors and a verifier.

```json
{ "action": "add", "name": "parser", "brief": "Post test evidence to @audit", "tasks": ["Own page breaks", "Own headers"] }
```

```json
{ "action": "add", "name": "audit", "role": "verifier", "brief": "Review both authors and verify the workspace" }
```

`tasks` supplies individual assignments. `n` makes numbered copies of one brief. `@parser` reaches `parser-1` and `parser-2` unless there is an exact match. Four child runs can work at once. Waiting releases the slot. Workers can add helpers with a subset of their tools and manage only their own helpers. A verifier cannot delegate. `swarm({action:"status"})` lists `working`, `waiting`, `stopped` or `killed` and the underlying `run_status`. `Agent` also accepts a `swarm` name for a single assignment.

Use a unique lowercase name beginning with a letter, followed by letters, digits or hyphens (40 characters total). `coordinator`, `all` and the local `monitor` are reserved. `narrator` and `narrator-N` identify optional summary members. A member's prompt is its public brief. `Agent` accepts `task_id` for an unblocked pending task. `TaskExecute({ task_ids: ["1", "2"], swarm: true })` assigns members `task-1` and `task-2` using each task's `agentType`. In-batch dependencies start automatically after successful prerequisites, in any input order. Dependencies outside the batch must already be complete. Queued dependents do not take running slots. Sleeping keeps a linked task in progress; normal completion releases dependents. Failure or cancellation does not complete the task.

Choose the Swarm coordinator and member defaults in `/settings`. **Swarm model pool** accepts natural-language preferences such as `默认模型用 Z，复杂任务用 A，前端任务用 B，决策用 C，简单任务用 D`. The coordinator reads the rules and matches them to IDs from `swarm({action:"models"})` when assigning work. User requests for a named model take priority. No settings.json editing is required. The coordinator model is applied when a new `/swarm <objective>` starts. Other members use the member model unless an explicit `model`, a saved member model or a profile definition takes precedence.

A user request such as “use provider/model for parser” makes the coordinator pass that model to the member. The coordinator can call `swarm_model` at any time. During generation, only the provider request is interrupted. Tool work already in progress finishes, then the next model request uses the new model. The member ID, transcript, workspace and task remain the same. When a member exhausts its five retries, it stays in `waiting` with `waiting_for_model: true`. Its task remains assigned and dependencies remain blocked. Mentions do not restart it. The coordinator chooses `swarm_model` to resume on another model, `swarm_recover({member:"parser"})` to retry the same model, or `swarm_kill` to stop it. The main session receives a decision notice and keeps running.

- `post_message({ text: "@verifier retest #5", request_id: "retest-5" })` appends evidence. An optional request ID deduplicates posts by author. `@name` and `@all` notify other members; `@coordinator` sends a short pointer to the main session. Check `pending` and `undelivered`; accepting a notification does not mean it has been read. A normal final answer with no post in this activation is posted to the coordinator automatically.
- `read_board({})` reads the next page. For `#5`, use `{ since: 4, limit: 1 }`. A lookup that skips unread posts does not acknowledge them. `swarm_status` reports the board head, member IDs, models, status and cursors.
- The coordinator or a member calls `swarm_wait({})` alone. Pie uses the saved read position and ignores legacy `since` values. A matching post blocks sleep both at the request and on finalization. After `DONE` and settlement the member releases its slot, timeout and activity timer. A mention resumes its saved session with the same agent ID. Set `mentions_only: false` to wake on any other author's ordinary post. A direct name can also resume a settled member with a saved transcript. Check prior side effects before asking interrupted members to continue.
- `stop_subagent` retires a waiting member. Its name cannot be reused. Reload preserves waiting members; interrupted active work needs explicit review. No model polls the board.

#### Channels and recovery

The coordinator creates a channel with `swarm({ action: "channel", op: "create", channel: "ui", topic: "Layout" })`. Add members with `channels: ["ui"]` to put their brief there. The first active subscription is their default destination. Helpers inherit their creator's channels unless specified. The coordinator can archive channels and manage all subscriptions. Workers can subscribe or unsubscribe themselves and their own helpers. The older `swarm_channel` tool remains available to the coordinator.

`main` is shared. The coordinator, monitor and narrator see all channels. Other members normally see `main`, subscribed channels and posts naming them. Mentions cross channels. `@#ui` calls subscribers and observers, `@all` calls everyone, and `@#main` is rejected. An unknown or archived channel mention wakes nobody. `read_board({channel:"ui"})` and `read_board({channel:"*"})` can inspect history from the beginning. Only returned posts count as read. Skipped visible posts stay unread, and the next unfiltered `read_board({})` skips posts already returned. `read_board({status:true})` inspects live members. Use unfiltered reads to catch up before waiting.

Numbered posts live in `~/.pie/swarm/<session-id>/board.jsonl`, the roster and cursors in `members.json`, and the board identity in `swarm.json`. Writes take a local lock; stale writers are rejected. Reload before retrying a stale operation. Keep one active writer per session. Channels filter board tools, not access to the filesystem. Do not put secrets in briefs or board messages.

After a restart or reload, saved Swarm state is retained but its tools and monitor stay disabled. Reopen the saved parent conversation with `pie --resume`, then use `/swarm resume` for an open goal or `/swarm` to enable the board without starting a goal. Inspect status and prior side effects before resuming work. The coordinator can call `swarm_recover({})` to redeliver unread matching posts to waiting members with the current tool permissions. `swarm_recover({ member: "parser" })` can continue an interrupted or failed member with a saved transcript. No external file watcher runs; the log does not guarantee exactly-once execution of model actions. An unstarted job with no transcript needs a new assignment.

#### Member management

- `swarm_model({})` lists available model IDs and the configured natural-language model pool. `swarm_model({ member: "parser", model: "provider/model" })` changes only parser. A running request switches at the next provider request. A member waiting for a model decision resumes immediately. Check `model`, `desired_model`, `applied_model`, `waiting_for_model` and `error` with `swarm_status`.
- `Agent({ swarm: "parser-test", fork: "parser", prompt: "Verify #5" })` copies a saved waiting or completed member's history to a new transcript. The new member gets its own identity, tools and cursors. Omit `resume` and `inherit_context` when forking another member.
- `fork: "coordinator"` branches the saved history before the active tool batch, including previous tool results. `inherit_context: true` on its own copies up to 50 KiB of conversation text. Setting both includes history once. `fork: "."` is treated as an omitted fork.
- `/swarm stop [name]` stops a member or the whole group. The coordinator can call `swarm_kill({ member: "parser" })` or specify `"all"`. Ordinary subagents and shell jobs are unaffected.
- Ordinary and Swarm runs accept `workspace_mode: "inherit"` (the default shared cwd). In trusted Git projects, named Swarm members can use `share` for a worktree or `branch` for an independent clone. Both start at committed HEAD on `pie-swarm/<agent-id>` under the board's `workspaces/` directory. At creation Pie copies missing standard OpenSpec configuration, proposals, designs, task lists and specs from the local `openspec/` directory. Existing checkout files are preserved. Resume does not refresh the snapshot.
- File and shell calls still go through parent hooks. The `read` tool can access trusted skills from the package, the agent directory, `~/.agents/skills` and the project's `.agents/skills` and `.pie/skills`. Edits and writes stay in the checkout. Replacement tools are rejected. Shell commands are not sandboxed. Stopping **never deletes** a checkout or merges work. Inspect the reported workspace, review and integrate changes, then remove it manually.

#### Delivery and Overview

Start a `verifier` with `workspace: "inherit"` for work by authors. The author runs tests and posts results. The verifier calls `swarm({action:"review", name:"parser-1"})`, reads the latest evidence returned by the tool and inspects files at the returned path. When the coordinator authors the work, it posts its evidence and the verifier uses `name:"coordinator"` to review the main workspace. It submits `swarm({action:"verify", passed:true, evidence:5, check:"Reviewed the parser and test output in #5"})`. Use `passed:false` for failures. The report names the workspace, evidence post and checks. An ordinary post cannot stand in for a verifier report.

The coordinator calls `swarm_finish({summary:"…"})`. It refuses unfinished work and requires a current passing report for each author workspace. Shared workspaces need one combined review. For a research-only team without a managed goal or a verifier, worker evidence is sufficient. The host compares Git HEAD, index, working files and non-ignored untracked files at review, report and delivery. A change requires a fresh review. Each check reads the working files. Split indexes, submodules and nested repositories are unsupported. Outside Git the report is marked unversioned and new posts from the reviewed author require another review. Changes on disk outside Git cannot be detected automatically. Reviewers must assess test coverage and outcomes themselves. The host does not run tests on their behalf.

A successful finish posts `[done]` to the board. A coordinator posting `[done]` directly goes through the same checks. An explicit `blocker` records `[blocked]` as incomplete. Both stop monitoring and retain workspaces. Use `/swarm stop` to retire members separately.

`swarm` action `plan` writes `plan.json` with a goal and one to six outcome groups. The optional narrator can only inspect the board, wait and publish a cited `view.json` through action `view`. Both files are limited to 64 KiB. The terminal displays local screenshot paths and captions from `Screenshot: <absolute path> | <caption>` lines under `artifacts/<member>/` in the board directory. It does not execute HTML or fetch images.

#### Monitoring

Swarm imposes no cumulative or per-member wake limit and no cooldown on `@all`. Old session counters are ignored. Repeated request IDs still deduplicate posts.

`/swarm monitor on` and `/swarm monitor off` control the local monitor. Every three minutes it checks for stalled handoffs while the coordinator and workers are idle. It addresses one member per warning and escalates an unanswered reminder to the coordinator. It retries every three quiet checks up to three times and sleeps after five quiet checks outside an active reminder sequence. A coordinator `[done]` or `[blocked]` stops monitoring until another brief or `[task]`. Checks use no model. Delivering a warning can wake its recipient.

`/swarm triage [member]` shows the latest stall, member state and unread handoffs. Select a session to inspect, send a targeted reminder, recover an interrupted run or missed handoff, or stop the member. Three consecutive failures of the same tool also produce a single warning. After a reload the coordinator may need a fresh turn to resume a member with current tool permissions.

### Agent definitions

Built-in profiles: `worker`, `researcher`, `reviewer`, `verifier`, `agy`.

User definitions: `~/.pie/agents/*.md`. Trusted project definitions: `.pie/agents/*.md`. Project definitions override user and built-in names only in a trusted project.

```markdown
---
name: docs-reviewer
description: Review documentation for technical errors
tools: [read, bash]
model: openai/gpt-6.1-sol
thinking: high
---
Review the delegated documentation without changing files.
Return actionable findings with file references.
```

`model` and `thinking` are optional. Tools are coding-tool names; the parent loadout remains the upper bound. An empty list disables coding tools; native communication tools are separate. Orchestration tools are excluded to prevent recursive delegation.

### agy ACP subagents

Install `agy` on `PATH` and sign in with `agy login`. Use the built-in `agy` type to launch an ACP subagent over stdio.

```json
{
  "subagent_type": "agy",
  "prompt": "Inspect the failing build and report the cause",
  "run_in_background": false,
  "timeout_seconds": 300
}
```

Tasks can use `agentType: "agy"` with `TaskExecute`. Queuing, background completion, inactivity notices, result queries, explicit stops, session shutdown, and timeouts follow the same lifecycle as native agents. Text and thinking stream into the child detail view; the Background panel shows tool activity. Pie saves text and thinking in a child transcript, bounds the returned answer to 32KiB, and retains the ACP session ID for `Agent.resume` when the parent session is persistent. After a successful turn the ACP process and its stdio connection remain open. Use the latest completed run ID in `Agent.resume` to send another prompt to that process. Starting a separate agy agent creates a separate process and conversation. Idle processes do not count toward the four execution slots. Use `stop_subagent` to close one explicitly. If it exited while idle, Pie starts a replacement and asks it to load the saved session. This requires the server to support `session/load`.

agy uses its own authenticated account, default model, reasoning level, and tools. Optional `model` is an agy model ID from `agy models`, independent of Pie's catalog. Optional `thinking` selects agy's advertised `thought_level`; unsupported values return an error. Omit these fields to use agy's current defaults. Pie keeps its system prompt private. `inherit_context` passes the same bounded text history as native delegation.

When agy advertises HTTP MCP support, Pie attaches a local `pie_parent` server to new and loaded ACP sessions. It exposes only `send_parent_message` and accepts up to 8,192 characters per message. Each ACP process has its own loopback endpoint and access token. The endpoint accepts messages only during an active prompt and closes with the ACP process. Without HTTP MCP support, agy can still receive steering and return its final result.

Pie runs `agy acp --dangerously-skip-permissions` for every agy profile, including custom profiles. **agy can edit files and run commands directly without asking for approval.** If agy still sends `session/request_permission`, Pie automatically selects an allow option from agy or cancels the request if none is available. Pie shows no approval dialog. agy's local tools bypass Pie's tool hooks, tool restrictions, and sandbox replacements. Disabling ACP client filesystem and terminal capabilities does not restrict those tools. Native subagent permissions stay unchanged.

With agy 1.5.0 or later, use `steer_subagent` or `/agents` → **Send steering** to guide a running agent. Pie sends another `session/prompt` with the same `sessionId` while the original prompt is still running. Steering never cancels or restarts the run or launches another agent. `steer_subagent` returns as soon as Pie submits the message. Pie waits for all prompt responses before marking the run complete. agy decides when to process the message and makes no guarantee about tool boundaries.

`max_turns` remains unsupported because ACP does not expose agy's internal model-turn count. Use `timeout_seconds` to limit runtime. agy owns provider retries. Pie does not add token/cost usage for these runs because this bridge does not receive provider usage.

Custom agy profiles use `backend: agy-acp` in the same trusted definition locations:

```markdown
---
name: agy-reviewer
description: Review a change through agy ACP
backend: agy-acp
---
Review the delegated change without editing files. Return verified findings.
```

Optional `model` and `thinking` select agy settings. `tools` is rejected for ACP profiles because agy controls its own tool set.

## Ask user

Tool: `ask_user_question`. Use a `questions` array even for one question:

```json
{
  "questions": [
    {
      "header": "Approach",
      "question": "Which implementation should we use?",
      "options": [
        { "label": "Small patch (Recommended)", "description": "Reuse existing components" },
        { "label": "Refactor", "description": "Replace the underlying structure" }
      ]
    }
  ]
}
```

Supports 1–4 questions with 2–4 options each, multi-select, a built-in `Type something.` row, cancellation, and single-select Markdown previews. Do not author `Other`, `Type something.`, or `Next` options. Header limit: 16 characters. Label limit: 60 characters.

TUI questionnaires stay below the conversation, limited to 12 lines instead of covering messages. Wide views place options and previews side by side; narrow views stack them. Free-text input uses the native input component and preserves the host's cursor and keybindings. RPC uses select/input dialogs. Non-interactive modes leave the tool inactive; a direct call without UI returns an error stating that the user never saw the questions. Cancellation is not approval.

The schema, validation, normalization, response format, and RPC behavior are adapted from [rpiv-ask-user-question](https://github.com/juicesharp/rpiv-mono/tree/2d88b79c08ce19ffeecbe85d5ee1071046b708c0/packages/rpiv-ask-user-question). The view is adapted to this fork's native components and keybindings. The [MIT notice](third-party/rpiv-ask-user-question-LICENSE) is included. No rpiv-config or internationalization dependency is required.

## Ponytail

The replaceable `ponytail` plugin injects a "lazy senior dev" instruction overlay: it asks for the smallest change that fully solves the task and a short, plain answer. `/ponytail` reports or changes the mode (`off`, `lite`, `full`, `ultra`; default `full`), and `/ponytail-review`, `/ponytail-audit`, `/ponytail-gain`, `/ponytail-debt`, and `/ponytail-help` run the bundled skills. The active mode is stored in the session, the status line shows it unless `hideStatus` is set, and the default mode and startup behavior come from `~/.pie/ponytail/config.json` or the `PONYTAIL_DEFAULT_MODE`, `PONYTAIL_QUIET_STARTUP`, and `PONYTAIL_HIDE_STATUS` environment variables.

It is adapted from [@dietrichgebert/ponytail](https://github.com/DietrichGebert/ponytail) 5.1.0, with its [MIT attribution and port notes](third-party/ponytail/NOTICE.md) preserved, including the unverified benchmark figures in the gain skill. Disable it with `-builtin:ponytail` or replace it with another plugin registering `/ponytail`.

## Retry

The replaceable `retry` plugin owns automatic retry while it is loaded. It retries every failed assistant turn except context overflow, which compaction handles. A response cut off at the output token limit is continued, and a turn that ends with no usable output is nudged once.

`retry.enabled` (default true) is the master switch; it is also what the RPC `set_auto_retry` command toggles. With it off, no automatic retries, continuations, or nudges run. The plugin disables Pie's built-in agent-turn scheduler through `pi.setNativeRetryEnabled(false)`, so exactly one backoff schedule owns a failure. Provider request retries and compaction retries are unaffected, and `retry.provider.*` still applies.

Configure the schedule under `pieRetry` in `~/.pie/settings.json` (project settings override matching global values):

```json
{
  "pieRetry": {
    "baseDelayMs": 2000,
    "maxDelayMs": 60000,
    "multiplier": 2,
    "maxRetriesAtMaxDelay": 3,
    "maxContinuations": 10,
    "retryContinuations": true,
    "retryEmptyStop": true,
    "messageFreeRetries": false,
    "subagents": {
      "enabled": true,
      "maxRetriesAtMaxDelay": 3,
      "match": { "systemPromptRegex": [{ "pattern": "<active_agent name=\"[^\"]+\"/>", "flags": "" }] }
    }
  }
}
```

`baseDelayMs` is the first retry delay, `multiplier` grows it, `maxDelayMs` caps it, and `maxRetriesAtMaxDelay` stops the loop after that many failures at the cap. `maxContinuations` bounds output-limit continuations; `retryContinuations` and `retryEmptyStop` disable those two behaviors. Invalid values are ignored with a warning.

`messageFreeRetries` (default false) keeps upstream's one hidden `Retry the previous request.` message. Set it to true to omit the failed response from the model projection with a durable `context_edit` instead, so the provider receives the same request again. The failed attempt stays in the session transcript in both modes.

`subagents.match.systemPromptRegex` selects a separate retry policy for sessions whose effective system prompt matches any rule. Every schedule field above can be overridden under `subagents`, and `subagents.enabled: false` lets a matched session keep Pie's built-in scheduler instead. Omitted fields inherit the main policy, a project matcher list replaces the global one, and an invalid rule is ignored with a warning rather than matching every session.

Permanent failures (invalid key, unknown model) and quota, session-limit, or budget exhaustion are retried like any other error, but their first notice states that the retry cannot succeed until the underlying problem is fixed. `maxRetriesAtMaxDelay` keeps that bounded.

`/retry` retries the last failure manually, `/retry status` prints per-category counters, the active policy, and the retry mode, and `/retry reset` clears them. While a backoff is pending the footer shows the attempt and remaining delay; new input or a session shutdown cancels it.

Context overflow is never retried in place: compaction reduces the context and retries once. Providers strip a failed assistant turn from the request payload, so in the default mode the retry re-sends the same request with one hidden message; with `messageFreeRetries: true` the failed response is removed from the model projection instead. Either way the failed attempt stays in the session file.

Subagent children do not load built-in extensions, so the matcher normally selects ordinary sessions; a child created by an extension that itself loads this plugin is matched by its own system prompt. The port is adapted from [pi-retry](https://github.com/monotykamary/pi-retry) 0.11.2; its [MIT notice and the list of deliberate differences](third-party/pi-retry/NOTICE.md) are included. Disable it with `-builtin:retry` or replace it with another plugin registering `/retry`.

## Compaction model

The `compact-model` plugin lets manual `/compact`, automatic threshold compaction, and context-overflow recovery use a separate summary model. Open `/settings` → **Compaction model** to select an available model or **Follow current model**. The selection is saved globally and applies to the next compaction without reloading; trusted project settings still take precedence. You can also configure it in `~/.pie/settings.json` or the trusted project's `.pie/settings.json`:

```json
{
  "compactModel": "google/gemini-2.5-flash"
}
```

Use an exact `provider/modelId` from the model registry, including custom models from `models.json`. The provider uses its usual configured credentials. The selected model must have enough context for the summary request. The conversation model stays selected; its compaction thresholds and recent-message retention still apply. The default summary format, previous summary, custom `/compact` instructions, file tracking, usage accounting, cancellation, and transient-error retry policy are preserved. The summary model uses its `modelThinkingLevels` override when present, otherwise the session thinking level.

Omit `compactModel` or set it to `null` to use the session model. Project settings override the global value; `null` clears an inherited choice. After editing settings, run `/reload`. An invalid setting, unknown model, authentication error, empty or incomplete summary, or failed request produces a warning and falls back to default compaction. Cancellation stops without falling back. Branch summaries from `/tree` are unaffected.

Disable the plugin with `"extensions": ["-builtin:compact-model"]` or `--no-extensions`. When using another extension that generates compaction summaries, disable this plugin to avoid duplicate requests.

## Background jobs

Tools: `bg_run`, `bg_status`, `bg_logs`, `bg_kill`. `/jobs` lists this session's jobs; `/jobs <id>` opens output. `bg_run` requires `command`, a short `name`, and `timeoutSeconds`. Set `timeoutSeconds: 0` for unlimited runtime. Optional fields are `description`, `shell` (`bash` or `powershell`), `notifyOnCompletion`, `triggerOnCompletion`, and `taskId`. A linked task is marked in progress when the job starts and completed when it exits successfully; failure, timeout, or kill returns it to pending. Bash uses Pie's existing shell path and command prefix. Jobs require a persistent TUI or RPC session.

Background shell jobs share the `Background` panel with subagents, below Todo, without taking keyboard focus. The mixed panel, `/jobs`, and `bg_status` sort by start time, newest first, regardless of status. The combined panel shows up to five entries and retains overflow behind `view all`. Click a `BG` row to inspect its command and bounded output. Closing the panel does not stop work; either `/jobs` or `/agents` reopens it.

Combined stdout/stderr is stored privately under `~/.pie/tasks/<session>/shell-<activation>/`. Each log is capped at 20MiB; exceeding the cap stops the job. `bg_logs` reads at most 50KiB and returns the full path. Completion notifications follow output closure and cleanup; they start a follow-up turn by default. Continue independent work or end the turn instead of polling. Disable notification or automatic follow-up per launch when appropriate.

While a running job produces no stdout or stderr, Pie sends the parent an inactivity notice every five minutes, up to four notices over the job's lifetime, including for jobs with `timeoutSeconds: 0`. New output restarts the five-minute countdown without resetting the notice count. After the fourth notice the job keeps running, and its completion notification is unaffected. The job's notification and trigger options control whether a notice starts a turn automatically.

Shutdown, reload and session replacement stop owned process trees. Saved PID files never grant ownership after a reload. Normal extension permission hooks apply to `bg_run`; a disabled or replaced shell is rejected. The feature uses ordinary user permissions and is not an operating-system sandbox. See the [ISC attribution and integration boundary](third-party/pi-background-tasks/NOTICE.md), including the low-level SDK override limitation. Separate upstream Fusion/delegate/attestation systems are outside this shell port.

### Cron notifications

Tools: `schedule_create`, `schedule_delete`. Create a schedule with a nonempty `description`, a standard five-field `cron` expression, and the `message` to inject. Cron uses the local timezone. Creation returns the schedule ID and next occurrence; delete by that ID or an unambiguous prefix.

Schedules are stored on the active session branch and restored after reload or resume. They require a persistent TUI or RPC session. A trigger injects `pie.scheduled-notification` with `deliverAs: "followUp"` and `triggerTurn: true`: an idle session starts a turn, while a busy session receives it as a follow-up. Timers are session-owned and unreferenced; shutdown clears them. Missed occurrences while Pie is not running are not replayed.

Cron work appears with a `Cron` label, description, status, and expression in the shared Background panel and `/jobs`. Selecting a row reports its next occurrence. Closing the panel does not delete the schedule; use `schedule_delete` to cancel it.

## Usage dashboard

`/usage [day|week|month|total|cal]` opens the recorded token and cost dashboard. It groups usage by provider/model, supports period navigation and rescanning, and includes a calendar heatmap. Non-interactive modes write the table or calendar to stderr. It reads Pie's session directory, including directory overrides, and makes no provider or subscription-quota requests. Keyboard shortcuts are configurable under `app.usage.*` in `keybindings.json`.

The implementation is adapted from [pi-usage](https://github.com/chocotan/pi-usage) 0.2.0, with its [MIT license and attribution](third-party/pi-usage/NOTICE.md) preserved. Disable it with `-builtin:usage` or replace it with another plugin registering `/usage`.

## Terminal behavior

- The conversation uses the full terminal width. There is no application sidebar.
- Todo and Background (subagents, shell jobs and cron notifications) are non-capturing floating panels at the top right, in that order. They hide when empty. Their entire stacked region also hides automatically when its rendered width exceeds 60% of the terminal width or its full height, including panel spacing, exceeds 50% of the terminal height. It reappears when there is enough room again; this does not reopen panels closed manually. Detail overlays and other dialogs keep their existing sizing. After closing a panel with `[x]`, reopen Todo with `/tasks` and Background with either `/agents` or `/jobs`. `/agents` and `/jobs` also open a selection list; press Escape to dismiss the list and leave the panel visible.
- Rounded input borders show current run status/time on the left.
- Token and context statistics use the original Pi footer, including input/output, cache reads/writes, cache hit rate, cost, and right-aligned model/thinking. Directories outside Git repositories have no branch placeholder.
- Thinking stays collapsed while it streams and after it ends, showing a one-line preview of its latest content on the header. Clicking the header or the expanded body toggles it; the subagent detail view still expands live thinking. Explicit manual and global visibility choices are respected.
- Every user message, assistant message, thinking header, and tool header shows when it happened: `HH:MM` for today, `Nh ago` or `Nd ago` for earlier days, right-aligned on the row. Compaction summaries report how long they took; subagent panel rows and the detail header show when each subagent started and how long it has run.
- Built-in coding tools accept an optional `description` containing the purpose of that invocation. Tool titles show this purpose instead of raw command/parameter text; expanded views retain the complete original command and arguments. Calls without a description keep their existing command/path summary.
- Tool titles begin with the status dot and purpose, without an expansion arrow. Click the title to expand, then one click anywhere in the expanded body collapses it; a drag there still selects text, and the tool expansion shortcut follows the whole transcript. Hover remains the clickable affordance.
- Tool and subagent states use a shared animated dot spinner while queued or running, a green `●` on success, a red `●` on failure, and a muted `●` for stopped or interrupted subagents. Durations appear once in the title, use milliseconds below one second, and hide zero. Expanded output follows its title directly. Consecutive visible tool calls have no blank rows between them; the first tool after text keeps one leading blank row. This layout applies to both the parent transcript and subagent details. A single tool expansion shortcut follows the transcript.
- In fullscreen mode, clickable tool/thinking titles, Todo/Background entries, overflow links, and close buttons highlight on hover without changing keyboard focus. A system theme with transparent selection backgrounds uses an underline instead. Moving away, scrolling, starting a selection, resizing, or switching overlays clears the highlight.
- User messages keep the theme's default user background.

Plugins can add composer widgets independently:

```ts
pi.on("session_start", (_event, ctx) => {
  ctx.ui.setWidget("my-plugin.jobs", ["Jobs", "No running jobs"], { placement: "aboveEditor" });
});
```

Clear the widget with `ctx.ui.setWidget("my-plugin.jobs", undefined)`. Components can implement mouse handling. Floating widgets use `{ placement: "floating", order: 10 }`; lower order values appear first and updates do not reorder them. These widgets share a non-capturing overlay without tying plugins to each other. Temporary detail views use `ctx.ui.custom()` with overlay options.

## Related migration assessment

The shell portion of [pi-background-tasks](https://github.com/ismailsaleekh/pi-background-tasks) is included as the replaceable `background` built-in. See `docs/design/pi-background-tasks-assessment.md` for the original scope assessment; Pie's current paths and floating placement above supersede its earlier sidebar/pi-ext references.
