// Reopen the on-disk state from before shutdown, including an unfinished member's task.
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createSubagentsExtension, type SubagentRecord } from "../../src/extensions/subagents/index.ts";
import tasksPlugin, { readTaskState } from "../../src/extensions/tasks/index.ts";
import { raceWithAbortSignal } from "../../src/utils/abort.ts";
import { createHarness, createTestUiContext, getMessageText, getToolResult, type Harness } from "./harness.ts";

it("leaves interrupted Swarm work idle until the coordinator resumes the named member after reopening", async () => {
	const root = await mkdtemp(join(tmpdir(), "pie-swarm-resume-"));
	const snapshot = join(root, "snapshot.jsonl");
	async function open(sessionManager: SessionManager) {
		const h = await createHarness({
			models: [{ id: "main" }, { id: "worker-model" }],
			extensionFactories: [tasksPlugin, createSubagentsExtension({ agentDir: root })],
			sessionManager,
		});
		await h.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext() });
		return h;
	}
	async function close(h: Harness) {
		await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		h.cleanup();
	}
	async function execute(h: Harness, name: string, args: Record<string, unknown>) {
		const ctx = h.session.extensionRunner.createToolContext(name, undefined);
		return (await h.session.getToolDefinition(name)!.execute(name, args, undefined, undefined, ctx)).details;
	}
	try {
		const original = SessionManager.create(root, join(root, "sessions"));
		original.appendMessage({ role: "user", content: "Check the parser", timestamp: Date.now() });
		const first = await open(original);
		await first.session.prompt("/swarm");
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let member: SubagentRecord;
		try {
			first.setResponses([
				async (_context, options) => {
					started.resolve();
					await raceWithAbortSignal(release.promise, options?.signal);
					return fauxAssistantMessage("unused");
				},
			]);
			await execute(first, "TaskCreate", { subject: "Parser", description: "Check inputs", agentType: "worker" });
			const run = (await execute(first, "Agent", {
				prompt: "Check empty input",
				swarm: "parser",
				model: "worker-model",
				task_id: "1",
				run_in_background: true,
			})) as SubagentRecord;
			await started.promise;
			member = (await execute(first, "get_subagent_result", { agent_id: run.id })) as SubagentRecord;
			expect(member.status).toBe("running");
			await copyFile(original.getSessionFile()!, snapshot);
			await copyFile(member.sessionFile!, join(root, "child.jsonl"));
		} finally {
			await close(first);
			release.resolve();
		}
		// Discard the graceful shutdown's final entries in the temporary fixture only.
		await copyFile(join(root, "child.jsonl"), member.sessionFile!);
		const resumed = await open(SessionManager.open(snapshot));
		try {
			expect(resumed.eventsOfType("agent_start")).toHaveLength(0);
			expect(await execute(resumed, "get_subagent_result", { agent_id: member.id })).toMatchObject({
				status: "interrupted",
			});
			expect(readTaskState(resumed.sessionManager).tasks[0].status).toBe("pending");
			await resumed.session.prompt("/swarm");
			expect(resumed.eventsOfType("agent_start")).toHaveLength(0);
			expect(await execute(resumed, "swarm_recover", {})).toMatchObject({ recovered: [] });
			let history = "";
			let modelId = "";
			const respond: FauxResponseFactory = ({ messages }, _options, _state, model) => {
				if (model.id === "main") return fauxAssistantMessage("已恢复 parser");
				history = messages.map(getMessageText).join("\n");
				modelId = model.id;
				return fauxAssistantMessage(fauxToolCall("swarm_wait", { since: 1 }), { stopReason: "toolUse" });
			};
			resumed.setResponses([
				fauxAssistantMessage(fauxToolCall("swarm_status", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage(fauxToolCall("swarm_recover", { member: "parser" }), { stopReason: "toolUse" }),
				respond,
				respond,
			]);
			await resumed.session.prompt("恢复中断的 parser，继续检查空输入");
			expect(getToolResult(resumed, "swarm_recover").details).toMatchObject({ recovered: ["parser"] });
			expect(await execute(resumed, "get_subagent_result", { agent_id: member.id, wait: true })).toMatchObject({
				status: "waiting",
				sessionFile: member.sessionFile,
				workspaceMode: "inherit",
				workspace: resumed.tempDir,
				taskId: "1",
			});
			expect(history).toContain("Check empty input");
			expect(modelId).toBe("worker-model");
			expect(readTaskState(resumed.sessionManager).tasks[0]).toMatchObject({
				status: "in_progress",
				owner: member.id,
			});
		} finally {
			await close(resumed);
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
