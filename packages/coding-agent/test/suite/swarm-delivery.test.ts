import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
	getSystemMessageText,
	type ToolCall,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createSubagentsExtension } from "../../src/extensions/subagents/index.ts";
import { SwarmBoard } from "../../src/extensions/subagents/swarm-board.ts";
import { createHarness, createTestUiContext, getMessageText, getToolResult, type Harness } from "./harness.ts";

let agentDir: string;
let h: Harness;
let source: string;

beforeEach(async () => {
	agentDir = await mkdtemp(join(tmpdir(), "pie-swarm-delivery-"));
	h = await createHarness({
		sessionManager: SessionManager.create(agentDir, join(agentDir, "sessions")),
		extensionFactories: [createSubagentsExtension({ agentDir })],
	});
	const env = {
		...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
		GIT_CONFIG_GLOBAL: devNull,
		GIT_CONFIG_NOSYSTEM: "1",
	};
	const git = (...args: string[]) => execFileSync("git", args, { cwd: h.tempDir, env, stdio: "pipe" });
	git("init", "-b", "main");
	source = join(h.tempDir, "tracked.ts");
	await writeFile(source, "export const value = 1;\n");
	git("add", "tracked.ts");
	git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "base");
	h.settingsManager.setProjectTrusted(true);
	await h.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext() });
	await h.session.prompt("/swarm");
});

afterEach(async () => {
	await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	h.cleanup();
	await rm(agentDir, { recursive: true, force: true });
});

function board() {
	return SwarmBoard.open(join(agentDir, "swarm", h.sessionManager.getSessionId()));
}

function execute(name: string, args: Record<string, unknown>) {
	return h.session
		.getToolDefinition(name)!
		.execute(name, args, undefined, undefined, h.session.extensionRunner.createToolContext(name, undefined));
}

