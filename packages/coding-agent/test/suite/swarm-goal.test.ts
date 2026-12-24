// Swarm goals belong to user commands, while phase titles and task progress belong to the coordinator.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall, type ToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createSubagentsExtension } from "../../src/extensions/subagents/index.ts";
import type { SwarmGoal } from "../../src/extensions/subagents/swarm-goal.ts";
import tasksPlugin from "../../src/extensions/tasks/index.ts";
import { createHarness, createTestUiContext, getMessageText, type Harness } from "./harness.ts";

let h: Harness;
let root: string;
const goalText = "达到教师效果 95%，完成 191 图和 SDK 验收";
const call = (name: string, args: ToolCall["arguments"] = {}) =>
	fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
async function open(manager: SessionManager) {
	h = await createHarness({
		sessionManager: manager,
		extensionFactories: [tasksPlugin, createSubagentsExtension({ agentDir: root })],
	});
	await h.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext() });
}
async function close() {
	await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	h.cleanup();
}
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "pie-goal-"));
	await open(SessionManager.create(root, join(root, "sessions")));
});
afterEach(async () => {
	await close();
	await rm(root, { recursive: true, force: true });
});
async function execute(name: string, args: Record<string, unknown> = {}) {
	const ctx = h.session.extensionRunner.createToolContext(name, undefined);
	return (await h.session.getToolDefinition(name)!.execute(name, args, undefined, undefined, ctx)).details;
}
async function goal() {
	return ((await execute("swarm_status")) as { goal: SwarmGoal }).goal;
}
async function begin(command = `/swarm ${goalText}`) {
	h.setResponses([fauxAssistantMessage("Phase report"), fauxAssistantMessage("Still open")]);
	await h.session.prompt(command);
	await vi.waitFor(() => expect(h.session.getLastAssistantText()).toBe("Still open"));
	await h.session.waitForIdle();
}

it("keeps the user's outcome through title changes and refuses missing or unfinished stages via both finish paths", async () => {
	await execute("TaskCreate", { subject: "unrelated", description: "preexisting" });
	await begin();
	const initial = await goal();
	await execute("swarm", { action: "title", title: "Fix data pairing" });
	expect(await goal()).toEqual(initial);
	expect(initial).toMatchObject({ text: goalText, status: "active" });
	await expect(execute("swarm_finish", { summary: "Fixed" })).rejects.toThrow(/Missing Swarm stages/);
	await execute("TaskCreate", { subject: "Pairing", description: "Patch" });
	await execute("TaskCreate", { subject: "191 images", description: "Check all" });
	await execute("TaskUpdate", { taskId: "3", addBlockedBy: ["2"] });
	await execute("TaskUpdate", { taskId: "2", status: "completed" });
	await expect(execute("post_message", { text: "[done] Patch accepted" })).rejects.toThrow(/191 images/);
	expect((await goal()).status).toBe("active");
	await execute("TaskUpdate", { taskId: "3", status: "completed" });
	await expect(execute("swarm_finish", { summary: "Finished" })).rejects.toThrow(/Missing author evidence/);
	await execute("swarm_kill", { member: "all" });
	expect((await goal()).status).toBe("active");
});

it("continues an idle milestone to dispatch the next task without requiring a user turn", async () => {
	let reminder = "";
	h.setResponses([
		call("TaskCreate", { subject: "Evaluate", description: "191 images", agentType: "worker" }),
		fauxAssistantMessage("Code review passed"),
		({ messages }) => {
			reminder = getMessageText(messages.at(-1));
			return call("Agent", { swarm: "evaluate", task_id: "1", prompt: "Run evaluation", run_in_background: false });
		},
		call("swarm_wait"),
		fauxAssistantMessage("Evaluation assigned"),
	]);
	await h.session.prompt(`/swarm ${goalText}`);
	await vi.waitFor(() => expect(h.session.getLastAssistantText()).toBe("Evaluation assigned"));
	await h.session.waitForIdle();
	expect(reminder).toContain(goalText);
	expect(reminder).toContain("T1 Evaluate");
	expect(await execute("swarm_status")).toMatchObject({
		members: expect.arrayContaining([expect.objectContaining({ name: "evaluate", taskId: "1" })]),
	});
	expect(h.faux.state.callCount).toBe(5);
});

