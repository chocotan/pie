// Board-local plan, optional narrator facts and screenshot references for the read-only Swarm overlay.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { type Static, Type } from "typebox";
import { Compile } from "typebox/compile";
import { isPathWithin } from "../../utils/paths.ts";
import type { SwarmPost } from "./swarm-board.ts";

const maxBytes = 64 * 1024;
const text = Type.String({ pattern: "\\S" });
const namePattern = /^[a-z][a-z0-9-]{0,39}$/;
const member = Type.String({ pattern: namePattern.source });
const id = Type.String({ pattern: "^[a-z0-9-]{1,40}$" });
const closed = { additionalProperties: false };
const planSchema = Type.Object(
	{
		goal: Type.Object({ title: text, line: text }, closed),
		tasks: Type.Record(Type.String(), text),
		threads: Type.Array(
			Type.Object({ id, title: text, goal: text, tasks: Type.Array(member, { minItems: 1 }) }, closed),
			{ minItems: 1, maxItems: 6 },
		),
	},
	closed,
);
const validatePlan = Compile(planSchema);
type Plan = Static<typeof planSchema>;

function parsePlan(value: unknown): Plan {
	if (!validatePlan.Check(value))
		throw new Error("Invalid plan.json: expected goal {title, line}, tasks and 1–6 threads");
	const unassigned = new Set(Object.keys(value.tasks));
	const ids = new Set<string>();
	for (const thread of value.threads) {
		if (ids.has(thread.id)) throw new Error(`Duplicate thread id: ${thread.id}`);
		ids.add(thread.id);
		for (const name of thread.tasks) {
			if (name === "all" || name === "coordinator" || !unassigned.delete(name))
				throw new Error(`Unknown or repeated worker task: ${name}`);
		}
	}
	if (unassigned.size) throw new Error("Every worker task must belong to one thread");
	return value;
}

const reference = Type.Object(
	{ seq: Type.Optional(Type.Integer({ minimum: 1 })), member: Type.Optional(member) },
	{ ...closed, minProperties: 1, maxProperties: 1 },
);
const refs = Type.Array(reference, { minItems: 1 });
const fact = Type.Object({ id, text, refs });
const attention = Type.Object({
	id,
	kind: Type.Enum(["decision", "failure", "review", "stuck", "quota", "error", "fyi"]),
	severity: Type.Enum(["high", "med", "low"]),
	title: text,
	why: text,
	refs,
});
const workstream = Type.Object({
	id,
	title: text,
	owners: Type.Array(member, { minItems: 1 }),
	state: Type.Enum(["queued", "active", "blocked", "review", "done", "failed"]),
	note: text,
	refs,
});
const viewSchema = Type.Object({
	version: Type.Literal(1),
	as_of_seq: Type.Integer({ minimum: 0 }),
	headline: text,
	milestones: Type.Optional(Type.Array(fact)),
	attention: Type.Optional(Type.Array(attention)),
	workstreams: Type.Optional(Type.Array(workstream)),
	risks: Type.Optional(Type.Array(fact)),
});
const validateView = Compile(viewSchema);
type View = Static<typeof viewSchema>;

// A worker may be in the roster before their first post. Only its name and join cursor are relevant.
const roster = Compile(
	Type.Record(Type.String(), Type.Object({ name: member, joined_seq: Type.Optional(Type.Integer({ minimum: 0 })) })),
);

function parseView(value: unknown, posts: readonly SwarmPost[], directory: string): View {
	if (!validateView.Check(value)) {
		const error = validateView.Errors(value)[0];
		throw new Error(`Invalid view.json ${error.instancePath}: ${error.message}`);
	}
	const sequences = new Set<number>();
	if (value.as_of_seq) sequences.add(value.as_of_seq);
	const ids = new Set<string>();
	const members = new Set<string>();
	for (const group of [value.milestones, value.attention, value.workstreams, value.risks]) {
		for (const item of group ?? []) {
			if (ids.has(item.id)) throw new Error(`Duplicate view.json id: ${item.id}`);
			ids.add(item.id);
			for (const ref of item.refs) {
				if (ref.seq !== undefined) sequences.add(ref.seq);
				if (ref.member !== undefined) members.add(ref.member);
			}
		}
	}
	for (const stream of value.workstreams ?? []) for (const owner of stream.owners) members.add(owner);
	// Resolve just the requested citations. A log can have gaps, even below its head.
	for (const post of posts) {
		if (post.seq > value.as_of_seq) break;
		sequences.delete(post.seq);
		members.delete(post.agent);
	}
	if (sequences.has(value.as_of_seq)) throw new Error(`Unknown view.json as_of_seq: #${value.as_of_seq}`);
	if (sequences.size) throw new Error(`Invalid board reference: #${sequences.values().next().value}`);
	if (members.size) {
		const data = readJson(join(directory, "members.json"));
		if (roster.Check(data)) {
			for (const [name, entry] of Object.entries(data)) {
				if (name === entry.name && (entry.joined_seq ?? 0) <= value.as_of_seq) members.delete(name);
			}
		}
		if (members.size) throw new Error(`Unknown board member: ${[...members].join(", ")}`);
	}
	return value;
}

