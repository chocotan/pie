import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import { open, readdir, readlink, realpath } from "node:fs/promises";
import { devNull } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { isPathWithin, pathsEqual } from "../../utils/paths.ts";

const run = promisify(execFile);
const config = ["-c", `core.hooksPath=${devNull}`, "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false"];

class UnsupportedWorkspace extends Error {}

/** Identify HEAD, the index and the raw working files without running Git clean filters or refreshing the index. */
export async function swarmRevision(cwd: string, signal?: AbortSignal): Promise<string | undefined> {
	try {
		signal?.throwIfAborted();
		// Git reports a broken .git/HEAD and a non-repository with the same exit code.
		let root = await realpath(cwd);
		while (!lstatSync(join(root, ".git"), { throwIfNoEntry: false })) {
			const parent = dirname(root);
			if (parent === root) return undefined;
			root = parent;
		}
		const env = {
			...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
			GIT_ALLOW_PROTOCOL: "",
			GIT_NO_LAZY_FETCH: "1",
			GIT_NO_REPLACE_OBJECTS: "1",
			GIT_OPTIONAL_LOCKS: "0",
			GIT_TERMINAL_PROMPT: "0",
		};
		async function git(...args: string[]): Promise<string> {
			signal?.throwIfAborted();
			const { stdout, stderr } = await run("git", [...config, ...args], {
				cwd: root,
				env,
				signal,
				windowsHide: true,
				encoding: "buffer",
				maxBuffer: 64 * 1024 * 1024,
			});
			// Git can report an unreadable directory on stderr and still exit successfully.
			if (stderr.length) throw new Error("Incomplete Git listing");
			return new TextDecoder("utf-8", { fatal: true }).decode(stdout).replace(/\r?\n$/, "");
		}

		if (!pathsEqual(root, await git("rev-parse", "--show-toplevel"))) throw new Error("Wrong Git root");
		// Even with optional locks disabled, Git touches the shared index on read.
		const admin = await git("rev-parse", "--absolute-git-dir");
		if ((await readdir(admin)).some((name) => name.startsWith("sharedindex."))) {
			throw new UnsupportedWorkspace("Cannot inspect a split Git index without modifying it");
		}
		const head = await git("rev-parse", "--revs-only", "HEAD");
		let dirty = true;
		if (head) {
			const staged = await git(
				"diff-index",
				"--cached",
				"--name-only",
				"--no-renames",
				"-z",
				`${head}^{commit}`,
				"--",
			);
			dirty = staged.length > 0;
		} else {
			// Only a symbolic HEAD can be unborn. A broken ref must fail the read.
			await git("symbolic-ref", "HEAD");
		}

		const files = await git("ls-files", "--stage", "--others", "--exclude-standard", "-t", "-z");
		const algorithm = head.length === 40 ? "sha1" : "sha256";
		const hash = createHash("sha256");
		for (const record of files.split("\0")) {
			if (!record) continue;
			signal?.throwIfAborted();
			const match = /^(?:\? |[HSM] (\d{6} [a-f0-9]+) [0-3]\t)(.+)$/s.exec(record);
			if (!match) throw new Error("Unexpected Git index entry");
			const [, index, name] = match;
			const work = await workingEntry(root, name, index, algorithm, signal);
			if (work !== index) dirty = true;
			hash.update(record).update("\0").update(work).update("\0");
		}
		return dirty ? `${head || "unborn"}:${hash.digest("hex").slice(0, 24)}` : head;
	} catch (error) {
		signal?.throwIfAborted();
		if (error instanceof UnsupportedWorkspace) throw error;
		// Neither Git diagnostics nor filesystem errors are safe to put on the shared board.
		throw new Error("Cannot read Git workspace revision");
	}
}

async function workingEntry(
	root: string,
	name: string,
	index: string | undefined,
	algorithm: string,
	signal?: AbortSignal,
): Promise<string> {
	const path = join(root, name);
	if (!isPathWithin(root, path)) throw new Error("Invalid Git path");
	if (name.endsWith("/") || index?.startsWith("160000 ")) {
		throw new UnsupportedWorkspace("Cannot fingerprint nested Git repositories or submodules");
	}
	// An indexed directory can have been replaced by a link. Its former children are deletions.
	let parent = root;
	for (const part of name.split("/").slice(0, -1)) {
		parent = join(parent, part);
		if (!lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) {
			if (index) return "deleted";
			throw new Error("Missing working directory");
		}
	}
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (index && (!stat || stat.isDirectory())) return "deleted";
	const blob = createHash(algorithm);
	if (stat?.isSymbolicLink()) {
		const link = await readlink(path, { encoding: "buffer" });
		return `120000 ${blob.update(`blob ${link.length}\0`).update(link).digest("hex")}`;
	}
	if (!stat?.isFile()) throw new Error("Expected a regular working file");
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const opened = await file.stat();
		if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error("Working file replaced");
		blob.update(`blob ${opened.size}\0`);
		const stream = file.createReadStream({ signal, autoClose: false });
		for await (const chunk of stream) blob.update(chunk);
		if (stream.bytesRead !== opened.size) throw new Error("Working file changed during read");
		return `${opened.mode & 0o100 ? "100755" : "100644"} ${blob.digest("hex")}`;
	} finally {
		await file.close();
	}
}
