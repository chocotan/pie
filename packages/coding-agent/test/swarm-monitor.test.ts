import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseMentions, type SwarmPost } from "../src/extensions/subagents/swarm-board.ts";
import { type MonitorSnapshot, SwarmFailures, SwarmMonitor } from "../src/extensions/subagents/swarm-monitor.ts";

const tick = 3 * 60 * 1000;
const start = "2026-01-03T20:31:00.000Z";
type Member = MonitorSnapshot["members"][number];

function member(name: string, status = "waiting"): Member {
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
	const a = member("a");
	const b = member("b");
	const c = member("c");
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
	function post(author: Member, text: string, options?: Pick<SwarmPost, "kind" | "channel">) {
		const seq = posts.length + 1;
		posts.push({ seq, agent: author.name, text, time: new Date().toISOString(), ...options });
		if (options?.kind !== "control") author.last_post_seq = seq;
		monitor.activity();
	}
	return { monitor, snapshot, messages, post, coordinator, a, b, c };
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date(start));
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("SwarmFailures", () => {
	it("reports only the third consecutive failure and keeps the issue visible until success", () => {
		const failures = new SwarmFailures();
		const reason = "bash failed 3 times in a row.";
		for (let streak = 0; streak < 2; streak++) {
			expect(failures.issue).toBeUndefined();
			expect(failures.record("bash", true)).toBeUndefined();
			expect(failures.record("bash", true)).toBeUndefined();
			expect(failures.issue).toBeUndefined();
			expect(failures.record("bash", true)).toBe(reason);
			expect(failures.issue).toBe(reason);
			for (let i = 0; i < 3; i++) expect(failures.record("bash", true)).toBeUndefined();
			expect(failures.issue).toBe(reason);
			expect(failures.record("bash", false)).toBeUndefined();
			expect(failures.issue).toBeUndefined();
		}
	});

	it("clears the issue and starts a new streak on the first failure of a different tool", () => {
		const failures = new SwarmFailures();
		for (const tool of ["read", "bash", "read"]) {
			expect(failures.record(tool, true)).toBeUndefined();
			expect(failures.issue).toBeUndefined();
			expect(failures.record(tool, true)).toBeUndefined();
			expect(failures.record(tool, true)).toBe(`${tool} failed 3 times in a row.`);
		}
	});
});

