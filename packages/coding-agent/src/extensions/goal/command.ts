/**
 * Human-facing `/goal` slash command over the same-session goal store,
 * matching DeepSeek-Harness's command-goal grammar and output.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "../../core/extensions/types.ts";
import type { GoalStore } from "./store.ts";
import { GOAL_STATUS_MESSAGE, GoalError, type GoalPhase, type GoalRef, type GoalView } from "./types.ts";

const USAGE = "Usage: /goal [<objective>|clear|edit <objective>|pause|resume]";

export type GoalCommand =
	| { readonly kind: "show" }
	| { readonly kind: "create"; readonly objective: string }
	| { readonly kind: "edit"; readonly objective: string }
	| { readonly kind: "invalid-edit" }
	| { readonly kind: "pause" }
	| { readonly kind: "resume" }
	| { readonly kind: "clear" };

export interface CommandOutcome {
	readonly kind: "success" | "error";
	readonly text: string;
}

/** Parse only the grammar owned by `/goal`; arbitrary other input is an objective. */
export function parseGoalCommand(rawInput: string): GoalCommand {
	const input = rawInput.trim();
	if (input.length === 0) return { kind: "show" };
	const control = input.toLowerCase();
	if (control === "clear") return { kind: "clear" };
	if (control === "pause") return { kind: "pause" };
	if (control === "resume") return { kind: "resume" };
	if (control === "edit") return { kind: "invalid-edit" };
	if (/^edit(?=\s)/iu.test(input)) return { kind: "edit", objective: input.slice(4).trim() };
	return { kind: "create", objective: input };
}

function phaseLabel(phase: GoalPhase): string {
	switch (phase) {
		case "active":
			return "active";
		case "paused":
			return "paused";
		case "blocked":
			return "blocked";
		case "complete":
			return "complete";
	}
}

function commandHint(goal: GoalView): string {
	if (goal.phase === "active") {
		return goal.activation === "armed"
			? "/goal edit <objective>, /goal pause, /goal clear"
			: "/goal edit <objective>, /goal resume, /goal clear";
	}
	switch (goal.phase) {
		case "paused":
		case "blocked":
			return "/goal edit <objective>, /goal resume, /goal clear";
		case "complete":
			return "/goal <objective>, /goal clear";
	}
}

/** Render human-facing goal status without exposing internal compare-and-set details. */
export function renderGoal(title: string, goal: GoalView): CommandOutcome {
	const reason = goal.phase === "blocked" ? goal.blockedReason : undefined;
	const blocker = reason === undefined ? [] : [`Blocker: ${reason.code}: ${reason.message}`];
	return {
		kind: "success",
		text: [
			title,
			`Status: ${phaseLabel(goal.phase)}`,
			...blocker,
			`Objective: ${goal.objective}`,
			`Rounds: ${goal.roundsStarted}/${goal.maxGoalRounds}`,
			`Activation: ${goal.activation}`,
			"",
			`Commands: ${commandHint(goal)}`,
		].join("\n"),
	};
}

function goalRef(goal: GoalView): GoalRef {
	return { id: goal.id, revision: goal.revision };
}

function missingGoal(action: string): CommandOutcome {
	return {
		kind: "error",
		text: `No goal is currently set; /goal ${action} requires one. ${USAGE}`,
	};
}

export interface RegisterGoalCommandOptions {
	readonly store: GoalStore;
	readonly onHostPause: (ctx: ExtensionCommandContext) => void;
	readonly onGoalArmed: (ctx: ExtensionCommandContext) => void;
}

/** Register the `/goal` command with exact DeepSeek-Harness grammar and behavior. */
export function registerGoalCommand(pi: ExtensionAPI, options: RegisterGoalCommandOptions): void {
	const { store, onHostPause, onGoalArmed } = options;

	const emitOutcome = (ctx: ExtensionCommandContext, outcome: CommandOutcome): void => {
		if (ctx.hasUI) {
			ctx.ui.notify(outcome.text, outcome.kind === "error" ? "warning" : "info");
		} else {
			pi.sendMessage({ customType: GOAL_STATUS_MESSAGE, content: outcome.text, display: true });
		}
	};

	pi.registerCommand("goal", {
		description: "Set or view the goal for a long-running task [<objective>|clear|edit <objective>|pause|resume]",
		async handler(args, ctx) {
			if (ctx.inputSource === "extension") {
				throw new Error("Goal commands require a direct human invocation.");
			}
			const command = parseGoalCommand(args);
			try {
				const current = store.get(ctx.sessionManager);
				let outcome: CommandOutcome;
				let shouldDrive = false;
				let pausedByHost = false;
				switch (command.kind) {
					case "show":
						outcome =
							current === undefined
								? { kind: "success", text: `No goal is currently set.\n${USAGE}` }
								: renderGoal("Goal", current);
						break;
					case "invalid-edit":
						outcome = { kind: "error", text: `Goal editing requires a replacement objective.\n${USAGE}` };
						break;
					case "create":
						if (current !== undefined && current.phase !== "complete") {
							outcome = {
								kind: "error",
								text: `A goal is already ${phaseLabel(current.phase)}. Use /goal edit <objective> to change it or /goal clear before replacing it.`,
							};
						} else {
							const created = store.create(ctx.sessionManager, { objective: command.objective });
							outcome = renderGoal("Goal created", created);
							shouldDrive = true;
						}
						break;
					case "edit":
						if (current === undefined) {
							outcome = missingGoal("edit");
						} else if (current.phase === "complete") {
							const replaced = store.create(ctx.sessionManager, { objective: command.objective });
							outcome = renderGoal("Goal created", replaced);
							shouldDrive = true;
						} else {
							const edited = store.edit(ctx.sessionManager, goalRef(current), { objective: command.objective });
							outcome = renderGoal("Goal updated", edited);
							shouldDrive = edited.phase === "active" && edited.activation === "armed";
						}
						break;
					case "pause":
						if (current === undefined) {
							outcome = missingGoal("pause");
						} else {
							outcome = renderGoal("Goal paused", store.pause(ctx.sessionManager, goalRef(current)));
							pausedByHost = true;
						}
						break;
					case "resume":
						if (current === undefined) {
							outcome = missingGoal("resume");
						} else {
							outcome = renderGoal("Goal resumed", store.resume(ctx.sessionManager, goalRef(current)));
							shouldDrive = true;
						}
						break;
					case "clear":
						if (current === undefined) {
							outcome = { kind: "success", text: "No goal to clear." };
						} else {
							store.clear(ctx.sessionManager, goalRef(current));
							outcome = { kind: "success", text: "Goal cleared." };
						}
						break;
				}
				emitOutcome(ctx, outcome);
				if (pausedByHost) onHostPause(ctx);
				if (shouldDrive) onGoalArmed(ctx);
			} catch (error: unknown) {
				if (error instanceof GoalError && error.code !== "GOAL_STATE_CORRUPT") {
					emitOutcome(ctx, {
						kind: "error",
						text: "The goal command is not valid for the current state. Run /goal to view available commands.",
					});
					return;
				}
				throw error;
			}
		},
	});
}
