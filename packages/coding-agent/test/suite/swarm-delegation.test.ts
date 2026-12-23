// Exercise the coordinator boundary through model-issued calls and real child forwarding.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, getSystemMessageText, type ToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createSubagentsExtension } from "../../src/extensions/subagents/index.ts";
import { createHarness, createTestUiContext, getMessageText, getToolResult, type Harness } from "./harness.ts";

let h: Harness;
let root: string;
const call = (name: string, args: ToolCall["arguments"]) =>
	fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const read = () => call("read", { path: "evidence.txt" });

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "pie-delegation-"));
	h = await createHarness({
		sessionManager: SessionManager.create(root, join(root, "sessions")),
		extensionFactories: [createSubagentsExtension({ agentDir: root })],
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

it("blocks direct execution on follow-ups and reload, but lets the assigned worker execute", async () => {
	h.setResponses([fauxAssistantMessage("Planning"), fauxAssistantMessage("Coordinating")]);
	await h.session.prompt("/swarm Check inputs");
	await vi.waitFor(() => expect(h.session.getLastAssistantText()).toBe("Coordinating"));
	await h.session.waitForIdle();
	await reload();
	let workerPrompt = "";
	let evidence = "";
	h.setResponses([
		read(),
		call("Agent", { swarm: "reader", prompt: "Read evidence", run_in_background: false }),
		read(),
		({ messages }) => {
			workerPrompt = messages.flatMap((m) => (m.role === "system" ? [getSystemMessageText(m)] : [])).join("\n");
			evidence = getMessageText(messages.at(-1));
			return call("swarm_wait", {});
		},
		fauxAssistantMessage("Assigned"),
	]);
	await h.session.prompt("Also check the evidence");
	expect(getToolResult(h, "read").isError).toBe(true);
	expect(getMessageText(getToolResult(h, "read"))).toContain("Delegate");
	expect(getToolResult(h, "Agent").details).toMatchObject({ status: "waiting", swarm: "reader" });
	expect(evidence).toContain("worker evidence");
	expect(workerPrompt).not.toContain("<swarm_coordinator>");
	const instructions = h.session.messages
		.flatMap((m) => (m.role === "system" ? [getSystemMessageText(m)] : []))
		.join("\n");
	expect(instructions).toContain("<swarm_coordinator>");
	expect(instructions).toContain("dispatch the work in the same turn");
	expect(instructions).toContain("Decide scope and permissions");
	expect(instructions).toContain("Never request confirmation unless the user explicitly requires it");
	for (const toolName of ["bash", "edit", "write", "bg_run", "web_search", "TaskExecute", "Agent"]) {
		expect(
			await h.session.extensionRunner.emitToolCall({
				type: "tool_call",
				toolCallId: "attempt",
				toolName,
				input: {},
			}),
		).toMatchObject({ block: true });
	}
	await h.session.prompt("/swarm stop");
	await reload();
	h.setResponses([read(), fauxAssistantMessage("Read directly")]);
	await h.session.prompt("Read normally");
	expect(getMessageText(getToolResult(h, "read"))).toContain("worker evidence");
});

it("leaves board browsing unrestricted and releases the coordinator after a blocked outcome", async () => {
	await h.session.prompt("/swarm");
	h.setResponses([read(), fauxAssistantMessage("Read normally")]);
	await h.session.prompt("ordinary question");
	expect(getMessageText(getToolResult(h, "read"))).toContain("worker evidence");
	h.setResponses([
		call("swarm", { action: "title", title: "Review" }),
		call("swarm_finish", { summary: "Incomplete", blocker: "Missing input" }),
		fauxAssistantMessage("Blocked"),
	]);
	await h.session.prompt("Start a team");
	expect(getToolResult(h, "swarm_finish").isError).toBe(false);
	await reload();
	h.setResponses([read(), fauxAssistantMessage("Read normally")]);
	await h.session.prompt("Another question");
	expect(getMessageText(getToolResult(h, "read"))).toContain("worker evidence");
});
