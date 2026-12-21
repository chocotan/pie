import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prepareWorkspace, workspaceInput } from "../src/extensions/subagents/swarm-workspace.ts";

const env = {
	...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
	GIT_CONFIG_GLOBAL: devNull,
	GIT_CONFIG_NOSYSTEM: "1",
};

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], {
		cwd,
		env,
		encoding: "utf8",
		stdio: "pipe",
	}).trim();
}

let directory: string;
let source: string;
let root: string;

beforeEach(async () => {
	directory = await realpath(await mkdtemp(join(tmpdir(), "pie-swarm-workspace-")));
	source = join(directory, "source repo");
	root = join(directory, "worker's copies $(pwd)");
});

afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

describe("prepareWorkspace", () => {
	it("inherits without requiring Git or creating a workspace", async () => {
		expect(await prepareWorkspace(directory, root, "agent", "inherit", false)).toBe(directory);
		expect(existsSync(root)).toBe(false);
	});

	it("rejects unsafe IDs, cancelled creation and an unborn HEAD", async () => {
		for (const id of ["", "..", "../other", "..\\other", "a/b", "-b", "a@{1}", "a.lock"]) {
			await expect(prepareWorkspace(directory, root, id, "share", false)).rejects.toThrow(/agent ID/);
		}
		await expect(prepareWorkspace(directory, root, "a", "branch", false, AbortSignal.abort())).rejects.toThrow();
		git(directory, "init", source);
		await expect(prepareWorkspace(source, root, "a", "share", false)).rejects.toThrow(/HEAD/);
		expect(existsSync(join(root, "a"))).toBe(false);
	});

	it("never resets an existing share branch when the workspace directory is gone", async () => {
		git(directory, "init", "-b", "main", source);
		git(source, "commit", "--allow-empty", "-m", "base");
		git(source, "branch", "pie-swarm/a");
		const tip = git(source, "rev-parse", "pie-swarm/a");
		git(source, "commit", "--allow-empty", "-m", "new head");
		await expect(prepareWorkspace(source, root, "a", "share", false)).rejects.toThrow();
		expect(git(source, "rev-parse", "pie-swarm/a")).toBe(tip);
	});
});

