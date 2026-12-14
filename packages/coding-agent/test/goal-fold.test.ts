import { describe, expect, it } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import {
	decodeGoalChange,
	decodeGoalRoundSource,
	GOAL_CHANGE_VERSION,
	GOAL_ROUND_MESSAGE,
	GOAL_STATE_ENTRY,
	type GoalChangeMeta,
	GoalError,
	parseGoalCommand,
	readGoalState,
	renderGoal,
	renderGoalGuidance,
	renderGoalRoundPrompt,
	renderWrapupContext,
} from "../src/extensions/goal/index.ts";

describe("goal fold and decoders", () => {
	it("ignores unrelated or legacy goal entries without failing replay", () => {
		const manager = SessionManager.inMemory();
		manager.appendCustomEntry(GOAL_STATE_ENTRY, {
			goal: { objective: "Legacy shape", status: "active", rounds: 1, maxRounds: 64 },
		});
		expect(decodeGoalChange({ goal: { objective: "Legacy" } })).toBeUndefined();
		expect(decodeGoalRoundSource({ round: 1 })).toBeUndefined();
		expect(readGoalState(manager)).toBeNull();
	});

	it("folds create, admitted rounds, edit, pause, resume, block, complete, and clear strictly", () => {
		const manager = SessionManager.inMemory();
		manager.appendCustomEntry(GOAL_STATE_ENTRY, {
			kind: "goal/change",
			version: GOAL_CHANGE_VERSION,
			operation: "create",
			goal: { id: "goal-a", revision: 1, objective: "Ship v1", phase: "active", maxGoalRounds: 5 },
			roundsStarted: 0,
			createdAt: 100,
			updatedAt: 100,
		} satisfies GoalChangeMeta);
		manager.appendCustomMessageEntry(GOAL_ROUND_MESSAGE, "r1", false, {
			kind: "goal",
			goalId: "goal-a",
			revision: 1,
			round: 1,
		});
		manager.appendCustomEntry(GOAL_STATE_ENTRY, {
			kind: "goal/change",
			version: GOAL_CHANGE_VERSION,
			operation: "edit",
			goal: { id: "goal-a", revision: 2, objective: "Ship v2", phase: "active", maxGoalRounds: 6 },
			roundsStarted: 1,
			createdAt: 100,
			updatedAt: 200,
		} satisfies GoalChangeMeta);
		manager.appendCustomEntry(GOAL_STATE_ENTRY, {
			kind: "goal/change",
			version: GOAL_CHANGE_VERSION,
			operation: "block",
			goal: {
				id: "goal-a",
				revision: 3,
				objective: "Ship v2",
				phase: "blocked",
				blockedReason: { code: "model-reported", message: "Missing key" },
				maxGoalRounds: 6,
			},
			roundsStarted: 1,
			createdAt: 100,
			updatedAt: 300,
		} satisfies GoalChangeMeta);

		expect(readGoalState(manager)).toEqual({
			id: "goal-a",
			revision: 3,
			objective: "Ship v2",
			phase: "blocked",
			blockedReason: { code: "model-reported", message: "Missing key" },
			maxGoalRounds: 6,
			roundsStarted: 1,
			createdAt: 100,
			updatedAt: 300,
		});

		manager.appendCustomEntry(GOAL_STATE_ENTRY, {
			kind: "goal/change",
			version: GOAL_CHANGE_VERSION,
			operation: "clear",
			cleared: { id: "goal-a", revision: 4 },
			clearedAt: 400,
		} satisfies GoalChangeMeta);
		expect(readGoalState(manager)).toBeNull();
	});

	it("fails loudly with GOAL_STATE_CORRUPT on skipped round, reused id, or bad revision", () => {
		const skippedRound = SessionManager.inMemory();
		skippedRound.appendCustomEntry(GOAL_STATE_ENTRY, {
			kind: "goal/change",
			version: GOAL_CHANGE_VERSION,
			operation: "create",
			goal: { id: "goal-1", revision: 1, objective: "Work", phase: "active", maxGoalRounds: 5 },
			roundsStarted: 0,
			createdAt: 1,
			updatedAt: 1,
		} satisfies GoalChangeMeta);
		skippedRound.appendCustomMessageEntry(GOAL_ROUND_MESSAGE, "r2", false, {
			kind: "goal",
			goalId: "goal-1",
			revision: 1,
			round: 2,
		});
		expect(() => readGoalState(skippedRound)).toThrow(GoalError);
		expect(() => readGoalState(skippedRound)).toThrow(/GOAL_STATE_CORRUPT|not the next admitted round/);

		const reusedId = SessionManager.inMemory();
		reusedId.appendCustomEntry(GOAL_STATE_ENTRY, {
			kind: "goal/change",
			version: GOAL_CHANGE_VERSION,
			operation: "create",
			goal: { id: "goal-dup", revision: 1, objective: "First", phase: "active", maxGoalRounds: 2 },
			roundsStarted: 0,
			createdAt: 1,
			updatedAt: 1,
		} satisfies GoalChangeMeta);
		reusedId.appendCustomEntry(GOAL_STATE_ENTRY, {
			kind: "goal/change",
			version: GOAL_CHANGE_VERSION,
			operation: "clear",
			cleared: { id: "goal-dup", revision: 2 },
			clearedAt: 2,
		} satisfies GoalChangeMeta);
		reusedId.appendCustomEntry(GOAL_STATE_ENTRY, {
			kind: "goal/change",
			version: GOAL_CHANGE_VERSION,
			operation: "create",
			goal: { id: "goal-dup", revision: 1, objective: "Second", phase: "active", maxGoalRounds: 2 },
			roundsStarted: 0,
			createdAt: 3,
			updatedAt: 3,
		} satisfies GoalChangeMeta);
		expect(() => readGoalState(reusedId)).toThrow(GoalError);
	});
});

