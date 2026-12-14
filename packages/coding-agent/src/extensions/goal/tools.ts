/**
 * Model-facing `get_goal`, `create_goal`, and `update_goal` tools over the
 * same-session goal store, matching DeepSeek-Harness's tool-goal contract.
 */

import { Type } from "typebox";
import { StringEnum } from "../../core/extensions/pi-ai-extension-view.ts";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { completionAuthority, type OpenTurnAuthority, requireDirectHuman } from "./authority.ts";
import { renderGoalGuidance, renderWrapupContext } from "./prompt.ts";
import type { GoalStore } from "./store.ts";
import { GoalError, type GoalRef, type GoalView } from "./types.ts";

const UPDATE_ACTIONS = ["edit", "pause", "resume", "complete", "blocked"] as const;

const CREATE_DESCRIPTION =
	"Create a persisted goal that keeps this session working across automatic continuation rounds. " +
	"Proactively call this first (before TaskCreate, delegation, or edits) whenever a direct human request " +
	"establishes a substantial multi-step objective (such as a broad review, refactor, audit-and-fix, or " +
	'multi-deliverable task), even if the user did not say "goal" or use /goal. Skip for single-turn questions, ' +
	"plan-only or handoff-document requests, and small one-off edits.";

const GET_DESCRIPTION = "Read the current session goal, including the id and revision that update_goal requires.";

type GoalToolValue =
	| { goal: null }
	| {
			goal: {
				id: string;
				revision: number;
				objective: string;
				phase: GoalView["phase"];
				roundsStarted: number;
				maxGoalRounds: number;
				blockedReason?: { code: string; message: string };
			};
			activation: GoalView["activation"];
	  };

function hasText(value: string | undefined): value is string {
	return value !== undefined && value !== "";
}

function hasRoundCap(value: number | undefined): value is number {
	return value !== undefined && value !== 0;
}

function goalRef(goalId: string, revision: number): GoalRef {
	if (goalId.length === 0 || goalId !== goalId.trim() || !Number.isSafeInteger(revision) || revision < 1) {
		throw new GoalError(
			"goal_id must be non-empty and revision must be a positive safe integer",
			"GOAL_TOOL_INVALID_UPDATE",
		);
	}
	return { id: goalId, revision };
}

function goalValue(goal: GoalView | undefined): GoalToolValue {
	if (goal === undefined) return { goal: null };
	return {
		goal: {
			id: goal.id,
			revision: goal.revision,
			objective: goal.objective,
			phase: goal.phase,
			roundsStarted: goal.roundsStarted,
			maxGoalRounds: goal.maxGoalRounds,
			...(goal.blockedReason === undefined
				? {}
				: { blockedReason: { code: goal.blockedReason.code, message: goal.blockedReason.message } }),
		},
		activation: goal.activation,
	};
}

function toolResult(value: GoalToolValue) {
	return {
		content: [{ type: "text" as const, text: JSON.stringify(value) }],
		details: value,
	};
}

export interface RegisterGoalToolsOptions {
	readonly store: GoalStore;
	readonly blockedAfterConsecutiveRounds: number;
	readonly getOpenTurn: () => OpenTurnAuthority | null;
	readonly deferWrapup: (text: string) => void;
}