function call(name: string, args: ToolCall["arguments"] = {}) {
	return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

async function delegate(swarm: string, subagent_type: string, ...steps: FauxResponseStep[]) {
	const errors: string[] = [];
	const respond: FauxResponseStep = (context, options, state, model) => {
		const { messages } = context;
		// A verifier handoff can steer the coordinator while the child is still running.
		const system = messages.find((m) => m.role === "system");
		if (!system || !getSystemMessageText(system).includes(`Swarm member ${swarm}.`)) {
			return fauxAssistantMessage("Acknowledged");
		}
		const last = messages.at(-1);
		if (last?.role === "toolResult" && last.isError) errors.push(getMessageText(last));
		const next = steps.shift();
		if (next) return typeof next === "function" ? next(context, options, state, model) : next;
		if (last?.role !== "toolResult" || last.toolName !== "read_board") return call("read_board");
		return call("swarm_wait", { since: JSON.parse(getMessageText(last)).lastReadSeq });
	};
	const prompt = `Work as ${swarm}`;
	h.setResponses([
		call("Agent", {
			swarm,
			subagent_type,
			prompt,
			workspace_mode: swarm === "isolated" ? "share" : "inherit",
			run_in_background: false,
		}),
		...Array.from({ length: steps.length + 6 }, () => respond),
	]);
	await h.session.prompt(prompt);
	await h.session.waitForIdle();
	const result = getToolResult(h, "Agent");
	expect(result.details, getMessageText(result)).toMatchObject({ swarm, status: "waiting" });
	expect(steps).toHaveLength(0);
	return errors;
}

const verify = { action: "verify", passed: true, evidence: 2, check: "Reviewed test evidence" };

async function reviewDelivery() {
	expect(await delegate("author", "worker", call("post_message", { text: "test ok" }))).toEqual([]);
	expect((await board()).allPosts().at(-1)).toMatchObject({ seq: 2, agent: "author", text: "test ok" });
	const errors = await delegate(
		"audit",
		"verifier",
		call("swarm", { action: "review", name: "author" }),
		call("read_board"),
		call("swarm", verify),
	);
	expect(errors).toEqual([]);
	const current = await board();
	const report = current.allPosts().at(-1);
	expect(report).toMatchObject({
		agent: "audit",
		text: expect.stringContaining("@coordinator"),
		verification: { target: "author", revision: expect.any(String), passed: true, evidence: 2, check: verify.check },
	});
	expect(current.getMember("coordinator")?.last_nudged_seq).toBe(report?.seq);
}

describe("Swarm delivery", () => {
	it("publishes the coordinator's completion after independent verification", async () => {
		await reviewDelivery();
		await execute("swarm_finish", { summary: "Tests passed" });
		expect((await board()).allPosts().at(-1)).toMatchObject({ agent: "coordinator", text: "[done] Tests passed" });
	});

	it("deduplicates a retried completion post and rejects a reused ordinary request ID", async () => {
		await reviewDelivery();
		await execute("post_message", { text: "Checking final evidence", request_id: "note" });
		const post = { text: "[done] Checked", request_id: "finish" };
		await expect(execute("post_message", { ...post, request_id: "note" })).rejects.toThrow(/request_id/);
		expect((await execute("post_message", post)).details).toMatchObject({ duplicate: false, status: "done" });
		expect((await execute("post_message", post)).details).toMatchObject({ duplicate: true, status: "done" });
		expect((await board()).allPosts().filter((p) => p.text === post.text)).toHaveLength(1);
	});

	it("checks an isolated checkout instead of the coordinator's clean tree", async () => {
		expect(await delegate("isolated", "worker", call("post_message", { text: "checked" }))).toEqual([]);
		expect(
			await delegate(
				"audit",
				"verifier",
				call("swarm", { action: "review", name: "isolated" }),
				call("swarm", verify),
			),
		).toEqual([]);
		const report = (await board()).allPosts().at(-1)?.verification;
		expect(report?.workspace).toContain("workspaces");
		await writeFile(join(report!.workspace, "untracked.md"), "new output");
		await expect(execute("swarm_finish", { summary: "Done" })).rejects.toThrow(/changed/);
	});

	it("requires the coordinator's workspace review alongside an isolated author and rejects later main changes", async () => {
		await writeFile(source, "export const value = 2;\n");
		await execute("post_message", { text: "Coordinator checked the main workspace" });
		expect(await delegate("isolated", "worker", call("post_message", { text: "checked" }))).toEqual([]);
		expect(
			await delegate(
				"audit",
				"verifier",
				call("swarm", { action: "review", name: "isolated" }),
				call("swarm", { ...verify, evidence: 3 }),
			),
		).toEqual([]);
		await expect(execute("swarm_finish", { summary: "Both checked" })).rejects.toThrow(/report for coordinator/);
		expect(
			await delegate(
				"main-audit",
				"verifier",
				call("swarm", { action: "review", name: "coordinator" }),
				call("swarm", { ...verify, evidence: 1 }),
			),
		).toEqual([]);
		await writeFile(source, "export const value = 3;\n");
		await expect(execute("swarm_finish", { summary: "Both checked" })).rejects.toThrow(/changed/);
	});

	it("refuses to sign a changed checkout and honors a subsequent failed check", async () => {
		expect(await delegate("author", "worker", call("post_message", { text: "results" }))).toEqual([]);
		const start = () => call("swarm", { action: "review", name: "author" });
		const errors = await delegate(
			"audit",
			"verifier",
			start(),
			async () => {
				await writeFile(source, "export const value = 3;\n");
				return call("swarm", verify);
			},
			start(),
			call("swarm", { ...verify, passed: false, check: "Unexpected value" }),
		);
		expect(errors).toEqual([expect.stringMatching(/changed during review/)]);
		expect((await board()).allPosts().at(-1)?.verification?.passed).toBe(false);
		await expect(execute("swarm_finish", { summary: "Done" })).rejects.toThrow(/passing verifier/);
	});

	it("does not use the previous objective's verification for new work", async () => {
		await reviewDelivery();
		await execute("swarm_finish", { summary: "First result" });
		expect(await delegate("second", "worker", call("post_message", { text: "another result" }))).toEqual([]);
		await expect(execute("swarm_finish", { summary: "Next result" })).rejects.toThrow(/passing verifier/);
	});

	it("rejects a change to the reviewed source after verification", async () => {
		await reviewDelivery();
		await writeFile(source, "export const value = 2;\n");
		await expect(execute("swarm_finish", { summary: "Tests passed" })).rejects.toThrow(/changed|stale/i);
		expect((await board()).allPosts().some((post) => post.text.startsWith("[done]"))).toBe(false);
	});

	it("rejects worker verification and legacy completion without a verifier report, but allows a blocker", async () => {
		const errors = await delegate(
			"author",
			"worker",
			call("post_message", { text: "[done] test ok" }),
			call("swarm", verify),
		);
		expect(errors).toEqual([expect.stringMatching(/verifier/i)]);
		expect((await board()).allPosts().at(-1)).toMatchObject({ agent: "author", text: "[done] test ok" });
		expect(await delegate("audit", "verifier")).toEqual([]);
		await expect(execute("swarm_finish", { summary: "Tests passed" })).rejects.toThrow(/verif|report/i);
		await expect(execute("post_message", { text: "[done] Tests passed" })).rejects.toThrow(
			/verif|report|swarm_finish/i,
		);
		expect((await board()).allPosts().some((p) => p.agent === "coordinator" && p.text.startsWith("[done]"))).toBe(
			false,
		);
		await execute("swarm_finish", { summary: "Review pending", blocker: "Missing evidence" });
		expect((await board()).allPosts().at(-1)).toMatchObject({
			agent: "coordinator",
			text: expect.stringMatching(/^\[blocked\].*Missing evidence/s),
		});
	});
});
