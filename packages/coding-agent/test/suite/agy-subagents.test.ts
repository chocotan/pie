import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { runAgyAcp } from "../../src/extensions/subagents/agy-acp.ts";
import { discoverAgentDefinitions } from "../../src/extensions/subagents/definitions.ts";
import { createSubagentsExtension, type SubagentRecord } from "../../src/extensions/subagents/index.ts";
import tasksPlugin, { readTaskState } from "../../src/extensions/tasks/index.ts";
import { raceWithAbortSignal } from "../../src/utils/abort.ts";
import { createHarness, createTestUiContext, getToolResult, type Harness } from "./harness.ts";

const acp = vi.hoisted(() => ({ start: vi.fn(), close: vi.fn(async () => {}) }));
vi.mock("../../src/extensions/subagents/agy-acp.ts", () => {
	const runAgyAcp = vi.fn();
	return {
		runAgyAcp,
		AgyAcpSession: class {
			constructor() {
				acp.start();
			}
			run = runAgyAcp;
			close = acp.close;
			closed = false;
		},
	};
});

let directory: string;
let harness: Harness;

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "pie-agy-test-"));
	harness = await createHarness({
		extensionFactories: [tasksPlugin, createSubagentsExtension({ agentDir: directory })],
		sessionManager: SessionManager.create(directory, join(directory, "sessions")),
	});
	acp.start.mockClear();
	acp.close.mockClear();
	vi.mocked(runAgyAcp).mockReset();
	vi.mocked(runAgyAcp).mockImplementation(async (options) => {
		options.onSession({ sessionId: options.resume ?? "agy-session", model: "agy-model", thinking: "high" });
		options.onUpdate({ kind: "thinking", text: "Inspecting the task" });
		options.onUpdate({ kind: "text", text: "agy result" });
		return "end_turn";
	});
});

afterEach(async () => {
	await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	harness.cleanup();
	rmSync(directory, { recursive: true, force: true });
	vi.useRealTimers();
});

function execute(name: string, args: Record<string, unknown>) {
	return harness.session
		.getToolDefinition(name)!
		.execute(
			`test-${name}`,
			args,
			undefined,
			undefined,
			harness.session.extensionRunner.createToolContext(`test-${name}`, undefined),
		);
}

