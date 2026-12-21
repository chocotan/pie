import { stripTerminalSequences, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import type { BackgroundTask } from "../src/extensions/background/registry.ts";
import type { SubagentRecord } from "../src/extensions/subagents/index.ts";
import { workGraph } from "../src/extensions/subagents/swarm-work-graph.ts";
import type { TaskRecord } from "../src/extensions/tasks/index.ts";
import { clearWorkPanel, sessionWorkItems, updateWorkPanel, type WorkItem } from "../src/extensions/work-panel.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { createHarness, createTestUiContext } from "./suite/harness.ts";

beforeAll(() => {
	initTheme("dark");
});

const actions = { open: vi.fn(), select: vi.fn() };
const task = (id: string, subject: string, changes: Partial<TaskRecord> = {}): TaskRecord => ({
	id,
	subject,
	description: "private requirements",
	metadata: { note: "private metadata" },
	blockedBy: [],
	status: "pending",
	...changes,
});
const agent = (id: string, changes: Partial<SubagentRecord> = {}): WorkItem => ({
	...actions,
	kind: "agent",
	record: {
		id,
		agent: "worker",
		description: "检查接口",
		status: "running",
		prompt: "private prompt",
		output: "private output",
		thinking: "private thoughts",
		model: "faux/local",
		startedAt: 1,
		...changes,
	},
});
const shell = (id: string, changes: Partial<BackgroundTask> = {}): WorkItem => ({
	...actions,
	kind: "shell",
	record: {
		id,
		name: "构建",
		description: "private description",
		command: "private command",
		cwd: "/private/cwd",
		outputPath: "/private/logs",
		shell: "bash",
		bytesWritten: 0,
		startedAt: 1,
		status: "running",
		notifyOnCompletion: true,
		triggerOnCompletion: true,
		...changes,
	},
});
const schedule: WorkItem = {
	...actions,
	kind: "schedule",
	record: {
		id: "cron",
		description: "private schedule",
		message: "private message",
		cron: "* * * * *",
		status: "scheduled",
		startedAt: 1,
		nextRunAt: 2,
	},
};

describe("workGraph", () => {
	beforeEach(() => {
		const clock = vi.spyOn(Date, "now").mockReturnValue(65_001);
		return () => clock.mockRestore();
	});

	it("shows dependencies, current owners and independent job states without exposing details", () => {
		const tasks = [
			task("1", "定义接口", { status: "completed", owner: "a" }),
			task("2", "集成验证", { status: "in_progress", owner: "b", blockedBy: ["1"] }),
			task("12", "打包", { owner: "bg:build", blockedBy: ["1"] }),
		];
		const items = [
			agent("a", { swarm: "api", status: "completed", taskId: "1", finishedAt: 64_001 }),
			agent("b", { startedAt: 40_001 }),
			shell("build", { status: "failed", finishedAt: 8_001 }),
			agent("c", { description: "校对文档", status: "queued" }),
			shell("lint", { name: "静态检查" }),
			agent("d", { swarm: "observer" }),
			schedule,
		];
		expect(workGraph(tasks, items, 60).map(stripTerminalSequences)).toEqual([
			"Tasks (3)",
			"T1 定义接口 [completed]",
			"└─ @api [completed] 1m 04s",
			"T2 ← T1 集成验证 [in progress]",
			"└─ Agent 检查接口 [running] 25s",
			"T12 ← T1 打包 [pending]",
			"└─ BG 构建 [failed] 8s",
			"Unbound (2)",
			"├─ Agent 校对文档 [queued] —",
			"└─ BG 静态检查 [running] 1m 05s",
		]);
		expect(actions.open).not.toHaveBeenCalled();
		expect(actions.select).not.toHaveBeenCalled();
	});

	it("uses taskId before ownership, then honors reassignment even when the new owner is absent", () => {
		const items = [agent("a", { taskId: "1", status: "queued" }), shell("b")];
		const render = (owner?: string) =>
			workGraph([task("1", "Build", { owner })], items, 60).map(stripTerminalSequences);
		expect(render()[2]).toBe("└─ Agent 检查接口 [queued] —");
		expect(render("bg:b").slice(2)).toEqual([
			"└─ BG 构建 [running] 1m 05s",
			"Unbound (1)",
			"└─ Agent 检查接口 [queued] —",
		]);
		expect(render("b")[2]).toBe("Unbound (2)");
		expect(render("bg:bad")[2]).toBe("Unbound (2)");
	});

	it("omits unrelated members and schedules, but keeps standalone tasks and ordinary jobs", () => {
		expect(workGraph([], [agent("a", { swarm: "peer", taskId: "9" }), schedule], 40)).toEqual([]);
		expect(workGraph([], [agent("a", { taskId: "9" })], 40).map(stripTerminalSequences)).toEqual([
			"Unbound (1)",
			"└─ Agent 检查接口 [running] 1m 05s",
		]);
		expect(workGraph([task("1", "验证")], [], 40).map(stripTerminalSequences)).toEqual([
			"Tasks (1)",
			"T1 验证 [pending]",
		]);
	});

	it("sanitizes labels and keeps states and dependency branches readable in narrow CJK terminals", () => {
		const tasks = [task("12", "测试\n\x1b[31m中文\x1b[0m #32 /private/file", { blockedBy: ["1", "2"] })];
		const items = [
			agent("a", { taskId: "12", description: "验证\t\u202eC:\\private\\file\x07" }),
			shell("b", { name: "构建\x1b]0;private\x07\r\n检查" }),
		];
		const wide = workGraph(tasks, items, 80).map(stripTerminalSequences);
		expect(wide.join(" ")).not.toMatch(/private|#\d|[\p{Cc}\p{Bidi_Control}]/u);
		expect(wide[1]).toContain("测试 中文");
		expect(wide.at(-1)).toContain("构建 检查");
		const narrow = workGraph(tasks, items, 22).map(stripTerminalSequences);
		expect(narrow[1]).toContain("[pending]");
		expect(narrow[2]).toBe("├─ ← T1, T2");
		expect(narrow[3]).toContain("Agent 验证");
		expect(narrow[4]).toContain("[running] 1m 05s");
		for (const width of [0, 1, 2, 8, 16, 22, 29, 80]) {
			for (const line of workGraph(tasks, items, width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	});
});

it("reads only this session's agents and jobs after dismissal and reflects source cleanup", async () => {
	const harness = await createHarness();
	onTestFinished(harness.cleanup);
	const uiContext = createTestUiContext();
	const widget = vi.spyOn(uiContext, "setWidget");
	await harness.session.bindExtensions({ mode: "tui", uiContext });
	const ctx = harness.session.extensionRunner.createContext();
	const worker = agent("a", { status: "completed" });
	const job = shell("b");
	updateWorkPanel("agent", [worker], ctx);
	const factory = widget.mock.calls.at(-1)?.[1];
	if (typeof factory !== "function") throw new Error("Expected a work panel");
	const panel = factory({ terminal: { rows: 30 } } as TUI, theme);
	panel.render(80);
	panel.handleMouse?.({
		type: "click",
		button: "left",
		x: 76,
		y: 0,
		screenX: 76,
		screenY: 0,
		width: 80,
		height: 30,
		shift: false,
		alt: false,
		ctrl: false,
	});
	panel.dispose?.();
	updateWorkPanel("shell", [job], ctx);
	updateWorkPanel("schedule", [schedule], ctx);
	expect(widget.mock.calls.at(-1)?.[1]).toBeUndefined();
	expect(sessionWorkItems(ctx.sessionManager)).toEqual([worker, job]);
	expect(sessionWorkItems(SessionManager.inMemory())).toEqual([]);
	clearWorkPanel("agent", ctx);
	expect(sessionWorkItems(ctx.sessionManager)).toEqual([job]);
	clearWorkPanel("shell", ctx);
	expect(sessionWorkItems(ctx.sessionManager)).toEqual([]);
	clearWorkPanel("schedule", ctx);
});
