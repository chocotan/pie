// Local, session-owned Swarm board with append-only posts and durable member cursors.
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { basename, join } from "node:path";
import lockfile from "proper-lockfile";
import { type Static, Type } from "typebox";
import { Compile } from "typebox/compile";
import type { SessionEntry } from "../../core/session-manager.ts";

const actionSchema = Type.Union([
	Type.Literal("create"),
	Type.Literal("subscribe"),
	Type.Literal("unsubscribe"),
	Type.Literal("archive"),
]);
const postSchema = Type.Object({
	seq: Type.Integer({ minimum: 1 }),
	agent: Type.String(),
	text: Type.String(),
	time: Type.String(),
	request_id: Type.Optional(Type.String()),
	kind: Type.Optional(Type.Union([Type.Literal("brief"), Type.Literal("control")])),
	channel: Type.Optional(Type.String()),
	action: Type.Optional(actionSchema),
	target: Type.Optional(Type.String()),
	topic: Type.Optional(Type.String()),
	verification: Type.Optional(
		Type.Object({
			target: Type.String(),
			goal_id: Type.Optional(Type.String()),
			workspace: Type.String(),
			revision: Type.Optional(Type.String()),
			evidence: Type.Integer({ minimum: 1 }),
			check: Type.String(),
			passed: Type.Boolean(),
		}),
	),
});
const memberSchema = Type.Object({
	name: Type.String(),
	role: Type.Union([Type.Literal("coordinator"), Type.Literal("worker")]),
	added_by: Type.Optional(Type.String()),
	agent_id: Type.Optional(Type.String()),
	session_file: Type.Optional(Type.String()),
	joined_seq: Type.Optional(Type.Integer({ minimum: 0 })),
	stopped_seq: Type.Optional(Type.Integer({ minimum: 0 })),
	last_read_seq: Type.Integer({ minimum: 0 }),
	read_ahead: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
	last_nudged_seq: Type.Integer({ minimum: 0 }),
	last_post_seq: Type.Integer({ minimum: 0 }),
	last_park_blocked_seq: Type.Integer({ minimum: 0 }),
	wait_since: Type.Optional(Type.Integer({ minimum: 0 })),
	mentions_only: Type.Boolean(),
	killed: Type.Boolean(),
});
const membersSchema = Compile(Type.Record(Type.String(), memberSchema));
const anchorSchema = Compile(
	Type.Object({ version: Type.Literal(1), backend: Type.Literal("local"), swarm_id: Type.String() }),
);
const validatePost = Compile(postSchema);
const readResult = Compile(Type.Object({ posts: Type.Array(postSchema) }));

export type SwarmPost = Static<typeof postSchema>;
export type SwarmMember = Static<typeof memberSchema>;
type Channel = { creator: string; topic?: string; members: ReadonlyMap<string, number>; archived: boolean };
type Route = { audience?: Channel["members"]; targets: Set<string>; change?: Channel };
export type SwarmWait =
	| { kind: "waiting"; head: number; since: number }
	| { kind: "blocked"; head: number; since: number; post: SwarmPost }
	| { kind: "none"; head: number };

