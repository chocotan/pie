import { parseMentions, type SwarmMember, type SwarmPost } from "./swarm-board.ts";

export interface MonitorSnapshot {
	posts: readonly SwarmPost[];
	members: readonly (SwarmMember & {
		status?: string;
		activeTool?: string;
		startedAt?: number;
		lastProgressAt?: number;
		channels?: string[];
	})[];
	targets: (post: SwarmPost) => readonly string[];
}

type Member = MonitorSnapshot["members"][number];
type Stall = { kind: "mention" | "unread" | "chain" | "idle"; seq: number; message: string; ping?: string };
type Handoff = { post: SwarmPost; target: string };

/** Report the third consecutive failure of the same tool once per streak in a run. */
export class SwarmFailures {
	private tool?: string;
	private count = 0;
	private reason?: string;

	get issue(): string | undefined {
		return this.reason;
	}

	record(tool: string, isError: boolean): string | undefined {
		if (!isError || tool !== this.tool) {
			this.tool = tool;
			this.count = isError ? 1 : 0;
			this.reason = undefined;
			return;
		}
		this.count++;
		if (this.count !== 3) return;
		this.reason = `${tool} failed ${this.count} times in a row.`;
		return this.reason;
	}
}

const TICK_MS = 3 * 60 * 1000;
const PROGRAM_MEMBER = /^(?:monitor|narrator)(?:-\d+)?$/;

/** Inspect locally on a single daemon timer. The parent publishes the one addressed post. */
export class SwarmMonitor {
	private readonly snapshot: () => MonitorSnapshot;
	private readonly notify: (message: string) => void;
	private timer?: ReturnType<typeof setInterval>;
	private cursor = 0;
	private latest?: SwarmPost;
	private firstSeq = 1;
	private done = false;
	private quiet = 0;
	private since = "";
	private readonly states = new Map<string, string>();
	private readonly reports = new Map<string, { seq: number; count: number }>();

	constructor(snapshot: () => MonitorSnapshot, notify: (message: string) => void) {
		this.snapshot = snapshot;
		this.notify = notify;
	}

	get running(): boolean {
		return this.timer !== undefined;
	}

	activity(): void {
		const snapshot = this.snapshot();
		const appended = snapshot.posts.length > this.cursor;
		const previous = this.latest;
		if (!this.observe(snapshot) || this.timer || this.quiet >= 5) return;
		if (appended && previous === this.latest) return;
		this.timer = setInterval(() => this.tick(), TICK_MS);
		this.timer.unref();
	}

	stop(): void {
		clearInterval(this.timer);
		this.timer = undefined;
	}

	private observe({ posts, members }: MonitorSnapshot): Member[] | undefined {
		const previous = this.latest;
		// The log is append-only. Monitor posts and the read/nudge cursors they move are not progress.
		for (; this.cursor < posts.length; this.cursor++) {
			const post = posts[this.cursor];
			if (PROGRAM_MEMBER.test(post.agent)) continue;
			this.latest = post;
			if (post.agent !== "coordinator" || post.kind === "control") continue;
			if (!post.kind && /^\s*\[(done|blocked)\]/i.test(post.text)) {
				this.done = true;
				this.reports.clear();
			} else if (this.done && (post.kind === "brief" || /^\s*\[task\]/i.test(post.text))) {
				// Late replies from the previous task must not become new handoffs on restore.
				this.done = false;
				this.firstSeq = post.seq;
			}
		}
		const live = members.filter(
			(m) => !m.killed && m.stopped_seq === undefined && m.status !== "killed" && !PROGRAM_MEMBER.test(m.name),
		);
		if (this.done || !live.some((member) => member.role === "worker")) {
			this.states.clear();
			this.stop();
			return;
		}
		if (
			previous !== this.latest ||
			live.length !== this.states.size ||
			live.some((member) => this.states.get(member.name) !== state(member))
		) {
			this.quiet = 0;
			this.since = new Date().toISOString();
			this.states.clear();
			for (const member of live) this.states.set(member.name, state(member));
		}
		return live;
	}

	private tick(): void {
		const snapshot = this.snapshot();
		const live = this.observe(snapshot);
		if (!live || live.some((m) => state(m) === "working")) return;
		// A handoff just before the interval fired still gets a full turn to be answered.
		if (this.latest && Date.now() - Date.parse(this.latest.time) < TICK_MS) return;
		this.quiet++;
		const coordinator = live.find((m) => m.role === "coordinator");
		if (coordinator && live.every((m) => state(m) !== "unknown")) {
			const stall = inspect(snapshot, this.firstSeq, live, coordinator, this.since);
			const key = stall.ping ? `mention:${stall.ping}` : stall.kind;
			const previous = this.reports.get(key);
			let count = previous?.seq === stall.seq ? previous.count : 0;
			if (count < 3 && (this.quiet - 1) % 3 === 0) {
				const recipient = count === 0 && stall.ping ? stall.ping : coordinator.name;
				count++;
				this.reports.set(key, { seq: stall.seq, count });
				this.notify(`@${recipient} [stall] ${stall.message}`);
			}
			if (count < 3) return;
		}
		if (this.quiet >= 5) this.stop();
	}
}

