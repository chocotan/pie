/**
 * Session goal: one durable completion objective that keeps the agent working
 * across rounds, gates completion on the task ledger, and waits for delegated work.
 */

import { type Static, Type } from "typebox";
import { Compile } from "typebox/compile";
import { StringEnum } from "../../core/extensions/pi-ai-extension-view.ts";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import type { ReadonlySessionManager } from "../../core/session-manager.ts";
import { BACKGROUND_ACTIVITY_EVENT } from "../background/registry.ts";
import { SUBAGENT_ENTRY } from "../subagents/index.ts";
import { readTaskState, sortTasks, type TaskRecord } from "../tasks/index.ts";

export const GOAL_STATE_ENTRY = "pie.goal";
export const GOAL_CHANGED_EVENT = "pie.goal-changed";
export const GOAL_ROUND_MESSAGE = "pie.goal-round";
const GOAL_STATUS_MESSAGE = "pie.goal-status";
const DEFAULT_MAX_ROUNDS = 64;
const MAX_ROUNDS = 1000;
const goalSchema = Type.Object({
	objective: Type.String({ minLength: 1, maxLength: 16_384 }),
	status: StringEnum(["active", "paused", "complete"] as const),
	rounds: Type.Integer({ minimum: 0 }),
	maxRounds: Type.Integer({ minimum: 1, maximum: MAX_ROUNDS }),
	createdAt: Type.Number(),
	updatedAt: Type.Number(),
});
const stateSchema = Type.Object({ goal: Type.Union([goalSchema, Type.Null()]) });
const validateState = Compile(stateSchema);
export type GoalRecord = Static<typeof goalSchema>;

/** Latest goal on the active branch, or null when none is set. */
export function readGoalState(manager: ReadonlySessionManager): GoalRecord | null {
	let entry = manager.getLeafEntry();
	while (entry && (entry.type !== "custom" || entry.customType !== GOAL_STATE_ENTRY)) {
		entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
	}
	if (!entry || entry.type !== "custom") return null;
	if (!validateState.Check(entry.data)) throw new Error("Invalid saved goal state");
	return structuredClone(entry.data).goal;
}

/** Open work that must be resolved before the goal can be completed. */
export function openTasks(tasks: readonly TaskRecord[]): TaskRecord[] {
	return tasks.filter((task) => task.status !== "completed");
}

/** Whether a queued or running subagent or a background shell can still change the result. */
function delegatedRunning(manager: ReadonlySessionManager, backgroundRunning: number): boolean {
	if (backgroundRunning > 0) return true;
	const latest = new Map<string, string>();
	for (const item of manager.getBranch()) {
		if (item.type !== "custom" || item.customType !== SUBAGENT_ENTRY) continue;
		const data = item.data as { id?: unknown; status?: unknown } | undefined;
		if (typeof data?.id === "string" && typeof data?.status === "string") latest.set(data.id, data.status);
	}
	return [...latest.values()].some((status) => status === "queued" || status === "running");
}

/** One-line task rows for prompts and command output. */
function taskRows(tasks: readonly TaskRecord[]): string {
	if (!tasks.length) return "- none";
	return sortTasks(tasks)
		.map((task) => {
			const subject = task.subject.replace(/\s+/g, " ");
			const blocked = task.blockedBy.length
				? ` (blocked by ${task.blockedBy.map((id) => `#${id}`).join(", ")})`
				: "";
			const agent = task.agentType ? ` · ${task.agentType}` : "";
			return `- #${task.id} [${task.status}] ${subject}${agent}${blocked}`;
		})
		.join("\n");
}

