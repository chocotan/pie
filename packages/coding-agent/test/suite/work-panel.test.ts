import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TUI, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionUIContext } from "../../src/core/extensions/types.ts";
import { createBackgroundExtension } from "../../src/extensions/background/index.ts";
import type { BackgroundTask } from "../../src/extensions/background/registry.ts";
import { createSubagentsExtension, SUBAGENT_ENTRY, type SubagentRecord } from "../../src/extensions/subagents/index.ts";
import {
	clearWorkPanel,
	showWorkPanel,
	updateWorkPanel,
	type WorkItem,
	WorkPanel,
} from "../../src/extensions/work-panel.ts";
import { initTheme, theme } from "../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

const ui = { terminal: { rows: 30 }, requestRender: vi.fn() } as unknown as TUI;
const mouse = (x: number, y: number): TuiMouseEvent => ({
	type: "click",
	button: "left",
	x,
	y,
	screenX: x,
	screenY: y,
	width: 80,
	height: 30,
	shift: false,
	alt: false,
	ctrl: false,
	clickCount: 1,
});
const agent = (id: string, startedAt: number, status: SubagentRecord["status"] = "completed"): SubagentRecord => ({
	id,
	agent: "worker",
	description: id,
	prompt: "fixture",
	status,
	model: "faux/local",
	thinking: "off",
	startedAt,
	output: "",
	turns: 1,
	maxTurns: 30,
});
const shell = (id: string, startedAt: number): BackgroundTask => ({
	id,
	name: id,
	description: id,
	command: "fixture",
	cwd: "/tmp",
	shell: "bash",
	status: "running",
	startedAt,
	outputPath: "",
	bytesWritten: 0,
	notifyOnCompletion: true,
	triggerOnCompletion: true,
});
let directory: string;
let harness: Harness | undefined;
beforeEach(async () => {
	initTheme("dark");
	directory = await mkdtemp(join(tmpdir(), "pie-work-panel-"));
});
afterEach(async () => {
	if (harness) {
		await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		harness.cleanup();
		harness = undefined;
	}
	await rm(directory, { recursive: true, force: true });
});

