import { execFile } from "node:child_process";
import { constants, lstatSync, realpathSync } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import { devNull, homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { CONFIG_DIR_NAME, getPackageDir } from "../../config.ts";
import { isPathWithin, pathsEqual, resolvePath } from "../../utils/paths.ts";

export type WorkspaceMode = "inherit" | "share" | "branch";

const run = promisify(execFile);

// New files can still escape through an existing parent symlink. Dangling links must fail closed.
function destination(path: string): string {
	let existing = path;
	while (!lstatSync(existing, { throwIfNoEntry: false })) {
		const parent = dirname(existing);
		if (parent === existing) throw new Error(`Missing filesystem root: ${path}`);
		existing = parent;
	}
	return resolve(realpathSync(existing), relative(existing, path));
}

/** The parent checks project trust and local tool provenance before requesting a separate checkout. */
export async function prepareWorkspace(
	cwd: string,
	root: string,
	agentId: string,
	mode: WorkspaceMode,
	resume: boolean,
	signal?: AbortSignal,
): Promise<string> {
	if (mode === "inherit") return cwd;
	signal?.throwIfAborted();
	if (!/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(agentId)) throw new Error("Invalid workspace agent ID");
	const branch = `pie-swarm/${agentId}`;
	const base = resolve(root);
	const workspace = join(base, agentId);

	// Inherited Git variables can redirect the index, worktree or refs to a different repository.
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
	async function git(directory: string, ...args: string[]): Promise<string> {
		signal?.throwIfAborted();
		const { stdout } = await run("git", ["-c", `core.hooksPath=${devNull}`, ...args], {
			cwd: directory,
			env: { ...env, GIT_ALLOW_PROTOCOL: "file", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" },
			signal,
			windowsHide: true,
			encoding: "utf8",
		});
		return stdout.replace(/\r?\n$/, "");
	}

	const source = await realpath(await git(cwd, "rev-parse", "--show-toplevel"));
	if (isPathWithin(source, base) || isPathWithin(source, destination(base))) {
		throw new Error("Workspace must be outside the source repository");
	}
	if (!resume) await mkdir(base, { recursive: true, mode: 0o700 });
	if (!(await lstat(base)).isDirectory()) throw new Error(`Unsafe workspace root: ${root}`);

	if (!resume) {
		const head = await git(source, "rev-parse", "--verify", "HEAD^{commit}");
		// Reserve the path exclusively. Never replace an existing directory or reset a branch on retry.
		await mkdir(workspace, { mode: 0o700 });
		if (mode === "share") {
			await git(source, "worktree", "add", "-b", branch, "--no-track", "--", workspace, head);
		} else {
			// Transport over the local filesystem copies objects without hardlinks or borrowed alternates.
			await git(source, "clone", "--no-local", "--no-checkout", "--origin", "origin", "--", source, workspace);
			await git(workspace, "checkout", "--no-track", "-b", branch, head);
		}
	}

	// Resume is read-only: both uncommitted edits and commits ahead of the parent belong to the agent.
	if (!(await lstat(workspace)).isDirectory()) throw new Error(`Unsafe workspace path: ${workspace}`);
	const dotGit = join(workspace, ".git");
	const entry = await lstat(dotGit);
	const top = await git(workspace, "rev-parse", "--show-toplevel");
	if (!pathsEqual(await realpath(workspace), top)) throw new Error(`Wrong workspace root: ${top}`);
	const common = await git(workspace, "rev-parse", "--path-format=absolute", "--git-common-dir");
	if (mode === "share") {
		const expected = await git(source, "rev-parse", "--path-format=absolute", "--git-common-dir");
		const admin = await git(workspace, "rev-parse", "--absolute-git-dir");
		if (!entry.isFile() || !pathsEqual(common, expected) || !isPathWithin(join(expected, "worktrees"), admin)) {
			throw new Error(`Wrong workspace worktree source: ${workspace}`);
		}
		const backlink = (await readFile(join(admin, "gitdir"), "utf8")).replace(/\r?\n$/, "");
		if (!pathsEqual(resolve(admin, backlink), join(top, ".git"))) throw new Error("Wrong workspace worktree link");
	} else {
		if (!entry.isDirectory() || !pathsEqual(common, join(top, ".git"))) {
			throw new Error("Expected an independent clone");
		}
		const origin = await git(workspace, "config", "--local", "--get-all", "remote.origin.url");
		if (!isAbsolute(origin) || !pathsEqual(origin, source)) {
			throw new Error(`Wrong workspace clone source: ${workspace}`);
		}
	}
	if ((await git(workspace, "symbolic-ref", "HEAD")) !== `refs/heads/${branch}`) {
		throw new Error(`Expected workspace branch ${branch}`);
	}
	await git(workspace, "rev-parse", "--verify", "HEAD^{commit}");
	if (!resume) await snapshotOpenSpec(join(source, "openspec"), join(workspace, "openspec"), signal);
	return workspace;
}

const openSpecFiles = {
	root: /^config\.(?:ya?ml|json)$/,
	changes: undefined,
	archive: undefined,
	change: /^(?:(?:proposal|design|tasks)\.md|\.openspec\.ya?ml)$/,
	specs: undefined,
	spec: /^spec\.md$/,
};

type OpenSpecDirectory = keyof typeof openSpecFiles;

function openSpecChild(parent: OpenSpecDirectory, name: string): OpenSpecDirectory | undefined {
	if (/^\.|^(?:node_modules|cache|tmp|logs|runtime|private|secrets?|credentials?)$/i.test(name)) return;
	if (parent === "root" && name === "changes") return "changes";
	if ((parent === "root" || parent === "change") && name === "specs") return "specs";
	if (parent === "specs") return "spec";
	if (parent === "changes" && name === "archive") return "archive";
	if (parent === "changes" || parent === "archive") return "change";
}

// A checkout can itself contain a tracked symlink at any level.
async function snapshotOpenSpec(
	source: string,
	target: string,
	signal?: AbortSignal,
	kind: OpenSpecDirectory = "root",
): Promise<void> {
	signal?.throwIfAborted();
	if (!lstatSync(source, { throwIfNoEntry: false })?.isDirectory()) return;
	const existing = lstatSync(target, { throwIfNoEntry: false });
	if (existing && !existing.isDirectory()) return;
	if (!existing) await mkdir(target, { mode: 0o700 });
	for (const entry of await readdir(source, { withFileTypes: true })) {
		signal?.throwIfAborted();
		const { name } = entry;
		const from = join(source, name);
		const to = join(target, name);
		if (entry.isDirectory()) {
			const child = openSpecChild(kind, name);
			if (child) await snapshotOpenSpec(from, to, signal, child);
		} else if (entry.isFile() && openSpecFiles[kind]?.test(name) && !lstatSync(to, { throwIfNoEntry: false })) {
			await copyFile(from, to, constants.COPYFILE_EXCL);
		}
	}
}

type WorkspaceResources = { projectDir: string; agentDir: string };

function isSkillFile(path: string, { projectDir, agentDir }: WorkspaceResources): boolean {
	for (const [base, folder] of [
		[getPackageDir(), "skills"],
		[agentDir, "skills"],
		[homedir(), ".agents/skills"],
		[projectDir, ".agents/skills"],
		[projectDir, `${CONFIG_DIR_NAME}/skills`],
	] as const) {
		if (!isPathWithin(join(base, folder), path)) continue;
		// Resolve the trusted base separately so a redirected skills root cannot expand access.
		if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
		if (isPathWithin(join(realpathSync(base), folder), realpathSync(path))) return true;
	}
	return false;
}

/** Rewrite only isolated built-in calls; the parent still dispatches them through ctx.executeTool. */
export function workspaceInput(
	cwd: string,
	tool: string,
	input: Record<string, unknown>,
	resources?: WorkspaceResources,
): Record<string, unknown> {
	if (tool === "bash" || tool === "powershell") {
		if (typeof input.command !== "string") throw new Error(`Missing ${tool} command`);
		if (tool === "bash") {
			const path = process.platform === "win32" ? cwd.replaceAll("\\", "/") : cwd;
			return { ...input, command: `cd -- '${path.replaceAll("'", "'\\''")}' || exit 1\n${input.command}` };
		}
		// PowerShell also recognizes smart single quotes as string delimiters.
		const path = cwd.replace(/['\u2018-\u201b]/g, "$&$&");
		return { ...input, command: `Set-Location -LiteralPath '${path}' -ErrorAction Stop\n${input.command}` };
	}
	const optional = tool === "ls" || tool === "find" || tool === "grep";
	if (!optional && tool !== "read" && tool !== "write" && tool !== "edit") {
		throw new Error(`Unsupported workspace tool: ${tool}`);
	}
	const path = optional && input.path === undefined ? "." : input.path;
	if (typeof path !== "string") throw new Error(`Missing ${tool} path`);
	const absolute = resolvePath(path, cwd);
	const local = isPathWithin(cwd, absolute) && isPathWithin(destination(cwd), destination(absolute));
	if (!local && !(tool === "read" && resources && isSkillFile(absolute, resources))) {
		throw new Error(`Path outside workspace: ${path}`);
	}
	return { ...input, path: absolute };
}
