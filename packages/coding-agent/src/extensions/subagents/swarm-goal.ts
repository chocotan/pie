// User-owned Swarm goals survive phase titles, compaction and session reloads.
import { randomUUID } from "node:crypto";
import { type Static, Type } from "typebox";
import { Compile } from "typebox/compile";
import { StringEnum } from "../../core/extensions/pi-ai-extension-view.ts";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import type { ReadonlySessionManager, SessionEntry } from "../../core/session-manager.ts";
import { readTaskState, savedTaskState, TASK_STATE_ENTRY, type TaskRecord } from "../tasks/index.ts";
import type { SwarmBoard } from "./swarm-board.ts";

const entryType = "pie.swarm-goal";
const schema = Type.Object({
	id: Type.String(),
	text: Type.String({ pattern: "\\S" }),
	status: StringEnum(["active", "paused", "blocked", "completed", "stopped"] as const),
	startSeq: Type.Integer({ minimum: 0 }),
	taskStart: Type.Integer({ minimum: 1 }),
	blocker: Type.Optional(Type.String()),
});
const validate = Compile(schema);
export type SwarmGoal = Static<typeof schema>;

/** The task ledger is scoped to the goal, independently of the coordinator's current phase. */
export class SwarmGoals {
	private readonly pi: ExtensionAPI;
	private current?: SwarmGoal;
	private prompted?: { completed: number; verdict: number; evidence: number; stages: number };

	constructor(pi: ExtensionAPI) {
		this.pi = pi;
	}

	get value() {
		return this.current;
	}

	restore(branch: readonly SessionEntry[]) {
		const entry = branch.findLast((e) => e.type === "custom" && e.customType === entryType);
		this.current = undefined;
		this.prompted = undefined;
		if (entry?.type !== "custom") return;
		if (!validate.Check(entry.data)) throw new Error("Invalid saved Swarm goal");
		this.current = entry.data;
	}

	start(text: string, board: SwarmBoard, ctx: ExtensionContext) {
		const goal: SwarmGoal = {
			id: randomUUID(),
			text,
			status: "active",
			startSeq: board.head,
			taskStart: readTaskState(ctx.sessionManager).nextId,
		};
		this.save(goal);
	}

	transition(status: SwarmGoal["status"], blocker?: string) {
		const goal = this.current;
		if (!goal || goal.status === "completed" || goal.status === "stopped") return;
		this.save({ ...goal, status, blocker });
	}

	private save(goal: SwarmGoal) {
		this.pi.appendEntry(entryType, goal);
		this.current = goal;
		this.prompted = undefined;
	}

	check(manager: ReadonlySessionManager) {
		const goal = this.current;
		if (!goal || goal.status === "completed" || goal.status === "stopped") return;
		if (goal.status !== "active") throw new Error(`Swarm goal is ${goal.status}. Use /swarm resume.`);
		const tasks = stages(manager, goal);
		if (!tasks.length)
			throw new Error(
				"Missing Swarm stages. Use TaskCreate for the deliverables and final acceptance criteria before delivery.",
			);
		const open = tasks.filter((t) => t.status !== "completed");
		if (open.length)
			throw new Error(
				`Unfinished Swarm stages: ${open.map((t) => `T${t.id} ${t.subject}`).join(", ")}. Delegate the next ready stage.`,
			);
	}

	// A report alone is not progress. Repeated idle replies must not start a polling loop.
	next(manager: ReadonlySessionManager, board: SwarmBoard) {
		const goal = this.current;
		if (goal?.status !== "active") return;
		const tasks = stages(manager, goal);
		const open = tasks.filter((t) => t.status !== "completed");
		const completed = tasks.length - open.length;
		const posts = board.allPosts();
		const verdict = posts.findLast((p) => p.verification?.goal_id === goal.id)?.seq ?? 0;
		const evidence =
			posts.findLast(
				(p) =>
					p.seq > goal.startSeq &&
					!p.kind &&
					p.agent !== "coordinator" &&
					p.agent !== "monitor" &&
					/^\s*(?:@[\w-]+\s+)*\[done\]/i.test(p.text),
			)?.seq ?? 0;
		if (
			this.prompted?.stages === tasks.length &&
			this.prompted.completed === completed &&
			this.prompted.verdict === verdict &&
			this.prompted.evidence === evidence
		)
			return;
		this.prompted = { completed, verdict, evidence, stages: tasks.length };
		const next = !tasks.length
			? "Create the stages with TaskCreate, including final acceptance."
			: open.length
				? `Outstanding: ${open.map((t) => `T${t.id} ${t.subject}`).join(", ")}.`
				: "Check the original outcome and obtain independent goal verification before swarm_finish.";
		return `Swarm goal remains open: ${goal.text}\n${next} Dispatch the next ready step now. If genuinely blocked, use swarm_finish with a blocker. Honor explicit requests to wait or provide a plan only.`;
	}
}

// Completed tasks can roll out of the ten-row Todo panel. Keep their last recorded state for delivery.
function stages(manager: ReadonlySessionManager, goal: SwarmGoal): TaskRecord[] {
	const tasks = new Map<string, TaskRecord>();
	let active = false;
	let nextId = goal.taskStart;
	for (const entry of manager.getBranch()) {
		if (entry.type !== "custom") continue;
		if (entry.customType === entryType && validate.Check(entry.data)) {
			active = entry.data.id === goal.id && entry.data.status === "active";
		} else if (entry.customType === TASK_STATE_ENTRY) {
			const state = savedTaskState(entry.data);
			for (const task of state.tasks) {
				if (tasks.has(task.id) || (active && Number(task.id) >= nextId)) tasks.set(task.id, task);
			}
			nextId = Math.max(nextId, state.nextId);
		}
	}
	return [...tasks.values()];
}
