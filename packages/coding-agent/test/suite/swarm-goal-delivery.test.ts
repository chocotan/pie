// Exercise goal acceptance through real member tools and a local faux coordinator.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
	getSystemMessageText,
	type ToolCall,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createSubagentsExtension } from "../../src/extensions/subagents/index.ts";
import tasksPlugin from "../../src/extensions/tasks/index.ts";
import { createHarness, createTestUiContext, getMessageText, type Harness } from "./harness.ts";

let root: string;
let h: Harness;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "swarm-goal-delivery-"));
	h = await createHarness({
		sessionManager: SessionManager.create(root, join(root, "sessions")),
		extensionFactories: [tasksPlugin, createSubagentsExtension({ agentDir: root })],
	});
	await h.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext() });
	await h.session.prompt("/swarm");
});

afterEach(async () => {
	await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	h.cleanup();
	await rm(root, { recursive: true, force: true });
});

function execute(name: string, args: Record<string, unknown>) {
	return h.session
		.getToolDefinition(name)!
		.execute(name, args, undefined, undefined, h.session.extensionRunner.createToolContext(name, undefined));
}

function call(name: string, args: ToolCall["arguments"] = {}) {
	return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

async function member(swarm: string, subagent_type: string, ...steps: FauxResponseStep[]) {
	const errors: string[] = [];
	const respond: FauxResponseStep = (context, options, state, model) => {
		const { messages } = context;
		const system = messages.find((message) => message.role === "system");
		if (!system || !getSystemMessageText(system).includes(`Swarm member ${swarm}.`))
			return fauxAssistantMessage("Coordinating");
		const last = messages.at(-1);
		if (last?.role === "toolResult" && last.isError) errors.push(getMessageText(last));
		const step = steps.shift();
		if (step) return typeof step === "function" ? step(context, options, state, model) : step;
		return last?.role === "toolResult" && last.toolName === "read_board" ? call("swarm_wait") : call("read_board");
	};
	h.setResponses(Array.from({ length: steps.length + 10 }, () => respond));
	const result = await execute("Agent", {
		swarm,
		subagent_type,
		prompt: `Work as ${swarm}`,
		run_in_background: false,
	});
	await h.session.waitForIdle();
	expect(result.details).toMatchObject({ status: "waiting", swarm });
	expect(steps).toHaveLength(0);
	return errors;
}

const objective = "Verify the parser and preserve the output format";
const summary = "Parser checked";
async function start() {
	h.setResponses([fauxAssistantMessage("Starting"), fauxAssistantMessage("Starting")]);
	await h.session.prompt(`/swarm ${objective}`);
	await vi.waitFor(() => expect(h.session.getLastAssistantText()).toBe("Starting"));
	await h.session.waitForIdle();
	const status = await execute("swarm", { action: "status" });
	const { goal } = status.details as { goal: { id: string } };
	return goal.id;
}

async function completeStage() {
	await execute("TaskCreate", { subject: "Check parser", description: objective, agentType: "worker" });
	await execute("TaskUpdate", { taskId: "1", status: "completed" });
}

const review = { action: "review", name: "author" };
const verify = { action: "verify", check: "Checked parser output", passed: true, evidence: 2 };
const result = () => call("post_message", { text: "Parser output matches" });

it("requires the same goal at both steps and accepts a verifier's later status post", async () => {
	const goal_id = await start();
	await completeStage();
	expect(await member("author", "worker", result())).toEqual([]);
	expect(await member("ordinary", "verifier", call("swarm", review), call("swarm", verify))).toEqual([]);
	await expect(execute("swarm_finish", { summary })).rejects.toThrow(/goal/i);
	let inspected: unknown;
	const errors = await member(
		"audit",
		"verifier",
		call("swarm", { ...review, goal_id: "previous" }),
		call("swarm", { ...review, goal_id }),
		({ messages }) => {
			inspected = JSON.parse(getMessageText(messages.at(-1)));
			return call("swarm", verify);
		},
		call("swarm", { ...verify, goal_id: "previous" }),
		call("swarm", { ...verify, goal_id }),
		call("post_message", { text: "Verification complete" }),
	);
	expect(inspected).toMatchObject({ goal: { id: goal_id, text: objective }, evidence: 2, post: { agent: "author" } });
	expect(errors).toEqual([
		expect.stringMatching(/active/),
		expect.stringMatching(/goal_id/),
		expect.stringMatching(/goal_id/),
	]);
	const done = { text: `[done] ${summary}`, request_id: "deliver" };
	expect((await execute("post_message", done)).details).toMatchObject({ status: "done" });
	expect((await execute("post_message", done)).details).toMatchObject({ duplicate: true });
	expect((await execute("swarm_status", {})).details).toMatchObject({ goal: { id: goal_id, status: "completed" } });
	h.setResponses([fauxAssistantMessage("Normal conversation")]);
	await h.session.prompt("Another question");
	expect(h.session.getLastAssistantText()).toBe("Normal conversation");
	await start();
	await expect(execute("post_message", done)).rejects.toThrow(/request_id/);
});

it("accepts coordinator work through independent review and rejects a stale verdict after new evidence", async () => {
	const goal_id = await start();
	await completeStage();
	const posted = await execute("post_message", { text: "Coordinator checked parser output" });
	const evidence = (posted.details as { post: { seq: number } }).post.seq;
	await expect(execute("swarm", { action: "review", name: "coordinator", goal_id })).rejects.toThrow(
		/Only a verifier/,
	);
	expect(
		await member(
			"audit",
			"verifier",
			call("swarm", { action: "review", name: "coordinator", goal_id }),
			call("swarm", { ...verify, goal_id, evidence }),
		),
	).toEqual([]);
	const updated = await execute("post_message", { text: "Coordinator checked an additional parser case" });
	await expect(execute("swarm_finish", { summary })).rejects.toThrow(/stale/);
	expect(
		await member(
			"second",
			"verifier",
			call("swarm", { action: "review", name: "coordinator", goal_id }),
			call("swarm", { ...verify, goal_id, evidence: (updated.details as { post: { seq: number } }).post.seq }),
		),
	).toEqual([]);
	expect((await execute("swarm_finish", { summary })).details).toMatchObject({ status: "done" });
});

it("rejects later author evidence and honors a subsequent failed goal check", async () => {
	const goal_id = await start();
	await completeStage();
	expect(await member("author", "worker", result())).toEqual([]);
	const begin = () => call("swarm", { ...review, goal_id });
	expect(await member("audit", "verifier", begin(), call("swarm", { ...verify, goal_id }))).toEqual([]);
	expect(await member("other", "worker", result())).toEqual([]);
	await expect(execute("swarm_finish", { summary })).rejects.toThrow(/stale/i);
	expect(await member("second", "verifier", begin(), call("swarm", { ...verify, goal_id, passed: false }))).toEqual(
		[],
	);
	await expect(execute("swarm_finish", { summary })).rejects.toThrow(/passing.*goal/i);
});

it("excludes pre-goal results and verifier messages and allows an explicit blocker", async () => {
	expect(await member("author", "worker", result())).toEqual([]);
	const goal_id = await start();
	expect(await member("other", "verifier", result())).toEqual([]);
	const errors = await member(
		"audit",
		"verifier",
		call("swarm", { ...review, goal_id }),
		call("swarm", { ...review, name: "other", goal_id }),
	);
	expect(errors).toEqual([expect.stringMatching(/author/), expect.stringMatching(/author/)]);
	expect((await execute("swarm_finish", { summary, blocker: "No current author evidence" })).details).toMatchObject({
		status: "blocked",
	});
	await expect(execute("swarm_finish", { summary })).rejects.toThrow(/active|blocked/i);
});
