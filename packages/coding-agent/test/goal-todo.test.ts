import { Container, Spacer, type TUI, TuiAltScreen, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { GoalRecord } from "../src/extensions/goal/index.ts";
import type { TaskState } from "../src/extensions/tasks/index.ts";
import { TodoPanel } from "../src/extensions/tasks/view.ts";
import { type WorkItem, WorkPanel } from "../src/extensions/work-panel.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const goal = (phase: GoalRecord["phase"] = "active"): GoalRecord => ({
	id: "goal-1",
	revision: 1,
	objective: "Ship the release",
	phase,
	...(phase === "blocked" ? { blockedReason: { code: "round-limit", message: "Round cap reached" } } : {}),
	roundsStarted: 2,
	maxGoalRounds: 256,
	createdAt: 1,
	updatedAt: 1,
});
const mouse = (y: number): TuiMouseEvent => ({
	type: "click",
	button: "left",
	x: 3,
	y,
	screenX: 3,
	screenY: y,
	width: 80,
	height: 24,
	shift: false,
	alt: false,
	ctrl: false,
	clickCount: 1,
});
const tasks = (total: number): TaskState => ({
	nextId: total + 1,
	tasks: Array.from({ length: total }, (_, index) => ({
		id: String(index + 1),
		subject: `Task ${index + 1}`,
		description: "Private requirements",
		status: "pending",
		metadata: {},
		blockedBy: [],
	})),
});

