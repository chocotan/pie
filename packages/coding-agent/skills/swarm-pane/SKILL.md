---
name: swarm-pane
description: Keep Pie's terminal Swarm Overview organized by outcome and reference relevant screenshot steps.
disable-model-invocation: true
---

# Overview

The coordinator supplies a short plan once members have names. Use `swarm` with `action:"plan"` and a `plan` object. The terminal builds the live view from the plan, member states and evidence. Do not start a narrator by default.

```json
{"action":"plan","plan":{"goal":{"title":"Check parser boundary handling","line":"Cover empty input and verify callers"},"tasks":{"parser":"Handle empty input","verify":"Review callers"},"threads":[{"id":"t-input","title":"Empty input","goal":"Callers receive a valid result","tasks":["parser","verify"]}]}}
```

Use one to six outcome groups. Assign each worker once. Update the plan only when assignments or the goal change. Let posts describe live progress and blockers. Use `#seq` to link findings to evidence.

For visible changes, save comparable screenshots in the member's own `artifacts/<name>/` directory under the board directory reported by status. Use matching screen size, theme and framing. On its own line post `Screenshot: <absolute path> | <short caption>`. Skip screenshots for nonvisual work. The terminal timeline links frames to source posts.