describe("shared background work panel", () => {
	it("mixes job types by start time, preserves equal-time order, and opens each row directly", () => {
		const open = vi.fn();
		const records: WorkItem[] = [
			{ kind: "agent", record: agent("old running agent", 1, "running"), open: () => open("old"), select: vi.fn() },
			{ kind: "shell", record: shell("new shell", 2), open: () => open("shell"), select: vi.fn() },
			{ kind: "agent", record: agent("new completed agent", 3), open: () => open("new"), select: vi.fn() },
			{ kind: "shell", record: shell("equal-time shell", 3), open: () => open("equal"), select: vi.fn() },
		];
		const panel = new WorkPanel(ui, records, vi.fn(), vi.fn());
		try {
			for (const width of [1, 2, 10, 30, 80])
				expect(panel.render(width).every((line) => visibleWidth(line) <= width)).toBe(true);
			const rows = panel.render(80).map(stripAnsi);
			expect(rows[1]).toContain("Agent new completed agent");
			expect(rows[2]).toContain("BG equal-time shell");
			expect(rows[3]).toContain("BG new shell");
			expect(rows[4]).toContain("Agent old running agent");
			panel.handleMouse(mouse(3, 1));
			panel.handleMouse(mouse(3, 3));
			expect(open.mock.calls).toEqual([["new"], ["shell"]]);
		} finally {
			panel.dispose();
		}
	});

	it("shares dismissal, sorts overflow actions, isolates sessions, and releases each source separately", async () => {
		const select = vi.fn<ExtensionUIContext["select"]>().mockImplementation(async (_title, options) => options[0]);
		const uiContext = createTestUiContext({ select });
		const setWidget = vi.spyOn(uiContext, "setWidget");
		harness = await createHarness();
		await harness.session.bindExtensions({ mode: "tui", uiContext });
		const ctx = harness.session.extensionRunner.createContext();
		const action = vi.fn();
		const agents: WorkItem[] = Array.from({ length: 6 }, (_, index) => ({
			kind: "agent",
			record: agent(`agent-${index}`, index),
			open: vi.fn(),
			select: () => action(index),
		}));
		const jobs: WorkItem[] = [{ kind: "shell", record: shell("shell", 2.5), open: vi.fn(), select: vi.fn() }];
		const panel = () => {
			const factory = setWidget.mock.calls.at(-1)?.[1];
			if (typeof factory !== "function") throw new Error("Expected a shared work panel");
			return factory(ui, theme);
		};
		updateWorkPanel("agent", agents, ctx);
		updateWorkPanel("shell", jobs, ctx);
		const first = panel();
		const rows = first.render(80).map(stripAnsi);
		expect(rows[0]).toContain("Background · 5/7");
		expect(rows[4]).toContain("BG shell");
		first.handleMouse?.(mouse(3, 6));
		await Promise.resolve();
		expect(select).toHaveBeenCalledWith(
			"Background work",
			expect.arrayContaining([expect.stringContaining("BG · shell")]),
			undefined,
		);
		await vi.waitFor(() => expect(action).toHaveBeenCalledWith(5));
		first.handleMouse?.(mouse(76, 0));
		first.dispose?.();
		updateWorkPanel("shell", jobs, ctx);
		updateWorkPanel("agent", agents, ctx);
		expect(setWidget.mock.calls.at(-1)?.[1]).toBeUndefined();
		showWorkPanel(ctx);
		const reopened = panel();
		expect(stripAnsi(reopened.render(80).join("\n"))).toContain("Background · 5/7");
		reopened.dispose?.();
		clearWorkPanel("agent", ctx);
		const jobsOnly = panel();
		expect(stripAnsi(jobsOnly.render(80).join("\n"))).toContain("Background · 1/1");
		jobsOnly.dispose?.();
		clearWorkPanel("shell", ctx);
		expect(setWidget.mock.calls.at(-1)?.[1]).toBeUndefined();
		const other = await createHarness();
		try {
			const otherContext = createTestUiContext();
			const otherWidget = vi.spyOn(otherContext, "setWidget");
			await other.session.bindExtensions({ mode: "tui", uiContext: otherContext });
			const otherCtx = other.session.extensionRunner.createContext();
			updateWorkPanel("shell", jobs, otherCtx);
			const factory = otherWidget.mock.calls.at(-1)?.[1];
			if (typeof factory !== "function") throw new Error("Expected the other session's panel");
			const otherPanel = factory(ui, theme);
			expect(stripAnsi(otherPanel.render(80).join("\n"))).toContain("Background · 1/1");
			otherPanel.dispose?.();
			clearWorkPanel("shell", otherCtx);
		} finally {
			other.cleanup();
		}
		updateWorkPanel("agent", agents, ctx);
		const reset = panel();
		expect(stripAnsi(reset.render(80).join("\n"))).toContain("Background · 5/6");
		reset.dispose?.();
		clearWorkPanel("agent", ctx);
	});

	it.skipIf(process.platform === "win32")(
		"combines both real plugins in one widget and clears it on shutdown",
		async () => {
			const uiContext = createTestUiContext();
			const setWidget = vi.spyOn(uiContext, "setWidget");
			harness = await createHarness({
				extensionFactories: [
					createSubagentsExtension({ agentDir: directory }),
					createBackgroundExtension({ agentDir: directory }),
				],
			});
			harness.sessionManager.appendCustomEntry(SUBAGENT_ENTRY, {
				...agent("restored agent", Date.now() + 60_000),
				finishedAt: Date.now() + 61_000,
			});
			await harness.session.bindExtensions({ mode: "tui", uiContext });
			await harness.session.getToolDefinition("bg_run")!.execute(
				"run",
				{
					command: `exec ${JSON.stringify(process.execPath)} -e 'setInterval(() => {}, 1000)'`,
					name: "shell fixture",
					timeoutSeconds: 0,
					notifyOnCompletion: false,
				},
				undefined,
				undefined,
				harness.session.extensionRunner.createToolContext("run", undefined),
			);
			const factory = setWidget.mock.calls.at(-1)?.[1];
			if (typeof factory !== "function") throw new Error("Expected a shared work panel");
			const panel = factory(ui, theme);
			try {
				const rows = panel.render(80).map(stripAnsi);
				expect(rows[0]).toContain("Background · 2/2");
				expect(rows[1]).toContain("Agent restored agent");
				expect(rows[2]).toContain("BG shell fixture");
				expect(setWidget.mock.calls.every(([name]) => name === "pie.work")).toBe(true);
			} finally {
				panel.dispose?.();
			}
			await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
			expect(setWidget.mock.calls.at(-1)?.[1]).toBeUndefined();
		},
	);
});
