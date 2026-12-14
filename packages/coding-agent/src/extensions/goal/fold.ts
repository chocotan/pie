/**
 * Pure replay fold and strict decoder for durable goal changes and admitted rounds,
 * adapted from DeepSeek-Harness's goal fold.
 */

import type { ReadonlySessionManager, SessionEntry } from "../../core/session-manager.ts";
import {
	GOAL_CHANGE_VERSION,
	GOAL_ROUND_MESSAGE,
	GOAL_STATE_ENTRY,
	type GoalBlockReason,
	type GoalChangeMeta,
	type GoalClearChangeMeta,
	GoalError,
	type GoalMessageSource,
	type GoalOperation,
	type GoalPhase,
	type GoalRecord,
	type GoalRef,
	type GoalSnapshot,
	type GoalSnapshotChangeMeta,
} from "./types.ts";

const SNAPSHOT_OPERATIONS: ReadonlySet<Exclude<GoalOperation, "clear">> = new Set([
	"create",
	"edit",
	"pause",
	"resume",
	"complete",
	"block",
]);
const PHASES: ReadonlySet<GoalPhase> = new Set(["active", "paused", "blocked", "complete"]);
const RESUMABLE_PHASES: ReadonlySet<GoalPhase> = new Set(["active", "paused", "blocked"]);
const BLOCK_CODE_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** Mutable accumulator used while folding durable branch entries. */
export interface GoalFoldState {
	goal: GoalSnapshot | undefined;
	roundsStarted: number;
	createdAt: number | undefined;
	updatedAt: number | undefined;
	lastRef: GoalRef | undefined;
	seenGoalIds: Set<string>;
}

/** Pure replay result over a session branch. */
export interface FoldedGoal {
	readonly record: GoalRecord | null;
	readonly lastRef?: GoalRef;
	readonly seenGoalIds: ReadonlySet<string>;
}

/** Build an empty replay accumulator. */
export function emptyGoalFoldState(): GoalFoldState {
	return {
		goal: undefined,
		roundsStarted: 0,
		createdAt: undefined,
		updatedAt: undefined,
		lastRef: undefined,
		seenGoalIds: new Set(),
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(record: Record<string, unknown>, expected: readonly string[]): boolean {
	const keys = Object.keys(record);
	if (keys.length !== expected.length) return false;
	for (const key of expected) {
		if (!Object.hasOwn(record, key)) return false;
	}
	return true;
}

function sameBlockReason(a: GoalBlockReason | undefined, b: GoalBlockReason | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return a.code === b.code && a.message === b.message;
}

function positiveInteger(value: unknown, field: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
		throw new Error(`goal change ${field} must be a positive safe integer`);
	}
	return value;
}

function nonNegativeInteger(value: unknown, field: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		throw new Error(`goal change ${field} must be a non-negative safe integer`);
	}
	return value;
}

function decodeBlockReason(value: unknown): GoalBlockReason {
	if (!isRecord(value) || !hasExactKeys(value, ["code", "message"])) {
		throw new Error("goal change goal.blockedReason must have exactly code and message fields");
	}
	const code = value.code;
	const message = value.message;
	if (typeof code !== "string" || !BLOCK_CODE_PATTERN.test(code)) {
		throw new Error("goal change goal.blockedReason.code must be lower-kebab-case");
	}
	if (typeof message !== "string" || message.trim().length === 0 || message !== message.trim()) {
		throw new Error("goal change goal.blockedReason.message must be non-empty and normalized");
	}
	return { code, message };
}

function decodeSnapshot(value: unknown): GoalSnapshot {
	if (!isRecord(value)) throw new Error("goal change goal must be a record");
	const id = value.id;
	const objective = value.objective;
	const phaseRaw = value.phase;
	if (typeof id !== "string" || id.length === 0) {
		throw new Error("goal change goal.id must be a non-empty string");
	}
	if (typeof objective !== "string" || objective.trim().length === 0 || objective !== objective.trim()) {
		throw new Error("goal change goal.objective must be non-empty and normalized");
	}
	if (typeof phaseRaw !== "string" || !PHASES.has(phaseRaw as GoalPhase)) {
		throw new Error("goal change goal.phase is invalid");
	}
	const phase = phaseRaw as GoalPhase;
	const expectedKeys =
		phase === "blocked"
			? (["blockedReason", "id", "maxGoalRounds", "objective", "phase", "revision"] as const)
			: (["id", "maxGoalRounds", "objective", "phase", "revision"] as const);
	if (!hasExactKeys(value, expectedKeys)) {
		throw new Error(`goal change goal for phase ${phase} must have exactly ${expectedKeys.join(",")} fields`);
	}
	return {
		id,
		revision: positiveInteger(value.revision, "goal.revision"),
		objective,
		phase,
		maxGoalRounds: positiveInteger(value.maxGoalRounds, "goal.maxGoalRounds"),
		...(phase === "blocked" ? { blockedReason: decodeBlockReason(value.blockedReason) } : {}),
	};
}

