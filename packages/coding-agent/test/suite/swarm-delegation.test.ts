// Exercise coordinator tools and explicit Swarm activation through model calls and child forwarding.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, getSystemMessageText, type ToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createSubagentsExtension } from "../../src/extensions/subagents/index.ts";
import { swarmToolNames } from "../../src/extensions/subagents/swarm-controls.ts";
import tasksPlugin from "../../src/extensions/tasks/index.ts";
import { createHarness, createTestUiContext, getMessageText, getToolResult, type Harness } from "./harness.ts";

let h: Harness;
let root: string;
const call = (name: string, args: ToolCall["arguments"] = {}) =>
	fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const read = () => call("read", { path: "evidence.txt" });

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "pie-delegation-"));
	h = await createHarness({
		sessionManager: SessionManager.create(root, join(root, "sessions")),
		extensionFactories: [
			tasksPlugin,
			createSubagentsExtension({ agentDir: root }),
			(pi) => {
				pi.registerTool({
					name: "plugin_probe",
					label: "Plugin probe",
					description: "Check custom tool access",
					parameters: Type.Object({}),
					async execute() {
						return { content: [{ type: "text", text: "Plugin available" }], details: undefined };
					},
				});
			},
		],
	});
	await h.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext() });
	await writeFile(join(h.tempDir, "evidence.txt"), "worker evidence");
});
afterEach(async () => {
	await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	h.cleanup();
	await rm(root, { recursive: true, force: true });
});
async function reload() {
	await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
	await h.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
}
function execute(name: string, args: Record<string, unknown> = {}) {
	return h.session
		.getToolDefinition(name)!
		.execute(name, args, undefined, undefined, h.session.extensionRunner.createToolContext(name, undefined));
}
async function begin() {
	h.setResponses([fauxAssistantMessage("Planning"), fauxAssistantMessage("Coordinating")]);
	await h.session.prompt("/swarm Check inputs");
	await vi.waitFor(() => expect(h.session.getLastAssistantText()).toBe("Coordinating"));
	await h.session.waitForIdle();
}

it("lets the coordinator read, write, edit, run commands and call plugins after explicit activation", async () => {
	await begin();
	await reload();
	await h.session.prompt("/swarm");
	h.setResponses([
		read(),
		call("write", { path: "report.txt", content: "initial" }),
		call("edit", { path: "report.txt", edits: [{ oldText: "initial", newText: "checked" }] }),
		call("bash", { command: "pwd" }),
		call("plugin_probe"),
		fauxAssistantMessage("Checked"),
		fauxAssistantMessage("Still open"),
	]);
	await h.session.prompt("Check the evidence directly");
	for (const name of ["read", "write", "edit", "bash", "plugin_probe"])
		expect(getToolResult(h, name).isError).toBe(false);
	expect(getMessageText(getToolResult(h, "read"))).toContain("worker evidence");
	expect(await readFile(join(h.tempDir, "report.txt"), "utf8")).toBe("checked");
	expect(getMessageText(getToolResult(h, "plugin_probe"))).toBe("Plugin available");
	const instructions = h.session.messages
		.flatMap((m) => (m.role === "system" ? [getSystemMessageText(m)] : []))
		.join("\n");
	expect(instructions).toContain("You may use every tool available in this session");
	expect(instructions).not.toContain("Never execute the work yourself");
	expect(instructions).not.toContain("Delegate every execution step");
	for (const toolName of ["read", "bash", "edit", "write", "bg_run", "web_search", "TaskExecute", "Agent"]) {
		expect(
			await h.session.extensionRunner.emitToolCall({
				type: "tool_call",
				toolCallId: "attempt",
				toolName,
				input: {},
			}),
		).toBeUndefined();
	}
});

it("keeps named worker tools usable without inheriting the coordinator role", async () => {
	await h.session.prompt("/swarm");
	let workerPrompt = "";
	let evidence = "";
	h.setResponses([
		call("Agent", { swarm: "reader", prompt: "Read evidence", run_in_background: false }),
		read(),
		({ messages }) => {
			workerPrompt = messages.flatMap((m) => (m.role === "system" ? [getSystemMessageText(m)] : [])).join("\n");
			evidence = getMessageText(messages.at(-1));
			return call("swarm_wait");
		},
		fauxAssistantMessage("Assigned"),
	]);
	await h.session.prompt("Delegate the evidence check");
	expect(getToolResult(h, "Agent").details).toMatchObject({ status: "waiting", swarm: "reader" });
	expect(evidence).toContain("worker evidence");
	expect(workerPrompt).not.toContain("<swarm_coordinator>");
});

