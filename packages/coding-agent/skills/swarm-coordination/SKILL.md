---
name: swarm-coordination
description: Assign scoped Swarm work, route cross-channel evidence, resolve stalls, and coordinate independent review.
disable-model-invocation: true
---

# Handoffs and review

Use `swarm` actions `status`, `models`, `title`, `add`, `kill`, `model`, and `channel`. Workers start with their own brief. Omit `fork` for new work. Choose `fork:"coordinator"` or a member name only when the extra history is needed. Do not send secrets in briefs. Each worker owns integration of its own helpers.

Keep shared decisions and final outcomes on `main`. For multiple work areas, create each channel with `swarm({action:"channel",op:"create",channel:"parser",topic:"Parsing"})` and pass `channels:["parser"]` at creation. The first channel receives the brief and is the default destination. Use `op:"list"`, `subscribe`, `unsubscribe` and `archive` as work moves. Mentions cross channels. `@#parser` calls subscribers, `@all` calls everyone. `@#main` is invalid. Channels help route information and do not protect secrets.

Post results as `@next [done] evidence and test outcomes`. Cite earlier work by `#seq`. Use `read_board({since:4,limit:1})` for #5. Explicit `channel:"*"` or a channel name lets you inspect history. The board tracks returned posts across channels. Call `swarm_wait({})` alone and handle any missed handoff it returns. Use `mentions_only:false` only when any visible change matters.

For delivery, have a verifier call `swarm({action:"review",name:"parser"})` before examining the returned workspace. Read the author's post, inspect the files, then call `swarm({action:"verify",passed:true,evidence:5,check:"Reviewed the parser and test output in #5"})`. Set `passed:false` on failure. Cite the actual post and describe only what was checked. After changes repeat review and verify. Review the public brief, affected consumers, error paths and interactions. Batch reproducible defects with file locations, then return them directly to the responsible author. Recheck affected behavior after fixes. Mention `@coordinator` for decisions, blockers and final deliverables. On `[stall]` inspect evidence and reassign or readdress the work. Never reply to the monitor.

Reuse waiting members. A stopped member with a saved transcript can resume on a direct handoff. Killed names are permanent.

Treat `model_pool` as model selection preferences only. The latest user instruction takes priority. Check `swarm({action:"models"})` for current rules and provider/model IDs. This list does not report quota. If the requested model is ambiguous, clarify the choice. To switch only parser, use `swarm_model({member:"parser",model:"provider/model"})`. Running work continues on the same transcript. For a normal board wait, the new model takes effect on the next handoff.

If `waiting_for_model` is true, the member has exhausted its retries. Inspect its error in `status` and decide how to proceed. Switching models resumes it directly. To retry the same model, use `swarm_recover({member:"parser"})`. To retire it, use `swarm_kill({member:"parser"})`. Mentions cannot resolve a model failure. Keep the member paused and ask the user if the next choice is unclear. Explain your decision and avoid repeatedly retrying a failing model.