/** Code, URLs, emails and @@ escapes are not doorbells. */
function doorbells(text: string): string[] {
	const visible = text
		.replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, " ")
		.replace(/^[ \t]*>.*$/gm, " ")
		.replace(/`[^`\n]*`/g, " ")
		.replaceAll("\\@", " ")
		.replace(/https?:\/\/[^\s]+/gi, " ");
	return [
		...new Set(
			[...visible.matchAll(/(?<![\w@.+-])@(#?[a-z][a-z0-9-]{0,39})(?![\w-])/gi)].map((match) =>
				match[1].toLowerCase(),
			),
		),
	];
}

/** Member names only; a channel mention isn't an unknown member. */
export function parseMentions(text: string): string[] {
	return doorbells(text).filter((name) => !name.startsWith("#"));
}

// Both joining and leaving record the head just before the change.
function activeAt(member: SwarmMember | undefined, seq: number): boolean {
	return !!member && (member.joined_seq ?? 0) < seq && (!member.killed || (member.stopped_seq ?? 0) >= seq);
}

function inAudience(member: SwarmMember, audience?: Channel["members"]): boolean {
	return (
		!audience ||
		audience.has(member.name) ||
		member.role === "coordinator" ||
		/^(?:monitor|narrator)(?:-\d+)?$/.test(member.name)
	);
}

/** Instances are snapshots. A stale writer must reopen before mutating the session. */
export class SwarmBoard {
	readonly directory: string;
	private readonly posts: SwarmPost[] = [];
	private readonly namedChannels = new Map<string, Channel>();
	private readonly routes = new Map<number, Route>();
	private readonly members: Record<string, SwarmMember>;
	private logBytes: number;
	private membersFile: string | undefined;
	private queue = Promise.resolve();

	private constructor(directory: string, logBytes: number, membersFile: string | undefined) {
		this.directory = directory;
		this.logBytes = logBytes;
		this.membersFile = membersFile;
		const members: unknown = membersFile === undefined ? {} : JSON.parse(membersFile);
		if (!membersSchema.Check(members) || Object.entries(members).some(([key, member]) => key !== member.name))
			throw new Error(`Invalid Swarm members: ${join(directory, "members.json")}`);
		this.members = Object.assign(Object.create(null), members);
	}

	static async open(directory: string, branch?: readonly SessionEntry[]): Promise<SwarmBoard> {
		await fs.mkdir(directory, { recursive: true, mode: 0o700 });
		return withBoardLock(directory, async () => {
			const anchorPath = join(directory, "swarm.json");
			const anchor = await readOptional(anchorPath);
			if (anchor === undefined) {
				const contents = `${JSON.stringify({ version: 1, backend: "local", swarm_id: randomUUID() })}\n`;
				await fs.writeFile(anchorPath, contents, { mode: 0o600, flag: "wx", flush: true });
			} else if (!anchorSchema.Check(JSON.parse(anchor))) throw new Error(`Invalid Swarm anchor: ${anchorPath}`);
			const posts = await readPosts(join(directory, "board.jsonl"));
			const board = new SwarmBoard(
				directory,
				await logSize(directory),
				await readOptional(join(directory, "members.json")),
			);
			for (const post of posts) board.record(post, board.route(post));
			const lead = board.members.coordinator;
			if (branch && lead && lead.last_read_seq < board.head && !lead.read_ahead) {
				// Old channel lookups left no cursor. Only credit matching results on this branch.
				const seen = new Set<number>();
				const bySeq = new Map(posts.map((post) => [post.seq, post]));
				for (const entry of branch) {
					if (
						entry.type !== "message" ||
						entry.message.role !== "toolResult" ||
						entry.message.toolName !== "read_board" ||
						entry.message.isError
					)
						continue;
					const result: unknown = entry.message.details;
					if (!readResult.Check(result)) continue;
					for (const post of result.posts) {
						const saved = bySeq.get(post.seq);
						if (
							saved &&
							post.seq > lead.last_read_seq &&
							saved.agent === post.agent &&
							saved.time === post.time &&
							saved.text === post.text &&
							saved.channel === post.channel &&
							saved.request_id === post.request_id
						)
							seen.add(post.seq);
					}
				}
				if (seen.size) board.advanceRead(lead, seen);
			}
			return board;
		});
	}

	get head(): number {
		return this.posts.at(-1)?.seq ?? 0;
	}

	allPosts(): readonly SwarmPost[] {
		return Object.freeze(this.posts.slice());
	}

	channels(): { name: string; creator?: string; topic?: string; members: string[]; archived: boolean }[] {
		return [
			{ name: "main", members: Object.keys(this.members).sort(), archived: false },
			...Array.from(this.namedChannels, ([name, channel]) => ({
				name,
				...channel,
				members: [...channel.members.keys()].sort(),
			})),
		];
	}

	memberChannels(name: string): string[] {
		return [...this.namedChannels]
			.filter(([, channel]) => !channel.archived && channel.members.has(name))
			.sort(([, a], [, b]) => a.members.get(name)! - b.members.get(name)!)
			.map(([channel]) => channel);
	}

	group(name: string): string[] {
		return this.groupAt(name, this.head + 1);
	}

	private groupAt(name: string, seq: number): string[] {
		if (activeAt(this.members[name], seq)) return [name];
		const prefix = `${name}-`;
		return Object.keys(this.members).filter(
			(candidate) =>
				candidate.startsWith(prefix) &&
				/^\d+$/.test(candidate.slice(prefix.length)) &&
				activeAt(this.members[candidate], seq),
		);
	}

	recent(limit: number): SwarmPost[] {
		return this.posts.slice(-limit).map((post) => ({ ...post }));
	}

	getMember(name: string): SwarmMember | undefined {
		const member = this.members[name];
		return member ? { ...member } : undefined;
	}

	listMembers(): SwarmMember[] {
		return Object.values(this.members)
			.map((member) => ({ ...member }))
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	async ensureMember(
		name: string,
		role: SwarmMember["role"],
		addedBy?: string,
	): Promise<{ member: SwarmMember; created: boolean }> {
		return this.serial(async () => {
			const existing = this.members[name];
			if (existing) return { member: { ...existing }, created: false };
			if (addedBy !== undefined) this.requireMember(addedBy);
			const member: SwarmMember = {
				name,
				role,
				...(addedBy !== undefined && { added_by: addedBy }),
				joined_seq: this.head,
				last_read_seq: 0,
				last_nudged_seq: 0,
				last_post_seq: 0,
				last_park_blocked_seq: 0,
				mentions_only: true,
				killed: false,
			};
			await this.persistMembers(member);
			return { member: { ...member }, created: true };
		});
	}

	async bindMember(name: string, agentId: string, sessionFile?: string): Promise<SwarmMember> {
		return this.serial(async () => {
			const member = this.requireMember(name);
			if (member.role !== "worker" || (member.agent_id && member.agent_id !== agentId))
				throw new Error(`Invalid Swarm binding: ${name}`);
			member.agent_id = agentId;
			if (sessionFile) member.session_file = sessionFile;
			await this.persistMembers(member);
			return { ...member };
		});
	}

	async channel(
		actor: string,
		action: Static<typeof actionSchema>,
		channel: string,
		target?: string,
		topic?: string,
	): Promise<SwarmPost> {
		return this.serial(async () => {
			const post: SwarmPost = {
				seq: this.head + 1,
				agent: actor,
				text: `${action} #${channel}${target ? ` ${target}` : ""}`,
				time: new Date().toISOString(),
				kind: "control",
				channel,
				action,
				...(target !== undefined && { target }),
				...(topic !== undefined && { topic }),
			};
			await this.commit(post);
			return { ...post };
		});
	}

	async append(
		agent: string,
		text: string,
		requestId: string = randomUUID(),
		briefFor?: string,
		channel?: string,
		delivery?: { verification?: SwarmPost["verification"]; expectedHead?: number; checkGoal?: () => void },
	): Promise<{ post: SwarmPost; duplicate: boolean }> {
		return this.serial(async () => {
			if (!text.trim()) throw new Error("Board post must not be blank");
			const author = this.members[agent];
			if (!author && Object.keys(this.members).length) throw new Error(`Unknown Swarm member: ${agent}`);
			if (author?.killed) throw new Error(`Swarm member is killed: ${agent}`);
			const duplicate = this.posts.find((post) => post.agent === agent && post.request_id === requestId);
			if (duplicate) return { post: { ...duplicate }, duplicate: true };
			delivery?.checkGoal?.();
			if (delivery?.expectedHead !== undefined && delivery.expectedHead !== this.head)
				throw new Error("Board changed during the delivery check. Read new evidence before finishing.");
			const recipient = briefFor !== undefined ? this.requireMember(briefFor) : undefined;
			let destination = channel;
			if (recipient) {
				if (recipient.role !== "worker" || (author?.role !== "coordinator" && recipient.added_by !== agent))
					throw new Error("Only the coordinator or the worker's creator may brief a worker");
				destination = this.memberChannels(recipient.name)[0] ?? "main";
				if (channel !== undefined && channel !== destination)
					throw new Error(`Brief for ${recipient.name} must be posted to #${destination}`);
			} else if (channel === undefined && author?.role === "worker") {
				destination = this.memberChannels(agent)[0];
			}
			const post: SwarmPost = {
				seq: this.head + 1,
				agent,
				text,
				channel: destination ?? "main",
				time: new Date().toISOString(),
				request_id: requestId,
				...(recipient ? { kind: "brief" as const } : {}),
				...(delivery?.verification && { verification: delivery.verification }),
			};
			await this.commit(post);
			if (recipient) {
				// Only the assignment is delivered by the initial prompt, not racing handoffs.
				const start = Math.max(recipient.last_read_seq, recipient.joined_seq ?? 0);
				const unread = this.posts.some((p) => p.seq > start && !p.kind && this.visible(p, recipient));
				if (!unread) recipient.last_read_seq = post.seq;
				await this.persistMembers(recipient);
			}
			return { post: { ...post }, duplicate: false };
		});
	}

	// A lookup may read past a gap. Only collapse the prefix once every visible post in it was returned.
	private advanceRead(member: SwarmMember, seen: Set<number>) {
		for (const post of this.posts) {
			if (post.seq <= member.last_read_seq) continue;
			if (!seen.delete(post.seq) && this.visible(post, member)) break;
			member.last_read_seq = post.seq;
		}
		if (seen.size) member.read_ahead = [...seen];
		else delete member.read_ahead;
	}

	async read(
		agent: string,
		since?: number,
		limit = 50,
		channel?: string,
	): Promise<{ posts: SwarmPost[]; head: number; lastReadSeq: number }> {
		return this.serial(async () => {
			const member = this.requireMember(agent);
			const start = since ?? (channel === undefined ? member.last_read_seq : 0);
			if (!Number.isInteger(start) || start < 0 || start > this.head)
				throw new Error(`Invalid board cursor: ${start}`);
			if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error("Board read limit must be 1-200");
			if (channel !== undefined && channel !== "*" && channel !== "main" && !this.namedChannels.has(channel))
				throw new Error(`Unknown Swarm channel: ${channel}`);
			const posts: SwarmPost[] = [];
			let bytes = 0;
			const seen = new Set(member.read_ahead);
			const previous = seen.size;
			for (const post of this.posts) {
				if (post.seq <= start || (since === undefined && channel === undefined && seen.has(post.seq))) continue;
				if (channel !== undefined && channel !== "*" && (post.channel ?? "main") !== channel) continue;
				if (channel !== undefined || this.visible(post, member)) {
					if (posts.length === limit) break;
					bytes += Buffer.byteLength(JSON.stringify(post)) + 1;
					if (posts.length && bytes > 48 * 1024) break;
					posts.push({ ...post });
					if (post.seq > member.last_read_seq) seen.add(post.seq);
				}
			}
			const changed = seen.size !== previous;
			const cursor = member.last_read_seq;
			this.advanceRead(member, seen);
			if (changed || cursor !== member.last_read_seq) await this.persistMembers(member);
			return { posts, head: this.head, lastReadSeq: member.last_read_seq };
		});
	}

	async requestWait(agent: string, mentionsOnly: boolean): Promise<Exclude<SwarmWait, { kind: "none" }>> {
		return this.serial(async () => {
			const member = this.requireMember(agent);
			const since = member.last_read_seq;
			member.wait_since = since;
			member.mentions_only = mentionsOnly;
			const match = this.matchingPost(member);
			if (match) {
				member.last_park_blocked_seq = match.seq;
				delete member.wait_since;
				member.mentions_only = true;
				await this.persistMembers(member);
				return { kind: "blocked", head: this.head, since, post: match };
			}
			await this.persistMembers(member);
			return { kind: "waiting", head: this.head, since };
		});
	}

	async checkWait(agent: string): Promise<SwarmWait> {
		return this.serial(async () => {
			if (this.members[agent]?.killed) return { kind: "none", head: this.head };
			const member = this.requireMember(agent);
			const since = member.wait_since;
			if (since === undefined) return { kind: "none", head: this.head };
			const match = this.matchingPost(member);
			if (!match) return { kind: "waiting", head: this.head, since };
			member.last_park_blocked_seq = match.seq;
			await this.persistMembers(member);
			return { kind: "blocked", head: this.head, since, post: match };
		});
	}

	async clearWait(agent: string): Promise<void> {
		return this.serial(async () => {
			const member = this.requireMember(agent);
			delete member.wait_since;
			member.mentions_only = true;
			await this.persistMembers(member);
		});
	}

	async markNudged(agent: string, seq: number): Promise<void> {
		return this.serial(async () => {
			const member = this.requireMember(agent);
			member.last_nudged_seq = Math.max(member.last_nudged_seq, seq);
			await this.persistMembers(member);
		});
	}

	async kill(agent: string): Promise<void> {
		return this.serial(async () => {
			const member = this.getMember(agent);
			if (!member) throw new Error(`Unknown Swarm member: ${agent}`);
			if (member.killed) return;
			member.killed = true;
			member.stopped_seq = this.head;
			delete member.wait_since;
			member.mentions_only = true;
			await this.persistMembers(member);
		});
	}

	matchingPost(member: SwarmMember): SwarmPost | undefined {
		const post = this.posts.findLast((post) => post.seq > member.last_read_seq && this.shouldWake(post, member));
		return post && { ...post };
	}

	targets(post: SwarmPost): string[] {
		return [...(this.routes.get(post.seq)?.targets ?? [])];
	}

	shouldWake(post: SwarmPost, member: SwarmMember): boolean {
		const current = this.members[member.name];
		if (!current || current.killed || member.killed || post.kind || post.agent === member.name) return false;
		const since = Math.max(current.joined_seq ?? 0, current.last_read_seq, member.last_read_seq);
		if (post.seq <= since || current.read_ahead?.includes(post.seq) || !this.visible(post, current)) return false;
		return (
			(post.agent !== "monitor" && member.wait_since !== undefined && !member.mentions_only) ||
			this.routes.get(post.seq)!.targets.has(member.name)
		);
	}

	private visible(post: SwarmPost, member: SwarmMember): boolean {
		const route = this.routes.get(post.seq);
		return !!route && (inAudience(member, route.audience) || route.targets.has(member.name));
	}

	private requireMember(name: string, seq = this.head + 1): SwarmMember {
		const member = this.members[name];
		if (!member || (member.joined_seq ?? 0) >= seq) throw new Error(`Unknown Swarm member: ${name}`);
		if (member.killed && (member.stopped_seq ?? 0) < seq) throw new Error(`Swarm member is killed: ${name}`);
		return { ...member };
	}

	private activeChannel(name: string): Channel {
		const channel = this.namedChannels.get(name);
		if (!channel) throw new Error(`Unknown Swarm channel: ${name}`);
		if (channel.archived) throw new Error(`Archived Swarm channel: ${name}`);
		return channel;
	}

	private changeChannel({ agent, seq, action, channel, target, topic }: SwarmPost): Channel {
		if (!channel || channel === "main" || !/^[a-z][a-z0-9-]{0,39}$/.test(channel))
			throw new Error(`Invalid or reserved Swarm channel: ${channel}`);
		const actor = this.requireMember(agent, seq);
		if (topic !== undefined && action !== "create") throw new Error("Specify a topic only when creating a channel");
		if (action === "create" || action === "archive") {
			if (actor.role !== "coordinator") throw new Error(`Only the coordinator may ${action} Swarm channels`);
			if (target !== undefined) throw new Error(`Cannot specify a target for ${action}`);
			if (action === "archive") return { ...this.activeChannel(channel), archived: true };
			if (this.namedChannels.has(channel)) throw new Error(`Swarm channel already exists: ${channel}`);
			return { creator: agent, topic, members: new Map([[agent, seq]]), archived: false };
		}
		if (action !== "subscribe" && action !== "unsubscribe") throw new Error("Invalid Swarm channel action");
		const name = target ?? agent;
		const member = this.requireMember(name, seq);
		if (actor.role !== "coordinator" && name !== agent && (member.role !== "worker" || member.added_by !== agent))
			throw new Error("Only the coordinator can change subscriptions beyond self and direct helpers");
		const current = this.activeChannel(channel);
		// Older posts keep their audience. Repeated subscriptions keep their original order.
		const members = new Map(current.members);
		if (action === "subscribe") members.set(name, members.get(name) ?? seq);
		else members.delete(name);
		return { ...current, members };
	}

	/** Compute before writing, or while replaying the same prefix of the log. */
	private route(post: SwarmPost): Route {
		const { agent, channel, seq } = post;
		const targets = new Set<string>();
		if (post.kind === "control") {
			const change = this.changeChannel(post);
			return { audience: change.members, targets, change };
		}
		const audience = channel === undefined || channel === "main" ? undefined : this.activeChannel(channel).members;
		// Briefs use the recipient's first channel, which the creator need not have joined.
		if (post.kind === "brief") return { audience, targets };
		if (audience && !audience.has(agent)) throw new Error(`${agent} is not subscribed to #${channel}`);
		for (const mention of doorbells(post.text)) {
			if (mention !== "all" && !mention.startsWith("#")) {
				for (const name of this.groupAt(mention, seq)) targets.add(name);
				continue;
			}
			let called: Channel | undefined;
			if (mention !== "all") {
				// Channel-less legacy posts predate channel mentions.
				if (channel === undefined) continue;
				if (mention === "#main") throw new Error("Use @all instead of @#main");
				called = this.namedChannels.get(mention.slice(1));
				if (!called || called.archived) continue;
			}
			for (const member of Object.values(this.members)) {
				if (activeAt(member, seq) && inAudience(member, called?.members)) targets.add(member.name);
			}
		}
		targets.delete(agent);
		return { audience, targets };
	}

	private record(post: SwarmPost, route: Route): void {
		this.posts.push(Object.freeze(post));
		this.routes.set(post.seq, route);
		if (route.change) this.namedChannels.set(post.channel!, route.change);
		else if (this.members[post.agent]) this.members[post.agent].last_post_seq = post.seq;
	}

	private async commit(post: SwarmPost): Promise<void> {
		if (!Number.isSafeInteger(post.seq)) throw new Error("Swarm board sequence exhausted");
		const route = this.route(post);
		const line = `${JSON.stringify(post)}\n`;
		const handle = await fs.open(join(this.directory, "board.jsonl"), "a", 0o600);
		try {
			await handle.writeFile(line);
			await handle.sync();
		} finally {
			await handle.close();
		}
		this.logBytes += Buffer.byteLength(line);
		this.record(post, route);
	}

	private async persistMembers(member: SwarmMember): Promise<void> {
		const path = join(this.directory, "members.json");
		const temporary = join(this.directory, `.${basename(path)}.${randomUUID()}.tmp`);
		const contents = `${JSON.stringify({ ...this.members, [member.name]: member }, null, 2)}\n`;
		try {
			await fs.writeFile(temporary, contents, { mode: 0o600, flag: "wx", flush: true });
			await fs.rename(temporary, path);
		} catch (error) {
			await fs.rm(temporary, { force: true });
			throw error;
		}
		this.membersFile = contents;
		this.members[member.name] = member;
	}

	private serial<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.queue.then(() =>
			withBoardLock(this.directory, async () => {
				// The log is append-only; cursor-only mutations replace the roster without moving the head.
				if (
					(await logSize(this.directory)) !== this.logBytes ||
					(await readOptional(join(this.directory, "members.json"))) !== this.membersFile
				)
					throw new Error("Stale Swarm board writer: reopen before writing");
				return operation();
			}),
		);
		this.queue = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}
}