function roundPrompt(goal: GoalRecord, tasks: readonly TaskRecord[]): string {
	return `<goal_round>
Objective: ${JSON.stringify(goal.objective)}
Round: ${goal.rounds}/${goal.maxRounds}

Continue toward the objective in this session. Treat the workspace, tool results, and session history as authoritative; inspect them instead of assuming earlier narration is still current. Make concrete progress and verify the result.

Task ledger:
${taskRows(tasks)}

If the next step is clear and already authorized, take it now using the available tools. Keep the goal active while actionable work remains. If only delegated work is pending, let its completion notification resume the session.

Reconcile the ledger with verified progress. Reuse existing tasks. When available, use TaskCreate for missing work, TaskUpdate to mark work in progress as it starts and completed as it is verified, and TaskExecute for ready tasks worth delegating.

Before reporting success, verify the whole objective, resolve its open tasks, and call GoalUpdate with action complete if available. If no further progress is possible without user input, approval, or external action, use GoalUpdate with action pause if available and explain the specific blocker.
</goal_round>`;
}

function view(goal: GoalRecord | null, tasks: readonly TaskRecord[], delegated: boolean, armed: boolean) {
	return {
		goal,
		armed,
		roundsRemaining: goal ? Math.max(0, goal.maxRounds - goal.rounds) : 0,
		delegatedRunning: delegated,
		openTasks: openTasks(tasks).map((task) => ({
			id: task.id,
			subject: task.subject,
			status: task.status,
			blockedBy: task.blockedBy,
			owner: task.owner,
			agentType: task.agentType,
		})),
		totalTasks: tasks.length,
	};
}