function state(member: Member): string {
	if (member.activeTool !== undefined || member.status === "running") return "working";
	switch (member.status) {
		case "working":
		case "waiting":
		case "queued":
		case "stopped":
		case "interrupted":
		case "error":
		case "completed":
			return member.status;
		default:
			return member.status === undefined && member.wait_since !== undefined ? "waiting" : "unknown";
	}
}

function inspect(
	snapshot: MonitorSnapshot,
	firstSeq: number,
	live: Member[],
	coordinator: Member,
	since: string,
): Stall {
	const members = new Map(live.map((m) => [m.name, m]));
	const unread: SwarmPost[] = [];
	const waits = new Map<string, Handoff>();
	const channels = new Map<string, SwarmPost>();
	let pending: Handoff | undefined;
	let head = 0;
	let addressed = false;
	for (const post of snapshot.posts) {
		const author = members.get(post.agent);
		if (post.seq < firstSeq || !author) continue;
		head = post.seq;
		if (post.kind) continue;
		if (post.channel && post.channel !== "main") channels.set(post.channel, post);
		const routes = snapshot.targets(post);
		if (
			author !== coordinator &&
			post.seq > coordinator.last_read_seq &&
			!coordinator.read_ahead?.includes(post.seq) &&
			(!routes.length || routes.includes(coordinator.name))
		) {
			unread.push(post);
			addressed ||= routes.length > 0;
		}
		// A broadcast may route to just one worker. Only an explicit name creates a dependency.
		const mentions = parseMentions(post.text);
		const targets = routes.filter((name) => name !== "all" && name !== author.name && mentions.includes(name));
		for (const name of targets) {
			const target = members.get(name);
			// A queued worker is waiting for a dependency and cannot take a wake-up.
			if (!target || target === coordinator || target.status === "stopped" || target.status === "queued") continue;
			if (target.last_post_seq < post.seq) pending = { post, target: name };
			if (
				author !== coordinator &&
				author.last_post_seq === post.seq &&
				targets.length === 1 &&
				state(author) === "waiting"
			) {
				waits.set(author.name, { post, target: name });
			}
		}
	}
	if (unread.length) {
		const refs = unread.slice(-5).map((p) => `#${p.seq} from ${p.agent}${channelName(p)}`);
		const reason = addressed ? "unread post" : "unaddressed result";
		const summary = unread.length === 1 ? reason : `${unread.length} ${reason}s`;
		return {
			kind: "unread",
			seq: unread.at(-1)!.seq,
			message: `${summary} since ${unread[0].time}. ${refs.join(", ")}.`,
		};
	}
	const chain = waitChain(waits, channels, members);
	if (chain) return chain;
	if (pending) {
		const { post, target } = pending;
		return {
			kind: "mention",
			seq: post.seq,
			ping: target,
			message: `${target} has not answered #${post.seq} from ${post.agent}${channelName(post)} since ${post.time}.`,
		};
	}
	const names = live.map((m) => `${m.name} ${state(m)} ${m.last_post_seq >= firstSeq ? `#${m.last_post_seq}` : "—"}`);
	return { kind: "idle", seq: head, message: `No one working since ${since}. ${names.join(", ")}.` };
}

function channelName(post: SwarmPost): string {
	return post.channel && post.channel !== "main" ? ` in #${post.channel}` : "";
}

function waitChain(
	waits: Map<string, Handoff>,
	channels: Map<string, SwarmPost>,
	members: Map<string, Member>,
): Stall | undefined {
	if (waits.size < 2) return;
	// Start at the head of each open chain even if its last link was posted first.
	const heads = new Set(waits.keys());
	for (const { target } of waits.values()) heads.delete(target);
	const visited = new Set<string>();
	for (const start of [...heads, ...waits.keys()]) {
		const path: SwarmPost[] = [];
		let name = start;
		while (waits.has(name) && !visited.has(name)) {
			visited.add(name);
			const { post, target } = waits.get(name)!;
			path.push(post);
			name = target;
		}
		const index = path.findIndex((post) => post.agent === name);
		if (index < 0 && path.length < 2) continue;
		const links = index < 0 ? path : path.slice(index);
		const latest = links.reduce((a, b) => (a.seq > b.seq ? a : b));
		const refs = links.map((p) => `${p.agent} #${p.seq}`).join(" -> ");
		const channel = latest.channel;
		let scope = "";
		if (channel && channel !== "main" && links.every((p) => p.channel === channel)) {
			const subscribers = [...members.values()].filter((m) => m.role === "worker" && m.channels?.includes(channel));
			const names = subscribers.map((m) => m.name).join(", ");
			scope = ` in #${channel} (${names ? `${names}, ` : ""}last #${channels.get(channel)!.seq})`;
		}
		const end = links.at(-1)!;
		const unanswered = index < 0 && members.get(name)!.last_post_seq < end.seq;
		return {
			kind: "chain",
			seq: unanswered ? end.seq : latest.seq,
			ping: unanswered ? name : undefined,
			message: `Wait ${index < 0 ? "chain" : "cycle"}${scope} ${refs} -> ${name} since ${latest.time}.`,
		};
	}
	return undefined;
}
