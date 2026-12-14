/**
 * Same-session goal state store: compare-and-set mutations backed by durable branch entries
 * and process-local continuation activation, modeled after DeepSeek-Harness's GoalService.
 */

import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import type { ReadonlySessionManager } from "../../core/session-manager.ts";
import { foldGoalBranch, goalChangeRef } from "./fold.ts";
import {
	type CreateGoalRequest,
	DEFAULT_MAX_GOAL_ROUNDS,
	type EditGoalRequest,
	GOAL_ACTIVATION_CHANGED_EVENT,
	GOAL_CHANGE_VERSION,
	GOAL_CHANGED_EVENT,
	GOAL_STATE_ENTRY,
	type GoalActivation,
	type GoalActivationChanged,
	type GoalBlockReason,
	type GoalChanged,
	type GoalChangeMeta,
	type GoalClearChangeMeta,
	GoalError,
	type GoalOperation,
	type GoalPhase,
	type GoalRecord,
	type GoalRef,
	type GoalSnapshot,
	type GoalSnapshotChangeMeta,
	type GoalView,
} from "./types.ts";

const BLOCK_CODE_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const RESUMABLE_PHASES: readonly GoalPhase[] = ["active", "paused", "blocked"];

/** Validate a positive safe-integer round cap. */
export function resolveMaxGoalRounds(value: number): number {
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new GoalError("maxGoalRounds must be a positive safe integer", "GOAL_INVALID_MAX_ROUNDS");
	}
	return value;
}

function resolveObjective(value: string): string {
	const trimmed = value.trim();
	if (trimmed.length === 0) {
		throw new GoalError("goal objective must be a non-empty string", "GOAL_INVALID_OBJECTIVE");
	}
	return trimmed;
}

function resolveBlockReason(reason: GoalBlockReason): GoalBlockReason {
	const message = reason.message.trim();
	if (!BLOCK_CODE_PATTERN.test(reason.code) || message.length === 0) {
		throw new GoalError(
			"goal block reason requires a lower-kebab-case code and a non-empty message",
			"GOAL_INVALID_BLOCK_REASON",
		);
	}
	return { code: reason.code, message };
}

export interface GoalStore {
	get(manager: ReadonlySessionManager): GoalView | undefined;
	disarm(manager: ReadonlySessionManager): GoalView | undefined;
	resetActivation(): void;
	create(manager: ReadonlySessionManager, request: CreateGoalRequest): GoalView;
	edit(manager: ReadonlySessionManager, ref: GoalRef, request: EditGoalRequest): GoalView;
	pause(manager: ReadonlySessionManager, ref: GoalRef): GoalView;
	resume(manager: ReadonlySessionManager, ref: GoalRef): GoalView;
	complete(manager: ReadonlySessionManager, ref: GoalRef): GoalView;
	block(manager: ReadonlySessionManager, ref: GoalRef, reason: GoalBlockReason): GoalView;
	clear(manager: ReadonlySessionManager, ref: GoalRef): GoalRef;
}