/** Register `get_goal`, `create_goal`, and `update_goal` with exact DSH semantics. */
export function registerGoalTools(pi: ExtensionAPI, options: RegisterGoalToolsOptions): void {
	const { store, blockedAfterConsecutiveRounds, getOpenTurn, deferWrapup } = options;
	const guidance = renderGoalGuidance(blockedAfterConsecutiveRounds);

	pi.registerTool({
		name: "get_goal",
		label: "Read current goal",
		description: GET_DESCRIPTION,
		parameters: Type.Object({}),
		annotations: { readOnlyHint: true },
		async execute(_id, _args, _signal, _update, ctx) {
			return toolResult(goalValue(store.get(ctx.sessionManager)));
		},
	});

	pi.registerTool({
		name: "create_goal",
		label: "Create goal",
		description: CREATE_DESCRIPTION,
		promptSnippet: "Proactively create a persisted goal before substantial multi-step work",
		promptGuidelines: [guidance],
		executionMode: "sequential",
		parameters: Type.Object({
			objective: Type.String({
				description: "The concrete completion objective inferred from the direct human request.",
			}),
			max_goal_rounds: Type.Optional(
				Type.Number({
					description: "Optional positive safe-integer limit on automatic continuation rounds.",
				}),
			),
		}),
		async execute(_id, args, _signal, _update, ctx) {
			requireDirectHuman(getOpenTurn());
			const goal = store.create(ctx.sessionManager, {
				objective: args.objective,
				...(args.max_goal_rounds === undefined ? {} : { maxGoalRounds: args.max_goal_rounds }),
			});
			return toolResult(goalValue(goal));
		},
	});

	pi.registerTool({
		name: "update_goal",
		label: "Update goal",
		description: "Update the current goal.",
		executionMode: "sequential",
		parameters: Type.Object({
			goal_id: Type.String({ description: "Exact id returned by get_goal." }),
			revision: Type.Number({ description: "Exact positive revision returned by get_goal." }),
			action: StringEnum(UPDATE_ACTIONS, {
				description:
					"edit, pause, and resume require a direct top-level human request. complete and blocked are also allowed " +
					"during an automatic continuation of this goal; blocked is rejected before the configured minimum round count.",
			}),
			objective: Type.Optional(Type.String({ description: "Replacement objective; valid only with action edit." })),
			max_goal_rounds: Type.Optional(Type.Number({ description: "Replacement cap; valid only with action edit." })),
			blocked_reason: Type.Optional(
				Type.String({
					description:
						"Required only with action blocked: the concrete condition that persisted across rounds and blocks progress.",
				}),
			),
		}),
		async execute(_id, args, _signal, _update, ctx) {
			const turn = getOpenTurn();
			const ref = goalRef(args.goal_id, args.revision);
			if (args.action === "edit") {
				requireDirectHuman(turn);
				const goal = store.edit(ctx.sessionManager, ref, {
					...(hasText(args.objective) ? { objective: args.objective } : {}),
					...(hasRoundCap(args.max_goal_rounds) ? { maxGoalRounds: args.max_goal_rounds } : {}),
				});
				return toolResult(goalValue(goal));
			}
			if (args.action === "pause" || args.action === "resume") {
				requireDirectHuman(turn);
				const current = store.get(ctx.sessionManager);
				if (
					args.action === "resume" &&
					current?.id === ref.id &&
					current.revision === ref.revision &&
					current.phase === "paused"
				) {
					throw new GoalError(
						"the model cannot resume a paused goal; the user must resume it",
						"GOAL_TOOL_RESUME_PAUSED",
					);
				}
				const goal =
					args.action === "pause" ? store.pause(ctx.sessionManager, ref) : store.resume(ctx.sessionManager, ref);
				return toolResult(goalValue(goal));
			}
			const authority = completionAuthority(turn, store.get(ctx.sessionManager));
			if (
				args.action === "blocked" &&
				(args.blocked_reason === undefined || args.blocked_reason.trim().length === 0)
			) {
				throw new GoalError("blocked_reason is required with action blocked", "GOAL_TOOL_INVALID_UPDATE");
			}
			if (
				args.action === "blocked" &&
				authority.kind === "goal-round" &&
				authority.goal.roundsStarted < blockedAfterConsecutiveRounds
			) {
				throw new GoalError(
					`blocked requires at least ${blockedAfterConsecutiveRounds} consecutive goal rounds; ` +
						`current round is ${authority.goal.roundsStarted}`,
					"GOAL_TOOL_BLOCK_THRESHOLD",
				);
			}
			const goal =
				args.action === "complete"
					? store.complete(ctx.sessionManager, ref)
					: store.block(ctx.sessionManager, ref, {
							code: "model-reported",
							message: args.blocked_reason!,
						});
			if (authority.kind === "goal-round") {
				deferWrapup(
					args.action === "complete"
						? renderWrapupContext(goal.objective)
						: renderWrapupContext(goal.objective, args.blocked_reason),
				);
			}
			return toolResult(goalValue(goal));
		},
	});
}