it("keeps Swarm tools disabled until a user command, including direct tool and extension attempts", async () => {
	for (const name of swarmToolNames) expect(h.session.getActiveToolNames()).not.toContain(name);
	await expect(execute("swarm", { action: "title", title: "Implicit team" })).rejects.toThrow(/\/swarm/);
	await expect(execute("Agent", { swarm: "reader", prompt: "Read evidence" })).rejects.toThrow(/\/swarm/);
	await execute("TaskCreate", { subject: "Inspect", description: "Read evidence", agentType: "worker" });
	await expect(execute("TaskExecute", { task_ids: ["1"], swarm: true })).rejects.toThrow(/\/swarm/);
	for (const name of ["post_message", "swarm_recover", "swarm_status"])
		await expect(execute(name, name === "post_message" ? { text: "@reader inspect" } : {})).rejects.toThrow(
			/\/swarm/,
		);
	const runner = h.session.extensionRunner;
	await expect(runner.getCommand("swarm")!.handler("", runner.createCommandContext("extension"))).rejects.toThrow(
		/Only the user/,
	);
	h.setResponses([read(), fauxAssistantMessage("Ordinary answer")]);
	await h.session.prompt("Check inputs");
	expect(getToolResult(h, "read").isError).toBe(false);
	for (const name of swarmToolNames) expect(h.session.getActiveToolNames()).not.toContain(name);
	expect(
		h.session.messages.flatMap((m) => (m.role === "system" ? [getSystemMessageText(m)] : [])).join("\n"),
	).not.toContain("<swarm_coordinator>");
	await h.session.prompt("/swarm");
	for (const name of swarmToolNames) expect(h.session.getActiveToolNames()).toContain(name);
	expect((await execute("swarm_status")).details).toMatchObject({ head: 0 });
	expect(h.faux.state.callCount).toBe(2);
});

it("keeps ordinary Agent and TaskExecute delegation outside Swarm", async () => {
	h.setResponses([fauxAssistantMessage("Ordinary worker")]);
	expect((await execute("Agent", { prompt: "Read evidence", run_in_background: false })).details).toMatchObject({
		status: "completed",
	});
	await execute("TaskCreate", { subject: "Inspect", description: "Read evidence", agentType: "worker" });
	h.setResponses([fauxAssistantMessage("Task finished"), fauxAssistantMessage("Received")]);
	const batch = await execute("TaskExecute", { task_ids: ["1"] });
	const [{ agentId }] = JSON.parse(getMessageText(batch));
	await execute("get_subagent_result", { agent_id: agentId, wait: true });
	await h.session.waitForIdle();
	for (const name of swarmToolNames) expect(h.session.getActiveToolNames()).not.toContain(name);
	await expect(execute("swarm_status")).rejects.toThrow(/inactive/);
});

it("disables Swarm after reload and stop while retaining saved state for an explicit restart", async () => {
	await begin();
	await reload();
	for (const name of swarmToolNames) expect(h.session.getActiveToolNames()).not.toContain(name);
	await expect(execute("swarm", { action: "title", title: "Implicit restart" })).rejects.toThrow(/\/swarm/);
	h.setResponses([read(), fauxAssistantMessage("Read normally")]);
	await h.session.prompt("Another question");
	expect(h.session.getLastAssistantText()).toBe("Read normally");
	await h.session.prompt("/swarm");
	expect((await execute("swarm_status")).details).toMatchObject({ goal: { status: "active", text: "Check inputs" } });
	await h.session.prompt("/swarm stop");
	for (const name of swarmToolNames) expect(h.session.getActiveToolNames()).not.toContain(name);
	await expect(execute("Agent", { swarm: "late", prompt: "Restart" })).rejects.toThrow(/\/swarm/);
	await h.session.prompt("/swarm");
	expect((await execute("swarm_status")).details).toMatchObject({ goal: { status: "stopped" } });
});

it("preserves unfinished goal stages while allowing the coordinator's other tools", async () => {
	await begin();
	await execute("TaskCreate", { subject: "Acceptance", description: "Check outputs" });
	h.setResponses([
		call("TaskUpdate", { taskId: "1", status: "deleted" }),
		fauxAssistantMessage("Kept"),
		fauxAssistantMessage("Open"),
	]);
	await h.session.prompt("Record acceptance");
	expect(getToolResult(h, "TaskUpdate").isError).toBe(true);
	expect(getMessageText(getToolResult(h, "TaskUpdate"))).toContain("Keep the goal stage recorded");
});