describe.each(["share", "branch"] as const)("%s workspace", (mode) => {
	beforeEach(async () => {
		git(directory, "init", "-b", "main", source);
		await writeFile(join(source, "file"), "committed");
		git(source, "add", "file");
		git(source, "commit", "-m", "initial");
	});

	it("starts at committed HEAD, isolates writes and resumes without losing work", async () => {
		const base = git(source, "rev-parse", "HEAD");
		await writeFile(join(source, "file"), "staged");
		git(source, "add", "file");
		await writeFile(join(source, "file"), "unstaged");
		await writeFile(join(source, "untracked"), "private");
		const workspace = await prepareWorkspace(source, root, "a", mode, false);
		expect(workspace).toBe(join(root, "a"));
		expect(git(workspace, "rev-parse", "HEAD")).toBe(base);
		expect(git(workspace, "branch", "--show-current")).toBe("pie-swarm/a");
		expect(await readFile(join(workspace, "file"), "utf8")).toBe("committed");
		expect(existsSync(join(workspace, "untracked"))).toBe(false);

		const { path } = workspaceInput(workspace, "write", { path: "file" });
		if (typeof path !== "string") throw new Error("Missing write path");
		await writeFile(path, "agent");
		git(workspace, "add", "file");
		git(workspace, "commit", "-m", "not merged");
		const tip = git(workspace, "rev-parse", "HEAD");
		await writeFile(path, "in progress");
		await expect(prepareWorkspace(source, root, "a", mode, false)).rejects.toThrow(/EEXIST/);
		expect(await prepareWorkspace(source, root, "a", mode, true)).toBe(workspace);
		expect(git(workspace, "rev-parse", "HEAD")).toBe(tip);
		expect(await readFile(path, "utf8")).toBe("in progress");
		expect(git(source, "branch", "--show-current")).toBe("main");
		expect(git(source, "rev-parse", "HEAD")).toBe(base);
		expect(git(source, "show", ":file")).toBe("staged");
		expect(await readFile(join(source, "file"), "utf8")).toBe("unstaged");
		const branch = git(source, "branch", "--list", "pie-swarm/a", "--format=%(objectname)");
		expect(branch).toBe(mode === "share" ? tip : "");
	});

	it("refuses to adopt a missing, unrelated, wrong-mode or switched checkout", async () => {
		await expect(prepareWorkspace(source, root, "a", mode, true)).rejects.toThrow();
		const workspace = await prepareWorkspace(source, root, "a", mode, false);
		const other = join(directory, "other");
		git(directory, "clone", source, other);
		await expect(prepareWorkspace(other, root, "a", mode, true)).rejects.toThrow(/source/);
		const wrong = mode === "share" ? "branch" : "share";
		await expect(prepareWorkspace(source, root, "a", wrong, true)).rejects.toThrow();
		git(workspace, "branch", "-m", "mine");
		await expect(prepareWorkspace(source, root, "a", mode, true)).rejects.toThrow(/branch/);
		expect(git(workspace, "branch", "--show-current")).toBe("mine");
	});

	it("rejects a workspace replaced with a symlink", async () => {
		const workspace = await prepareWorkspace(source, root, "a", mode, false);
		const moved = join(directory, "moved");
		await rename(workspace, moved);
		await symlink(moved, workspace, "junction");
		await expect(prepareWorkspace(source, root, "a", mode, true)).rejects.toThrow(/Unsafe/);
	});

	it("rejects paths that would create files through a symlink into the source", async () => {
		const workspace = await prepareWorkspace(source, root, "a", mode, false);
		const link = join(workspace, "link");
		await symlink(source, link, "junction");
		expect(() => workspaceInput(workspace, "write", { path: "link/new/file" })).toThrow(/outside/);
		await expect(prepareWorkspace(source, join(link, "new"), "b", mode, false)).rejects.toThrow(/outside/);
		expect(existsSync(join(source, "new"))).toBe(false);
	});
});

describe("workspaceInput", () => {
	it("rebases file paths and default search roots without changing the original input", () => {
		const input = { path: "sub/file", limit: 5 };
		for (const tool of ["read", "write", "edit", "ls", "find", "grep"]) {
			expect(workspaceInput(root, tool, input)).toEqual({ path: join(root, "sub/file"), limit: 5 });
		}
		expect(input.path).toBe("sub/file");
		for (const tool of ["ls", "find", "grep"]) expect(workspaceInput(root, tool, {}).path).toBe(root);
		expect(() => workspaceInput(root, "edit", { path: "../file" })).toThrow(/outside/);
		expect(() => workspaceInput(root, "write", { path: join(source, "file") })).toThrow(/outside/);
		expect(() => workspaceInput(root, "sh", { command: "pwd" })).toThrow(/Unsupported/);
	});

	it.skipIf(process.platform === "win32")("quotes bash paths and stops the whole script if cd fails", async () => {
		const { command } = workspaceInput(root, "bash", { command: "true; printf ok > result" });
		if (typeof command !== "string") throw new Error("Missing command");
		const execute = () => execFileSync("bash", ["-c", command], { cwd: directory, stdio: "pipe" });
		expect(execute).toThrow();
		expect(existsSync(join(directory, "result"))).toBe(false);
		await mkdir(root);
		execute();
		expect(await readFile(join(root, "result"), "utf8")).toBe("ok");
	});

	it("uses a literal PowerShell path and makes location errors terminating", () => {
		expect(workspaceInput(root, "powershell", { command: "pwd", timeout: 5 })).toEqual({
			command: `Set-Location -LiteralPath '${root.replaceAll("'", "''")}' -ErrorAction Stop\npwd`,
			timeout: 5,
		});
	});
});
