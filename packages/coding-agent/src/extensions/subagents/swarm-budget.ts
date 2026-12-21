// Persist admission decisions in the parent session, independently of child restarts.
import { type Static, Type } from "typebox";
import { Compile } from "typebox/compile";
import type { ReadonlySessionManager } from "../../core/session-manager.ts";

export const SWARM_BUDGET_ENTRY = "pie.swarm-budget";
const count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const limits = Type.Object({ wakes: count, burst: count, tokens: count, broadcastSeconds: count });
const schema = Type.Object({
	limits,
	wakes: count,
	tokens: count,
	broadcastAt: Type.Optional(count),
	recent: Type.Array(Type.Object({ member: Type.String(), time: count })),
});
const validate = Compile(schema);
type State = Static<typeof schema>;
const defaults = { wakes: 64, burst: 8, tokens: 2_000_000, broadcastSeconds: 60 };
const burstWindow = 180_000;

export class SwarmBudget {
	private state: State = { limits: defaults, wakes: 0, tokens: 0, recent: [] };
	private readonly save: (value: State) => void;

	constructor(manager: ReadonlySessionManager, save: (value: State) => void) {
		this.save = save;
		const entry = manager
			.getBranch()
			.findLast((item) => item.type === "custom" && item.customType === SWARM_BUDGET_ENTRY);
		if (entry?.type !== "custom") return;
		if (!validate.Check(entry.data)) throw new Error("Invalid Swarm budget");
		this.state = structuredClone(entry.data);
	}

	get summary() {
		const { limits, wakes, tokens, broadcastAt } = this.state;
		return { limits: { ...limits }, wakes, tokens, broadcastAt };
	}

	get exhausted(): boolean {
		return this.state.tokens >= this.state.limits.tokens;
	}

	configure(args: string[]): void {
		const values = args.map(Number);
		if (values.length !== 4 || values.some((n) => !Number.isSafeInteger(n) || n <= 0))
			throw new Error("Usage: /swarm budget <wakes> <wakes-per-member-in-3min> <tokens> <broadcast-seconds>");
		const [wakes, burst, tokens, broadcastSeconds] = values;
		this.commit({ ...this.state, limits: { wakes, burst, tokens, broadcastSeconds } });
	}

	charge(tokens: number): void {
		if (Number.isSafeInteger(tokens) && tokens > 0)
			this.commit({ ...this.state, tokens: this.state.tokens + tokens });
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

	wake(member: string): void {
		const { limits, wakes } = this.state;
		if (this.exhausted) throw new Error("Swarm token budget exhausted");
		if (wakes >= limits.wakes) throw new Error("Swarm wake budget exhausted");
		const time = Date.now();
		const recent = this.state.recent.filter((item) => time - item.time < burstWindow);
		if (recent.filter((item) => item.member === member).length >= limits.burst)
			throw new Error(`Swarm wake limit for ${member} reached (three minutes)`);
		recent.push({ member, time });
		this.commit({ ...this.state, wakes: wakes + 1, recent });
	}

	private commit(next: State): void {
		this.save(next);
		this.state = next;
	}
}