describe("goal in Todo panel", () => {
	beforeEach(() => initTheme("dark"));

	it("renders a goal without tasks and reads updated phase, rounds, and removal", () => {
		let current: GoalRecord | null = goal();
		const panel = new TodoPanel(
			{ terminal: { rows: 24 }, requestRender: vi.fn() } as unknown as TUI,
			() => tasks(0),
			vi.fn(),
			vi.fn(),
			vi.fn(),
			() => current,
		);
		for (const phase of ["active", "paused", "blocked", "complete"] as const) {
			current = { ...goal(phase), roundsStarted: 3, maxGoalRounds: 65 };
			const text = stripAnsi(panel.render(80).join("\n"));
			expect(text).toContain(`Goal · ${phase} · 3/65 rounds`);
			expect(text).toContain("Ship the release");
			expect(text).toContain("No tasks");
		}
		current = null;
		expect(stripAnsi(panel.render(80).join("\n"))).not.toContain("Goal ·");
	});

	it("pins goal rows above scrolled tasks and keeps their hitboxes separate", () => {
		const state = tasks(2);
		state.tasks[0].subject = "A wrapped task subject that fills several rows ".repeat(8);
		const select = vi.fn();
		const panel = new TodoPanel(
			{ terminal: { rows: 24 }, requestRender: vi.fn() } as unknown as TUI,
			() => state,
			vi.fn(),
			select,
			vi.fn(),
			() => goal(),
		);
		const first = panel.render(40).map(stripAnsi);
		panel.handleMouse(mouse(1));
		panel.handleMouse(mouse(2));
		expect(select).not.toHaveBeenCalled();
		panel.handleMouse(mouse(3));
		expect(select).toHaveBeenLastCalledWith(state.tasks[0]);
		panel.handleMouse({ ...mouse(3), type: "wheel", button: "none", wheelDelta: 2 });
		expect(panel.render(40).map(stripAnsi).slice(1, 3)).toEqual(first.slice(1, 3));
		select.mockClear();
		panel.handleMouse(mouse(1));
		panel.handleMouse(mouse(2));
		expect(select).not.toHaveBeenCalled();
		panel.handleMouse(mouse(3));
		expect(select).toHaveBeenLastCalledWith(state.tasks[0]);
		panel.handleMouse({ ...mouse(3), type: "wheel", button: "none", wheelDelta: 1000 });
		const last = panel.render(40).map(stripAnsi);
		const row = last.findIndex((line) => line.includes("#2 Task 2"));
		expect(row).toBeGreaterThan(2);
		panel.handleMouse(mouse(row));
		expect(select).toHaveBeenLastCalledWith(state.tasks[1]);
	});

	it.each([1, 2, 3, 4, 5])("keeps %s tasks reachable below a goal in a 12-row terminal", (total) => {
		const state = tasks(total);
		const select = vi.fn();
		const panel = new TodoPanel(
			{ terminal: { rows: 12 }, requestRender: vi.fn() } as unknown as TUI,
			() => state,
			vi.fn(),
			select,
			vi.fn(),
			() => goal(),
		);
		const first = panel.render(80).map(stripAnsi);
		expect(first[1]).toContain("Goal · active · 2/256 rounds");
		expect(first[1]).toContain("Ship the release");
		expect(first[2]).toContain("#1 Task 1");
		panel.handleMouse(mouse(2));
		expect(select).toHaveBeenLastCalledWith(state.tasks[0]);
		panel.handleMouse({ ...mouse(2), type: "wheel", button: "none", wheelDelta: 1000 });
		const last = panel.render(80).map(stripAnsi);
		expect(last[1]).toEqual(first[1]);
		expect(last[2]).toContain(`#${total} Task ${total}`);
		panel.handleMouse(mouse(2));
		expect(select).toHaveBeenLastCalledWith(state.tasks[total - 1]);
	});

	it.each([6, 8, 9, 10, 11])("retains a task-list entrance when a %s-row terminal has no task space", (rows) => {
		for (const total of [1, 7]) {
			const more = vi.fn();
			const panel = new TodoPanel(
				{ terminal: { rows }, requestRender: vi.fn() } as unknown as TUI,
				() => tasks(total),
				vi.fn(),
				vi.fn(),
				more,
				() => goal(),
			);
			const lines = panel.render(80).map(stripAnsi);
			const row = rows < 9 ? 0 : 1;
			expect(lines[row]).toContain(rows < 9 ? "view all" : "view tasks");
			if (rows >= 9) expect(lines[row]).toContain("Ship the release");
			panel.handleMouse({ ...mouse(row), type: "move", button: "none" });
			panel.handleMouse(mouse(row));
			expect(more).toHaveBeenCalledOnce();
		}
	});

	it.each([12, 24, 40])("bounds long goals, task overflow, and widths at %s terminal rows", (rows) => {
		const state = tasks(7);
		const current = { ...goal(), objective: "目标\nwith long release requirements ".repeat(100) };
		const more = vi.fn();
		const panel = new TodoPanel(
			{ terminal: { rows }, requestRender: vi.fn() } as unknown as TUI,
			() => state,
			vi.fn(),
			vi.fn(),
			more,
			() => current,
		);
		for (const width of [1, 2, 10, 30, 80]) {
			const lines = panel.render(width);
			expect(lines.length).toBeLessThanOrEqual(Math.floor(rows * 0.35));
			expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
		}
		const lines = panel.render(80).map(stripAnsi);
		expect(lines[1]).toContain("Goal · active · 2/256 rounds");
		const objective = lines[rows === 12 ? 1 : 2];
		expect(objective).toContain("目标 with long release requirements");
		expect(objective).toContain("…");
		const row = lines.findIndex((line) => line.includes("+2 hidden · view all"));
		expect(row).toBeGreaterThan(rows === 12 ? 1 : 2);
		panel.handleMouse(mouse(row));
		expect(more).toHaveBeenCalledOnce();
	});

	it.each([9, 10, 11, 12].flatMap((rows) => [3, 7].map((total) => ({ rows, total }))))(
		"keeps both task entrances clickable in a $rows-row terminal ($total jobs)",
		async ({ rows: terminalRows, total }) => {
			const terminal = new VirtualTerminal(80, terminalRows);
			const tui = new TuiAltScreen(terminal);
			const state = tasks(1);
			const todoMore = vi.fn();
			const todo = new TodoPanel(
				tui,
				() => state,
				vi.fn(),
				vi.fn(),
				todoMore,
				() => goal(),
			);
			const items: WorkItem[] = Array.from({ length: total }, (_, index) => ({
				kind: "agent",
				record: {
					id: String(index),
					agent: "worker",
					description: `Work ${index}`,
					prompt: "",
					status: "completed",
					model: "faux/local",
					thinking: "off",
					startedAt: index,
					finishedAt: index + 1000,
					output: "",
				},
				open: vi.fn(),
				select: vi.fn(),
			}));
			const more = vi.fn();
			const work = new WorkPanel(tui, items, more, vi.fn());
			const panels = new Container();
			panels.addChild(todo);
			panels.addChild(new Spacer(1));
			panels.addChild(work);
			tui.showOverlay(panels, { row: 0, col: 0, width: 80, maxHeight: "75%", nonCapturing: true });
			tui.start();
			try {
				await terminal.waitForRender();
				const rows = terminal.getViewport();
				expect(rows.join("\n")).toContain("Goal · active · 2/256 rounds");
				expect(rows.join("\n")).toContain("Ship the release");
				if (terminalRows === 12) expect(rows.join("\n")).toContain("#1 Task 1");
				else {
					expect(rows.join("\n")).toContain("view tasks");
					terminal.sendInput("\x1b[<0;4;2M");
					terminal.sendInput("\x1b[<0;4;2m");
					await terminal.waitForRender();
					expect(todoMore).toHaveBeenCalledOnce();
				}
				expect(rows.join("\n")).toContain(`Background · ${terminalRows === 12 ? 1 : 0}/${total}`);
				const overflow = rows.findIndex((line) => line.includes("view all"));
				expect(overflow).toBeGreaterThan(0);
				expect(overflow).toBeLessThan(Math.floor(terminalRows * 0.75));
				if (terminalRows >= 10) expect(rows[overflow + 1]).toMatch(/^╰─+╯/);
				terminal.sendInput(`\x1b[<0;4;${overflow + 1}M`);
				terminal.sendInput(`\x1b[<0;4;${overflow + 1}m`);
				await terminal.waitForRender();
				expect(more).toHaveBeenCalledOnce();
			} finally {
				tui.stop();
				work.dispose();
			}
		},
	);
});
