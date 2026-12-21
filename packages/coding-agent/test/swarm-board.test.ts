import fs, { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseMentions, SwarmBoard } from "../src/extensions/subagents/swarm-board.ts";

let directory: string;
let board: SwarmBoard;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "pie-swarm-board-test-"));
	board = await SwarmBoard.open(directory);
	await board.ensureMember("coordinator", "coordinator");
	await board.ensureMember("worker", "worker");
});

afterEach(async () => {
	vi.restoreAllMocks();
	await rm(directory, { recursive: true, force: true });
});

describe("SwarmBoard", () => {
	it("allocates unique sequence numbers across concurrent appends and deduplicates request IDs", async () => {
		const appended = await Promise.all(
			Array.from({ length: 20 }, (_, index) => board.append("worker", `post ${index}`, `request-${index}`)),
		);
		expect(appended.map(({ post }) => post.seq).sort((a, b) => a - b)).toEqual(
			Array.from({ length: 20 }, (_, index) => index + 1),
		);
		const duplicate = await board.append("worker", "replacement text", "request-3");
		expect(duplicate.duplicate).toBe(true);
		expect(duplicate.post.text).toBe("post 3");
		expect(board.head).toBe(20);

		const reopened = await SwarmBoard.open(directory);
		expect(reopened.head).toBe(20);
		expect(reopened.getMember("worker")?.last_post_seq).toBe(20);
	});
	it("does not acknowledge skipped posts or deduplicate another author's request", async () => {
		await board.append("coordinator", "@worker check this", "one");
		const reply = await board.append("worker", "progress", "one");
		expect(reply).toMatchObject({ duplicate: false, post: { seq: 2, agent: "worker" } });
		expect((await board.read("worker", 1)).lastReadSeq).toBe(0);
		expect((await board.read("worker", 2)).lastReadSeq).toBe(0);
		expect(await board.requestWait("worker", 0, true)).toMatchObject({ kind: "blocked", post: { seq: 1 } });
		expect(board.getMember("worker")?.last_park_blocked_seq).toBe(1);
	});

	it("advances reads only through returned posts and never skips unread work when posting", async () => {
		await board.append("coordinator", "one");
		await board.append("coordinator", "two");
		await board.append("coordinator", "three");
		const first = await board.read("worker", 0, 2);
		expect(first.posts.map((post) => post.seq)).toEqual([1, 2]);
		expect(first.lastReadSeq).toBe(2);
		await board.append("worker", "my own report");
		expect(board.getMember("worker")?.last_read_seq).toBe(2);
		const rest = await board.read("worker");
		expect(rest.posts.map((post) => post.seq)).toEqual([3, 4]);
		expect(rest.lastReadSeq).toBe(4);
	});

	it("matches mentions only at visible doorbells", () => {
		expect(parseMentions("@worker see @all and @worker again")).toEqual(["worker", "all"]);
		expect(
			parseMentions(
				"`@worker` ```ts\n// @all\n``` https://example.test/@worker mail@example.com @@worker plain@example.com",
			),
		).toEqual([]);
		expect(parseMentions("Email x@y.com, then @Worker-2")).toEqual(["worker-2"]);
		expect(parseMentions("> @worker\n@all_tools and \\@worker\n```\n@all")).toEqual([]);
	});

	it("blocks wait only for matching posts and rechecks the parking boundary", async () => {
		await board.append("coordinator", "@worker first");
		await board.read("worker");
		await board.append("coordinator", "@someone-else noise");
		expect(await board.requestWait("worker", 1, true)).toMatchObject({ kind: "waiting", since: 1, head: 2 });
		await board.append("coordinator", "@worker wake up");
		expect(await board.checkWait("worker")).toMatchObject({
			kind: "blocked",
			post: { seq: 3 },
		});
		expect(board.getMember("worker")?.last_park_blocked_seq).toBe(3);
		await board.clearWait("worker");
		expect(await board.checkWait("worker")).toEqual({ kind: "none", head: 3 });
		await board.read("worker");
		await expect(board.requestWait("worker", 1, true)).rejects.toThrow("does not equal last_read_seq");
		expect(await board.requestWait("worker", 3, true)).toMatchObject({ kind: "waiting" });
		await board.append("worker", "my own post");
		expect(await board.checkWait("worker")).toMatchObject({ kind: "waiting", head: 4 });
	});

	it("supports anything-wait, excludes the author, and clears waits on kill", async () => {
		await board.append("coordinator", "unaddressed update");
		await board.read("worker");
		await board.requestWait("worker", 1, false);
		await board.append("worker", "own progress");
		expect(await board.checkWait("worker")).toMatchObject({ kind: "waiting" });
		await board.append("coordinator", "another update");
		expect(await board.checkWait("worker")).toMatchObject({ kind: "blocked", post: { seq: 3 } });
		await board.kill("worker");
		expect(board.getMember("worker")).toMatchObject({ killed: true, mentions_only: true });
		expect(board.getMember("worker")?.wait_since).toBeUndefined();
	});

	it("replays channel controls and freezes the audience and handoffs at the post sequence", async () => {
		await board.ensureMember("other", "worker");
		const created = await board.channel("coordinator", "create", "build");
		expect(created).toMatchObject({ seq: 1, kind: "control", channel: "build" });
		const before = await board.append("coordinator", "@worker before", "a", undefined, "build");
		await board.channel("coordinator", "subscribe", "build", "worker");
		const during = await board.append("coordinator", "@#Build @other @coordinator", "b", undefined, "build");
		await board.channel("coordinator", "unsubscribe", "build", "worker");
		await board.channel("coordinator", "subscribe", "build", "other");
		const after = await board.append("coordinator", "@all after", "c", undefined, "build");
		await board.channel("coordinator", "archive", "build");
		await appendFile(join(directory, "board.jsonl"), '{"seq":9,"kind":"control"');
		const reopened = await SwarmBoard.open(directory);
		expect(reopened.channels()).toEqual([
			{ name: "main", members: ["coordinator", "other", "worker"], archived: false },
			{ name: "build", members: ["coordinator", "other"], archived: true },
		]);
		expect(reopened.allPosts()).toEqual(board.allPosts());
		expect(reopened.head).toBe(8);
		expect(reopened.targets(before.post)).toEqual([]);
		expect(reopened.targets(during.post)).toEqual(["worker"]);
		expect(reopened.targets(after.post)).toEqual(["other"]);
		expect(reopened.matchingPost(reopened.getMember("worker")!)).toEqual(during.post);
		expect(await reopened.requestWait("worker", 0, true)).toMatchObject({ kind: "blocked", post: during.post });
		const worker = await reopened.read("worker", 0, 10, "build");
		expect(worker.posts.filter((p) => !p.kind)).toEqual([during.post]);
		expect(worker.lastReadSeq).toBe(0);
		expect((await reopened.read("other")).posts.filter((p) => !p.kind)).toEqual([after.post]);
		expect((await reopened.read("coordinator")).posts).toEqual(board.allPosts());
		expect(await reopened.append("coordinator", "retry", "b", undefined, "build")).toEqual({
			...during,
			duplicate: true,
		});
		await expect(reopened.append("coordinator", "new", "d", undefined, "build")).rejects.toThrow(/archived/i);
		await expect(reopened.channel("coordinator", "subscribe", "build", "worker")).rejects.toThrow(/archived/i);
		expect((await reopened.append("coordinator", "next")).post.seq).toBe(9);
	});

	it("rejects unauthorized changes, sends and channel doorbells without allocating a sequence", async () => {
		await board.channel("coordinator", "create", "review");
		await expect(board.channel("worker", "create", "more")).rejects.toThrow(/coordinator/);
		await expect(board.channel("worker", "subscribe", "review")).rejects.toThrow(/coordinator/);
		await expect(board.channel("worker", "archive", "review")).rejects.toThrow(/coordinator/);
		await expect(board.channel("worker", "unsubscribe", "review", "coordinator")).rejects.toThrow(/coordinator/);
		await expect(board.channel("coordinator", "subscribe", "review", "absent")).rejects.toThrow(/member/i);
		await expect(board.channel("coordinator", "create", "review")).rejects.toThrow(/exists/);
		await expect(board.channel("coordinator", "archive", "main")).rejects.toThrow(/main/);
		await expect(board.channel("coordinator", "create", "Bad Name")).rejects.toThrow(/invalid/i);
		await expect(board.append("worker", "not allowed", "p", undefined, "review")).rejects.toThrow(/subscribed/);
		await expect(board.append("worker", "@#review not allowed")).rejects.toThrow(/subscribed/);
		await expect(board.append("worker", "@#MAIN not allowed")).rejects.toThrow(/@#main/);
		await expect(board.append("worker", "@#absent not allowed")).rejects.toThrow(/unknown/i);
		await expect(board.append("worker", "fake brief", "b", "worker")).rejects.toThrow(/coordinator/);
		expect(board.head).toBe(1);
		const { post } = await board.append("worker", "`@#main` @@#review \\@#main https://host/@#main\n> @#review");
		expect(post.channel).toBe("main");
		expect(board.targets(post)).toEqual([]);
		expect(parseMentions("@#review @worker")).toEqual(["worker"]);
	});

	it("intersects cross-channel mentions with the source audience and keeps coordinator visibility", async () => {
		await board.ensureMember("other", "worker");
		await board.channel("coordinator", "create", "source");
		await board.channel("coordinator", "subscribe", "source", "worker");
		await board.channel("coordinator", "unsubscribe", "source", "coordinator");
		await board.channel("coordinator", "create", "review");
		await board.channel("coordinator", "subscribe", "review", "worker");
		await board.channel("coordinator", "subscribe", "review", "other");
		const { post } = await board.append("worker", "@#review @other @worker", "p", undefined, "source");
		expect(board.targets(post)).toEqual(["coordinator"]);
		expect(board.shouldWake(post, board.getMember("other")!)).toBe(false);
		expect((await board.read("other", 0, 10, "source")).posts).toEqual([]);
		expect((await board.read("coordinator", 0, 10, "source")).posts.at(-1)).toEqual(post);
	});

	it("delivers main channel pointers only to historical targets, never to a late subscriber", async () => {
		await board.channel("coordinator", "create", "review");
		await board.channel("coordinator", "subscribe", "review", "worker");
		const { post } = await board.append("coordinator", "@#review check #1");
		await board.channel("coordinator", "unsubscribe", "review", "worker");
		await board.ensureMember("late", "worker");
		await board.channel("coordinator", "subscribe", "review", "late");
		const worker = board.getMember("worker")!;
		expect(board.targets(post)).toEqual(["worker"]);
		expect(board.shouldWake(post, worker)).toBe(true);
		expect(board.shouldWake(post, board.getMember("late")!)).toBe(false);
		await board.read("worker");
		expect(board.shouldWake(post, worker)).toBe(false);
		const handoff = await board.append("coordinator", "@all");
		await board.kill("worker");
		await board.ensureMember("newcomer", "worker");
		const reopened = await SwarmBoard.open(directory);
		expect(reopened.targets(handoff.post)).toEqual(["worker", "late"]);
		expect(reopened.shouldWake(handoff.post, worker)).toBe(false);
	});

	it("paginates filtered reads without acknowledging other work and crosses only invisible gaps", async () => {
		const first = await board.append("coordinator", "@worker first");
		await board.channel("coordinator", "create", "build");
		await board.append("coordinator", "private", "a", undefined, "build");
		const second = await board.append("coordinator", "second");
		await board.append("coordinator", "private", "b", undefined, "build");
		expect(await board.read("worker", 0, 1, "main")).toEqual({ posts: [first.post], head: 5, lastReadSeq: 0 });
		expect(await board.read("worker", first.post.seq, 1, "main")).toEqual({
			posts: [second.post],
			head: 5,
			lastReadSeq: 0,
		});
		expect(await board.read("worker", 0, 10, "build")).toMatchObject({ posts: [], lastReadSeq: 0 });
		expect(await board.read("worker", 0, 1)).toEqual({ posts: [first.post], head: 5, lastReadSeq: 3 });
		expect(await board.read("worker")).toEqual({ posts: [second.post], head: 5, lastReadSeq: 5 });
	});

	it("does not let hidden posts, control frames or briefs trip an anything wait", async () => {
		await board.requestWait("worker", 0, false);
		await board.channel("coordinator", "create", "build");
		await board.append("coordinator", "@worker hidden", "a", undefined, "build");
		await board.ensureMember("other", "worker");
		await board.append("coordinator", "@all @worker assignment", "b", "other");
		await board.channel("coordinator", "subscribe", "build", "worker");
		expect(await board.checkWait("worker")).toMatchObject({ kind: "waiting" });
		const { post } = await board.append("coordinator", "unaddressed", "c", undefined, "build");
		await board.channel("coordinator", "unsubscribe", "build", "worker");
		expect(board.targets(post)).toEqual([]);
		expect(board.shouldWake(post, board.getMember("worker")!)).toBe(true);
		expect(await board.checkWait("worker")).toMatchObject({ kind: "blocked", post });
	});

	it("retains the previous cursor after a failed rename and retries the same unread page", async () => {
		const { post } = await board.append("coordinator", "@worker evidence");
		vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("rename failed"));
		await expect(board.read("worker")).rejects.toThrow("rename failed");
		expect(board.getMember("worker")?.last_read_seq).toBe(0);
		expect((await SwarmBoard.open(directory)).getMember("worker")?.last_read_seq).toBe(0);
		expect(await board.read("worker")).toEqual({ posts: [post], head: 1, lastReadSeq: 1 });
	});

	it("serializes competing writers and detects stale log and cursor snapshots", async () => {
		const peer = await SwarmBoard.open(directory);
		const writes = await Promise.allSettled([board.append("worker", "one"), peer.append("worker", "two")]);
		expect(writes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		expect(writes.find((result) => result.status === "rejected")?.reason.message).toMatch(/stale/i);
		const reader = await SwarmBoard.open(directory);
		const stale = await SwarmBoard.open(directory);
		expect(reader.allPosts()).toHaveLength(1);
		expect(Object.isFrozen(reader.allPosts()[0])).toBe(true);
		await reader.read("coordinator");
		await expect(stale.channel("coordinator", "create", "test")).rejects.toThrow(/stale/i);
		await expect(stale.kill("worker")).rejects.toThrow(/stale/i);
		expect((await SwarmBoard.open(directory)).getMember("coordinator")?.last_read_seq).toBe(1);
	});

	it("truncates a torn final JSONL record and resumes from the high-water sequence", async () => {
		const isolated = await mkdtemp(join(tmpdir(), "pie-swarm-torn-test-"));
		try {
			await writeFile(
				join(isolated, "swarm.json"),
				`${JSON.stringify({ version: 1, backend: "local", swarm_id: "fixture" })}\n`,
			);
			await writeFile(
				join(isolated, "board.jsonl"),
				'{"seq":7,"agent":"a","text":"kept","time":"now"}\n{"seq":8,"agent":"b"',
			);
			const recovered = await SwarmBoard.open(isolated);
			expect(recovered.head).toBe(7);
			await recovered.append("b", "next");
			const lines = (await readFile(join(isolated, "board.jsonl"), "utf8")).trim().split("\n");
			expect(lines.map((line) => JSON.parse(line).seq)).toEqual([7, 8]);
		} finally {
			await rm(isolated, { recursive: true, force: true });
		}
	});
});
