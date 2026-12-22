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
		expect(await board.requestWait("worker", true)).toMatchObject({ kind: "blocked", post: { seq: 1 } });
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
		expect(await board.requestWait("worker", true)).toMatchObject({ kind: "waiting", since: 1, head: 2 });
		await board.append("coordinator", "@worker wake up");
		expect(await board.checkWait("worker")).toMatchObject({
			kind: "blocked",
			post: { seq: 3 },
		});
		expect(board.getMember("worker")?.last_park_blocked_seq).toBe(3);
		await board.clearWait("worker");
		expect(await board.checkWait("worker")).toEqual({ kind: "none", head: 3 });
		await board.read("worker");
		expect(await board.requestWait("worker", true)).toMatchObject({ kind: "waiting" });
		await board.append("worker", "my own post");
		expect(await board.checkWait("worker")).toMatchObject({ kind: "waiting", head: 4 });
	});

	it("supports anything-wait, excludes the author, and clears waits on kill", async () => {
		await board.append("coordinator", "unaddressed update");
		await board.read("worker");
		await board.requestWait("worker", false);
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
		const created = await board.channel("coordinator", "create", "build", undefined, "CI checks");
		expect(created).toMatchObject({ seq: 1, kind: "control", channel: "build", topic: "CI checks" });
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
			{
				name: "build",
				topic: "CI checks",
				creator: "coordinator",
				members: ["coordinator", "other"],
				archived: true,
			},
		]);
		expect(reopened.allPosts()).toEqual(board.allPosts());
		expect(reopened.head).toBe(8);
		expect(reopened.targets(before.post)).toEqual(["worker"]);
		expect(reopened.targets(during.post)).toEqual(["worker", "other"]);
		expect(reopened.targets(after.post)).toEqual(["worker", "other"]);
		expect(reopened.matchingPost(reopened.getMember("worker")!)).toEqual(after.post);
		expect(await reopened.requestWait("worker", true)).toMatchObject({ kind: "blocked", post: after.post });
		expect((await reopened.read("worker")).posts.filter((p) => !p.kind)).toEqual([
			before.post,
			during.post,
			after.post,
		]);
		expect((await reopened.read("other")).posts.filter((p) => !p.kind)).toEqual([during.post, after.post]);
		expect((await reopened.read("other", undefined, 10, "build")).posts).toEqual(board.allPosts());
		expect((await reopened.read("coordinator")).posts).toEqual(board.allPosts());
		expect(await reopened.append("coordinator", "retry", "b", undefined, "build")).toEqual({
			...during,
			duplicate: true,
		});
		await expect(reopened.append("coordinator", "new", "d", undefined, "build")).rejects.toThrow(/archived/i);
		await expect(reopened.channel("coordinator", "subscribe", "build", "worker")).rejects.toThrow(/archived/i);
		expect((await reopened.append("coordinator", "next")).post.seq).toBe(9);
	});

	it("rejects unauthorized changes, sends and @#main without allocating a sequence", async () => {
		await board.channel("coordinator", "create", "review");
		await expect(board.channel("worker", "create", "more")).rejects.toThrow(/coordinator/);
		await expect(board.channel("worker", "archive", "review")).rejects.toThrow(/coordinator/);
		await expect(board.channel("worker", "unsubscribe", "review", "coordinator")).rejects.toThrow(/coordinator/);
		await expect(board.channel("coordinator", "subscribe", "review", "absent")).rejects.toThrow(/member/i);
		await expect(board.channel("coordinator", "create", "review")).rejects.toThrow(/exists/);
		await expect(board.channel("coordinator", "archive", "main")).rejects.toThrow(/main/);
		await expect(board.channel("coordinator", "create", "Bad Name")).rejects.toThrow(/invalid/i);
		await expect(board.append("worker", "not allowed", "p", undefined, "review")).rejects.toThrow(/subscribed/);
		await expect(board.append("worker", "@#MAIN not allowed")).rejects.toThrow(/@#main/);
		await expect(board.append("worker", "fake brief", "b", "worker")).rejects.toThrow(/coordinator/);
		expect(board.head).toBe(1);
		const { post } = await board.append("worker", "`@#main` @@#review \\@#main https://host/@#main\n> @#review");
		expect(post.channel).toBe("main");
		expect(board.targets(post)).toEqual([]);
		expect(parseMentions("@#review @worker")).toEqual(["worker"]);
	});

	it("routes cross-channel calls to subscribers and observers without requiring the sender to subscribe", async () => {
		const observers = ["coordinator", "monitor", "narrator-2"];
		for (const name of ["monitor", "narrator-2", "other", "monitor-tools"]) await board.ensureMember(name, "worker");
		await board.channel("coordinator", "create", "source");
		await board.channel("worker", "subscribe", "source");
		await board.channel("coordinator", "create", "review");
		await board.channel("coordinator", "unsubscribe", "review");
		await board.channel("other", "subscribe", "review");
		const unknown = await board.append("worker", "@#absent", "a", undefined, "source");
		const { post } = await board.append("worker", "@#review @worker", "p", undefined, "source");
		await board.channel("coordinator", "archive", "review");
		const archived = await board.append("worker", "@#review", "b", undefined, "source");
		await board.channel("coordinator", "create", "absent");
		const reopened = await SwarmBoard.open(directory);
		expect(reopened.targets(unknown.post)).toEqual([]);
		expect(reopened.targets(archived.post)).toEqual([]);
		expect(reopened.targets(post)).toEqual([...observers, "other"]);
		for (const name of observers) {
			expect(reopened.shouldWake(post, reopened.getMember(name)!)).toBe(true);
			expect((await reopened.read(name)).posts).toEqual(reopened.allPosts());
		}
		expect(await reopened.requestWait("other", true)).toMatchObject({ kind: "blocked", post });
		expect((await reopened.read("other")).posts.filter((p) => !p.kind)).toEqual([post]);
		expect((await reopened.read("monitor-tools")).posts).toEqual([]);
	});

	it("allows a new monitor to post and observe history without retroactive wakeups", async () => {
		await board.channel("coordinator", "create", "build");
		const before = await board.append("coordinator", "@#build", "a", undefined, "build");
		await board.ensureMember("monitor", "worker", "coordinator");
		expect(await board.requestWait("monitor", false)).toMatchObject({ kind: "waiting" });
		await board.clearWait("monitor");
		await board.ensureMember("observer", "worker");
		await board.requestWait("observer", false);
		const stall = await board.append("monitor", "@worker [stall] check #2");
		expect(board.shouldWake(stall.post, board.getMember("observer")!)).toBe(false);
		expect((await board.read("observer")).posts).toEqual([stall.post]);
		expect(stall.post).toMatchObject({ agent: "monitor", channel: "main" });
		expect(board.targets(stall.post)).toEqual(["worker"]);
		const after = await board.append("worker", "@#build resumed");
		await board.kill("monitor");
		await board.ensureMember("monitor-2", "worker", "coordinator");
		await board.ensureMember("narrator", "worker", "coordinator");
		const latest = await board.append("worker", "@#build ready");
		const reopened = await SwarmBoard.open(directory);
		expect(reopened.targets(before.post)).toEqual([]);
		expect(reopened.targets(after.post)).toEqual(["coordinator", "monitor"]);
		expect(reopened.targets(latest.post)).toEqual(["coordinator", "monitor-2", "narrator"]);
		expect(reopened.memberChannels("monitor-2")).toEqual([]);
		expect((await reopened.read("monitor-2", 0)).posts).toEqual(reopened.allPosts());
	});

	it("resolves exact names before numbered groups at the sequence of each post", async () => {
		await board.channel("coordinator", "create", "build");
		await board.ensureMember("review-1", "worker");
		await board.ensureMember("review-1-2", "worker");
		await board.ensureMember("review-one", "worker");
		const first = await board.append("coordinator", "@review", "a", undefined, "build");
		await board.ensureMember("review-2", "worker");
		expect(board.group("review")).toEqual(["review-1", "review-2"]);
		expect(board.group("review-1")).toEqual(["review-1"]);
		expect(board.group("missing")).toEqual([]);
		const group = await board.append("coordinator", "@Review @review-1", "b", undefined, "build");
		const peer = await board.append("review-2", "@review");
		await board.ensureMember("review", "worker");
		expect(board.group("review")).toEqual(["review"]);
		const exact = await board.append("coordinator", "@review", "c", undefined, "build");
		await board.kill("review");
		await board.kill("review-1");
		const remaining = await board.append("coordinator", "@review", "d", undefined, "build");
		const reopened = await SwarmBoard.open(directory);
		expect(reopened.group("review")).toEqual(["review-2"]);
		expect(reopened.targets(first.post)).toEqual(["review-1"]);
		expect(reopened.targets(group.post)).toEqual(["review-1", "review-2"]);
		expect(reopened.targets(peer.post)).toEqual(["review-1"]);
		expect(reopened.targets(exact.post)).toEqual(["review"]);
		expect(reopened.targets(remaining.post)).toEqual(["review-2"]);
		expect(reopened.shouldWake(group.post, reopened.getMember("review-2")!)).toBe(true);
		expect((await reopened.read("review-2")).posts).toEqual([group.post, peer.post, remaining.post]);
	});

	it("allows workers to manage only themselves and direct helpers in subscription order", async () => {
		await board.ensureMember("helper", "worker", "worker");
		await board.ensureMember("nested", "worker", "helper");
		await board.ensureMember("other", "worker", "coordinator");
		expect((await board.ensureMember("helper", "worker", "other")).member.added_by).toBe("worker");
		await expect(board.ensureMember("orphan", "worker", "missing")).rejects.toThrow(/member/i);
		await board.channel("coordinator", "create", "one");
		await board.channel("coordinator", "create", "two");
		await board.channel("worker", "subscribe", "one");
		await board.channel("worker", "subscribe", "two", "helper");
		await board.channel("worker", "subscribe", "one", "helper");
		await board.channel("worker", "subscribe", "two", "helper");
		expect(board.memberChannels("helper")).toEqual(["two", "one"]);
		expect((await board.append("helper", "first update")).post.channel).toBe("two");
		await expect(board.channel("worker", "subscribe", "one", "nested")).rejects.toThrow(/direct helpers/);
		await expect(board.channel("other", "unsubscribe", "two", "helper")).rejects.toThrow(/direct helpers/);
		await board.channel("worker", "unsubscribe", "two", "helper");
		await board.channel("helper", "subscribe", "two");
		await board.channel("worker", "unsubscribe", "one");
		await board.kill("worker");
		await expect(board.channel("worker", "subscribe", "one", "helper")).rejects.toThrow(/killed/i);
		const reopened = await SwarmBoard.open(directory);
		expect(reopened.getMember("helper")?.added_by).toBe("worker");
		expect(reopened.memberChannels("helper")).toEqual(["one", "two"]);
		expect(reopened.memberChannels("worker")).toEqual([]);
		await reopened.channel("coordinator", "archive", "one");
		expect(reopened.memberChannels("helper")).toEqual(["two"]);
		expect((await reopened.append("helper", "next update")).post.channel).toBe("two");
		expect((await reopened.append("helper", "public", undefined, undefined, "main")).post.channel).toBe("main");
	});

	it("posts a helper's first-channel brief as its creator without granting general posting rights", async () => {
		await board.channel("coordinator", "create", "build");
		await board.ensureMember("helper", "worker", "worker");
		await board.ensureMember("other", "worker", "coordinator");
		await board.channel("worker", "subscribe", "build", "helper");
		await expect(board.append("other", "fake", "a", "helper", "build")).rejects.toThrow(/coordinator/);
		await expect(board.append("worker", "fake", "b", "other")).rejects.toThrow(/coordinator/);
		await expect(board.append("worker", "wrong channel", "c", "helper", "main")).rejects.toThrow(/#build/);
		await expect(board.append("worker", "ordinary", "c", undefined, "build")).rejects.toThrow(/subscribed/);
		const { post } = await board.append("worker", "@helper check @all", "d", "helper", "build");
		expect(post).toMatchObject({ agent: "worker", kind: "brief", channel: "build" });
		expect(board.getMember("helper")?.last_read_seq).toBe(post.seq);
		expect(board.targets(post)).toEqual([]);
		await board.channel("coordinator", "subscribe", "build", "other");
		const racing = await board.append("worker", "@other check first");
		const assignment = await board.append("coordinator", "@other test", "e", "other", "build");
		const reopened = await SwarmBoard.open(directory);
		expect(reopened.matchingPost(reopened.getMember("other")!)).toEqual(racing.post);
		expect((await reopened.read("helper")).posts).toContainEqual(assignment.post);
		expect((await reopened.read("helper", undefined, 10, "build")).posts).toContainEqual(post);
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
		const created = await board.channel("coordinator", "create", "build");
		const earlier = await board.append("coordinator", "earlier", "a", undefined, "build");
		const second = await board.append("coordinator", "second");
		const later = await board.append("coordinator", "later", "b", undefined, "build");
		expect(await board.read("worker", 0, 1, "main")).toEqual({ posts: [first.post], head: 5, lastReadSeq: 3 });
		expect(await board.read("worker", first.post.seq, 1, "main")).toEqual({
			posts: [second.post],
			head: 5,
			lastReadSeq: 5,
		});
		expect(await board.read("worker", 0, 10, "build")).toEqual({
			posts: [created, earlier.post, later.post],
			head: 5,
			lastReadSeq: 5,
		});
		expect(await board.read("worker", 0, 1)).toEqual({ posts: [first.post], head: 5, lastReadSeq: 5 });
		expect(await board.read("worker", undefined, 10, "*")).toEqual({
			posts: board.allPosts(),
			head: 5,
			lastReadSeq: 5,
		});
		expect(await board.read("worker", earlier.post.seq, 1, "*")).toEqual({
			posts: [second.post],
			head: 5,
			lastReadSeq: 5,
		});
		await expect(board.read("worker", 0, 10, "missing")).rejects.toThrow(/unknown/i);
		expect(await board.read("worker")).toEqual({ posts: [], head: 5, lastReadSeq: 5 });
	});

	it("tracks a channel read beyond an unread handoff across restart without skipping the gap", async () => {
		await board.channel("coordinator", "create", "build");
		const missed = await board.append("coordinator", "@worker review", "early", undefined, "build");
		await board.append("coordinator", "@worker update");
		expect((await board.read("worker", 2, 1, "main")).lastReadSeq).toBe(1);
		const reopened = await SwarmBoard.open(directory);
		expect(await reopened.requestWait("worker", true)).toMatchObject({ kind: "blocked", post: missed.post });
		expect(await reopened.read("worker")).toMatchObject({ posts: [missed.post], lastReadSeq: 3 });
		expect(await reopened.requestWait("worker", true)).toMatchObject({ kind: "waiting", since: 3 });
		expect(reopened.getMember("worker")?.read_ahead).toBeUndefined();
	});

	it("does not let hidden posts, control frames or briefs trip an anything wait", async () => {
		await board.requestWait("worker", false);
		await board.channel("coordinator", "create", "build");
		await board.append("coordinator", "unaddressed", "a", undefined, "build");
		await board.ensureMember("other", "worker");
		await board.append("coordinator", "@all @worker assignment", "b", "other");
		await board.channel("coordinator", "subscribe", "build", "worker");
		expect(await board.checkWait("worker")).toMatchObject({ kind: "waiting" });
		const { post } = await board.append("coordinator", "unaddressed", "c", undefined, "build");
		await board.channel("coordinator", "unsubscribe", "build", "worker");
		await board.append("coordinator", "after leaving", "d", undefined, "build");
		expect(board.targets(post)).toEqual([]);
		expect(board.shouldWake(post, board.getMember("worker")!)).toBe(true);
		expect(await board.checkWait("worker")).toMatchObject({ kind: "blocked", post });
		const reopened = await SwarmBoard.open(directory);
		expect((await reopened.read("worker")).posts.filter((p) => !p.kind)).toEqual([post]);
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
