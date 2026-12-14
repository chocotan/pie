/**
 * Same-session goal extension: event-sourced goal store, human `/goal` command,
 * model-facing `get_goal`/`create_goal`/`update_goal` tools, and automatic round driver,
 * faithfully replicating DeepSeek-Harness's goal architecture.
 */

import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "../../core/extensions/types.ts";
import type { ReadonlySessionManager } from "../../core/session-manager.ts";
import { BACKGROUND_ACTIVITY_EVENT } from "../background/registry.ts";
import { SUBAGENT_ENTRY } from "../subagents/index.ts";
import {
	createOpenTurnAuthority,
	type GoalRoundIdentity,
	type OpenTurnAuthority,
	recordGoalRound,
} from "./authority.ts";
import { registerGoalCommand } from "./command.ts";
import { decodeGoalRoundSource } from "./fold.ts";
import { renderGoalRoundPrompt } from "./prompt.ts";
import { createGoalStore, resolveMaxGoalRounds } from "./store.ts";
import { registerGoalTools } from "./tools.ts";
import {
	DEFAULT_BLOCKED_AFTER_ROUNDS,
	DEFAULT_MAX_GOAL_ROUNDS,
	GOAL_ROUND_MESSAGE,
	type GoalMessageSource,
	type GoalView,
} from "./types.ts";

export { parseGoalCommand, renderGoal } from "./command.ts";
export {
	applyGoalChange,
	applyGoalEntry,
	decodeGoalChange,
	decodeGoalRoundSource,
	emptyGoalFoldState,
	foldGoalBranch,
	goalChangeRef,
	readGoalState,
} from "./fold.ts";
export { renderGoalGuidance, renderGoalRoundPrompt, renderWrapupContext } from "./prompt.ts";
export {
	type CreateGoalRequest,
	DEFAULT_BLOCKED_AFTER_ROUNDS,
	DEFAULT_MAX_GOAL_ROUNDS,
	type EditGoalRequest,
	GOAL_ACTIVATION_CHANGED_EVENT,
	GOAL_CHANGE_VERSION,
	GOAL_CHANGED_EVENT,
	GOAL_ROUND_MESSAGE,
	GOAL_STATE_ENTRY,
	GOAL_STATUS_MESSAGE,
	type GoalActivation,
	type GoalActivationChanged,
	type GoalBlockReason,
	type GoalChanged,
	type GoalChangeMeta,
	type GoalClearChangeMeta,
	GoalError,
	type GoalErrorCode,
	type GoalMessageSource,
	type GoalOperation,
	type GoalPhase,
	type GoalRecord,
	type GoalRef,
	type GoalSnapshot,
	type GoalSnapshotChangeMeta,
	type GoalView,
} from "./types.ts";

export interface GoalExtensionOptions {
	/** Default total admitted goal rounds when creation omits `max_goal_rounds` (default: 256). */
	readonly defaultMaxGoalRounds?: number;
	/** Minimum admitted goal rounds before the model may self-report `blocked` (default: 3). */
	readonly blockedAfterConsecutiveRounds?: number;
	/** Whether `/goal <objective>` / `/goal resume` immediately start the next round while idle (default: true). */
	readonly driveOnCommand?: boolean;
}

/** Whether a queued or running subagent or background shell job is still active on this branch. */
function delegatedRunning(manager: ReadonlySessionManager, backgroundRunning: number): boolean {
	if (backgroundRunning > 0) return true;
	const latest = new Map<string, string>();
	let entry = manager.getLeafEntry();
	while (entry) {
		if (entry.type === "custom" && entry.customType === SUBAGENT_ENTRY) {
			const data = entry.data as { id?: unknown; status?: unknown } | undefined;
			if (typeof data?.id === "string" && typeof data?.status === "string" && !latest.has(data.id)) {
				latest.set(data.id, data.status);
			}
		}
		entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
	}
	for (const status of latest.values()) {
		if (status === "queued" || status === "running") return true;
	}
	return false;
}

function sameRoundIdentity(a: GoalRoundIdentity, b: GoalRoundIdentity): boolean {
	return a.goalId === b.goalId && a.revision === b.revision && a.round === b.round;
}

