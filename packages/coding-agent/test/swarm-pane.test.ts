import fs from "node:fs";
import { link, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SwarmPost } from "../src/extensions/subagents/swarm-board.ts";
import { SwarmPane } from "../src/extensions/subagents/swarm-pane.ts";

const plan = {
	goal: { title: "Fix split pane layout", line: "Audit, fix and verify." },
	tasks: { auditor: "Check both themes", fixer: "Align the panes" },
	threads: [{ id: "t-split", title: "Split panes", goal: "Line up headers", tasks: ["auditor", "fixer"] }],
};
const posts: SwarmPost[] = [
	{ seq: 2, agent: "coordinator", time: "01:00", text: "Start" },
	{ seq: 7, agent: "auditor", time: "01:02", text: "Dark theme fails" },
	{ seq: 11, agent: "fixer", time: "01:05", text: "Fixed both themes" },
];
const view = {
	version: 1,
	as_of_seq: 7,
	headline: "Checking theme differences",
	milestones: [{ id: "m-2", text: "Started", refs: [{ seq: 2 }] }],
	attention: [{ id: "a-7", kind: "failure", severity: "high", title: "Dark theme", why: "Gap", refs: [{ seq: 7 }] }],
	workstreams: [
		{
			id: "audit",
			title: "Audit",
			owners: ["auditor"],
			state: "active",
			note: "Checking",
			refs: [{ member: "auditor" }],
		},
	],
};