describe("goal command parser and renderers", () => {
	it("parses exact DSH /goal grammar", () => {
		expect(parseGoalCommand("")).toEqual({ kind: "show" });
		expect(parseGoalCommand("   ")).toEqual({ kind: "show" });
		expect(parseGoalCommand("CLEAR")).toEqual({ kind: "clear" });
		expect(parseGoalCommand("pause")).toEqual({ kind: "pause" });
		expect(parseGoalCommand("Resume")).toEqual({ kind: "resume" });
		expect(parseGoalCommand("edit")).toEqual({ kind: "invalid-edit" });
		expect(parseGoalCommand("edit   New target ")).toEqual({ kind: "edit", objective: "New target" });
		expect(parseGoalCommand("editor feature")).toEqual({ kind: "create", objective: "editor feature" });
		expect(parseGoalCommand("Ship the release")).toEqual({ kind: "create", objective: "Ship the release" });
	});

	it("renders command status, round prompts, and wrap-up instructions", () => {
		const rendered = renderGoal("Goal", {
			id: "goal-1",
			revision: 2,
			objective: "Fix all tests",
			phase: "blocked",
			blockedReason: { code: "round-limit", message: "Reached limit" },
			roundsStarted: 3,
			maxGoalRounds: 3,
			createdAt: 1,
			updatedAt: 2,
			activation: "disarmed",
		});
		expect(rendered.kind).toBe("success");
		expect(rendered.text).toContain("Status: blocked");
		expect(rendered.text).toContain("Blocker: round-limit: Reached limit");
		expect(rendered.text).toContain("Rounds: 3/3");
		expect(rendered.text).toContain("Activation: disarmed");
		expect(rendered.text).toContain("/goal resume");

		const round = renderGoalRoundPrompt(
			{
				id: "goal-1",
				revision: 1,
				objective: "Fix all tests",
				phase: "active",
				roundsStarted: 0,
				maxGoalRounds: 256,
				createdAt: 1,
				updatedAt: 1,
				activation: "armed",
			},
			1,
		);
		expect(round).toContain("<goal_round>");
		expect(round).toContain("Round: 1/256");

		expect(renderWrapupContext("Fix all tests")).toContain("<goal_complete>");
		expect(renderWrapupContext("Fix all tests", "Missing token")).toContain("<goal_blocked>");
		expect(renderWrapupContext("Fix all tests", "Missing token")).toContain("Missing token");

		const guidance = renderGoalGuidance(3);
		expect(guidance).toContain("call create_goal first");
		expect(guidance).toContain("before TaskCreate");
		expect(guidance).toContain("Skip create_goal for single-turn questions");
		expect(guidance).toContain("at least 3 consecutive goal rounds");
	});
});