/** Create one session-scoped goal store backed by durable entries and process-local activation. */
export function createGoalStore(pi: ExtensionAPI, defaultMaxGoalRounds = DEFAULT_MAX_GOAL_ROUNDS): GoalStore {
	const resolvedDefaultMaxRounds = resolveMaxGoalRounds(defaultMaxGoalRounds);
	let activation: GoalActivation = "disarmed";

	const toView = (record: GoalRecord | null): GoalView | undefined => {
		if (record === null) return undefined;
		return {
			...record,
			...(record.blockedReason ? { blockedReason: { ...record.blockedReason } } : {}),
			activation,
		};
	};

	const setActivation = (manager: ReadonlySessionManager, next: GoalActivation, emitEdge: boolean): void => {
		if (activation === next) return;
		activation = next;
		if (!emitEdge) return;
		try {
			const current = foldGoalBranch(manager).record;
			const payload: GoalActivationChanged =
				current === null ? {} : { goal: { id: current.id, revision: current.revision, activation } };
			pi.events.emit(GOAL_ACTIVATION_CHANGED_EVENT, payload);
		} catch {
			// Corrupt goal state is reported on direct goal reads rather than activation edges.
		}
	};

	const expectCurrent = (record: GoalRecord | null, ref: GoalRef): GoalRecord => {
		if (record === null) throw new GoalError("no current goal", "GOAL_NOT_FOUND");
		if (ref.id !== record.id || ref.revision !== record.revision) {
			throw new GoalError(
				`stale goal ref "${ref.id}" revision ${ref.revision}; current is "${record.id}" revision ${record.revision}`,
				"GOAL_STALE_REVISION",
			);
		}
		return record;
	};

	const transitionError = (
		current: GoalSnapshot,
		operation: GoalOperation,
		allowed: readonly GoalPhase[],
	): GoalError =>
		new GoalError(
			`cannot ${operation} goal "${current.id}" from phase "${current.phase}"; expected ${allowed.join(" or ")}`,
			"GOAL_INVALID_TRANSITION",
		);

	const withPhase = (current: GoalSnapshot, phase: GoalPhase): GoalSnapshot => ({
		id: current.id,
		revision: current.revision + 1,
		objective: current.objective,
		phase,
		maxGoalRounds: current.maxGoalRounds,
	});

	const nextMutationTime = (record: GoalRecord): number => Math.max(Date.now(), record.updatedAt);

	const commit = (
		manager: ReadonlySessionManager,
		change: GoalChangeMeta,
		nextActivation: GoalActivation,
	): GoalView | undefined => {
		pi.appendEntry(GOAL_STATE_ENTRY, change);
		setActivation(manager, nextActivation, true);
		const goal = toView(foldGoalBranch(manager).record);
		const notification: GoalChanged = {
			operation: change.operation,
			ref: { ...goalChangeRef(change) },
			...(goal === undefined ? {} : { goal }),
		};
		pi.events.emit(GOAL_CHANGED_EVENT, { change: notification });
		return goal;
	};

	const commitSnapshot = (
		manager: ReadonlySessionManager,
		operation: Exclude<GoalOperation, "clear">,
		goal: GoalSnapshot,
		roundsStarted: number,
		createdAt: number,
		updatedAt: number,
		nextActivation: GoalActivation,
	): GoalView => {
		const change: GoalSnapshotChangeMeta = {
			kind: "goal/change",
			version: GOAL_CHANGE_VERSION,
			operation,
			goal,
			roundsStarted,
			createdAt,
			updatedAt,
		};
		const committed = commit(manager, change, nextActivation);
		if (!committed) throw new GoalError("committed snapshot missing from goal replay", "GOAL_STATE_CORRUPT");
		return committed;
	};

	const commitCurrent = (
		manager: ReadonlySessionManager,
		current: GoalRecord,
		operation: Exclude<GoalOperation, "create" | "clear">,
		goal: GoalSnapshot,
		nextActivation: GoalActivation,
	): GoalView =>
		commitSnapshot(
			manager,
			operation,
			goal,
			current.roundsStarted,
			current.createdAt,
			nextMutationTime(current),
			nextActivation,
		);

	const transition = (
		manager: ReadonlySessionManager,
		ref: GoalRef,
		operation: Exclude<GoalOperation, "create" | "edit" | "clear">,
		allowed: readonly GoalPhase[],
		phase: GoalPhase,
		nextActivation: GoalActivation,
	): GoalView => {
		const current = expectCurrent(foldGoalBranch(manager).record, ref);
		if (!allowed.includes(current.phase)) throw transitionError(current, operation, allowed);
		return commitCurrent(manager, current, operation, withPhase(current, phase), nextActivation);
	};

	return {
		get(manager) {
			return toView(foldGoalBranch(manager).record);
		},
		disarm(manager) {
			setActivation(manager, "disarmed", true);
			return toView(foldGoalBranch(manager).record);
		},
		resetActivation() {
			activation = "disarmed";
		},
		create(manager, request) {
			const objective = resolveObjective(request.objective);
			const maxGoalRounds = resolveMaxGoalRounds(request.maxGoalRounds ?? resolvedDefaultMaxRounds);
			const current = foldGoalBranch(manager).record;
			if (current !== null && current.phase !== "complete") {
				throw new GoalError(
					`goal "${current.id}" already exists with phase "${current.phase}"`,
					"GOAL_ALREADY_EXISTS",
				);
			}
			const now = Date.now();
			const goal: GoalSnapshot = {
				id: `goal-${randomUUID()}`,
				revision: 1,
				objective,
				phase: "active",
				maxGoalRounds,
			};
			return commitSnapshot(manager, "create", goal, 0, now, now, "armed");
		},
		edit(manager, ref, request) {
			const current = expectCurrent(foldGoalBranch(manager).record, ref);
			if (request.objective === undefined && request.maxGoalRounds === undefined) {
				throw new GoalError("goal edit requires objective and/or maxGoalRounds", "GOAL_INVALID_EDIT");
			}
			const nextMaxRounds =
				request.maxGoalRounds === undefined ? current.maxGoalRounds : resolveMaxGoalRounds(request.maxGoalRounds);
			if (nextMaxRounds < current.roundsStarted) {
				throw new GoalError(
					`maxGoalRounds (${nextMaxRounds}) cannot be lower than roundsStarted (${current.roundsStarted})`,
					"GOAL_INVALID_MAX_ROUNDS",
				);
			}
			const goal: GoalSnapshot = {
				id: current.id,
				revision: current.revision + 1,
				objective: request.objective === undefined ? current.objective : resolveObjective(request.objective),
				phase: current.phase,
				...(current.blockedReason ? { blockedReason: { ...current.blockedReason } } : {}),
				maxGoalRounds: nextMaxRounds,
			};
			return commitCurrent(manager, current, "edit", goal, activation);
		},
		pause(manager, ref) {
			return transition(manager, ref, "pause", ["active"], "paused", "disarmed");
		},
		resume(manager, ref) {
			const current = expectCurrent(foldGoalBranch(manager).record, ref);
			if (!RESUMABLE_PHASES.includes(current.phase)) {
				throw transitionError(current, "resume", RESUMABLE_PHASES);
			}
			if (current.phase === "active" && activation === "armed") {
				throw new GoalError(`goal "${current.id}" is already active and armed`, "GOAL_INVALID_TRANSITION");
			}
			if (current.roundsStarted >= current.maxGoalRounds) {
				throw new GoalError(
					`goal "${current.id}" exhausted ${current.maxGoalRounds} goal rounds; increase maxGoalRounds before resuming`,
					"GOAL_INVALID_TRANSITION",
				);
			}
			return commitCurrent(manager, current, "resume", withPhase(current, "active"), "armed");
		},
		complete(manager, ref) {
			return transition(manager, ref, "complete", ["active", "paused", "blocked"], "complete", "disarmed");
		},
		block(manager, ref, reason) {
			const current = expectCurrent(foldGoalBranch(manager).record, ref);
			if (current.phase !== "active") throw transitionError(current, "block", ["active"]);
			const next: GoalSnapshot = {
				...withPhase(current, "blocked"),
				blockedReason: resolveBlockReason(reason),
			};
			return commitCurrent(manager, current, "block", next, "disarmed");
		},
		clear(manager, ref) {
			const current = expectCurrent(foldGoalBranch(manager).record, ref);
			const tombstone: GoalRef = { id: current.id, revision: current.revision + 1 };
			const change: GoalClearChangeMeta = {
				kind: "goal/change",
				version: GOAL_CHANGE_VERSION,
				operation: "clear",
				cleared: tombstone,
				clearedAt: nextMutationTime(current),
			};
			commit(manager, change, "disarmed");
			return { ...tombstone };
		},
	};
}
