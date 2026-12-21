---
name: swarm-monitor
description: Interpret local Swarm stall notices, inspect handoffs and restart monitoring without a polling agent.
disable-model-invocation: true
---

# Monitor stalled handoffs

Pie checks progress locally every three minutes. Do not create a second timer or a polling model. `/swarm monitor on` and `/swarm monitor off` control the monitor. Use `read_board({status:true})` to inspect current state, read cursors, waits and the last post by each member.

On a `[stall]` notice, inspect the cited posts. A long active run can still be progressing. For an idle group, look for results that never named their recipient, unread coordinator requests, named members whose last post predates the request, or members waiting on one another. Route one short message to the person who can unblock work. Include evidence by number. Escalate an unanswered reminder to the coordinator. Never broadcast a stall or reply to the timer.

The user can open `/swarm triage [member]` to inspect a session, send a reminder, recover a missed handoff or stop a run. Three consecutive failures of one tool also surface here. The coordinator closes verified work with `swarm_finish`. A genuine blocker is recorded as `[blocked]` and must be reported as unfinished. If a session restarts, inspect `swarm({action:"status"})` and use `swarm_recover` for missed handoffs. Check for previous side effects before resuming interrupted work.
