import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import goalPlugin, { GOAL_STATE_ENTRY, type GoalRecord } from "../../src/extensions/goal/index.ts";
import tasksPlugin from "../../src/extensions/tasks/index.ts";
import { initTheme, theme } from "../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

const goal = (status: GoalRecord["status"] = "active"): GoalRecord => ({
	objective: "Ship the release",
	status,
	rounds: 0,
	maxRounds: 1,
	createdAt: 1,
	updatedAt: 1,
});
const close: TuiMouseEvent = {
	type: "click",
	button: "left",
	x: 76,
	y: 0,
	screenX: 76,
	screenY: 0,
	width: 80,
	height: 24,
	shift: false,
	alt: false,
	ctrl: false,
	clickCount: 1,
};

describe("goal/Todo widget lifecycle", () => {
	const harnesses: Harness[] = [];
	beforeEach(() => initTheme("dark"));
	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
	});
	const setup = async (sessionManager = SessionManager.inMemory()) => {
		const harness = await createHarness({ extensionFactories: [goalPlugin, tasksPlugin], sessionManager });
		harnesses.push(harness);
		const uiContext = createTestUiContext();
		const setWidget = vi.spyOn(uiContext, "setWidget");
		await harness.session.bindExtensions({ mode: "tui", uiContext });
		const tui = { terminal: { rows: 24 }, requestRender: vi.fn() } as unknown as TUI;
		const panel = () => {
			const factory = setWidget.mock.lastCall?.[1];
			if (!factory) throw new Error("Expected the Todo widget");
			return factory(tui, theme);
		};
		return {
			harness,
			setWidget,
			panel,
			text: () => stripAnsi(panel().render(80).join("\n")),
			tool: (name: string, args: Record<string, unknown>) =>
				harness.session
					.getToolDefinition(name)!
					.execute(
						name,
						args,
						undefined,
						undefined,
						harness.session.extensionRunner.createToolContext("goal-todo", undefined),
					),
			command: (name: string, args = "") =>
				harness.session.extensionRunner
					.getCommand(name)!
					.handler(args, harness.session.extensionRunner.createCommandContext()),
		};
	};

	it("refreshes on goal tools without tasks and retains tasks when the goal is cleared", async () => {
		const ui = await setup();
		expect(ui.setWidget.mock.lastCall?.[1]).toBeUndefined();
		await ui.tool("GoalSet", { objective: "Ship the release", maxRounds: 3 });
		expect(ui.text()).toContain("Goal · active · 0/3 rounds");
		expect(ui.text()).toContain("Ship the release");
		expect(ui.text()).toContain("No tasks");
		await ui.tool("GoalUpdate", { action: "pause" });
		expect(ui.text()).toContain("Goal · paused · 0/3 rounds");
		await ui.tool("GoalUpdate", { action: "resume" });
		expect(ui.text()).toContain("Goal · active · 0/3 rounds");
		await ui.tool("GoalUpdate", { action: "complete" });
		expect(ui.text()).toContain("Goal · complete · 0/3 rounds");
		await ui.tool("GoalSet", { objective: "Verify another release" });
		expect(ui.text()).toContain("Verify another release");
		await ui.tool("TaskCreate", { subject: "Verify artifacts", description: "Run local checks" });
		await ui.tool("GoalUpdate", { action: "clear" });
		expect(ui.text()).toContain("Verify artifacts");
		expect(ui.text()).not.toContain("Goal ·");
		await ui.tool("TaskUpdate", { taskId: "1", status: "deleted" });
		expect(ui.setWidget.mock.lastCall?.[1]).toBeUndefined();
	});

	it("refreshes command changes immediately, including objective replacement and clearing", async () => {
		const ui = await setup();
		await ui.command("goal", "First objective");
		expect(ui.text()).toContain("First objective");
		await ui.command("goal", "Updated objective");
		expect(ui.text()).toContain("Updated objective");
		for (const [verb, status] of [
			["pause", "paused"],
			["resume", "active"],
			["complete", "complete"],
		]) {
			await ui.command("goal", verb);
			expect(ui.text()).toContain(`Goal · ${status} · 0/64 rounds`);
		}
		await ui.command("goal", "clear");
		expect(ui.setWidget.mock.lastCall?.[1]).toBeUndefined();
	});

	it("refreshes committed rounds before the next request and the cap pause after settling", async () => {
		const ui = await setup();
		await ui.tool("GoalSet", { objective: "Finish the release", maxRounds: 1 });
		ui.harness.setResponses([
			fauxAssistantMessage("First pass"),
			() => {
				expect(ui.text()).toContain("Goal · active · 1/1 rounds");
				return fauxAssistantMessage("Second pass");
			},
		]);
		await ui.harness.session.prompt("Continue the release");
		expect(ui.text()).toContain("Goal · paused · 1/1 rounds");
		await ui.tool("GoalUpdate", { action: "resume" });
		expect(ui.text()).toContain("Goal · active · 1/65 rounds");
	});

	it("preserves dismissal through goal changes and boundaries until /tasks or /todos reopens it", async () => {
		const ui = await setup();
		await ui.tool("GoalSet", { objective: "Ship the release", maxRounds: 1 });
		const panel = ui.panel();
		panel.render(80);
		panel.handleMouse?.(close);
		expect(ui.setWidget.mock.lastCall?.[1]).toBeUndefined();
		await ui.tool("GoalUpdate", { action: "pause" });
		await ui.tool("GoalUpdate", { action: "resume" });
		ui.harness.setResponses([fauxAssistantMessage("First pass"), fauxAssistantMessage("Second pass")]);
		await ui.harness.session.prompt("Continue");
		expect(ui.setWidget.mock.lastCall?.[1]).toBeUndefined();
		await ui.command("tasks");
		expect(ui.text()).toContain("Goal · paused · 1/1 rounds");
		const reopened = ui.panel();
		reopened.render(80);
		reopened.handleMouse?.(close);
		await ui.tool("GoalUpdate", { action: "clear" });
		await ui.command("goal", "Replacement objective");
		expect(ui.setWidget.mock.lastCall?.[1]).toBeUndefined();
		await ui.command("todos");
		expect(ui.text()).toContain("Replacement objective");
	});

	it("restores goal-only panels on resume, reload, and tree navigation", async () => {
		const manager = SessionManager.inMemory();
		const first = manager.appendCustomEntry(GOAL_STATE_ENTRY, { goal: goal() });
		const second = manager.appendCustomEntry(GOAL_STATE_ENTRY, {
			goal: { ...goal("complete"), objective: "Release verified", rounds: 1 },
		});
		const cleared = manager.appendCustomEntry(GOAL_STATE_ENTRY, { goal: null });
		manager.branch(first);
		const ui = await setup(manager);
		expect(ui.text()).toContain("Ship the release");
		expect(ui.text()).toContain("Goal · active · 0/1 rounds");
		await ui.harness.session.reload();
		expect(ui.text()).toContain("Goal · active · 0/1 rounds");
		await ui.harness.session.navigateTree(second);
		expect(ui.text()).toContain("Release verified");
		expect(ui.text()).toContain("Goal · complete · 1/1 rounds");
		await ui.harness.session.navigateTree(cleared);
		expect(ui.setWidget.mock.lastCall?.[1]).toBeUndefined();
	});

	it("does not reread the branch or recreate the panel on unchanged turns or rendering", async () => {
		const ui = await setup();
		await ui.tool("GoalSet", { objective: "Ship the release" });
		const getBranch = vi.spyOn(ui.harness.sessionManager, "getBranch");
		const count = ui.setWidget.mock.calls.length;
		ui.text();
		ui.harness.sessionManager.appendCustomEntry("unrelated", {});
		await ui.harness.session.extensionRunner.emit({ type: "turn_start", turnIndex: 0, timestamp: Date.now() });
		await ui.harness.session.extensionRunner.emit({ type: "agent_settled", aborted: false });
		expect(getBranch).not.toHaveBeenCalled();
		expect(ui.setWidget).toHaveBeenCalledTimes(count);
	});
});