/** Create the DeepSeek-Harness-compatible goal extension with optional configuration. */
export function createGoalExtension(options: GoalExtensionOptions = {}): ExtensionFactory {
	const defaultMaxGoalRounds = resolveMaxGoalRounds(options.defaultMaxGoalRounds ?? DEFAULT_MAX_GOAL_ROUNDS);
	const blockedAfterConsecutiveRounds = options.blockedAfterConsecutiveRounds ?? DEFAULT_BLOCKED_AFTER_ROUNDS;
	if (!Number.isSafeInteger(blockedAfterConsecutiveRounds) || blockedAfterConsecutiveRounds < 1) {
		throw new TypeError("blockedAfterConsecutiveRounds must be a positive safe integer");
	}
	const driveOnCommand = options.driveOnCommand ?? true;

	return (pi: ExtensionAPI) => {
		const store = createGoalStore(pi, defaultMaxGoalRounds);
		let backgroundRunning = 0;
		let openTurn: OpenTurnAuthority | null = null;
		let activeGoalRound: GoalRoundIdentity | undefined;
		let pendingGoalRound: GoalRoundIdentity | undefined;
		let pendingWrapup: { text: string; delivered: boolean } | undefined;
		let lastStopReason: string | undefined;
		let abortHandled = false;
		const pendingUserOrigins: Array<"human" | "extension"> = [];

		const resetRuntime = (): void => {
			store.resetActivation();
			openTurn = null;
			activeGoalRound = undefined;
			pendingGoalRound = undefined;
			pendingWrapup = undefined;
			lastStopReason = undefined;
			abortHandled = false;
			pendingUserOrigins.length = 0;
		};

		const settleAbort = (ctx: ExtensionContext): void => {
			const round = activeGoalRound;
			try {
				const goal = store.get(ctx.sessionManager);
				// Fence the durable pause to the exact interrupted goal round's id and revision.
				if (
					round !== undefined &&
					goal !== undefined &&
					goal.phase === "active" &&
					goal.activation === "armed" &&
					goal.id === round.goalId &&
					goal.revision === round.revision
				) {
					store.pause(ctx.sessionManager, { id: goal.id, revision: goal.revision });
					ctx.ui.notify(
						"Goal paused: the automatic goal round was interrupted. Use /goal resume to continue.",
						"info",
					);
					return;
				}
				if (goal?.activation === "armed") {
					store.disarm(ctx.sessionManager);
				}
			} catch {
				store.resetActivation();
			}
		};

		const driveFromIdle = (ctx: ExtensionContext): void => {
			if (!driveOnCommand || !ctx.isIdle() || !ctx.model) return;
			const goal = store.get(ctx.sessionManager);
			if (!goal || goal.phase !== "active" || goal.activation !== "armed") return;
			if (delegatedRunning(ctx.sessionManager, backgroundRunning)) return;
			if (goal.roundsStarted >= goal.maxGoalRounds) {
				store.block(
					ctx.sessionManager,
					{ id: goal.id, revision: goal.revision },
					{
						code: "round-limit",
						message: `Goal reached its configured limit of ${goal.maxGoalRounds} rounds.`,
					},
				);
				return;
			}
			const round = goal.roundsStarted + 1;
			const source: GoalMessageSource = { kind: "goal", goalId: goal.id, revision: goal.revision, round };
			pendingGoalRound = { goalId: source.goalId, revision: source.revision, round: source.round };
			pi.sendMessage(
				{
					customType: GOAL_ROUND_MESSAGE,
					content: renderGoalRoundPrompt(goal, round),
					display: false,
					details: source,
				},
				{ triggerTurn: true },
			);
		};

		registerGoalTools(pi, {
			store,
			blockedAfterConsecutiveRounds,
			getOpenTurn: () => openTurn,
			deferWrapup: (text) => {
				pendingWrapup = { text, delivered: false };
			},
		});

		registerGoalCommand(pi, {
			store,
			onHostPause: (ctx) => {
				pendingGoalRound = undefined;
				// Host-initiated pause cancels any live turn so the model cannot keep acting.
				if (!ctx.isIdle()) ctx.abort();
			},
			onGoalArmed: (ctx) => {
				driveFromIdle(ctx);
			},
		});

		pi.events.on(BACKGROUND_ACTIVITY_EVENT, (data) => {
			if (!data || typeof data !== "object" || !("running" in data)) return;
			const running = (data as { running?: unknown }).running;
			if (typeof running === "number" && Number.isSafeInteger(running) && running >= 0) {
				backgroundRunning = running;
			}
		});

		pi.on("session_start", () => {
			backgroundRunning = 0;
			resetRuntime();
		});
		pi.on("session_tree", () => {
			resetRuntime();
		});
		pi.on("session_shutdown", () => {
			backgroundRunning = 0;
			resetRuntime();
		});

		pi.on("input", (event, ctx) => {
			const origin = event.source === "extension" ? "extension" : "human";
			if (ctx.isIdle()) {
				pendingUserOrigins.length = 0;
				abortHandled = false;
			}
			pendingUserOrigins.push(origin);
		});

		pi.on("agent_start", (_event, ctx) => {
			lastStopReason = undefined;
			const expected = pendingGoalRound;
			if (expected) {
				const leaf = ctx.sessionManager.getLeafEntry();
				if (leaf?.type === "custom_message" && leaf.customType === GOAL_ROUND_MESSAGE) {
					try {
						const source = decodeGoalRoundSource(leaf.details);
						if (source && sameRoundIdentity(source, expected)) {
							const identity: GoalRoundIdentity = {
								goalId: source.goalId,
								revision: source.revision,
								round: source.round,
							};
							openTurn = createOpenTurnAuthority();
							recordGoalRound(openTurn, identity);
							activeGoalRound = identity;
							pendingGoalRound = undefined;
							return;
						}
					} catch {
						// Malformed details are rejected by strict goal replay.
					}
				}
			}
			// Within one outer run, retries and compactions preserve the open turn's authority;
			// a brand-new run after settlement starts with an empty open turn.
			openTurn ??= createOpenTurnAuthority();
		});

		pi.on("message_start", (event) => {
			if (event.message.role === "user") {
				const origin = pendingUserOrigins.shift();
				if (origin === "human") {
					openTurn ??= createOpenTurnAuthority();
					openTurn.directHuman = true;
				}
				return;
			}
			if (event.message.role === "custom" && event.message.customType === GOAL_ROUND_MESSAGE) {
				const expected = pendingGoalRound;
				if (!expected) return;
				try {
					const source = decodeGoalRoundSource(event.message.details);
					if (source && sameRoundIdentity(source, expected)) {
						const identity: GoalRoundIdentity = {
							goalId: source.goalId,
							revision: source.revision,
							round: source.round,
						};
						openTurn = createOpenTurnAuthority();
						recordGoalRound(openTurn, identity);
						activeGoalRound = identity;
						pendingGoalRound = undefined;
					}
				} catch {
					// Malformed details are rejected by strict goal replay.
				}
			}
		});

		pi.on("context", (event) => {
			if (!pendingWrapup) return;
			pendingWrapup.delivered = true;
			return {
				messages: [
					...event.messages,
					{
						role: "custom" as const,
						customType: "pie.goal-wrapup",
						display: false,
						content: pendingWrapup.text,
						timestamp: Date.now(),
					},
				],
			};
		});

		pi.on("turn_end", (event) => {
			if (event.message.role === "assistant") {
				lastStopReason = event.message.stopReason;
				if (pendingWrapup?.delivered && event.message.stopReason !== "error") {
					pendingWrapup = undefined;
				}
			}
		});

		pi.on("agent_before_settle", (event, ctx) => {
			const endedOnLength = lastStopReason === "length";
			lastStopReason = undefined;

			if (event.outcome === "aborted") {
				abortHandled = true;
				settleAbort(ctx);
				return;
			}
			// Let earlier boundary handlers (e.g. retry backoff or max-tokens continuation) recover first.
			if (event.continue) return;
			if (event.outcome === "error") {
				store.disarm(ctx.sessionManager);
				return;
			}
			if (event.outcome !== "completed") return;
			if (endedOnLength) {
				store.disarm(ctx.sessionManager);
				return;
			}
			if (ctx.hasPendingMessages()) return;

			let goal: GoalView | undefined;
			try {
				goal = store.get(ctx.sessionManager);
			} catch {
				store.resetActivation();
				return;
			}
			if (!goal || goal.phase !== "active" || goal.activation !== "armed") return;
			if (delegatedRunning(ctx.sessionManager, backgroundRunning)) return;

			if (goal.roundsStarted >= goal.maxGoalRounds) {
				const blocked = store.block(
					ctx.sessionManager,
					{ id: goal.id, revision: goal.revision },
					{
						code: "round-limit",
						message: `Goal reached its configured limit of ${goal.maxGoalRounds} rounds.`,
					},
				);
				ctx.ui.notify(
					`Goal blocked at its ${blocked.maxGoalRounds}-round cap. Use /goal edit or update_goal to increase maxGoalRounds.`,
					"info",
				);
				return;
			}

			const round = goal.roundsStarted + 1;
			const source: GoalMessageSource = { kind: "goal", goalId: goal.id, revision: goal.revision, round };
			pendingGoalRound = { goalId: source.goalId, revision: source.revision, round: source.round };
			ctx.ui.notify(`Goal round ${round}/${goal.maxGoalRounds}`, "info");
			return {
				entries: [
					...event.entries,
					{
						type: "custom_message" as const,
						customType: GOAL_ROUND_MESSAGE,
						content: renderGoalRoundPrompt(goal, round),
						display: false,
						details: source,
					},
				],
				continue: true,
			};
		});

		pi.on("agent_settled", (event, ctx) => {
			if (event.aborted && !abortHandled) {
				settleAbort(ctx);
			}
			openTurn = null;
			activeGoalRound = undefined;
			pendingGoalRound = undefined;
			pendingWrapup = undefined;
			lastStopReason = undefined;
			abortHandled = false;
			pendingUserOrigins.length = 0;
		});
	};
}

export default function goalPlugin(pi: ExtensionAPI): void {
	createGoalExtension()(pi);
}
