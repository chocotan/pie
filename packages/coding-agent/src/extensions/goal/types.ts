/**
 * Pure domain types, protocol constants, and error codes for same-session goals,
 * modeled after DeepSeek-Harness's goal architecture.
 */

export const GOAL_STATE_ENTRY = "pie.goal";
export const GOAL_ROUND_MESSAGE = "pie.goal-round";
export const GOAL_STATUS_MESSAGE = "pie.goal-status";
export const GOAL_CHANGED_EVENT = "pie.goal-changed";
export const GOAL_ACTIVATION_CHANGED_EVENT = "pie.goal-activation-changed";
export const GOAL_CHANGE_VERSION = 1;
export const DEFAULT_MAX_GOAL_ROUNDS = 256;
export const DEFAULT_BLOCKED_AFTER_ROUNDS = 3;

/** Compare-and-set identity for one exact goal revision. */
export interface GoalRef {
	readonly id: string;
	readonly revision: number;
}

/** Input whose omitted round cap is resolved by extension configuration. */
export interface CreateGoalRequest {
	readonly objective: string;
	readonly maxGoalRounds?: number;
}

/** Fields changed by an edit; at least one must be present. */
export interface EditGoalRequest {
	readonly objective?: string;
	readonly maxGoalRounds?: number;
}

/** Durable continuation phase. Activation is process-local and separate. */
export type GoalPhase = "active" | "paused" | "blocked" | "complete";

/** Whether this live process may automatically continue an active goal. */
export type GoalActivation = "armed" | "disarmed";

/** Goal state-changing verbs recorded in the durable session branch. */
export type GoalOperation = "create" | "edit" | "pause" | "resume" | "complete" | "block" | "clear";

/** Machine-routable and human-readable explanation for a blocked goal. */
export interface GoalBlockReason {
	readonly code: string;
	readonly message: string;
}

/** Full durable state written by every non-clear goal mutation. */
export interface GoalSnapshot extends GoalRef {
	readonly objective: string;
	readonly phase: GoalPhase;
	readonly blockedReason?: GoalBlockReason;
	readonly maxGoalRounds: number;
}

/** Durable goal state derived from the session branch (without process-local activation). */
export interface GoalRecord extends GoalSnapshot {
	readonly roundsStarted: number;
	readonly createdAt: number;
	readonly updatedAt: number;
}

/** Current live goal view, including process-local continuation activation. */
export interface GoalView extends GoalRecord {
	readonly activation: GoalActivation;
}

/** Full-snapshot goal mutation committed as a durable session entry. */
export interface GoalSnapshotChangeMeta {
	readonly kind: "goal/change";
	readonly version: 1;
	readonly operation: Exclude<GoalOperation, "clear">;
	readonly goal: GoalSnapshot;
	readonly roundsStarted: number;
	readonly createdAt: number;
	readonly updatedAt: number;
}

/** Tombstone retained when the current goal is cleared. */
export interface GoalClearChangeMeta {
	readonly kind: "goal/change";
	readonly version: 1;
	readonly operation: "clear";
	readonly cleared: GoalRef;
	readonly clearedAt: number;
}

/** Durable change union persisted under GOAL_STATE_ENTRY. */
export type GoalChangeMeta = GoalSnapshotChangeMeta | GoalClearChangeMeta;

/** Message attribution stored in details of admitted continuation rounds. */
export interface GoalMessageSource {
	readonly kind: "goal";
	readonly goalId: string;
	readonly revision: number;
	readonly round: number;
}

/** Live notification emitted after one durable goal mutation commits. */
export interface GoalChanged {
	readonly operation: GoalOperation;
	readonly ref: GoalRef;
	readonly goal?: GoalView;
}

/** Live notification emitted when process-local activation changes. */
export interface GoalActivationChanged {
	readonly goal?: {
		readonly id: string;
		readonly revision: number;
		readonly activation: GoalActivation;
	};
}

/** Stable error codes for rejected goal reads, mutations, and tool policy checks. */
export type GoalErrorCode =
	| "GOAL_NOT_FOUND"
	| "GOAL_ALREADY_EXISTS"
	| "GOAL_STALE_REVISION"
	| "GOAL_INVALID_OBJECTIVE"
	| "GOAL_INVALID_MAX_ROUNDS"
	| "GOAL_INVALID_BLOCK_REASON"
	| "GOAL_INVALID_EDIT"
	| "GOAL_INVALID_TRANSITION"
	| "GOAL_STATE_CORRUPT"
	| "GOAL_TOOL_INVALID_UPDATE"
	| "GOAL_TOOL_AUTHORITY_REQUIRED"
	| "GOAL_TOOL_RESUME_PAUSED"
	| "GOAL_TOOL_BLOCK_THRESHOLD";

/** Structured error thrown by the goal domain and tool policy boundaries. */
export class GoalError extends Error {
	readonly code: GoalErrorCode;

	constructor(message: string, code: GoalErrorCode) {
		super(message);
		this.name = "GoalError";
		this.code = code;
	}
}
