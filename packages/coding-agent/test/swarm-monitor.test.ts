import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseMentions, type SwarmPost } from "../src/extensions/subagents/swarm-board.ts";
import { type MonitorSnapshot, SwarmMonitor } from "../src/extensions/subagents/swarm-monitor.ts";

const tick = 3 * 60 * 1000;
type Member = MonitorSnapshot["members"][number];

function member(name: string, status?: string): Member {
	return {
		name,
		role: name === "coordinator" ? "coordinator" : "worker",
		status,
		last_read_seq: 0,
		last_post_seq: 0,
		last_nudged_seq: 0,
		last_park_blocked_seq: 0,
		mentions_only: true,
		killed: false,
	};
}

function setup() {
	const coordinator = member("coordinator");
	const a = member("a", "waiting");
	const b = member("b", "waiting");
	const c = member("c", "waiting");
	const posts: SwarmPost[] = [];
	const snapshot: MonitorSnapshot = {
		posts,
		members: [coordinator, a, b, c],
		targets: (post) => parseMentions(post.text),
	};
	const messages: string[] = [];
	const monitor = new SwarmMonitor(
		() => snapshot,
		(message) => messages.push(message),
	);
	function post(author: Member, text: string, kind?: SwarmPost["kind"]) {
		const seq = posts.length + 1;
		posts.push({ seq, agent: author.name, text, kind, time: new Date().toISOString() });
		if (kind !== "control") author.last_post_seq = seq;
		monitor.activity();
	}
	return { monitor, snapshot, messages, post, coordinator, a, b, c };
}

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("SwarmMonitor", () => {
	it("starts one unreferenced interval, stops after five silent ticks and can restart", () => {
		const intervals = vi.spyOn(globalThis, "setInterval");
		const { monitor, messages, post, a } = setup();
		expect(monitor.running).toBe(false);
		monitor.activity();
		monitor.activity();
		expect(intervals).toHaveBeenCalledOnce();
		expect(intervals.mock.results[0].value.hasRef()).toBe(false);
		vi.advanceTimersByTime(5 * tick - 1);
		expect(monitor.running).toBe(true);
		vi.advanceTimersByTime(1);
		expect(monitor.running).toBe(false);
		expect(messages).toHaveLength(0);
		post(a, "@coordinator see this");
		expect(monitor.running).toBe(true);
		monitor.stop();
		monitor.stop();
		vi.advanceTimersByTime(tick);
		expect(messages).toHaveLength(0);
		monitor.activity();
		vi.advanceTimersByTime(tick);
		expect(messages).toHaveLength(1);
	});

	it("coalesces missing mentions, unread handoffs and unanswered mentions without quoting posts", () => {
		const { messages, post, coordinator, a, b, c } = setup();
		post(a, "[result] untrusted text");
		post(b, "@coordinator untrusted text");
		post(coordinator, "@c verify");
		c.last_read_seq = c.last_nudged_seq = 3;
		vi.advanceTimersByTime(tick - 1);
		expect(messages).toHaveLength(0);
		vi.advanceTimersByTime(1);
		expect(messages).toHaveLength(1);
		expect(messages[0]).toContain("result #1 by a without a mention");
		expect(messages[0]).toContain("unread handoffs through #2");
		expect(messages[0]).toContain("c has not posted since mention #3");
		expect(messages[0]).not.toMatch(/@|untrusted/);
		post(c, "sent the evidence");
		coordinator.last_read_seq = 4;
		vi.advanceTimersByTime(tick);
		expect(messages).toHaveLength(1);
	});

	it("caps issues independently across board activity and silent restarts", () => {
		const { monitor, messages, post, coordinator, a } = setup();
		post(coordinator, "@b please review");
		vi.advanceTimersByTime(2 * tick);
		post(a, "@coordinator ready");
		vi.advanceTimersByTime(5 * tick);
		expect(messages).toHaveLength(5);
		expect(messages.filter((m) => m.includes("#1"))).toHaveLength(3);
		expect(messages.filter((m) => m.includes("#2"))).toHaveLength(3);
		vi.advanceTimersByTime(3 * tick);
		expect(monitor.running).toBe(false);
		post(coordinator, messages[0]);
		vi.advanceTimersByTime(tick);
		expect(messages).toHaveLength(5);
		post(coordinator, "@b new assignment");
		vi.advanceTimersByTime(tick);
		expect(messages).toHaveLength(6);
		expect(messages[5]).toContain("#4");
	});

	it("closes on coordinator [done] and ignores late replies until a new task, including on restore", () => {
		const { monitor, messages, post, coordinator, a, snapshot } = setup();
		post(a, "[done] @coordinator");
		expect(monitor.running).toBe(true);
		post(coordinator, "[done] verified");
		expect(monitor.running).toBe(false);
		post(a, "@coordinator late reply");
		post(coordinator, "thanks");
		monitor.activity();
		expect(monitor.running).toBe(false);
		const restored = new SwarmMonitor(() => snapshot, vi.fn());
		restored.activity();
		expect(restored.running).toBe(false);
		post(coordinator, "@b new scope", "brief");
		expect(monitor.running).toBe(true);
		vi.advanceTimersByTime(tick);
		expect(messages).toHaveLength(0);
		post(coordinator, "[done]");
		post(coordinator, "[task] @a review");
		vi.advanceTimersByTime(tick);
		expect(messages).toHaveLength(1);
		expect(messages[0]).toContain("#7");
	});

	it("reports only the closed wait path with its evidence and drops superseded edges", () => {
		const { messages, post, a, b, c } = setup();
		post(c, "waiting on @a");
		post(a, "waiting on @b");
		post(b, "waiting on @a");
		vi.advanceTimersByTime(tick);
		expect(messages).toHaveLength(1);
		expect(messages[0]).toContain("wait cycle: a #2 -> b #3 -> a");
		expect(messages[0]).not.toMatch(/#1|since mention/);
		post(a, "@coordinator finished");
		vi.advanceTimersByTime(tick);
		expect(messages[1]).not.toContain("cycle");
	});

	it("gives new handoffs a full tick and keeps the same cycle cap when the entry path changes", () => {
		const { messages, post, a, b, c } = setup();
		post(c, "waiting on @b");
		vi.advanceTimersByTime(tick - 1);
		post(a, "waiting on @b");
		post(b, "waiting on @a");
		vi.advanceTimersByTime(1);
		expect(messages).toHaveLength(0);
		vi.advanceTimersByTime(3 * tick);
		expect(messages).toHaveLength(3);
		expect(messages[0]).toContain("b #3 -> a #2 -> b");
		c.killed = true;
		vi.advanceTimersByTime(tick);
		expect(messages).toHaveLength(3);
	});

	it("does not infer a cycle from a broadcast, a running recipient or an old handoff", () => {
		const { messages, post, snapshot, a, b, c } = setup();
		c.status = "running";
		snapshot.targets = (p) => (p.seq === 2 ? ["a", "coordinator", "c"] : parseMentions(p.text));
		post(a, "@b check");
		post(b, "@all update");
		vi.advanceTimersByTime(tick);
		expect(messages).toHaveLength(0);
		post(b, "@c waiting");
		post(c, "@a waiting");
		vi.advanceTimersByTime(tick);
		expect(messages[0]).not.toContain("cycle");
		c.status = "waiting";
		vi.advanceTimersByTime(tick);
		expect(messages[1]).toContain("a #1 -> b #3 -> c #4 -> a");
	});

	it("honors routed targets and ignores briefs, control posts, stopped and killed members", () => {
		const { snapshot, messages, post, coordinator, a, b, c } = setup();
		a.killed = true;
		b.status = "stopped";
		c.stopped_seq = 0;
		post(coordinator, "@a @b @c");
		post(a, "@coordinator report");
		post(b, "[result] report");
		post(c, "@coordinator report");
		post(coordinator, "@c task", "brief");
		post(coordinator, "@c channel", "control");
		vi.advanceTimersByTime(tick);
		expect(messages).toHaveLength(0);
		snapshot.targets = () => ["b"];
		delete c.stopped_seq;
		post(coordinator, "@c not routed to c");
		vi.advanceTimersByTime(tick);
		expect(messages).toHaveLength(0);
	});

	it("requires every active run to lack progress for six minutes, excluding parked workers", () => {
		const { monitor, messages, a, b } = setup();
		a.status = b.status = "running";
		a.startedAt = b.startedAt = Date.now() - 10 * tick;
		b.lastProgressAt = Date.now();
		monitor.activity();
		vi.advanceTimersByTime(tick);
		expect(messages).toHaveLength(0);
		b.activeTool = "bash";
		vi.advanceTimersByTime(tick);
		expect(messages).toHaveLength(0);
		delete b.activeTool;
		vi.advanceTimersByTime(tick);
		expect(messages[0]).toContain("all active workers stalled");
		a.lastProgressAt = Date.now();
		vi.advanceTimersByTime(tick);
		expect(messages).toHaveLength(1);
	});
});
