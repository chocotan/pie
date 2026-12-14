/**
 * Open-turn execution authority checks for model-facing goal tools,
 * adapted from DeepSeek-Harness's tool-goal authority and turn projection.
 */

import { GoalError, type GoalView } from "./types.ts";

/** Goal identity carried by one admitted goal-round message in the open run. */
export interface GoalRoundIdentity {
	readonly goalId: string;
	readonly revision: number;
	readonly round: number;
}

/** Authority inputs committed in the current open run, or null when idle. */
export interface OpenTurnAuthority {
	/** Whether host-attested human input was committed in this open run. */
	directHuman: boolean;
	/** Distinct identities of admitted goal rounds committed in this open run. */
	readonly goalRounds: GoalRoundIdentity[];
}

/** Hard authority granted to one state-changing goal tool call. */
export type GoalToolAuthority =
	| { readonly kind: "direct-human" }
	| { readonly kind: "goal-round"; readonly goal: GoalView };

/** Create an empty authority record for a freshly opened run. */
export function createOpenTurnAuthority(): OpenTurnAuthority {
	return { directHuman: false, goalRounds: [] };
}

/** Record an admitted goal round identity once in first-commit order. */
export function recordGoalRound(turn: OpenTurnAuthority, identity: GoalRoundIdentity): void {
	if (
		turn.goalRounds.some(
			(seen) =>
				seen.goalId === identity.goalId && seen.revision === identity.revision && seen.round === identity.round,
		)
	) {
		return;
	}
	turn.goalRounds.push(identity);
}

/** Require an open model run before evaluating tool authority. */
export function requireOpenTurn(turn: OpenTurnAuthority | null): OpenTurnAuthority {
	if (turn === null) {
		throw new GoalError("goal tools require an open model turn", "GOAL_TOOL_AUTHORITY_REQUIRED");
	}
	return turn;
}

/** Require authority originating in a direct human message on the top-level session. */
export function requireDirectHuman(turn: OpenTurnAuthority | null): void {
	const open = requireOpenTurn(turn);
	if (open.directHuman) return;
	throw new GoalError(
		"this goal operation requires a direct human turn on a top-level agent",
		"GOAL_TOOL_AUTHORITY_REQUIRED",
	);
}

function isMatchingGoalRound(turn: OpenTurnAuthority, goal: GoalView): boolean {
	return turn.goalRounds.some(
		(round) => round.goalId === goal.id && round.revision === goal.revision && round.round === goal.roundsStarted,
	);
}

/** Resolve completion/blocking authority from direct human input or the exact matching goal round. */
export function completionAuthority(turn: OpenTurnAuthority | null, goal: GoalView | undefined): GoalToolAuthority {
	const open = requireOpenTurn(turn);
	if (open.directHuman) return { kind: "direct-human" };
	if (goal !== undefined && isMatchingGoalRound(open, goal)) {
		return { kind: "goal-round", goal };
	}
	throw new GoalError(
		"complete and blocked require a direct human turn or the current goal round",
		"GOAL_TOOL_AUTHORITY_REQUIRED",
	);
}
