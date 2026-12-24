---
name: swarm-coordination
description: Assign scoped Swarm work, route cross-channel evidence, resolve stalls, and coordinate independent review.
disable-model-invocation: true
---

# Handoffs and review

Use `swarm` actions `status`, `models`, `title`, `add`, `kill`, `model`, and `channel`. Workers start with their own brief. Omit `fork` for new work. Choose `fork:"coordinator"` or a member name only when the extra history is needed. Do not send secrets in briefs. Each worker owns integration of its own helpers.

Keep shared decisions and final outcomes on `main`. For multiple work areas, create each channel with `swarm({action:"channel",op:"create",channel:"parser",topic:"Parsing"})` and pass `channels:["parser"]` at creation. The first channel receives the brief and is the default destination. Use `op:"list"`, `subscribe`, `unsubscribe` and `archive` as work moves. Mentions cross channels. `@#parser` calls subscribers, `@all` calls everyone. `@#main` is invalid. Channels help route information and do not protect secrets.

Post results as `@next [done] evidence and test outcomes`. Cite earlier work by `#seq`. Use `read_board({since:4,limit:1})` for #5. Explicit `channel:"*"` or a channel name lets you inspect history. The board tracks returned posts across channels. Call `swarm_wait({})` alone and handle any missed handoff it returns. Use `mentions_only:false` only when any visible change matters.

For delivery, assign a verifier to call `swarm({action:"review",name:"parser"})`, read the author's post, inspect the files and call `swarm({action:"verify",passed:true,evidence:5,check:"Reviewed the parser and test output in #5"})`. For work you authored as coordinator, post your evidence and have the verifier use `name:"coordinator"` to inspect the main workspace. The verifier sets `passed:false` on failure and reports reproducible defects to the author. The author fixes them and runs checks. Have the verifier repeat review and verification after changes, covering affected consumers, error paths and interactions. As coordinator, evaluate their evidence and inspect files or run checks directly when useful. After stating a plan, start ready work directly or assign it immediately. Do not ask the user to approve a plan unless they explicitly requested review or approval before execution. Workers mention `@coordinator` for decisions, blockers and final deliverables. On `[stall]` inspect evidence and reassign or readdress the work. Never reply to the monitor.

For a goal verdict, the verifier looks up `goal.id` in `swarm_status`, then calls `swarm({action:"review",name:"parser",goal_id:"<id>"})`. Compare every requirement in the returned `goal.text` with current evidence. Call `swarm({action:"verify",goal_id:"<id>",passed:true,evidence:5,check:"…"})` using the actual evidence number and observations for each criterion. Use `passed:false` for missing or failed criteria. Omit `goal_id` on both calls when checking only a phase.

Reuse waiting members. A stopped member with a saved transcript can resume on a direct handoff. Killed names are permanent.

Treat `model_pool` as model selection preferences only. The latest user instruction takes priority. Check `swarm({action:"models"})` for current rules and provider/model IDs. This list does not report quota. Resolve ambiguous names against the available IDs and the user's model preferences. If an exact requirement cannot be met, report the blocker and continue independent work. To switch only parser, use `swarm_model({member:"parser",model:"provider/model"})`. Running work continues on the same transcript. For a normal board wait, the new model takes effect on the next handoff.

If `waiting_for_model` is true, the member has exhausted its retries. Inspect its error in `status` and decide how to proceed. Switching models resumes it directly. To retry the same model, use `swarm_recover({member:"parser"})`. To retire it, use `swarm_kill({member:"parser"})`. Mentions cannot resolve a model failure. Choose a viable fallback from the model pool. If none is available, keep the member paused and report the blocker. Explain your decision and avoid repeatedly retrying a failing model.
