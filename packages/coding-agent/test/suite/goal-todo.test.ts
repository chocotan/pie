import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import {
	createGoalExtension,
	GOAL_CHANGE_VERSION,
	GOAL_ROUND_MESSAGE,
	GOAL_STATE_ENTRY,
	type GoalChangeMeta,
	readGoalState,
} from "../../src/extensions/goal/index.ts";
import tasksPlugin from "../../src/extensions/tasks/index.ts";
import { initTheme, theme } from "../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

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

function createChange(objective: string, maxGoalRounds = 1): GoalChangeMeta {
	return {
		kind: "goal/change",
		version: GOAL_CHANGE_VERSION,
		operation: "create",
		goal: { id: "goal-seed", revision: 1, objective, phase: "active", maxGoalRounds },
		roundsStarted: 0,
		createdAt: 1,
		updatedAt: 1,
	};
}

describe("goal/Todo widget lifecycle", () => {
	const harnesses: Harness[] = [];
	beforeEach(() => initTheme("dark"));
	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
	});
	const setup = async (
		sessionManager = SessionManager.inMemory(),
		goalOptions: Parameters<typeof createGoalExtension>[0] = { driveOnCommand: false },
	) => {
		const harness = await createHarness({
			extensionFactories: [createGoalExtension(goalOptions), tasksPlugin],
			sessionManager,
		});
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
					.handler(args, harness.session.extensionRunner.createCommandContext("interactive")),
		};
	};

	it("refreshes on goal tools without tasks and retains tasks when the goal is cleared", async () => {
		const ui = await setup();
		expect(ui.setWidget.mock.lastCall?.[1]).toBeUndefined();
		ui.harness.setResponses([
			fauxAssistantMessage(fauxToolCall("create_goal", { objective: "Ship the release", max_goal_rounds: 3 }), {
				stopReason: "toolUse",
			}),
			() => {
				expect(ui.text()).toContain("Goal · active · 0/3 rounds");
				expect(ui.text()).toContain("Ship the release");
				expect(ui.text()).toContain("No tasks");
				const current = readGoalState(ui.harness.sessionManager)!;
				return fauxAssistantMessage(
					fauxToolCall("update_goal", { goal_id: current.id, revision: current.revision, action: "pause" }),
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("Paused as requested."),
		]);
		await ui.harness.session.prompt("Create and pause the release goal");
		expect(ui.text()).toContain("Goal · paused · 0/3 rounds");

		await ui.command("goal", "resume");
		expect(ui.text()).toContain("Goal · active · 0/3 rounds");

		ui.harness.setResponses([
			() => {
				const current = readGoalState(ui.harness.sessionManager)!;
				return fauxAssistantMessage(
					fauxToolCall("update_goal", { goal_id: current.id, revision: current.revision, action: "complete" }),
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("Completed."),
		]);
		await ui.harness.session.prompt("Mark the goal complete");
		expect(ui.text()).toContain("Goal · complete · 0/3 rounds");

		await ui.tool("TaskCreate", { subject: "Verify artifacts", description: "Run local checks" });
		await ui.command("goal", "clear");
		expect(ui.text()).toContain("Verify artifacts");
		expect(ui.text()).not.toContain("Goal ·");
		await ui.tool("TaskUpdate", { taskId: "1", status: "deleted" });
		expect(ui.setWidget.mock.lastCall?.[1]).toBeUndefined();
	});

	it("refreshes command changes immediately, including edit, pause, resume, and clear", async () => {
		const ui = await setup();
		await ui.command("goal", "First objective");
		expect(ui.text()).toContain("First objective");
		expect(ui.text()).toContain("Goal · active · 0/256 rounds");
		await ui.command("goal", "edit Updated objective");
		expect(ui.text()).toContain("Updated objective");
		await ui.command("goal", "pause");
		expect(ui.text()).toContain("Goal · paused · 0/256 rounds");
		await ui.command("goal", "resume");
		expect(ui.text()).toContain("Goal · active · 0/256 rounds");
		await ui.command("goal", "clear");
		expect(ui.setWidget.mock.lastCall?.[1]).toBeUndefined();
	});

	it("refreshes committed rounds before the next request and the round-limit block after settling", async () => {
		const ui = await setup(SessionManager.inMemory(), { defaultMaxGoalRounds: 1, driveOnCommand: false });
		await ui.command("goal", "Finish the release");
		ui.harness.setResponses([
			fauxAssistantMessage("First pass"),
			() => {
				expect(ui.text()).toContain("Goal · active · 1/1 rounds");
				return fauxAssistantMessage("Second pass");
			},
		]);
		await ui.harness.session.prompt("Continue the release");
		expect(ui.text()).toContain("Goal · blocked · 1/1 rounds");
	});

	it("preserves dismissal through goal changes and boundaries until /tasks or /todos reopens it", async () => {
		const ui = await setup(SessionManager.inMemory(), { defaultMaxGoalRounds: 1, driveOnCommand: false });
		await ui.command("goal", "Ship the release");
		const panel = ui.panel();
		panel.render(80);
		panel.handleMouse?.(close);
		expect(ui.setWidget.mock.lastCall?.[1]).toBeUndefined();
		await ui.command("goal", "pause");
		await ui.command("goal", "resume");
		ui.harness.setResponses([fauxAssistantMessage("First pass"), fauxAssistantMessage("Second pass")]);
		await ui.harness.session.prompt("Continue");
		expect(ui.setWidget.mock.lastCall?.[1]).toBeUndefined();
		await ui.command("tasks");
		expect(ui.text()).toContain("Goal · blocked · 1/1 rounds");
		const reopened = ui.panel();
		reopened.render(80);
		reopened.handleMouse?.(close);
		await ui.command("goal", "clear");
		await ui.command("goal", "Replacement objective");
		expect(ui.setWidget.mock.lastCall?.[1]).toBeUndefined();
		await ui.command("todos");
		expect(ui.text()).toContain("Replacement objective");
	});

	it("restores goal-only panels on resume, reload, and tree navigation", async () => {
		const manager = SessionManager.inMemory();
		const first = manager.appendCustomEntry(GOAL_STATE_ENTRY, createChange("Ship the release", 2));
		manager.appendCustomMessageEntry(GOAL_ROUND_MESSAGE, "round 1", false, {
			kind: "goal",
			goalId: "goal-seed",
			revision: 1,
			round: 1,
		});
		const second = manager.appendCustomEntry(GOAL_STATE_ENTRY, {
			kind: "goal/change",
			version: GOAL_CHANGE_VERSION,
			operation: "complete",
			goal: { id: "goal-seed", revision: 2, objective: "Ship the release", phase: "complete", maxGoalRounds: 2 },
			roundsStarted: 1,
			createdAt: 1,
			updatedAt: 2,
		} satisfies GoalChangeMeta);
		const cleared = manager.appendCustomEntry(GOAL_STATE_ENTRY, {
			kind: "goal/change",
			version: GOAL_CHANGE_VERSION,
			operation: "clear",
			cleared: { id: "goal-seed", revision: 3 },
			clearedAt: 3,
		} satisfies GoalChangeMeta);
		manager.branch(first);
		const ui = await setup(manager);
		expect(ui.text()).toContain("Ship the release");
		expect(ui.text()).toContain("Goal · active · 0/2 rounds");
		await ui.harness.session.reload();
		expect(ui.text()).toContain("Goal · active · 0/2 rounds");
		await ui.harness.session.navigateTree(second);
		expect(ui.text()).toContain("Goal · complete · 1/2 rounds");
		await ui.harness.session.navigateTree(cleared);
		expect(ui.setWidget.mock.lastCall?.[1]).toBeUndefined();
	});

	it("does not reread the branch or recreate the panel on unchanged turns or rendering", async () => {
		const ui = await setup();
		await ui.command("goal", "Ship the release");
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
