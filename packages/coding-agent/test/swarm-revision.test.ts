import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { swarmRevision } from "../src/extensions/subagents/swarm-revision.ts";

const env = {
	...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
	GIT_CONFIG_GLOBAL: devNull,
	GIT_CONFIG_NOSYSTEM: "1",
};
let directory: string;
let repo: string;

function git(...args: string[]): string {
	return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], {
		cwd: repo,
		env,
		encoding: "utf8",
		stdio: "pipe",
	}).trim();
}

beforeEach(async () => {
	directory = await realpath(await mkdtemp(join(tmpdir(), "pie-swarm-revision-")));
	repo = join(directory, "source repo");
	await mkdir(repo);
	git("init", "-b", "main");
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(directory, { recursive: true, force: true });
});

describe("swarmRevision", () => {
	it("distinguishes a non-repository, an unborn branch and a clean commit despite inherited Git overrides", async () => {
		vi.stubEnv("GIT_DIR", join(repo, ".git"));
		vi.stubEnv("GIT_WORK_TREE", repo);
		vi.stubEnv("GIT_INDEX_FILE", join(directory, "wrong-index"));
		expect(await swarmRevision(directory)).toBeUndefined();
		const empty = await swarmRevision(repo);
		expect(empty).toBeDefined();
		expect(await swarmRevision(repo)).toBe(empty);
		expect(existsSync(join(repo, ".git/index"))).toBe(false);
		await writeFile(join(repo, "file"), "first");
		const untracked = await swarmRevision(repo);
		git("add", "file");
		const staged = await swarmRevision(repo);
		expect(new Set([empty, untracked, staged]).size).toBe(3);
		git("commit", "-m", "first");
		const head = git("rev-parse", "HEAD");
		expect(await swarmRevision(repo)).toBe(head);
		git("commit", "--allow-empty", "-m", "new head");
		expect(await swarmRevision(repo)).not.toBe(head);
	});

	it("tracks index content separately from working bytes and distinguishes staged and unstaged deletions", async () => {
		const file = join(repo, "file");
		await writeFile(file, "base");
		git("add", "file");
		git("commit", "-m", "base");
		const head = git("rev-parse", "HEAD");
		await writeFile(file, "one!");
		git("add", "file");
		await writeFile(file, "work");
		const first = await swarmRevision(repo);
		await writeFile(file, "two!");
		git("add", "file");
		await writeFile(file, "work");
		const second = await swarmRevision(repo);
		await writeFile(file, "edit");
		const edited = await swarmRevision(repo);
		await rm(file);
		const deleted = await swarmRevision(repo);
		git("add", "-u");
		const removed = await swarmRevision(repo);
		expect(new Set([head, first, second, edited, deleted, removed]).size).toBe(6);
		await writeFile(file, "base");
		git("add", "file");
		expect(await swarmRevision(repo)).toBe(head);
	});

	it("includes binary tails across the whole repo at identical sizes and mtimes, excluding ignored files", async () => {
		const sub = join(repo, "sub");
		await mkdir(sub);
		await writeFile(join(repo, ".gitignore"), "ignored\n");
		git("add", ".gitignore");
		git("commit", "-m", "base");
		const head = await swarmRevision(sub);
		await writeFile(join(repo, "ignored"), "private");
		expect(await swarmRevision(sub)).toBe(head);
		const file = join(repo, process.platform === "win32" ? "-private name" : "-private\tname\n ");
		const data = Buffer.alloc(2 * 1024 * 1024);
		await writeFile(file, data);
		await utimes(file, 1000, 1000);
		const first = await swarmRevision(sub);
		expect(first).not.toBe(head);
		expect(first).not.toContain("private");
		data[data.length - 1] = 255;
		await writeFile(file, data);
		await utimes(file, 1000, 1000);
		expect(await swarmRevision(sub)).not.toBe(first);
		git("add", "-A");
		git("commit", "-m", "binary");
		const clean = await swarmRevision(sub);
		git("update-index", "--assume-unchanged", "--", file);
		data[data.length - 1] = 254;
		await writeFile(file, data);
		await utimes(file, 1000, 1000);
		expect(await swarmRevision(sub)).not.toBe(clean);
	});

	it.skipIf(process.platform === "win32")(
		"hashes link text, never outside files behind a link or a replaced parent",
		async () => {
			const link = join(repo, "link");
			const sub = join(repo, "sub");
			const outside = join(directory, "file");
			await mkdir(sub);
			await writeFile(join(sub, "file"), "base");
			await symlink(outside, link);
			git("add", "-A");
			git("commit", "-m", "tracked link");
			const head = git("rev-parse", "HEAD");
			expect(await swarmRevision(repo)).toBe(head);
			await rm(sub, { recursive: true });
			await symlink(directory, sub);
			const replaced = await swarmRevision(repo);
			expect(replaced).not.toBe(head);
			await writeFile(outside, "private");
			expect(await swarmRevision(repo)).toBe(replaced);
			await rm(link);
			await symlink("../missing", link);
			expect(await swarmRevision(repo)).not.toBe(replaced);
		},
	);

	it("leaves the index, objects and refs intact and runs neither fsmonitor nor clean filters", async () => {
		const file = join(repo, "file");
		await writeFile(file, "base");
		await writeFile(join(repo, ".gitattributes"), "file filter=marker\n");
		git("add", "-A");
		git("commit", "-m", "base");
		await writeFile(file, "edit");
		const index = await readFile(join(repo, ".git/index"));
		const refs = git("show-ref", "--head");
		const objects = git("count-objects", "-v");
		await writeFile(join(repo, ".git/watch"), "#!/bin/sh\ntouch ran-hook\n", { mode: 0o755 });
		git("config", "core.fsmonitor", ".git/watch");
		git("config", "filter.marker.clean", "touch ran-filter && cat");
		const revision = await swarmRevision(repo);
		expect(await swarmRevision(repo)).toBe(revision);
		expect(existsSync(join(repo, "ran-hook"))).toBe(false);
		expect(existsSync(join(repo, "ran-filter"))).toBe(false);
		expect(await readFile(join(repo, ".git/index"))).toEqual(index);
		expect(git("show-ref", "--head")).toBe(refs);
		expect(git("count-objects", "-v")).toBe(objects);
	});

	it("rejects a split index before Git can touch the shared file", async () => {
		await writeFile(join(repo, "file"), "base");
		git("add", "file");
		git("update-index", "--split-index");
		const shared = join(repo, git("rev-parse", "--shared-index-path"));
		await utimes(shared, 1000, 1000);
		await expect(swarmRevision(repo)).rejects.toThrow(/split Git index/);
		expect((await stat(shared)).mtimeMs).toBe(1000000);
	});

	it("rejects cancellation, broken Git metadata and command failures without exposing diagnostics", async () => {
		await expect(swarmRevision(repo, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
		await writeFile(join(repo, ".git/index"), "private broken index");
		await expect(swarmRevision(repo)).rejects.toThrow(/^Cannot read Git workspace revision$/);
		await rm(join(repo, ".git/index"));
		await rm(join(repo, ".git/HEAD"));
		await expect(swarmRevision(repo)).rejects.toThrow(/^Cannot read Git workspace revision$/);
		git("init", "-b", "main");
		vi.stubEnv("PATH", directory);
		await expect(swarmRevision(repo)).rejects.toThrow(/^Cannot read Git workspace revision$/);
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"fails closed on an unreadable file",
		async () => {
			const file = join(repo, "private");
			await writeFile(file, "secret");
			await chmod(file, 0);
			await expect(swarmRevision(repo)).rejects.toThrow(/^Cannot read Git workspace revision$/);
		},
	);
});