describe("agy ACP subagents", () => {
	it("discovers agy and trusts project backend definitions only in a trusted project", () => {
		const cwd = join(directory, "project");
		mkdirSync(join(cwd, ".pie", "agents"), { recursive: true });
		writeFileSync(
			join(cwd, ".pie", "agents", "specialist.md"),
			`---\nname: specialist\ndescription: ACP specialist\nbackend: agy-acp\nmodel: custom-agy-model\n---\nInspect the task.\n`,
		);
		expect(discoverAgentDefinitions(cwd, directory, false).find((agent) => agent.name === "agy")).toMatchObject({
			backend: "agy-acp",
		});
		expect(discoverAgentDefinitions(cwd, directory, false).some((agent) => agent.name === "specialist")).toBe(false);
		expect(discoverAgentDefinitions(cwd, directory, true).find((agent) => agent.name === "specialist")).toMatchObject(
			{ backend: "agy-acp", model: "custom-agy-model" },
		);
		writeFileSync(
			join(cwd, ".pie", "agents", "specialist.md"),
			`---\nname: specialist\ndescription: ACP specialist\nbackend: agy-acp\ntools: []\n---\nInspect the task.\n`,
		);
		expect(() => discoverAgentDefinitions(cwd, directory, true)).toThrow("uses its own tools");
	});

	it("accepts agy model IDs, persists a transcript, and resumes the ACP session", async () => {
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage(
				fauxToolCall("Agent", {
					prompt: "Inspect files",
					subagent_type: "agy",
					model: "external-model",
					thinking: "high",
					run_in_background: false,
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Parent done"),
		]);
		await harness.session.prompt("Delegate to agy");
		const record = getToolResult(harness, "Agent").details as SubagentRecord;
		expect(record).toMatchObject({
			status: "completed",
			agent: "agy",
			model: "agy/agy-model",
			thinking: "high",
			acpSessionId: "agy-session",
			output: "agy result",
		});
		expect(record.maxTurns).toBeUndefined();
		expect(record.turns).toBeUndefined();
		expect(runAgyAcp).toHaveBeenCalledWith(
			expect.objectContaining({
				model: "external-model",
				thinking: "high",
				prompt: expect.stringContaining("Inspect files"),
			}),
		);
		const messages = SessionManager.open(record.sessionFile!)
			.getBranch()
			.filter((entry) => entry.type === "message");
		expect(messages).toHaveLength(2);
		expect(messages[1]).toMatchObject({
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "Inspecting the task" },
					{ type: "text", text: "agy result" },
				],
			},
		});
		expect(
			harness.sessionManager.getEntries().some((entry) => entry.type === "usage" && entry.kind === "subagent"),
		).toBe(false);
		const resumed = await execute("Agent", { resume: record.id, prompt: "Continue", run_in_background: false });
		expect(resumed.details).toMatchObject({ status: "completed", acpSessionId: "agy-session" });
		expect(runAgyAcp).toHaveBeenLastCalledWith(
			expect.objectContaining({ resume: "agy-session", model: undefined, thinking: undefined }),
		);
		await expect(
			execute("Agent", { resume: record.id, subagent_type: "worker", prompt: "Continue" }),
		).rejects.toThrow("Cannot resume an agy ACP session");
		expect(acp.start).toHaveBeenCalledOnce();
		expect(acp.close).not.toHaveBeenCalled();
		await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
		expect(acp.close).toHaveBeenCalledOnce();
	});

	it("steers the same live agy run through the tool and /agents and saves the messages in order", async () => {
		const release = Promise.withResolvers<void>();
		const steer = vi.fn();
		vi.mocked(runAgyAcp).mockImplementation(async (options) => {
			options.bindSteering(steer);
			options.onSession({ sessionId: "agy-session", model: "agy-model", thinking: "high" });
			options.onUpdate({ kind: "text", text: "Started" });
			await raceWithAbortSignal(release.promise, options.signal);
			options.onUpdate({ kind: "text", text: "Final answer" });
			return "end_turn";
		});
		const uiContext = createTestUiContext({
			select: async (title, choices) =>
				title === "Subagents" ? choices[0] : choices.find((choice) => choice === "Send steering"),
			input: async () => "Also run tests",
		});
		await harness.session.bindExtensions({ mode: "rpc", uiContext });
		harness.setResponses([fauxAssistantMessage("Parent received answer")]);
		await execute("TaskCreate", { subject: "Inspect files", description: "Inspect sources", agentType: "agy" });
		await execute("TaskExecute", { task_ids: ["1"] });
		const task = readTaskState(harness.sessionManager).tasks[0];
		const result = await execute("steer_subagent", { agent_id: task.owner, message: "Focus on errors" });
		expect(result.details).toMatchObject({ status: "running", acpSessionId: "agy-session" });
		const runner = harness.session.extensionRunner;
		await runner.getCommand("agents")!.handler("", runner.createCommandContext());
		expect(steer.mock.calls).toEqual([["Focus on errors"], ["Also run tests"]]);
		expect(runAgyAcp).toHaveBeenCalledOnce();
		expect(readTaskState(harness.sessionManager).tasks[0].status).toBe("in_progress");
		release.resolve();
		const final = await execute("get_subagent_result", { agent_id: task.owner, wait: true });
		expect(final.details).toMatchObject({ status: "completed", output: "Started\n\nFinal answer" });
		expect(readTaskState(harness.sessionManager).tasks[0].status).toBe("completed");
		const transcript = SessionManager.open((final.details as SubagentRecord).sessionFile!)
			.getBranch()
			.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
		expect(transcript).toMatchObject([
			{ role: "user", content: expect.stringContaining("Inspect sources") },
			{ role: "assistant", content: [{ type: "text", text: "Started" }] },
			{ role: "user", content: "Focus on errors" },
			{ role: "user", content: "Also run tests" },
			{ role: "assistant", content: [{ type: "text", text: "Final answer" }] },
		]);
		await expect(execute("steer_subagent", { agent_id: task.owner, message: "Late" })).rejects.toThrow("not running");
		await harness.session.waitForIdle();
	});

	it("delivers agy questions before completion and routes the parent's reply to that run", async () => {
		const release = Promise.withResolvers<void>();
		const steer = vi.fn();
		vi.mocked(runAgyAcp).mockImplementation(async (options) => {
			options.bindSteering(steer);
			await raceWithAbortSignal(release.promise, options.signal);
			return "end_turn";
		});
		await harness.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext() });
		const result = await execute("Agent", {
			prompt: "Inspect versions",
			description: "Version check",
			subagent_type: "agy",
		});
		const { id } = result.details as SubagentRecord;
		const { sendParentMessage } = vi.mocked(runAgyAcp).mock.calls[0][0];
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("steer_subagent", { agent_id: id, message: "Use v2" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Replied"),
			fauxAssistantMessage("Completed"),
		]);
		sendParentMessage("Which version?");
		await vi.waitFor(() => expect(steer).toHaveBeenCalledExactlyOnceWith("Use v2"));
		await harness.session.waitForIdle();
		expect(harness.session.messages.filter((entry) => entry.role === "custom")).toMatchObject([
			{
				customType: "pie.subagent-message",
				details: { agentId: id, agent: "agy", description: "Version check", message: "Which version?" },
			},
		]);
		release.resolve();
		await execute("get_subagent_result", { agent_id: id, wait: true });
		await harness.session.waitForIdle();
		expect(() => sendParentMessage("Late")).toThrow("no longer active");
	});

	it("rejects native turn limits before starting an agy process", async () => {
		await harness.session.bindExtensions({});
		await expect(execute("Agent", { prompt: "Do work", subagent_type: "agy", max_turns: 3 })).rejects.toThrow(
			"does not support max_turns",
		);
		expect(runAgyAcp).not.toHaveBeenCalled();
	});

	it("starts different tasks from one TaskExecute call in parallel", async () => {
		const release = Promise.withResolvers<void>();
		const bothStarted = Promise.withResolvers<void>();
		let running = 0;
		vi.mocked(runAgyAcp).mockImplementation(async (options) => {
			running++;
			if (running === 2) bothStarted.resolve();
			await raceWithAbortSignal(release.promise, options.signal);
			running--;
			return "end_turn";
		});
		await harness.session.bindExtensions({});
		await execute("TaskCreate", { subject: "First task", description: "Do first task", agentType: "agy" });
		await execute("TaskCreate", { subject: "Second task", description: "Do second task", agentType: "agy" });
		const run = execute("TaskExecute", { task_ids: ["1", "2"] });
		await bothStarted.promise;
		expect(running).toBe(2);
		expect(readTaskState(harness.sessionManager).tasks.map((task) => task.status)).toEqual([
			"in_progress",
			"in_progress",
		]);
		release.resolve();
		await run;
		expect(readTaskState(harness.sessionManager).tasks.map((task) => task.status)).toEqual([
			"completed",
			"completed",
		]);
	});

	it("keeps partial output and returns linked tasks to pending on timeout", async () => {
		const started = Promise.withResolvers<void>();
		vi.mocked(runAgyAcp).mockImplementation(async (options) => {
			options.onUpdate({ kind: "text", text: "Partial findings" });
			started.resolve();
			await raceWithAbortSignal(new Promise<never>(() => {}), options.signal);
			return "end_turn";
		});
		await harness.session.bindExtensions({});
		await execute("TaskCreate", { subject: "Inspect files", description: "Inspect source files", agentType: "agy" });
		vi.useFakeTimers();
		const run = execute("TaskExecute", { task_ids: ["1"], timeout_seconds: 5 });
		await started.promise;
		expect(readTaskState(harness.sessionManager).tasks[0].status).toBe("in_progress");
		await vi.advanceTimersByTimeAsync(5000);
		await run;
		expect(readTaskState(harness.sessionManager).tasks[0].status).toBe("pending");
		const result = await execute("TaskOutput", { task_id: "1", block: false });
		expect(result.isError).toBe(true);
		expect(result.details).toMatchObject({
			status: "error",
			error: "Subagent timed out after 5s",
			output: "Partial findings",
		});
	});

	it("supports explicit stops after steering an agy run", async () => {
		const started = Promise.withResolvers<void>();
		const steer = vi.fn();
		vi.mocked(runAgyAcp).mockImplementation(async (options) => {
			options.bindSteering(steer);
			started.resolve();
			await raceWithAbortSignal(new Promise<never>(() => {}), options.signal);
			return "end_turn";
		});
		await harness.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext() });
		harness.setResponses([fauxAssistantMessage("Parent handled stop")]);
		const result = await execute("Agent", { prompt: "Do work", subagent_type: "agy" });
		const record = result.details as SubagentRecord;
		await started.promise;
		await execute("steer_subagent", { agent_id: record.id, message: "Focus" });
		expect(steer).toHaveBeenCalledExactlyOnceWith("Focus");
		const stopped = await execute("stop_subagent", { agent_id: record.id });
		expect(stopped.details).toMatchObject({ status: "stopped" });
		await harness.session.waitForIdle();
	});

	it("does not mark an incomplete ACP response as a successful task", async () => {
		vi.mocked(runAgyAcp).mockResolvedValue("max_tokens");
		await harness.session.bindExtensions({});
		await execute("TaskCreate", { subject: "Inspect files", description: "Inspect source files", agentType: "agy" });
		await execute("TaskExecute", { task_ids: ["1"] });
		expect(readTaskState(harness.sessionManager).tasks[0].status).toBe("pending");
		expect((await execute("TaskOutput", { task_id: "1", block: false })).details).toMatchObject({
			status: "error",
			error: expect.stringContaining("max_tokens"),
		});
	});
});