export default function goalPlugin(pi: ExtensionAPI): void {
	// Continuation is process-local: a resumed or forked session waits for the user.
	let armed = false;
	let backgroundRunning = 0;
	const save = (goal: GoalRecord | null) => {
		pi.appendEntry(GOAL_STATE_ENTRY, { goal });
		pi.events.emit(GOAL_CHANGED_EVENT, { goal });
	};
	const result = (value: unknown) => ({
		content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
		details: value,
	});
	const statusText = (goal: GoalRecord | null, tasks: readonly TaskRecord[], delegated: boolean): string => {
		if (!goal) return "No goal is set. Use /goal <objective> to set one.";
		return [
			`Goal: ${goal.objective}`,
			`Status: ${goal.status}${goal.status === "active" ? (armed ? " (armed)" : " (disarmed; send a message or /goal resume)") : ""}`,
			`Rounds: ${goal.rounds}/${goal.maxRounds}${delegated ? " · delegated work running" : ""}`,
			`Tasks: ${openTasks(tasks).length} open / ${tasks.length} total`,
			openTasks(tasks).length ? taskRows(openTasks(tasks)) : "",
		]
			.filter(Boolean)
			.join("\n");
	};
	const update = (
		goal: GoalRecord,
		changes: Partial<Pick<GoalRecord, "status" | "rounds" | "maxRounds">>,
	): GoalRecord => ({ ...goal, ...changes, updatedAt: Date.now() });
	const resume = (goal: GoalRecord): GoalRecord => {
		if (goal.status === "complete") throw new Error("The goal is complete; set a new goal instead");
		if (goal.rounds >= MAX_ROUNDS)
			throw new Error(`Goal reached the ${MAX_ROUNDS}-round limit. Set a new goal to continue.`);
		const maxRounds =
			goal.rounds >= goal.maxRounds ? Math.min(goal.rounds + DEFAULT_MAX_ROUNDS, MAX_ROUNDS) : goal.maxRounds;
		const resumed = update(goal, { status: "active", maxRounds });
		save(resumed);
		armed = true;
		return resumed;
	};

	pi.events.on(BACKGROUND_ACTIVITY_EVENT, (data) => {
		if (!data || typeof data !== "object" || !("running" in data)) return;
		const running = (data as { running?: unknown }).running;
		if (typeof running === "number" && Number.isSafeInteger(running) && running >= 0) backgroundRunning = running;
	});
	pi.on("session_start", () => {
		armed = false;
		backgroundRunning = 0;
	});
	pi.on("session_tree", () => {
		armed = false;
	});
	pi.on("session_shutdown", () => {
		armed = false;
	});
	pi.on("input", (_event, ctx) => {
		const goal = readGoalState(ctx.sessionManager);
		if (goal?.status === "active") armed = true;
	});

	pi.on("agent_before_settle", (event, ctx) => {
		const goal = readGoalState(ctx.sessionManager);
		if (!goal || goal.status !== "active" || !armed) return;
		if (event.outcome === "aborted") {
			armed = false;
			ctx.ui.notify("Goal paused: the run was interrupted. Send a message or /goal resume to continue.", "info");
			return;
		}
		// Another boundary handler (empty response, output limit) already continues.
		if (event.outcome !== "completed" || event.continue) return;
		const delegated = delegatedRunning(ctx.sessionManager, backgroundRunning);
		if (delegated) return;
		const tasks = readTaskState(ctx.sessionManager).tasks;
		if (goal.rounds >= goal.maxRounds) {
			const paused = update(goal, { status: "paused" });
			const nextStep = goal.rounds >= MAX_ROUNDS ? "Set a new goal to continue." : "/goal resume adds more rounds.";
			ctx.ui.notify(`Goal paused at its ${goal.maxRounds}-round cap. ${nextStep}`, "info");
			return {
				entries: [
					...event.entries,
					{ type: "custom" as const, customType: GOAL_STATE_ENTRY, data: { goal: paused } },
				],
			};
		}
		const next = update(goal, { rounds: goal.rounds + 1 });
		ctx.ui.notify(`Goal round ${next.rounds}/${next.maxRounds}`, "info");
		return {
			entries: [
				...event.entries,
				{ type: "custom" as const, customType: GOAL_STATE_ENTRY, data: { goal: next } },
				{
					type: "custom_message" as const,
					customType: GOAL_ROUND_MESSAGE,
					content: roundPrompt(next, tasks),
					display: false,
					details: { round: next.rounds, maxRounds: next.maxRounds, objective: next.objective },
				},
			],
			continue: true,
		};
	});

	pi.registerTool({
		name: "GoalSet",
		label: "Set goal",
		description:
			"Set the session's completion goal. When GoalUpdate is available, proactively use GoalSet before substantive work if the conversation establishes a clear outcome the user wants carried through multiple substantial steps. Preserve the user's constraints and success criteria. Check GoalGet if available and the goal state is unknown. Reuse a matching active goal; do not replace or resume an unfinished goal without the user's direction. An active goal starts another round after each settled turn until complete, paused, or at the round cap.",
		promptSnippet: "Set a completion goal that keeps the session working",
		promptGuidelines: [
			"When GoalSet and GoalUpdate are available, use GoalSet before substantive work on a clear multi-step outcome the user wants delivered, without waiting for a /goal command. Include the deliverable, success criteria, and user constraints. Skip it for quick questions, plan-only requests, and small one-off tasks.",
		],
		executionMode: "sequential",
		parameters: Type.Object({
			objective: Type.String({ minLength: 1, maxLength: 16_384 }),
			maxRounds: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_ROUNDS, default: DEFAULT_MAX_ROUNDS })),
		}),
		async execute(_id, args, _signal, _update, ctx) {
			const current = readGoalState(ctx.sessionManager);
			if (current?.status === "active")
				throw new Error("A goal is already active; complete, pause, or clear it first.");
			const objective = args.objective.trim();
			if (!objective) throw new Error("Goal objective must not be blank");
			const now = Date.now();
			const goal: GoalRecord = {
				objective,
				status: "active",
				rounds: 0,
				maxRounds: args.maxRounds ?? DEFAULT_MAX_ROUNDS,
				createdAt: now,
				updatedAt: now,
			};
			save(goal);
			armed = true;
			return result(
				view(
					goal,
					readTaskState(ctx.sessionManager).tasks,
					delegatedRunning(ctx.sessionManager, backgroundRunning),
					armed,
				),
			);
		},
	});
	pi.registerTool({
		name: "GoalGet",
		label: "Read goal",
		description: "Read the current goal, open tasks, delegated work still running, and remaining rounds.",
		parameters: Type.Object({}),
		annotations: { readOnlyHint: true },
		async execute(_id, _args, _signal, _update, ctx) {
			const tasks = readTaskState(ctx.sessionManager).tasks;
			return result(
				view(
					readGoalState(ctx.sessionManager),
					tasks,
					delegatedRunning(ctx.sessionManager, backgroundRunning),
					armed,
				),
			);
		},
	});
	pi.registerTool({
		name: "GoalUpdate",
		label: "Update goal",
		description:
			"Update the goal: complete (rejected while tasks remain open), pause, resume, or clear. Resume extends an exhausted round cap up to the maximum of 1000.",
		promptGuidelines: [
			"When GoalUpdate is available, verify the whole goal and reconcile its tasks before calling GoalUpdate with action complete. Call it before reporting success. Carry out clear, authorized next steps without asking whether to continue. Pause and explain the blocker if no further progress is possible without user input, approval, or external action.",
		],
		executionMode: "sequential",
		parameters: Type.Object({
			action: StringEnum(["complete", "pause", "resume", "clear"] as const),
		}),
		async execute(_id, args, _signal, _update, ctx) {
			const goal = readGoalState(ctx.sessionManager);
			if (!goal) throw new Error("No goal is set; use GoalSet first");
			const tasks = readTaskState(ctx.sessionManager).tasks;
			if (args.action === "complete") {
				if (delegatedRunning(ctx.sessionManager, backgroundRunning))
					throw new Error(
						"Delegated work is still running; wait for its completion notice before completing the goal.",
					);
				const open = openTasks(tasks);
				if (open.length)
					throw new Error(
						`Goal has unfinished tasks: ${open.map((task) => `#${task.id} ${task.status}`).join(", ")}. Update or delete them first.`,
					);
				const complete = update(goal, { status: "complete" });
				save(complete);
				armed = false;
				return result(view(complete, tasks, false, armed));
			}
			if (args.action === "pause") {
				const paused = update(goal, { status: "paused" });
				save(paused);
				armed = false;
				return result(view(paused, tasks, false, armed));
			}
			if (args.action === "resume") {
				const resumed = resume(goal);
				return result(
					view(
						resumed,
						readTaskState(ctx.sessionManager).tasks,
						delegatedRunning(ctx.sessionManager, backgroundRunning),
						armed,
					),
				);
			}
			save(null);
			armed = false;
			return result(view(null, tasks, false, armed));
		},
	});
	pi.registerCommand("goal", {
		description: "Set, inspect, pause, resume, complete, or clear the session goal",
		async handler(args, ctx) {
			const verb = args.trim();
			const current = readGoalState(ctx.sessionManager);
			const tasks = readTaskState(ctx.sessionManager).tasks;
			const delegated = delegatedRunning(ctx.sessionManager, backgroundRunning);
			const show = (goal: GoalRecord | null) => {
				const text = statusText(goal, tasks, delegated);
				if (ctx.hasUI) ctx.ui.notify(text, "info");
				else pi.sendMessage({ customType: GOAL_STATUS_MESSAGE, content: text, display: true });
			};
			if (!verb || verb === "status") {
				show(current);
				return;
			}
			if (verb === "pause") {
				if (!current) throw new Error("No goal is set");
				save(update(current, { status: "paused" }));
				armed = false;
				show(readGoalState(ctx.sessionManager));
				return;
			}
			if (verb === "resume") {
				if (!current) throw new Error("No goal is set");
				show(resume(current));
				return;
			}
			if (verb === "complete") {
				if (!current) throw new Error("No goal is set");
				const open = openTasks(tasks);
				save(update(current, { status: "complete" }));
				armed = false;
				show(readGoalState(ctx.sessionManager));
				if (open.length)
					ctx.ui.notify(`Goal completed with ${open.length} open task(s); the ledger was left as is.`, "warning");
				return;
			}
			if (verb === "clear") {
				save(null);
				armed = false;
				show(null);
				return;
			}
			const now = Date.now();
			const goal: GoalRecord = {
				objective: verb,
				status: "active",
				rounds: 0,
				maxRounds: DEFAULT_MAX_ROUNDS,
				createdAt: now,
				updatedAt: now,
			};
			save(goal);
			armed = true;
			show(goal);
		},
	});
}