describe("SwarmPane", () => {
	let directory: string;
	let pane: SwarmPane;
	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "pie-swarm-pane-"));
		pane = new SwarmPane(directory);
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		vi.useRealTimers();
		await rm(directory, { recursive: true, force: true });
	});

	it("starts without side effects and persists a complete plan independently of narration", async () => {
		expect(pane.snapshot(posts)).toEqual({ plan: undefined, view: undefined, screenshots: [] });
		expect(await readdir(directory)).toEqual([]);
		await pane.writePlan(plan);
		expect(pane.snapshot(posts).plan).toEqual(plan);
		expect(await readdir(directory)).toEqual(["plan.json"]);
		if (process.platform !== "win32") expect((await stat(join(directory, "plan.json"))).mode & 0o777).toBe(0o600);
		await pane.writeView(view, posts);
		expect(new SwarmPane(directory).snapshot(posts)).toEqual({ plan, view, screenshots: [] });
	});

	it("rejects empty, missing, repeated or invented tasks, duplicate ids and dynamic plan fields before replacing a file", async () => {
		const thread = plan.threads[0];
		const names = Array.from({ length: 7 }, (_, i) => `worker-${i}`);
		await pane.writePlan(plan);
		for (const invalid of [
			{ goal: { title: " " } },
			{ tasks: { ...plan.tasks, auditor: "" } },
			{ threads: [] },
			{ threads: [{ ...thread, tasks: ["auditor"] }] },
			{ threads: [{ ...thread, tasks: ["auditor", "fixer", "auditor"] }] },
			{ threads: [{ ...thread, tasks: ["auditor", "ghost"] }] },
			{
				threads: [
					{ ...thread, tasks: ["auditor"] },
					{ ...thread, tasks: ["fixer"] },
				],
			},
			{ threads: [{ ...thread, status: "done" }] },
			{
				tasks: Object.fromEntries(names.map((name) => [name, "Inspect"])),
				threads: names.map((name) => ({ ...thread, id: `t-${name}`, tasks: [name] })),
			},
		]) {
			await expect(pane.writePlan({ ...plan, ...invalid })).rejects.toThrow();
		}
		expect(JSON.parse(await readFile(join(directory, "plan.json"), "utf8"))).toEqual(plan);
		expect(await readdir(directory)).toEqual(["plan.json"]);
	});

	it("cleans up its temporary file when the atomic rename fails", async () => {
		const destination = join(directory, "view.json");
		await mkdir(destination);
		await expect(pane.writeView(view, posts)).rejects.toThrow();
		expect(await readdir(directory)).toEqual(["view.json"]);
		expect((await stat(destination)).isDirectory()).toBe(true);
		expect(pane.snapshot(posts).view).toBeUndefined();
	});

	it("verifies references against the cited prefix, including gaps, membership and closed enums", async () => {
		await pane.writeView(view, posts);
		for (const invalid of [
			{ version: 2 },
			{ as_of_seq: 8 },
			{ as_of_seq: 12 },
			{ headline: " " },
			{ milestones: [{ ...view.milestones[0], refs: [] }] },
			{ milestones: [{ ...view.milestones[0], refs: [{ seq: 3 }] }] },
			{ milestones: [{ ...view.milestones[0], refs: [{ seq: 2, member: "auditor" }] }] },
			{ attention: [{ ...view.attention[0], refs: [{ seq: 11 }] }] },
			{ attention: [{ ...view.attention[0], severity: "fatal" }] },
			{ attention: [{ ...view.attention[0], kind: "other" }] },
			{ workstreams: [{ ...view.workstreams[0], refs: [{ member: "fixer" }] }] },
			{ workstreams: [{ ...view.workstreams[0], owners: ["ghost"] }] },
			{ workstreams: [{ ...view.workstreams[0], state: "passed" }] },
			{ workstreams: [{ ...view.workstreams[0], id: "a-7" }] },
		]) {
			await expect(pane.writeView({ ...view, ...invalid }, posts)).rejects.toThrow();
		}
		expect(JSON.parse(await readFile(join(directory, "view.json"), "utf8"))).toEqual(view);
		const waiting = { ...view, workstreams: [{ ...view.workstreams[0], owners: ["waiting"] }] };
		await writeFile(join(directory, "members.json"), JSON.stringify({ waiting: { name: "waiting", joined_seq: 7 } }));
		await pane.writeView(waiting, posts);
		expect(new SwarmPane(directory).snapshot(posts).view).toEqual(waiting);
	});

	it("limits both read and write by encoded size, allowing exactly 64 KiB", async () => {
		const size = 64 * 1024 - Buffer.byteLength(JSON.stringify(view));
		const exact = { ...view, headline: view.headline + "a".repeat(size) };
		const oversized = { ...exact, headline: `${exact.headline.slice(1)}界` };
		await pane.writeView(exact, posts);
		expect(new SwarmPane(directory).snapshot(posts).view?.headline.length).toBe(exact.headline.length);
		await expect(pane.writeView(oversized, posts)).rejects.toThrow("64 KiB");
		await writeFile(join(directory, "view.json"), JSON.stringify(oversized));
		expect(new SwarmPane(directory).snapshot(posts).view).toBeUndefined();
	});

	it("coalesces redraws, reloads changed files and keeps the last valid documents through broken updates", async () => {
		vi.useFakeTimers();
		await pane.writePlan(plan);
		await pane.writeView(view, posts);
		const initial = pane.snapshot(posts);
		const check = vi.spyOn(fs, "lstatSync");
		const open = vi.spyOn(fs, "openSync");
		pane.snapshot([...posts]);
		expect(check.mock.calls.filter(([path]) => String(path).startsWith(directory))).toHaveLength(0);
		vi.advanceTimersByTime(1000);
		pane.snapshot(posts);
		expect(open.mock.calls.filter(([path]) => String(path).startsWith(directory))).toHaveLength(0);
		await writeFile(join(directory, "plan.json"), "{");
		await writeFile(join(directory, "view.json"), JSON.stringify({ ...view, as_of_seq: 80 }));
		vi.advanceTimersByTime(1000);
		expect(pane.snapshot(posts)).toEqual(initial);
		const next = { ...view, as_of_seq: 11, headline: "Both themes fixed" };
		await writeFile(join(directory, "view.json"), JSON.stringify(next));
		vi.advanceTimersByTime(1000);
		expect(pane.snapshot(posts)).toEqual({ ...initial, view: next });
	});

	it("accepts only real local image paths below the author's directory on standalone screenshot lines", async () => {
		vi.useFakeTimers();
		const folder = join(directory, "artifacts", "auditor", "dark");
		await mkdir(folder, { recursive: true });
		const path = join(folder, "whole screen.PNG");
		const other = join(folder, "result.webp");
		await writeFile(path, "image");
		await writeFile(other, "image");
		await writeFile(`${path}.svg`, "image");
		await mkdir(`${path}.jpg`);
		const text = [
			`Screenshot: ${path} | Before edits`,
			`Screenshot: ${other} | After edits`,
			`Screenshot: ${path} |   `,
			`Not Screenshot: ${path} | embedded`,
			`Screenshot: ${path}.svg | not a raster image`,
			`Screenshot: ${path}.jpg | directory`,
			`Screenshot: ${path}.jpgx.png | missing`,
			"Screenshot: https://example.invalid/pic.jpg | remote",
			"Screenshot: ./picture.jpg | relative",
		].join("\r\n");
		const log = [
			{ ...posts[1], channel: "ui", text },
			{ ...posts[2], text },
		];
		expect(pane.snapshot(log).screenshots).toEqual([
			{ seq: 7, agent: "auditor", channel: "ui", path, caption: "Before edits" },
			{ seq: 7, agent: "auditor", channel: "ui", path: other, caption: "After edits" },
		]);
		await rm(other);
		vi.advanceTimersByTime(1000);
		expect(pane.snapshot(log).screenshots.map((frame) => frame.path)).toEqual([path]);
	});

	it.skipIf(process.platform === "win32")("rejects symlinks at every level and linked JSON files", async () => {
		const root = join(directory, "artifacts");
		const folder = join(root, "auditor");
		const image = join(directory, "example.png");
		await writeFile(image, "image");
		await mkdir(folder, { recursive: true });
		await symlink(image, join(folder, "link.png"));
		await link(image, join(folder, "hard.png"));
		await symlink(directory, join(folder, "nested"));
		await symlink(directory, join(root, "fixer"));
		await writeFile(join(directory, "other.json"), JSON.stringify(plan));
		await symlink(join(directory, "other.json"), join(directory, "plan.json"));
		const lines = [
			join(folder, "link.png"),
			join(folder, "hard.png"),
			join(folder, "nested", "example.png"),
			join(root, "fixer", "example.png"),
			image,
		];
		const log = posts.map((post) => ({
			...post,
			text: lines.map((path) => `Screenshot: ${path} | linked`).join("\n"),
		}));
		expect(pane.snapshot(log)).toEqual({ plan: undefined, view: undefined, screenshots: [] });
		await rm(root, { recursive: true });
		await mkdir(join(directory, "auditor"));
		await writeFile(join(directory, "auditor", "link.png"), "image");
		await symlink(directory, root);
		expect(new SwarmPane(directory).snapshot(log).screenshots).toEqual([]);
	});
});
