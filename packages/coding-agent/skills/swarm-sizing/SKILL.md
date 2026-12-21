---
name: swarm-sizing
description: Choose a Swarm team size, ownership boundaries, workspace modes and optional verifier coverage.
disable-model-invocation: true
---

# Size by independent work

Count independent outcomes, shared interfaces and build locks before creating members. Keep a single tightly coupled change together. Assign a small technical task to one worker. Give each author the research for their own scope. Start a separate investigation only when it changes how to divide the work.

Use short, unique lowercase role names. One worker per independent question or write scope is usually enough. For a requested pool use `tasks:["first slice","second slice"]` or `n:2` with a common `brief`. Members become `name-1`, `name-2`, and so on. `@name` addresses the pool, `@name-1` one member. Pie queues excess workers beyond four active runs. Waiting members release their slots.

Use `workspace:"inherit"` for readers, verifiers and disjoint edits. Use `share` for parallel authors contending for Git or build locks, `branch` for an independent clone. Both start at committed HEAD. Check for local changes before choosing isolation. If isolation fails, use a new name and inherit only when disjoint work remains safe. Preserve every author's results before retiring them. Pie retains the checkout.

Include at least one verifier for authors. Aim for one verifier per two to four authors on changes that interact. Use the researcher role for simple read-only lookups. The `verifier` profile can inspect files and posted evidence. Assign executable tests to an authorized worker and have the verifier check the reports.
