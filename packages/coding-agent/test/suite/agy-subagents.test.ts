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

vi.mock("../../src/extensions/subagents/agy-acp.ts", () => ({ runAgyAcp: vi.fn() }));

let directory: string;
let harness: Harness;

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "pie-agy-test-"));
	harness = await createHarness({
		extensionFactories: [tasksPlugin, createSubagentsExtension({ agentDir: directory })],
		sessionManager: SessionManager.create(directory, join(directory, "sessions")),
	});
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
	});

	it("passes only an explicit permission selection to agy and denies headless requests", async () => {
		const selected: Array<string | undefined> = [];
		vi.mocked(runAgyAcp).mockImplementation(async (options) => {
			selected.push(
				await options.requestPermission({
					title: "Write a file",
					detail: "src/example.ts",
					options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
				}),
			);
			return "end_turn";
		});
		await harness.session.bindExtensions({});
		await execute("Agent", { prompt: "Do work", subagent_type: "agy", run_in_background: false });
		expect(selected).toEqual([undefined]);
		const select = vi.fn(async () => "Allow once (allow)");
		await harness.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext({ select }) });
		await execute("Agent", { prompt: "Do work", subagent_type: "agy", run_in_background: false });
		expect(selected).toEqual([undefined, "allow"]);
		expect(select).toHaveBeenCalledWith(
			"agy: Write a file\nsrc/example.ts",
			["Allow once (allow)"],
			expect.objectContaining({ blockedKind: "permission", signal: expect.any(AbortSignal) }),
		);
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

	it("supports explicit stops and rejects steering while agy is running", async () => {
		const started = Promise.withResolvers<void>();
		vi.mocked(runAgyAcp).mockImplementation(async (options) => {
			started.resolve();
			await raceWithAbortSignal(new Promise<never>(() => {}), options.signal);
			return "end_turn";
		});
		await harness.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext() });
		harness.setResponses([fauxAssistantMessage("Parent handled stop")]);
		const result = await execute("Agent", { prompt: "Do work", subagent_type: "agy" });
		const record = result.details as SubagentRecord;
		await started.promise;
		await expect(execute("steer_subagent", { agent_id: record.id, message: "Focus" })).rejects.toThrow(
			"does not support steering",
		);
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