function decodeRef(value: unknown): GoalRef {
	if (!isRecord(value) || !hasExactKeys(value, ["id", "revision"])) {
		throw new Error("goal clear tombstone must have exactly id and revision fields");
	}
	const id = value.id;
	if (typeof id !== "string" || id.length === 0) {
		throw new Error("goal clear tombstone id must be a non-empty string");
	}
	return { id, revision: positiveInteger(value.revision, "cleared.revision") };
}

/**
 * Decode a durable value that declares itself as `kind: "goal/change"`.
 * Unrelated payloads return `undefined`; malformed goal changes fail replay loudly.
 */
export function decodeGoalChange(value: unknown): GoalChangeMeta | undefined {
	if (!isRecord(value) || value.kind !== "goal/change") return undefined;
	if (value.version !== GOAL_CHANGE_VERSION) {
		throw new Error(`unsupported goal change version ${String(value.version)}`);
	}
	if (value.operation === "clear") {
		const expected = ["cleared", "clearedAt", "kind", "operation", "version"] as const;
		if (!hasExactKeys(value, expected)) {
			throw new Error(`goal clear change must have exactly ${expected.join(",")} fields`);
		}
		return {
			kind: "goal/change",
			version: GOAL_CHANGE_VERSION,
			operation: "clear",
			cleared: decodeRef(value.cleared),
			clearedAt: nonNegativeInteger(value.clearedAt, "clearedAt"),
		} satisfies GoalClearChangeMeta;
	}
	if (
		typeof value.operation !== "string" ||
		!SNAPSHOT_OPERATIONS.has(value.operation as Exclude<GoalOperation, "clear">)
	) {
		throw new Error("goal change operation is invalid");
	}
	const expected = ["createdAt", "goal", "kind", "operation", "roundsStarted", "updatedAt", "version"] as const;
	if (!hasExactKeys(value, expected)) {
		throw new Error(`goal snapshot change must have exactly ${expected.join(",")} fields`);
	}
	const createdAt = nonNegativeInteger(value.createdAt, "createdAt");
	const updatedAt = nonNegativeInteger(value.updatedAt, "updatedAt");
	if (updatedAt < createdAt) throw new Error("goal change updatedAt cannot precede createdAt");
	const goal = decodeSnapshot(value.goal);
	const roundsStarted = nonNegativeInteger(value.roundsStarted, "roundsStarted");
	if (roundsStarted > goal.maxGoalRounds) {
		throw new Error("goal change roundsStarted cannot exceed goal.maxGoalRounds");
	}
	return {
		kind: "goal/change",
		version: GOAL_CHANGE_VERSION,
		operation: value.operation as Exclude<GoalOperation, "clear">,
		goal,
		roundsStarted,
		createdAt,
		updatedAt,
	} satisfies GoalSnapshotChangeMeta;
}

/** Decode and strictly validate the GoalMessageSource carried on an admitted round entry. */
export function decodeGoalRoundSource(value: unknown): GoalMessageSource | undefined {
	if (!isRecord(value) || value.kind !== "goal") return undefined;
	const goalId = value.goalId;
	const revision = value.revision;
	const round = value.round;
	if (
		typeof goalId !== "string" ||
		goalId.length === 0 ||
		typeof revision !== "number" ||
		!Number.isSafeInteger(revision) ||
		revision < 1 ||
		typeof round !== "number" ||
		!Number.isSafeInteger(round) ||
		round < 1
	) {
		throw new Error("goal message source is invalid");
	}
	return { kind: "goal", goalId, revision, round };
}

/** Return the revision identity carried by a snapshot or clear tombstone. */
export function goalChangeRef(change: GoalChangeMeta): GoalRef {
	return change.operation === "clear" ? change.cleared : { id: change.goal.id, revision: change.goal.revision };
}

function requireSameDefinition(current: GoalSnapshot, next: GoalSnapshot, operation: GoalOperation): void {
	if (next.objective !== current.objective || next.maxGoalRounds !== current.maxGoalRounds) {
		throw new Error(`goal ${operation} cannot change objective or maxGoalRounds`);
	}
}

function requireNextRevision(current: GoalSnapshot, next: GoalRef, operation: GoalOperation): void {
	if (next.id !== current.id || next.revision !== current.revision + 1) {
		throw new Error(`goal ${operation} must advance the current goal by one revision`);
	}
}