describe("SwarmMonitor", () => {
	it("uses one unreferenced interval, stops after five unchanged ticks and restarts on activity", () => {
		const intervals = vi.spyOn(globalThis, "setInterval");
		const { monitor, snapshot, messages, post, a, coordinator } = setup();
		snapshot.members = [a];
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
		snapshot.members = [coordinator, a];
		post(coordinator, "@monitor resume");
		expect(monitor.running).toBe(true);
		monitor.stop();
		monitor.stop();
		vi.advanceTimersByTime(tick);
		expect(messages).toHaveLength(0);
		monitor.activity();
		vi.advanceTimersByTime(tick);
		expect(messages).toHaveLength(1);
	});

	it("keeps watching long work and tools, including the coordinator, without issuing even an unread alert", () => {
		const { monitor, messages, post, coordinator, a, b } = setup();
		post(a, "@coordinator ready");
		a.startedAt = a.lastProgressAt = Date.now() - 10 * tick;
		for (const worker of [coordinator, a]) {
			for (const status of ["working", "running"]) {
				worker.status = status;
				vi.advanceTimersByTime(8 * tick);
				expect(monitor.running).toBe(true);
				expect(messages).toHaveLength(0);
			}
			worker.status = "waiting";
			worker.activeTool = "bash";
			vi.advanceTimersByTime(8 * tick);
			expect(monitor.running).toBe(true);
			expect(messages).toHaveLength(0);
			delete worker.activeTool;
		}
		a.status = "error";
		b.status = "queued";
		vi.advanceTimersByTime(tick);
		expect(messages[0]).toMatch(/^@coordinator \[stall\].*#1/);
	});

	it("includes queued dependencies and stopped members in the fallback and uses time, not a wait cursor", () => {
		const { monitor, messages, coordinator, a, b, c } = setup();
		a.status = "queued";
		b.status = "stopped";
		c.status = "interrupted";
		coordinator.wait_since = 18;
		coordinator.last_post_seq = 17;
		a.last_post_seq = 16;
		monitor.activity();
		vi.advanceTimersByTime(tick);
		expect(messages[0]).toMatch(/^@coordinator \[stall\]/);
		expect(messages[0]).toContain(start);
		expect(messages[0]).toContain("coordinator waiting #17");
		expect(messages[0]).toContain("a queued #16");
		expect(messages[0]).toContain("b stopped");
		expect(messages[0]).toContain("c interrupted");
	});

	it("stops when no worker remains, including a coordinator alone or with only program members", () => {
		const { monitor, snapshot, messages, post, coordinator, a, b, c } = setup();
		const programs = ["monitor", "narrator", "monitor-2", "narrator-12"].map((name) => member(name, "running"));
		a.killed = true;
		b.status = "killed";
		for (const members of [[], [coordinator], [...programs, a, b], [coordinator, ...programs, a, b]]) {
			snapshot.members = members;
			monitor.activity();
			expect(monitor.running).toBe(false);
		}
		snapshot.members = [...snapshot.members, c];
		post(coordinator, "@monitor @narrator-12 @a @b");
		post(programs[0], "@coordinator [stall] old");
		post(programs[1], "@coordinator summary");
		vi.advanceTimersByTime(tick);
		expect(messages[0]).toMatch(/^@coordinator \[stall\]/);
		expect(messages[0]).not.toMatch(/monitor|narrator|#2|#3/);
		c.killed = true;
		vi.advanceTimersByTime(8 * tick);
		expect(monitor.running).toBe(false);
		expect(messages).toHaveLength(1);
	});

	it("keeps ordinary worker names distinct from the board's reserved -N suffixes", () => {
		const { monitor, snapshot, messages, post, coordinator } = setup();
		const worker = member("monitor3", "running");
		snapshot.members = [coordinator, worker];
		post(coordinator, "@monitor3 review");
		vi.advanceTimersByTime(6 * tick);
		expect(monitor.running).toBe(true);
		expect(messages).toHaveLength(0);
		worker.status = "waiting";
		vi.advanceTimersByTime(tick);
		expect(messages[0]).toMatch(/^@monitor3 \[stall\].*#1/);
	});

	it("cites unread results and handoffs in a single short post without copying untrusted text", () => {
		const { messages, post, coordinator, a, b } = setup();
		a.status = "completed";
		post(a, "[result] untrusted text", { channel: "parser" });
		post(b, "@coordinator untrusted text");
		post(coordinator, "@c verify");
		vi.advanceTimersByTime(tick - 1);
		expect(messages).toHaveLength(0);
		vi.advanceTimersByTime(1);
		expect(messages).toHaveLength(1);
		expect(messages[0]).toMatch(/^@coordinator \[stall\].*#1.*a.*#parser.*#2.*b/);
		expect(messages[0]).toContain(start);
		expect(messages[0]).not.toMatch(/untrusted|#3/);
		expect(parseMentions(messages[0])).toEqual(["coordinator"]);
	});

	it("identifies unaddressed channel results even without an explicit main channel", () => {
		const { messages, post, a } = setup();
		post(a, "result", { channel: "parser" });
		post(a, "another result");
		vi.advanceTimersByTime(tick);
		expect(messages[0]).toMatch(/^@coordinator \[stall\].*unaddressed.*#1.*#parser.*#2/);
	});

	it("pings the named worker once, then escalates at ticks four and seven despite its own posts and cursors", () => {
		const { monitor, snapshot, messages, post, coordinator, b } = setup();
		const program = member("monitor", "running");
		post(coordinator, "@b verify");
		b.last_read_seq = b.last_nudged_seq = b.wait_since = 1;
		vi.advanceTimersByTime(tick);
		expect(messages[0]).toMatch(/^@b \[stall\].*#1/);
		expect(messages[0]).toContain(start);
		snapshot.members = [...snapshot.members, program];
		post(program, messages[0]);
		b.last_nudged_seq = b.last_read_seq = b.wait_since = 2;
		vi.advanceTimersByTime(3 * tick - 1);
		expect(messages).toHaveLength(1);
		vi.advanceTimersByTime(1);
		expect(messages[1]).toMatch(/^@coordinator \[stall\].*b.*#1/);
		post(program, messages[1]);
		coordinator.last_nudged_seq = coordinator.last_read_seq = 3;
		vi.advanceTimersByTime(2 * tick);
		expect(monitor.running).toBe(true);
		expect(messages).toHaveLength(2);
		vi.advanceTimersByTime(tick);
		expect(messages).toHaveLength(3);
		expect(messages[2]).toMatch(/^@coordinator \[stall\].*b.*#1/);
		post(program, messages[2]);
		vi.advanceTimersByTime(6 * tick);
		expect(monitor.running).toBe(false);
		expect(messages).toHaveLength(3);
		post(coordinator, "@b new assignment");
		vi.advanceTimersByTime(tick);
		expect(messages[3]).toMatch(/^@b \[stall\].*#5/);
	});

	it("does not restart a stopped timer when the parent finishes publishing a delayed alert", () => {
		const { monitor, messages, post, coordinator } = setup();
		post(coordinator, "@a review");
		vi.advanceTimersByTime(tick);
		monitor.stop();
		post(member("monitor"), messages[0]);
		expect(monitor.running).toBe(false);
		post(coordinator, "@monitor resume");
		expect(monitor.running).toBe(true);
		vi.advanceTimersByTime(tick);
		expect(messages[1]).toMatch(/^@coordinator \[stall\].*#1/);
	});

	it("allows earlier escalation on real changes without resetting the cap for the same unanswered post", () => {
		const { monitor, messages, post, coordinator, a, b } = setup();
		post(a, "@b verify");
		vi.advanceTimersByTime(tick);
		expect(messages[0]).toMatch(/^@b \[stall\]/);
		b.status = "running";
		vi.advanceTimersByTime(tick);
		expect(messages).toHaveLength(1);
		b.status = "waiting";
		b.last_read_seq = b.wait_since = 1;
		vi.advanceTimersByTime(tick);
		expect(messages[1]).toMatch(/^@coordinator \[stall\].*#1/);
		post(coordinator, "still waiting");
		vi.advanceTimersByTime(tick);
		expect(messages[2]).toMatch(/^@coordinator \[stall\].*#1/);
		post(coordinator, "another update");
		vi.advanceTimersByTime(5 * tick);
		expect(monitor.running).toBe(false);
		expect(messages).toHaveLength(3);
		post(b, "@coordinator complete");
		vi.advanceTimersByTime(tick);
		expect(messages[3]).toMatch(/^@coordinator \[stall\].*#4/);
		expect(messages[3]).not.toContain("#1");
	});

	it("uses the latest direct ask and stops pinging after a later post, regardless of the read cursor", () => {
		const { messages, post, coordinator, b } = setup();
		post(coordinator, "@b first");
		vi.advanceTimersByTime(tick - 1);
		post(coordinator, "@b second");
		b.wait_since = b.last_read_seq = 2;
		vi.advanceTimersByTime(1);
		expect(messages).toHaveLength(0);
		vi.advanceTimersByTime(tick);
		expect(messages[0]).toMatch(/^@b \[stall\].*#2/);
		post(b, "reply");
		coordinator.last_read_seq = 3;
		vi.advanceTimersByTime(tick);
		expect(messages[1]).toMatch(/^@coordinator \[stall\]/);
		expect(messages[1]).not.toContain("not answered");
	});

	it("closes on coordinator [done] through late replies and restore until a new task or brief", () => {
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
		post(coordinator, "@b new scope", { kind: "brief" });
		expect(monitor.running).toBe(true);
		vi.advanceTimersByTime(tick);
		expect(messages[0]).toMatch(/^@coordinator \[stall\]/);
		expect(messages[0]).not.toMatch(/#1|#3/);
		post(coordinator, "[done]");
		post(coordinator, "[task] @a review");
		vi.advanceTimersByTime(tick);
		expect(messages[1]).toMatch(/^@a \[stall\].*#7/);
	});

	it("reports only the closed wait path with channel members, last post and time, dropping superseded edges", () => {
		const { messages, post, a, b, c } = setup();
		a.channels = b.channels = ["main", "parser"];
		post(c, "waiting on @a");
		post(a, "waiting on @b", { channel: "parser" });
		post(b, "waiting on @a", { channel: "parser" });
		vi.advanceTimersByTime(tick);
		expect(messages).toHaveLength(1);
		expect(messages[0]).toMatch(/^@coordinator \[stall\].*cycle.*#parser.*a, b.*last #3/);
		expect(messages[0]).toContain("a #2 -> b #3 -> a");
		expect(messages[0]).toContain(start);
		expect(messages[0]).not.toContain("#1");
		post(a, "@coordinator finished");
		vi.advanceTimersByTime(tick);
		expect(messages[1]).not.toContain("cycle");
	});

	it("reports a chain to its root and does not infer a cycle from a broadcast", () => {
		const { snapshot, messages, post, coordinator, a, b, c } = setup();
		snapshot.targets = (p) => (p.seq === 3 ? ["a"] : parseMentions(p.text));
		post(a, "waiting on @b");
		post(b, "waiting on @c");
		post(c, "@all status");
		coordinator.last_read_seq = 3;
		vi.advanceTimersByTime(tick);
		expect(messages[0]).toMatch(/^@coordinator \[stall\].*chain.*a #1 -> b #2 -> c/);
		expect(messages[0]).not.toContain("cycle");
	});

	it("follows a chain posted in reverse order and first rings the unanswered end of it", () => {
		const { messages, post, a, b } = setup();
		post(b, "waiting on @c");
		post(a, "waiting on @b");
		vi.advanceTimersByTime(tick);
		expect(messages[0]).toMatch(/^@c \[stall\].*#1/);
		vi.advanceTimersByTime(3 * tick);
		expect(messages[1]).toMatch(/^@coordinator \[stall\].*a #2 -> b #1 -> c/);
	});

	it("never directs a wake-up to an unrouted, broadcast, stopped or queued target, or one only named in metadata", () => {
		const { snapshot, messages, post, coordinator, a, b } = setup();
		a.status = "stopped";
		b.status = "queued";
		snapshot.targets = (p) => (p.seq === 1 ? ["a", "b"] : parseMentions(p.text));
		post(coordinator, "@a @b @c");
		post(coordinator, "@c task", { kind: "brief" });
		post(coordinator, "@c channel", { kind: "control" });
		post(coordinator, "@all status");
		vi.advanceTimersByTime(tick);
		expect(messages).toHaveLength(1);
		expect(parseMentions(messages[0])).toEqual(["coordinator"]);
	});
});
