// Limit repeated wakeups and broadcasts across child restarts.
import { type Static, Type } from "typebox";
import { Compile } from "typebox/compile";
import type { ReadonlySessionManager } from "../../core/session-manager.ts";

export const SWARM_BUDGET_ENTRY = "pie.swarm-budget";
const count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const limits = Type.Object({ wakes: count, burst: count, broadcastSeconds: count });
const schema = Type.Object({
	limits,
	wakes: count,
	broadcastAt: Type.Optional(count),
	recent: Type.Array(Type.Object({ member: Type.String(), time: count })),
});
const validate = Compile(schema);
type State = Static<typeof schema>;
const defaults = { wakes: 64, burst: 8, broadcastSeconds: 60 };
const burstWindow = 180_000;

export class SwarmBudget {
	private state: State = { limits: defaults, wakes: 0, recent: [] };
	private readonly save: (value: State) => void;

	constructor(manager: ReadonlySessionManager, save: (value: State) => void) {
		this.save = save;
		const entry = manager
			.getBranch()
			.findLast((item) => item.type === "custom" && item.customType === SWARM_BUDGET_ENTRY);
		if (entry?.type !== "custom") return;
		if (!validate.Check(entry.data)) throw new Error("Invalid Swarm budget");
		// Project the fields explicitly so obsolete counters never return in status or subsequent snapshots.
		const {
			limits: { wakes, burst, broadcastSeconds },
			wakes: used,
			broadcastAt,
			recent,
		} = entry.data;
		this.state = { limits: { wakes, burst, broadcastSeconds }, wakes: used, broadcastAt, recent };
	}

	get summary() {
		const { limits, wakes, broadcastAt } = this.state;
		return { limits: { ...limits }, wakes, broadcastAt };
	}

	configure(args: string[]): void {
		const values = args.map(Number);
		if (values.length !== 3 || values.some((n) => !Number.isSafeInteger(n) || n <= 0))
			throw new Error("Usage: /swarm budget <wakes> <wakes-per-member-in-3min> <broadcast-seconds>");
		const [wakes, burst, broadcastSeconds] = values;
		this.commit({ ...this.state, limits: { wakes, burst, broadcastSeconds } });
	}

	// Reserve before yielding so concurrent broadcasts cannot both pass the check.
	broadcast(): void {
		const now = Date.now();
		if (
			this.state.broadcastAt !== undefined &&
			now - this.state.broadcastAt < this.state.limits.broadcastSeconds * 1000
		)
			throw new Error("Swarm @all broadcast cooldown is active");
		this.commit({ ...this.state, broadcastAt: now });
	}

	wake(member: string, count = 1): void {
		const { limits, wakes } = this.state;
		if (wakes + count > limits.wakes)
			throw new Error(`Swarm wake limit reached (${wakes}/${limits.wakes}). Check /swarm budget.`);
		const time = Date.now();
		const recent = this.state.recent.filter((item) => time - item.time < burstWindow);
		if (recent.filter((item) => item.member === member).length + count > limits.burst)
			throw new Error(`Swarm wake limit for ${member} reached (three minutes)`);
		for (let index = 0; index < count; index++) recent.push({ member, time });
		this.commit({ ...this.state, wakes: wakes + count, recent });
	}

	private commit(next: State): void {
		this.save(next);
		this.state = next;
	}
}