function validateSnapshotTransition(state: GoalFoldState, change: GoalSnapshotChangeMeta, current: GoalSnapshot): void {
	const next = change.goal;
	requireNextRevision(current, next, change.operation);
	if (state.updatedAt === undefined) throw new Error("current goal fold lacks updatedAt");
	if (
		change.createdAt !== state.createdAt ||
		change.updatedAt < state.updatedAt ||
		change.roundsStarted !== state.roundsStarted
	) {
		throw new Error(`goal ${change.operation} does not preserve the current counters and timestamps`);
	}
	switch (change.operation) {
		case "edit":
			if (next.phase !== current.phase || !sameBlockReason(next.blockedReason, current.blockedReason)) {
				throw new Error("goal edit cannot change phase or blocked reason");
			}
			break;
		case "pause":
			requireSameDefinition(current, next, change.operation);
			if (current.phase !== "active" || next.phase !== "paused") {
				throw new Error("goal pause has an invalid phase transition");
			}
			break;
		case "resume":
			requireSameDefinition(current, next, change.operation);
			if (
				!RESUMABLE_PHASES.has(current.phase) ||
				next.phase !== "active" ||
				state.roundsStarted >= next.maxGoalRounds
			) {
				throw new Error("goal resume has an invalid phase transition or exhausted round budget");
			}
			break;
		case "complete":
			requireSameDefinition(current, next, change.operation);
			if (current.phase === "complete" || next.phase !== "complete") {
				throw new Error("goal complete has an invalid phase transition");
			}
			break;
		case "block":
			requireSameDefinition(current, next, change.operation);
			if (current.phase !== "active" || next.phase !== "blocked") {
				throw new Error("goal block has an invalid phase transition");
			}
			break;
		case "create":
			throw new Error("goal create cannot be validated as a current-goal transition");
	}
}

/** Validate and apply one decoded goal change to a mutable accumulator. */
export function applyGoalChange(state: GoalFoldState, change: GoalChangeMeta): void {
	const ref = goalChangeRef(change);
	if (change.operation === "clear") {
		const current = state.goal;
		if (current === undefined) throw new Error("goal clear requires a current goal");
		requireNextRevision(current, change.cleared, change.operation);
		if (state.updatedAt === undefined) throw new Error("current goal fold lacks updatedAt");
		if (change.clearedAt < state.updatedAt) {
			throw new Error("goal clear timestamp cannot precede the current goal update");
		}
		state.goal = undefined;
		state.roundsStarted = 0;
		state.createdAt = undefined;
		state.updatedAt = undefined;
		state.lastRef = ref;
		return;
	}
	if (change.operation === "create") {
		if (
			change.goal.revision !== 1 ||
			change.goal.phase !== "active" ||
			change.roundsStarted !== 0 ||
			(state.goal !== undefined && state.goal.phase !== "complete") ||
			state.seenGoalIds.has(change.goal.id)
		) {
			throw new Error("goal create requires a fresh active revision-one goal with zero rounds");
		}
		state.seenGoalIds.add(change.goal.id);
	} else {
		const current = state.goal;
		if (current === undefined) throw new Error(`goal ${change.operation} requires a current goal`);
		validateSnapshotTransition(state, change, current);
	}
	state.goal = change.goal;
	state.roundsStarted = change.roundsStarted;
	state.createdAt = change.createdAt;
	state.updatedAt = change.updatedAt;
	state.lastRef = ref;
}

/** Apply one branch entry to the strict durable goal fold. */
export function applyGoalEntry(state: GoalFoldState, entry: SessionEntry): void {
	if (entry.type === "custom" && entry.customType === GOAL_STATE_ENTRY) {
		const change = decodeGoalChange(entry.data);
		if (change === undefined) return;
		applyGoalChange(state, change);
		return;
	}
	if (entry.type === "custom_message" && entry.customType === GOAL_ROUND_MESSAGE) {
		const source = decodeGoalRoundSource(entry.details);
		if (source === undefined) return;
		const current = state.goal;
		if (
			current === undefined ||
			current.phase !== "active" ||
			source.goalId !== current.id ||
			source.revision !== current.revision ||
			source.round !== state.roundsStarted + 1 ||
			source.round > current.maxGoalRounds
		) {
			throw new Error(`goal round at entry ${entry.id} is not the next admitted round of the active goal`);
		}
		state.roundsStarted = source.round;
	}
}

/** Fold current durable goal state from the active branch without invoking getBranch(). */
export function foldGoalBranch(manager: ReadonlySessionManager): FoldedGoal {
	const relevant: SessionEntry[] = [];
	let entry = manager.getLeafEntry();
	while (entry) {
		if (
			(entry.type === "custom" && entry.customType === GOAL_STATE_ENTRY) ||
			(entry.type === "custom_message" && entry.customType === GOAL_ROUND_MESSAGE)
		) {
			relevant.push(entry);
		}
		entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
	}
	const state = emptyGoalFoldState();
	for (let index = relevant.length - 1; index >= 0; index--) {
		const current = relevant[index];
		try {
			applyGoalEntry(state, current);
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : String(error);
			throw new GoalError(`goal replay failed at entry ${current.id}: ${message}`, "GOAL_STATE_CORRUPT");
		}
	}
	const record: GoalRecord | null =
		state.goal !== undefined && state.createdAt !== undefined && state.updatedAt !== undefined
			? {
					...state.goal,
					...(state.goal.blockedReason ? { blockedReason: { ...state.goal.blockedReason } } : {}),
					roundsStarted: state.roundsStarted,
					createdAt: state.createdAt,
					updatedAt: state.updatedAt,
				}
			: null;
	return {
		record,
		...(state.lastRef ? { lastRef: { ...state.lastRef } } : {}),
		seenGoalIds: state.seenGoalIds,
	};
}

/** Strict read of the current durable goal record on the active branch, or null if none. */
export function readGoalState(manager: ReadonlySessionManager): GoalRecord | null {
	return foldGoalBranch(manager).record;
}
