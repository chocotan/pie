import { stripTerminalSequences, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import type { CustomEntry } from "../src/core/session-manager.ts";
import {
	elapsed,
	postActivity,
	renderSwarmActivity,
	renderSwarmNotification,
	SWARM_ACTIVITY,
	type SwarmActivity,
} from "../src/extensions/subagents/swarm-activity.ts";
import { CustomEntryComponent } from "../src/modes/interactive/components/custom-entry.ts";
import { keyHint, keyText } from "../src/modes/interactive/components/keybinding-hints.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";

const options = { expanded: false, outputPad: 1, keyText, keyHint };
const timestamp = new Date().toISOString();
const entry = (data: SwarmActivity): CustomEntry<SwarmActivity> => ({
	id: "test",
	parentId: null,
	type: "custom",
	customType: SWARM_ACTIVITY,
	timestamp,
	data,
});
const mouse = (type: TuiMouseEvent["type"]): TuiMouseEvent => ({
	type,
	button: "left",
	x: 1,
	y: 0,
	screenX: 1,
	screenY: 0,
	width: 80,
	height: 24,
	ctrl: false,
	shift: false,
	alt: false,
});

describe.each(["dark", "light"])("Swarm transcript in %s mode", (appearance) => {
	it("shows a readable route, channel and evidence instead of the old board instruction", () => {
		initTheme(appearance);
		const component = renderSwarmNotification(
			{
				role: "custom",
				customType: "pie.swarm-notification",
				content: "Call read_board",
				display: true,
				timestamp: Date.now(),
				details: { agent: "parser", seq: 19, time: timestamp, channel: "ui", text: "@coordinator 修复了空行" },
			},
			options,
			theme,
		)!;
		const rows = component.render(96).map(stripTerminalSequences);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatch(/Swarm #19 Handoff\s+@parser → @coordinator · #ui\s+修复了空行/);
		expect(rows[0]).not.toMatch(/read_board|notification/);
		expect(visibleWidth(rows[0])).toBe(95);
	});

	it("bounds previews, sanitizes terminal controls and expands the full report on click or keyboard", () => {
		initTheme(appearance);
		const saved = entry({
			actor: "parser",
			action: "completed",
			targets: ["audit", "api", "review"],
			duration: "2m 08s",
			files: ["src/解析.ts", "test/a.ts"],
			text: `${"测试已通过".repeat(30)}\x1b]52;c;hidden\x07\x1b[2J\r\nsummary-end`,
		});
		const component = renderSwarmActivity(saved, options, theme)!;
		const text = () => component.render(72).map(stripTerminalSequences).join("\n");
		expect(text()).toContain("@parser → @audit +2 · 2m 08s");
		expect(text()).toContain("Files (2)  src/解析.ts · test/a.ts");
		expect(text()).not.toContain("summary-end");
		expect(component.handleMouse?.(mouse("click"))).toMatchObject({ handled: true, render: true });
		expect(text()).toContain("@audit, @api, @review");
		expect(text()).toContain("summary-end");
		for (const width of [1, 8, 28, 42, 90]) {
			const lines = component.render(width);
			expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
			expect(lines.join("\n")).not.toMatch(/\x1b\]|\x1b\[2J|\x07|\r/);
		}
		const host = new CustomEntryComponent(saved, renderSwarmActivity);
		expect(host.hasContent()).toBe(true);
		host.setExpanded(true);
		expect(host.render(80).map(stripTerminalSequences).join("\n")).toContain("summary-end");
	});
});

it("shows explicit review and delivery states and omits workspace internals", () => {
	const report = {
		seq: 4,
		agent: "audit",
		time: timestamp,
		text: "@coordinator [pass]",
		verification: {
			target: "author",
			evidence: 3,
			workspace: "/private/local",
			revision: "internal",
			passed: true,
			check: "verified input",
		},
	};
	expect(postActivity(report, ["coordinator"])).toMatchObject({
		action: "passed",
		actor: "audit",
		targets: ["coordinator"],
		text: "@author #3 · verified input",
	});
	expect(
		postActivity({ ...report, verification: { ...report.verification, passed: false } }, ["coordinator"]).action,
	).toBe("rejected");
	expect(postActivity({ seq: 5, agent: "coordinator", time: timestamp, text: "[done] shipped" }, [])).toMatchObject({
		action: "done",
		text: "shipped",
	});
	expect(postActivity({ seq: 6, agent: "worker", time: timestamp, text: "[done] mine" }, []).action).toBe("posted");
});

it("distinguishes missing times and reports elapsed time with no negative values", () => {
	expect(elapsed()).toBe("—");
	expect(elapsed(500, 250)).toBe("0s");
	expect(elapsed(0, 61000)).toBe("1m 01s");
	expect(elapsed(0, 3660000)).toBe("1h 1m");
});
