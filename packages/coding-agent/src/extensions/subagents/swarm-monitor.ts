import { parseMentions, type SwarmMember, type SwarmPost } from "./swarm-board.ts";

export interface MonitorSnapshot {
	posts: readonly SwarmPost[];
	members: readonly (SwarmMember & {
		status?: string;
		activeTool?: string;
		startedAt?: number;
		lastProgressAt?: number;
	})[];
	targets: (post: SwarmPost) => readonly string[];
}

type Member = MonitorSnapshot["members"][number];
const TICK_MS = 3 * 60 * 1000;

/** Only the parent receives reminders. They never advance the board or wake a worker. */
export class SwarmMonitor {
	private readonly snapshot: () => MonitorSnapshot;
	private readonly notify: (message: string) => void;
	private timer?: ReturnType<typeof setInterval>;
	private quiet = 0;
	private done = false;
	private firstSeq = 0;
	private readonly reports = new Map<string, { evidence: number; count: number }>();

	constructor(snapshot: () => MonitorSnapshot, notify: (message: string) => void) {
		this.snapshot = snapshot;
		this.notify = notify;
	}

	get running(): boolean {
		return this.timer !== undefined;
	}

	activity(): void {
		if (this.finished(this.snapshot().posts)) return;
		this.quiet = 0;
		if (this.timer) return;
		this.timer = setInterval(() => this.tick(), TICK_MS);
		this.timer.unref();
	}

	stop(): void {
		clearInterval(this.timer);
		this.timer = undefined;
	}

	private finished(posts: readonly SwarmPost[]): boolean {
		// A late reply after [done] belongs to the previous task, even on session restore.
		for (const post of posts) {
			if (post.seq < this.firstSeq || post.agent !== "coordinator" || post.kind === "control") continue;
			if (!post.kind && /^\s*\[done\]/i.test(post.text)) {
				this.done = true;
				this.firstSeq = post.seq + 1;
				this.reports.clear();
			} else if (this.done && (post.kind === "brief" || /^\s*\[task\]/i.test(post.text))) {
				this.done = false;
				this.firstSeq = post.seq;
			}
		}
		if (this.done) this.stop();
		return this.done;
	}

	private tick(): void {
		const snapshot = this.snapshot();
		if (this.finished(snapshot.posts)) return;
		const messages: string[] = [];
		inspect(snapshot, this.firstSeq, (key, evidence, message) => {
			const previous = this.reports.get(key);
			if (previous && evidence < previous.evidence) return;
			const count = previous?.evidence === evidence ? previous.count : 0;
			if (count >= 3) return;
			this.reports.set(key, { evidence, count: count + 1 });
			messages.push(message);
		});
		if (messages.length) {
			this.quiet = 0;
			this.notify(`[swarm-monitor] ${messages.join("; ")}. Check read_board and swarm_status. No reply needed.`);
		} else if (++this.quiet >= 5) this.stop();
	}
}

function waiting(member: Member): boolean {
	return member.status === "waiting" || (member.status === undefined && member.wait_since !== undefined);
}

function inspect(
	snapshot: MonitorSnapshot,
	firstSeq: number,
	report: (key: string, evidence: number, message: string) => void,
): void {
	const members = new Map<string, Member>();
	for (const member of snapshot.members) {
		if (member.killed || member.stopped_seq !== undefined) continue;
		if (member.status === "stopped" || member.status === "killed" || member.status === "terminated") continue;
		members.set(member.name, member);
	}
	const coordinator = members.get("coordinator");
	const pending = new Map<string, number>();
	const waits = new Map<string, string>();
	const now = Date.now();
	let unread = 0;
	let progress = 0;
	for (const post of snapshot.posts) {
		if (post.seq < firstSeq || post.kind !== undefined || post.text.startsWith("[swarm-monitor]")) continue;
		const author = members.get(post.agent);
		if (!author) continue;
		const time = Date.parse(post.time);
		if (time > progress) progress = time;
		if (now - time < TICK_MS) continue;
		// Routes expand broadcasts, even when only one member is subscribed. They are not direct asks.
		const mentions = parseMentions(post.text);
		const targets = snapshot.targets(post).filter((name) => name !== "all" && mentions.includes(name));
		const latest = author.last_post_seq === post.seq;
		if (author.role === "worker" && latest && waiting(author) && targets.length === 1) {
			const target = members.get(targets[0]);
			if (target && target !== author && target.role === "worker" && waiting(target))
				waits.set(author.name, target.name);
		}
		if (author.role === "worker" && coordinator && coordinator.last_read_seq < post.seq) {
			if (targets.includes(coordinator.name)) unread = post.seq;
			else if (
				mentions.length === 0 &&
				latest &&
				(waiting(author) || author.status === "completed" || /^\s*\[(result|done)\]/i.test(post.text))
			) {
				report(`result:${author.name}`, post.seq, `unread result #${post.seq} by ${author.name} without a mention`);
			}
		}
		for (const name of targets) {
			const target = members.get(name);
			if (target?.role === "worker" && target !== author && target.last_post_seq < post.seq)
				pending.set(name, post.seq);
		}
	}
	if (unread) report("unread", unread, `coordinator has unread handoffs through #${unread}`);

	// Only the latest single-recipient handoff of a parked worker supplies an edge.
	const visited = new Set<string>();
	for (const start of waits.keys()) {
		const path: string[] = [];
		let name = start;
		while (waits.has(name) && !visited.has(name)) {
			visited.add(name);
			path.push(name);
			name = waits.get(name)!;
		}
		const index = path.indexOf(name);
		if (index < 0) continue;
		const cycle = path.slice(index).map((worker) => members.get(worker)!);
		// The newest edge identifies the same cycle even if another path enters it first.
		const newest = cycle.reduce((a, b) => (a.last_post_seq > b.last_post_seq ? a : b));
		const evidence = cycle.map((m) => `${m.name} #${m.last_post_seq}`).join(" -> ");
		report(`cycle:${newest.name}`, newest.last_post_seq, `possible wait cycle: ${evidence} -> ${name}`);
		for (const worker of cycle) {
			const target = waits.get(worker.name)!;
			if (pending.get(target) === worker.last_post_seq) pending.delete(target);
		}
	}
	for (const [name, seq] of pending) report(`reply:${name}`, seq, `${name} has not posted since mention #${seq}`);

	// Parked members can wait indefinitely. Require a stalled run, not just a quiet board.
	const runs = [...members.values()].filter(
		(m) => m.role === "worker" && (m.status === "running" || m.status === "queued"),
	);
	if (!runs.length || runs.some((m) => m.activeTool)) return;
	for (const member of runs) {
		const heartbeat = member.lastProgressAt ?? member.startedAt;
		if (heartbeat === undefined) return;
		progress = Math.max(progress, heartbeat);
	}
	if (now - progress >= 2 * TICK_MS) report("stall", progress, "all active workers stalled for at least 6 minutes");
}