it.each([false, true])("checks the final worker's silent wait only while active (paused=%s)", async (pause) => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let reminded = false;
	h.setResponses([
		call("swarm", { action: "add", name: "check", brief: "Inspect inputs" }),
		...Array.from({ length: 3 }, () => async ({ messages }: Parameters<FauxResponseFactory>[0]) => {
			const last = messages.at(-1);
			if (last?.role === "user" && getMessageText(last).includes("Inspect inputs")) {
				entered.resolve();
				await release.promise;
				return call("swarm_wait");
			}
			if (getMessageText(last).includes("Swarm goal remains open")) reminded = true;
			return fauxAssistantMessage("Progress");
		}),
	]);
	await h.session.prompt(`/swarm ${goalText}`);
	try {
		await entered.promise;
		await h.session.waitForIdle();
		expect(reminded).toBe(false);
		if (pause) await h.session.prompt("/swarm pause");
	} finally {
		release.resolve();
	}
	const state = (await execute("swarm_status")) as { members: { name: string; agent_id: string }[] };
	const id = state.members.find((m) => m.name === "check")!.agent_id;
	await execute("get_subagent_result", { agent_id: id, wait: true });
	await h.session.waitForIdle();
	expect(reminded).toBe(!pause);
	expect(h.faux.state.callCount).toBe(pause ? 3 : 4);
});

it("rechecks an empty wait, preserves outstanding stages on disk and ignores unrelated tasks while paused", async () => {
	h.setResponses([
		call("TaskCreate", { subject: "Acceptance", description: "Check requested metric" }),
		call("swarm_wait"),
		fauxAssistantMessage("Still open"),
	]);
	await h.session.prompt(`/swarm ${goalText}`);
	await vi.waitFor(() => expect(h.session.getLastAssistantText()).toBe("Still open"));
	await h.session.waitForIdle();
	expect(h.faux.state.callCount).toBe(3);
	const file = h.sessionManager.getSessionFile()!;
	await close();
	await open(SessionManager.open(file));
	expect(h.faux.state.callCount).toBe(0);
	await expect(execute("swarm_finish", { summary: "premature" })).rejects.toThrow(/\/swarm/);
	await h.session.prompt("/swarm");
	await expect(execute("swarm_finish", { summary: "premature" })).rejects.toThrow(/Acceptance/);
	await h.session.prompt("/swarm pause");
	await execute("TaskCreate", { subject: "Unrelated", description: "Separate work" });
	await begin("/swarm resume");
	await execute("TaskUpdate", { taskId: "1", status: "completed" });
	await expect(execute("swarm_finish", { summary: "Missing proof" })).rejects.toThrow(/Missing author evidence/);
});

it("persists pause, resume, goal replacement and stop across disk reopen without running on reload", async () => {
	await begin();
	const original = await goal();
	await h.session.prompt("/swarm pause");
	const file = h.sessionManager.getSessionFile()!;
	await close();
	await open(SessionManager.open(file));
	await expect(goal()).rejects.toThrow(/\/swarm/);
	await h.session.prompt("/swarm");
	expect(await goal()).toMatchObject({ id: original.id, text: goalText, status: "paused" });
	await h.session.prompt("/swarm goal");
	expect(h.faux.state.callCount).toBe(0);
	await expect(execute("swarm", { action: "add", name: "early", brief: "wait" })).rejects.toThrow(/paused/);
	await begin("/swarm resume");
	expect(await goal()).toMatchObject({ id: original.id, status: "active" });
	await begin("/swarm goal New outcome");
	expect((await goal()).id).not.toBe(original.id);
	expect((await goal()).text).toBe("New outcome");
	await h.session.prompt("/swarm stop");
	await expect(goal()).rejects.toThrow(/\/swarm/);
	await h.session.prompt("/swarm");
	expect((await goal()).status).toBe("stopped");
	h.setResponses([fauxAssistantMessage("Ordinary reply")]);
	await h.session.prompt("ordinary");
	expect(h.session.getLastAssistantText()).toBe("Ordinary reply");
});

it("keeps an explicit blocker incomplete and allows user-directed recovery only", async () => {
	await begin();
	const id = (await goal()).id;
	await execute("swarm_finish", { summary: "Evaluation pending", blocker: "Missing dataset" });
	expect(await goal()).toMatchObject({ id, status: "blocked", blocker: expect.stringContaining("Missing dataset") });
	const runner = h.session.extensionRunner;
	await expect(
		runner.getCommand("swarm")!.handler("goal Easier", runner.createCommandContext("extension")),
	).rejects.toThrow(/Only the user/);
	await begin("/swarm resume");
	expect(await goal()).toMatchObject({ id, status: "active", text: goalText });
});