function readJson(path: string, file = fs.lstatSync(path, { bigint: true, throwIfNoEntry: false })): unknown {
	if (!file?.isFile() || file.size > maxBytes) return undefined;
	const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile() || stat.size > maxBytes) return undefined;
		const bytes = Buffer.alloc(stat.size + 1);
		if (fs.readSync(fd, bytes) !== stat.size) return undefined;
		return JSON.parse(bytes.toString("utf8", 0, stat.size));
	} finally {
		fs.closeSync(fd);
	}
}

type Document<T> = { value: T; revision?: fs.BigIntStats };

function refresh<T>(
	path: string,
	previous: Document<T> | undefined,
	parse: (value: unknown) => T,
): Document<T> | undefined {
	try {
		const revision = fs.lstatSync(path, { bigint: true, throwIfNoEntry: false });
		if (!revision) return undefined;
		const last = previous?.revision;
		if (
			last &&
			last.ino === revision.ino &&
			last.ctimeNs === revision.ctimeNs &&
			last.mtimeNs === revision.mtimeNs &&
			last.size === revision.size
		)
			return previous;
		return { value: parse(readJson(path, revision)), revision };
	} catch {
		// A partial write or a bad citation must not replace the last good document.
		return previous;
	}
}

async function publish<T>(path: string, value: unknown, parse: (input: unknown) => T): Promise<Document<T>> {
	const contents = JSON.stringify(value);
	if (!contents || Buffer.byteLength(contents) > maxBytes) throw new Error("Swarm pane JSON must fit in 64 KiB");
	const document = parse(JSON.parse(contents));
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, contents, { mode: 0o600, flag: "wx", flush: true });
		await rename(temporary, path);
	} catch (error) {
		await rm(temporary, { force: true });
		throw error;
	}
	return { value: document };
}

type Screenshot = { seq: number; agent: string; channel: string; path: string; caption: string };

function screenshots(posts: readonly SwarmPost[], directory: string): Screenshot[] {
	const frames: Screenshot[] = [];
	for (const { seq, agent, channel, kind, text } of posts) {
		if (kind || !text.includes("Screenshot:") || !namePattern.test(agent)) continue;
		const root = join(directory, "artifacts", agent);
		for (const line of text.split("\n")) {
			const match = /^Screenshot:\s+([^\s|][^|]*)\|(.+)$/.exec(line.trim());
			if (!match) continue;
			const path = match[1].trim();
			const caption = match[2].trim();
			if (!caption || !isAbsolute(path) || !/\.(png|jpe?g|webp)$/i.test(path) || !isPathWithin(root, path)) continue;
			if (/\p{Cc}/u.test(path) || path.split(/[\\/]/).includes("..")) continue;
			frames.push({ seq, agent, channel: channel ?? "main", path: resolve(path), caption });
		}
	}
	return frames;
}

function localFile(directory: string, path: string): boolean {
	// Walk from the trusted board directory. Even artifacts/ or the member folder could be a link.
	try {
		const parts = relative(directory, path).split(sep);
		let parent = directory;
		for (const part of parts.slice(0, -1)) {
			parent = join(parent, part);
			if (!fs.lstatSync(parent).isDirectory()) return false;
		}
		const file = fs.lstatSync(path);
		return file.isFile() && file.nlink === 1;
	} catch {
		return false;
	}
}

/** One cache per board. The overlay supplies the full append-only log, even during replay. */
export class SwarmPane {
	private readonly directory: string;
	private plan?: Document<Plan>;
	private view?: Document<View>;
	private last?: SwarmPost;
	private candidates: Screenshot[] = [];
	private frames: Screenshot[] = [];
	private nextCheck = 0;

	constructor(directory: string) {
		this.directory = resolve(directory);
	}

	snapshot(posts: readonly SwarmPost[]): {
		plan: Plan | undefined;
		view: View | undefined;
		screenshots: readonly Screenshot[];
	} {
		const last = posts.at(-1);
		const now = Date.now();
		if (last !== this.last || now >= this.nextCheck) {
			if (last !== this.last) this.candidates = screenshots(posts, this.directory);
			this.last = last;
			this.nextCheck = now + 1000;
			this.plan = refresh(join(this.directory, "plan.json"), this.plan, parsePlan);
			this.view = refresh(join(this.directory, "view.json"), this.view, (value) =>
				parseView(value, posts, this.directory),
			);
			this.frames = this.candidates.filter((frame) => localFile(this.directory, frame.path));
		}
		const view = this.view?.value;
		return {
			plan: this.plan?.value,
			view: view && view.as_of_seq <= (last?.seq ?? 0) ? view : undefined,
			screenshots: this.frames,
		};
	}

	async writePlan(value: unknown): Promise<Plan> {
		this.plan = await publish(join(this.directory, "plan.json"), value, parsePlan);
		return this.plan.value;
	}

	async writeView(value: unknown, posts: readonly SwarmPost[]): Promise<void> {
		this.view = await publish(join(this.directory, "view.json"), value, (input) =>
			parseView(input, posts, this.directory),
		);
	}
}