async function withBoardLock<T>(directory: string, operation: () => Promise<T>): Promise<T> {
	const release = await lockfile.lock(directory, {
		lockfilePath: join(directory, "swarm.json.lock"),
		retries: { retries: 20, factor: 1, minTimeout: 25 },
	});
	try {
		return await operation();
	} finally {
		await release();
	}
}

async function logSize(directory: string): Promise<number> {
	try {
		return (await fs.stat(join(directory, "board.jsonl"))).size;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
		throw error;
	}
}

async function readOptional(path: string): Promise<string | undefined> {
	try {
		return await fs.readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

async function readPosts(path: string): Promise<SwarmPost[]> {
	const text = await readOptional(path);
	if (!text) return [];
	const lines = text.split("\n");
	const hasTrailingNewline = lines.at(-1) === "";
	if (hasTrailingNewline) lines.pop();
	const posts: SwarmPost[] = [];
	for (let index = 0; index < lines.length; index++) {
		let value: unknown;
		try {
			value = JSON.parse(lines[index]);
		} catch (error) {
			if (index === lines.length - 1 && !hasTrailingNewline) {
				const valid = lines.slice(0, index);
				const bytes = valid.length ? Buffer.byteLength(`${valid.join("\n")}\n`) : 0;
				await fs.truncate(path, bytes);
				break;
			}
			throw new Error(`Invalid Swarm board JSON at line ${index + 1}: ${String(error)}`);
		}
		if (!validatePost.Check(value) || !Number.isSafeInteger(value.seq) || value.seq <= (posts.at(-1)?.seq ?? 0))
			throw new Error(`Invalid Swarm board post at line ${index + 1}`);
		posts.push(value);
	}
	if (!hasTrailingNewline && posts.length === lines.length) {
		const handle = await fs.open(path, "a", 0o600);
		try {
			await handle.writeFile("\n");
		} finally {
			await handle.close();
		}
	}
	return posts;
}
