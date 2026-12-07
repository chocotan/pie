import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxToolCall,
	getSystemMessageText,
} from "@earendil-works/pi-ai";
import type { TUI } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { AgentSession } from "../../src/core/agent-session.ts";
import type { EventBus } from "../../src/core/event-bus.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createSubagentsExtension, type SubagentRecord } from "../../src/extensions/subagents/index.ts";
import tasksPlugin, {
	readTaskState,
	TASK_STATE_ENTRY,
	type TaskRecord,
	type TaskState,
	updateTask,
} from "../../src/extensions/tasks/index.ts";
import { keyHint, keyText } from "../../src/modes/interactive/components/keybinding-hints.ts";
import { initTheme, theme } from "../../src/modes/interactive/theme/theme.ts";
import { raceWithAbortSignal } from "../../src/utils/abort.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { createHarness, createTestUiContext, getMessageText, getToolResult } from "./harness.ts";

const task = (id: string, status: TaskRecord["status"] = "pending"): TaskRecord => ({
	id,
	subject: `Task ${id}`,
	description: "Verify the result",
	status,
	metadata: {},
	blockedBy: [],
});
const subagents = () => createSubagentsExtension({ agentDir: join(tmpdir(), `pie-test-${randomUUID()}`) });

describe("native tasks plugin", () => {
	it("restores only the active branch and returns detached state", () => {
		const manager = SessionManager.inMemory();
		const first = manager.appendCustomEntry(TASK_STATE_ENTRY, { nextId: 2, tasks: [task("1")] });
		manager.appendCustomEntry(TASK_STATE_ENTRY, { nextId: 3, tasks: [task("1"), task("2")] });
		manager.branch(first);
		const state = readTaskState(manager);
		expect(state.tasks.map((item) => item.id)).toEqual(["1"]);
		state.tasks[0].subject = "Changed";
		expect(readTaskState(manager).tasks[0].subject).toBe("Task 1");
	});
	it("rejects dependency cycles atomically and blocks progress until dependencies complete", () => {
		const original: TaskState = { nextId: 3, tasks: [task("1"), task("2")] };
		const linked = updateTask(original, { taskId: "2", addBlockedBy: ["1"] });
		expect(() => updateTask(linked, { taskId: "1", addBlockedBy: ["2"] })).toThrow("cycle");
		expect(() => updateTask(linked, { taskId: "2", status: "in_progress" })).toThrow("blocked");
		expect(original.tasks[1].blockedBy).toEqual([]);
		const unblocked = updateTask(linked, { taskId: "1", status: "completed" });
		expect(updateTask(unblocked, { taskId: "2", status: "in_progress" }).tasks[1].status).toBe("in_progress");
	});
	it("merges metadata, removes null keys, and removes deleted dependencies", () => {
		const original: TaskState = {
			nextId: 3,
			tasks: [
				{ ...task("1"), metadata: { old: 1 } },
				{ ...task("2"), blockedBy: ["1"] },
			],
		};
		const updated = updateTask(original, { taskId: "1", metadata: { old: null, new: 2 } });
		expect(updated.tasks[0].metadata).toEqual({ new: 2 });
		expect(updateTask(updated, { taskId: "1", status: "deleted" }).tasks).toEqual([task("2")]);
		expect(() => updateTask(original, { taskId: "missing" })).toThrow("Unknown task");
	});
	it("ignores a terminal result from a superseded task owner", async () => {
		let events!: EventBus;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					events = pi.events;
					tasksPlugin(pi);
				},
			],
		});
		try {
			await harness.session.bindExtensions({});
			harness.sessionManager.appendCustomEntry(TASK_STATE_ENTRY, {
				nextId: 2,
				tasks: [{ ...task("1", "in_progress"), owner: "new-run" }],
			});
			events.emit("pie.task-run", { taskId: "1", status: "completed", owner: "old-run" });
			expect(readTaskState(harness.sessionManager).tasks[0]).toMatchObject({
				status: "in_progress",
				owner: "new-run",
			});
			events.emit("pie.task-run", { taskId: "1", status: "completed", owner: "new-run" });
			expect(readTaskState(harness.sessionManager).tasks[0].status).toBe("completed");
		} finally {
			harness.cleanup();
		}
	});

	it("hides an empty Todo panel and preserves dismissal through task updates", async () => {
		initTheme("dark");
		const harness = await createHarness({ extensionFactories: [tasksPlugin] });
		const setWidget = vi.fn();
		try {
			await harness.session.bindExtensions({ mode: "tui", uiContext: createTestUiContext({ setWidget }) });
			expect(setWidget.mock.calls.every((call) => call[1] === undefined)).toBe(true);
			const ctx = harness.session.extensionRunner.createToolContext("todo-ui", undefined);
			const create = harness.session.getToolDefinition("TaskCreate")!;
			const update = harness.session.getToolDefinition("TaskUpdate")!;
			await create.execute("create-1", { subject: "First task", description: "Details" }, undefined, undefined, ctx);
			const ui = { terminal: { rows: 24 }, requestRender: vi.fn() } as unknown as TUI;
			const panel = setWidget.mock.calls.at(-1)![1](ui, theme);
			expect(stripAnsi(panel.render(40).join("\n"))).toContain("First task");
			await update.execute("delete-1", { taskId: "1", status: "deleted" }, undefined, undefined, ctx);
			expect(setWidget.mock.calls.at(-1)![1]).toBeUndefined();
			await create.execute(
				"create-2",
				{ subject: "Second task", description: "Details" },
				undefined,
				undefined,
				ctx,
			);
			const secondPanel = setWidget.mock.calls.at(-1)![1](ui, theme);
			secondPanel.render(40);
			secondPanel.handleMouse({
				type: "click",
				button: "left",
				x: 36,
				y: 0,
				screenX: 36,
				screenY: 0,
				width: 40,
				height: 24,
				shift: false,
				alt: false,
				ctrl: false,
				clickCount: 1,
			});
			await update.execute("update-2", { taskId: "2", status: "in_progress" }, undefined, undefined, ctx);
			expect(setWidget.mock.calls.at(-1)![1]).toBeUndefined();
			await update.execute("delete-2", { taskId: "2", status: "deleted" }, undefined, undefined, ctx);
			await create.execute("create-3", { subject: "Third task", description: "Details" }, undefined, undefined, ctx);
			expect(setWidget.mock.calls.at(-1)![1]).toBeUndefined();
			await harness.session.extensionRunner
				.getCommand("tasks")!
				.handler("", harness.session.extensionRunner.createCommandContext());
			expect(setWidget.mock.calls.at(-1)![1]).toBeTypeOf("function");
		} finally {
			harness.cleanup();
		}
	});
	it("registers usable CRUD tools without duplicating Todo in composer widgets", async () => {
		const harness = await createHarness({ extensionFactories: [tasksPlugin] });
		const setWidget = vi.fn();
		try {
			await harness.session.bindExtensions({ uiContext: createTestUiContext({ setWidget }) });
			harness.setResponses([
				fauxAssistantMessage(
					fauxToolCall("TaskCreate", {
						subject: "Add tests",
						description: "Test a real state transition",
						activeForm: "Adding tests",
					}),
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage(fauxToolCall("TaskUpdate", { taskId: "1", status: "in_progress" }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage(fauxToolCall("TaskGet", { taskId: "1" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("Track the work");
			expect(getToolResult(harness, "TaskGet").isError).toBe(false);
			expect(readTaskState(harness.sessionManager).tasks[0].status).toBe("in_progress");
			expect(setWidget).not.toHaveBeenCalled();
			expect(readTaskState(harness.sessionManager).tasks[0].subject).toBe("Add tests");
		} finally {
			harness.cleanup();
		}
	});
	it("opens clicked Todo details in an overlay without appending a JSON chat message", async () => {
		initTheme("dark");
		const harness = await createHarness({ extensionFactories: [tasksPlugin] });
		const setWidget = vi.fn();
		const uiContext = createTestUiContext({ setWidget });
		const custom = vi.spyOn(uiContext, "custom");
		try {
			harness.sessionManager.appendCustomEntry(TASK_STATE_ENTRY, {
				nextId: 2,
				tasks: [{ ...task("1"), metadata: { priority: "high", checks: { passed: 3 } } }],
			});
			await harness.session.bindExtensions({ mode: "tui", uiContext });
			const tui = { terminal: { rows: 24 }, requestRender: vi.fn() } as unknown as TUI;
			const panel = setWidget.mock.calls.at(-1)![1](tui, theme);
			panel.render(80);
			panel.handleMouse({
				type: "click",
				button: "left",
				x: 3,
				y: 1,
				screenX: 3,
				screenY: 1,
				width: 80,
				height: 24,
				shift: false,
				alt: false,
				ctrl: false,
				clickCount: 1,
			});
			expect(custom).toHaveBeenCalledOnce();
			const [factory, options] = custom.mock.calls[0];
			expect(options).toMatchObject({ overlay: true, overlayOptions: { maxHeight: "80%" } });
			const detail = await factory(tui, theme, new KeybindingsManager(), vi.fn());
			const lines = detail.render(60).map(stripAnsi);
			expect(lines).toHaveLength(19);
			expect(lines.join("\n")).toContain("Verify the result");
			expect(lines.join("\n")).toContain("priority: high");
			expect(lines.join("\n")).toContain('"passed": 3');
			expect(
				harness.session.messages.some(
					(message) => message.role === "custom" && message.customType === "pie.task-detail",
				),
			).toBe(false);
		} finally {
			harness.cleanup();
		}
	});
});

describe("native subagents plugin", () => {
	it.each([
		{ toolName: "Agent", timeoutSeconds: 1800 },
		{ toolName: "TaskExecute", timeoutSeconds: 5 },
	])("cancels a stalled tool at the $toolName deadline", async ({ toolName, timeoutSeconds }) => {
		const reading = Promise.withResolvers<AbortSignal | undefined>();
		const never = new Promise<never>(() => {});
		const harness = await createHarness({
			extensionFactories: [tasksPlugin, subagents()],
			tools: [
				{
					name: "read",
					label: "Read",
					description: "Read a file",
					parameters: Type.Object({}),
					async execute(_id, _args, signal) {
						reading.resolve(signal);
						return raceWithAbortSignal(never, signal);
					},
				},
			],
		});
		vi.useFakeTimers();
		try {
			await harness.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext() });
			harness.sessionManager.appendCustomEntry(TASK_STATE_ENTRY, {
				nextId: 2,
				tasks: [{ ...task("1"), agentType: "worker" }],
			});
			const response: FauxResponseFactory = (context) => {
				const system = context.messages.find((message) => message.role === "system");
				return system?.role === "system" &&
					getSystemMessageText(system).includes("You are an isolated worker subagent")
					? fauxAssistantMessage([{ type: "text", text: "Partial findings" }, fauxToolCall("read", {})], {
							stopReason: "toolUse",
						})
					: fauxAssistantMessage("Parent is waiting");
			};
			harness.setResponses([
				fauxAssistantMessage(
					fauxToolCall(
						toolName,
						toolName === "Agent"
							? { prompt: "Read a file", run_in_background: false }
							: { task_ids: ["1"], timeout_seconds: timeoutSeconds },
					),
					{ stopReason: "toolUse" },
				),
				response,
				response,
			]);
			const run = harness.session.prompt("Delegate a stalled read");
			const signal = await reading.promise;
			if (toolName === "TaskExecute") {
				await run;
				harness.setResponses([fauxAssistantMessage("The parent handled the timeout")]);
			}
			await vi.advanceTimersByTimeAsync(timeoutSeconds * 1000 - 1);
			expect(signal?.aborted).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(signal?.aborted).toBe(true);
			await run;
			const expected = {
				status: "error",
				error: `Subagent timed out after ${timeoutSeconds}s`,
				output: "Partial findings",
			};
			if (toolName === "Agent") {
				const result = getToolResult(harness, "Agent");
				expect(result.isError).toBe(true);
				expect(result.details).toMatchObject(expected);
				expect(getMessageText(result)).toContain(expected.error);
			} else {
				await harness.session.waitForIdle();
				expect(readTaskState(harness.sessionManager).tasks[0].status).toBe("pending");
				const notice = harness.session.messages.find(
					(message) => message.role === "custom" && message.customType === "pie.subagent-completion",
				);
				expect(notice).toMatchObject({ details: expected });
				expect(getMessageText(notice)).toContain(expected.error);
				expect(harness.session.getLastAssistantText()).toBe("The parent handled the timeout");
			}
		} finally {
			await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			vi.useRealTimers();
			harness.cleanup();
		}
	});

	it.each(["Agent", "TaskExecute"])("wraps up %s at the turn limit instead of aborting", async (toolName) => {
		const abort = vi.spyOn(AgentSession.prototype, "abort");
		const read = vi.fn(async () => ({
			content: [{ type: "text" as const, text: "file contents" }],
			details: undefined,
		}));
		const harness = await createHarness({
			extensionFactories: [tasksPlugin, subagents()],
			tools: [
				{ name: "read", label: "Read", description: "Read a file", parameters: Type.Object({}), execute: read },
			],
		});
		try {
			await harness.session.bindExtensions({});
			harness.sessionManager.appendCustomEntry(TASK_STATE_ENTRY, {
				nextId: 2,
				tasks: [{ ...task("1"), agentType: "worker" }],
			});
			const response: FauxResponseFactory = (context) => {
				const system = context.messages.find((message) => message.role === "system");
				if (
					system?.role !== "system" ||
					!getSystemMessageText(system).includes("You are an isolated worker subagent")
				)
					return fauxAssistantMessage("Parent done");
				const wrappingUp = context.messages.some(
					(message) => message.role === "user" && getMessageText(message).includes("turn limit"),
				);
				return wrappingUp
					? fauxAssistantMessage("Wrapped up findings")
					: fauxAssistantMessage([{ type: "text", text: "Partial findings" }, fauxToolCall("read", {})], {
							stopReason: "toolUse",
						});
			};
			harness.setResponses([
				fauxAssistantMessage(
					fauxToolCall(
						toolName,
						toolName === "Agent"
							? { prompt: "Read a file", max_turns: 1, run_in_background: false }
							: { task_ids: ["1"], max_turns: 1 },
					),
					{ stopReason: "toolUse" },
				),
				response,
				response,
				response,
				response,
			]);
			await harness.session.prompt("Delegate a file read");
			const ctx = harness.session.extensionRunner.createToolContext("limit-test", undefined);
			const result =
				toolName === "Agent"
					? getToolResult(harness, "Agent")
					: await harness.session
							.getToolDefinition("TaskOutput")!
							.execute("output", { task_id: "1" }, undefined, undefined, ctx);
			if (toolName === "TaskExecute")
				expect(readTaskState(harness.sessionManager).tasks[0].status).toBe("completed");
			expect(result.isError).toBe(false);
			expect(result.details).toMatchObject({
				status: "completed",
				stopReason: "Subagent wrapped up at turn limit",
				turns: 2,
				maxTurns: 1,
			});
			expect((result.details as SubagentRecord).error).toBeUndefined();
			expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("Wrapped up findings") }]);
			expect(abort).not.toHaveBeenCalled();
			expect(read).toHaveBeenCalledOnce();
		} finally {
			abort.mockRestore();
			harness.cleanup();
		}
	});
	it("still delivers the automatic background notification after the wrap-up grace window", async () => {
		const harness = await createHarness({
			extensionFactories: [subagents()],
			tools: [
				{
					name: "read",
					label: "Read",
					description: "Read a file",
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "file contents" }], details: undefined }),
				},
			],
		});
		const response: FauxResponseFactory = (context) => {
			const system = context.messages.find((message) => message.role === "system");
			return system?.role === "system" &&
				getSystemMessageText(system).includes("You are an isolated worker subagent")
				? fauxAssistantMessage(fauxToolCall("read", {}), { stopReason: "toolUse" })
				: fauxAssistantMessage("Parent done");
		};
		try {
			await harness.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext() });
			harness.setResponses([
				fauxAssistantMessage(
					fauxToolCall("Agent", { prompt: "Read a file", max_turns: 1, run_in_background: true }),
					{ stopReason: "toolUse" },
				),
				...Array.from({ length: 14 }, () => response),
			]);
			await harness.session.prompt("Delegate in the background");
			const record = getToolResult(harness, "Agent").details as SubagentRecord;
			await harness.session
				.getToolDefinition("get_subagent_result")!
				.execute(
					"join",
					{ agent_id: record.id, wait: true },
					undefined,
					undefined,
					harness.session.extensionRunner.createToolContext("join", undefined),
				);
			await harness.session.waitForIdle();
			expect(
				harness.session.messages.find(
					(message) => message.role === "custom" && message.customType === "pie.subagent-completion",
				),
			).toMatchObject({
				content: expect.stringContaining("Subagent turn limit reached"),
				details: { status: "stopped", stopReason: "Subagent turn limit reached", turns: 11 },
			});
			const notification = harness.session.messages.find(
				(message) => message.role === "custom" && message.customType === "pie.subagent-completion",
			);
			if (!notification || notification.role !== "custom") throw new Error("Missing subagent notification");
			initTheme("dark");
			const renderer = harness.session.extensionRunner.getMessageRenderer(notification.customType)!;
			const rendered = renderer(notification, { expanded: false, outputPad: 1, keyText, keyHint }, theme)!.render(
				80,
			);
			expect(stripAnsi(rendered.join("\n"))).toContain("Subagent · stopped");
			expect(stripAnsi(rendered.join("\n"))).toContain("Subagent turn limit reached");
			expect(stripAnsi(rendered.join("\n"))).not.toContain("pie.subagent-completion");
		} finally {
			harness.cleanup();
		}
	});
	it("keeps provider failures classified as execution errors after retrying", async () => {
		const harness = await createHarness({
			extensionFactories: [subagents()],
			settings: { retry: { enabled: false } },
		});
		vi.useFakeTimers();
		try {
			await harness.session.bindExtensions({});
			harness.setResponses(
				Array.from({ length: 6 }, () =>
					fauxAssistantMessage("", { stopReason: "error", errorMessage: "Invalid API key" }),
				),
			);
			const run = harness.session
				.getToolDefinition("Agent")!
				.execute(
					"failed",
					{ prompt: "Return a result", max_turns: 1, run_in_background: false },
					undefined,
					undefined,
					harness.session.extensionRunner.createToolContext("failure-test", undefined),
				);
			await vi.advanceTimersByTimeAsync(31_000);
			const result = await run;
			expect(result.isError).toBe(true);
			expect(result.details).toMatchObject({
				status: "error",
				error: "Subagent failed after 5 retries: Invalid API key",
			});
			expect((result.details as SubagentRecord).stopReason).toBeUndefined();
		} finally {
			vi.useRealTimers();
			harness.cleanup();
		}
	});
	it("retries a transient subagent failure and returns the recovered result", async () => {
		const harness = await createHarness({ extensionFactories: [subagents()] });
		vi.useFakeTimers();
		try {
			await harness.session.bindExtensions({});
			harness.setResponses([
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "network jitter" }),
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "network jitter" }),
				fauxAssistantMessage("Recovered result"),
			]);
			const run = harness.session
				.getToolDefinition("Agent")!
				.execute(
					"recovered",
					{ prompt: "Return a result", max_turns: 5, run_in_background: false },
					undefined,
					undefined,
					harness.session.extensionRunner.createToolContext("retry-test", undefined),
				);
			await vi.advanceTimersByTimeAsync(1_000);
			await vi.advanceTimersByTimeAsync(2_000);
			const result = await run;
			expect(result.isError).toBe(false);
			expect(result.details).toMatchObject({ status: "completed", output: "Recovered result" });
			expect((result.details as SubagentRecord).error).toBeUndefined();
		} finally {
			vi.useRealTimers();
			harness.cleanup();
		}
	});
	it("allows a new delegation after tree navigation is cancelled", async () => {
		const harness = await createHarness({
			extensionFactories: [
				subagents(),
				(pi) => {
					pi.on("session_before_tree", () => ({ cancel: true }));
				},
			],
		});
		try {
			await harness.session.bindExtensions({});
			const result = await harness.session.extensionRunner.emit({
				type: "session_before_tree",
				preparation: {
					targetId: "target",
					oldLeafId: null,
					commonAncestorId: null,
					entriesToSummarize: [],
					userWantsSummary: false,
				},
				signal: new AbortController().signal,
			});
			expect(result?.cancel).toBe(true);
			harness.setResponses([fauxAssistantMessage("child after cancelled navigation")]);
			const tool = harness.session.getToolDefinition("Agent")!;
			const output = await tool.execute(
				"after-tree",
				{ prompt: "Return a result", run_in_background: false },
				undefined,
				undefined,
				harness.session.extensionRunner.createToolContext("after-tree", undefined),
			);
			expect((output.details as SubagentRecord).status).toBe("completed");
		} finally {
			harness.cleanup();
		}
	});
	it("restores an interrupted branch task to pending", async () => {
		const harness = await createHarness({ extensionFactories: [tasksPlugin, subagents()] });
		try {
			await harness.session.bindExtensions({});
			harness.sessionManager.appendCustomEntry(TASK_STATE_ENTRY, {
				nextId: 2,
				tasks: [{ ...task("1", "in_progress"), owner: "old-run", agentType: "worker" }],
			});
			harness.sessionManager.appendCustomEntry("pie.subagent", {
				id: "old-run",
				agent: "worker",
				prompt: "Old task",
				description: "Old task",
				status: "running",
				model: "faux/faux-1",
				thinking: "off",
				startedAt: 1,
				output: "",
				taskId: "1",
			});
			await harness.session.extensionRunner.emit({
				type: "session_tree",
				newLeafId: harness.sessionManager.getLeafId(),
				oldLeafId: null,
			});
			expect(readTaskState(harness.sessionManager).tasks[0].status).toBe("pending");
			const entry = harness.sessionManager
				.getBranch()
				.findLast((item) => item.type === "custom" && item.customType === "pie.subagent");
			expect(entry?.type === "custom" ? entry.data : undefined).toMatchObject({
				status: "interrupted",
				taskId: "1",
			});
		} finally {
			harness.cleanup();
		}
	});
	it("uses an isolated foreground session and accounts usage once", async () => {
		const harness = await createHarness({ extensionFactories: [subagents()] });
		const setWidget = vi.fn();
		try {
			await harness.session.bindExtensions({ mode: "tui", uiContext: createTestUiContext({ setWidget }) });
			harness.setResponses([
				fauxAssistantMessage(
					fauxToolCall("Agent", {
						prompt: "Return a bounded result",
						description: "Inspect auth flow",
						max_turns: 1,
						run_in_background: false,
					}),
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("child result"),
				fauxAssistantMessage("parent done"),
			]);
			await harness.session.prompt("Delegate");
			const result = getToolResult(harness, "Agent");
			const record = result.details as SubagentRecord;
			expect(result.isError).toBe(false);
			expect(record.status).toBe("completed");
			expect(record.turns).toBe(1);
			expect(record.maxTurns).toBe(1);
			expect(record.output).toBe("child result");
			initTheme("dark");
			const factory = setWidget.mock.calls.at(-1)![1];
			const rows = factory({ terminal: { rows: 24 }, requestRender: vi.fn() } as unknown as TUI, theme)
				.render(80)
				.map(stripAnsi);
			expect(rows.join("\n")).toContain("Inspect auth flow");
			expect(rows[0]).toContain("Background");
			expect(record.model).toBe(`${harness.getModel().provider}/${harness.getModel().id}`);
			expect(harness.session.getSessionStats().assistantMessages).toBe(2);
			expect(
				harness.sessionManager.getEntries().filter((entry) => entry.type === "usage" && entry.kind === "subagent"),
			).toHaveLength(1);
		} finally {
			harness.cleanup();
		}
	});
	it("rejects unknown agents before starting work", async () => {
		const harness = await createHarness({ extensionFactories: [subagents()] });
		try {
			await harness.session.bindExtensions({});
			harness.setResponses([
				fauxAssistantMessage(
					fauxToolCall("Agent", { prompt: "Do work", subagent_type: "missing", run_in_background: false }),
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("Delegate");
			expect(getToolResult(harness, "Agent").isError).toBe(true);
			expect(
				harness.sessionManager
					.getEntries()
					.filter((entry) => entry.type === "custom" && entry.customType === "pie.subagent"),
			).toHaveLength(0);
		} finally {
			harness.cleanup();
		}
	});
	it("wakes the parent about a stalled unlimited subagent and leaves it running", async () => {
		const harness = await createHarness({
			extensionFactories: [tasksPlugin, subagents()],
			settings: { retry: { enabled: false } },
		});
		let started!: () => void;
		const childStarted = new Promise<void>((resolve) => {
			started = resolve;
		});
		const never = new Promise<ReturnType<typeof fauxAssistantMessage>>(() => {});
		const response: FauxResponseFactory = async (context, options) => {
			const system = context.messages.find((message) => message.role === "system");
			if (
				system?.role === "system" &&
				getSystemMessageText(system).includes("You are an isolated worker subagent")
			) {
				started();
				return raceWithAbortSignal(never, options?.signal);
			}
			return fauxAssistantMessage("parent done");
		};
		vi.useFakeTimers();
		try {
			await harness.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext() });
			harness.sessionManager.appendCustomEntry(TASK_STATE_ENTRY, {
				nextId: 2,
				tasks: [{ ...task("1"), agentType: "worker" }],
			});
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("TaskExecute", { task_ids: ["1"], timeout_seconds: 0 }), {
					stopReason: "toolUse",
				}),
				response,
				response,
				response,
			]);
			await harness.session.prompt("Execute task");
			await childStarted;
			const agentId = readTaskState(harness.sessionManager).tasks[0].owner;
			expect(agentId).toBeDefined();
			const ctx = harness.session.extensionRunner.createToolContext("stall-test", undefined);
			const waiting = [
				harness.session
					.getToolDefinition("get_subagent_result")!
					.execute("agent-wait", { agent_id: agentId, wait: true }, undefined, undefined, ctx),
				harness.session
					.getToolDefinition("TaskOutput")!
					.execute("task-wait", { task_id: "1", timeout: 600_000 }, undefined, undefined, ctx),
			];
			harness.setResponses([
				(context) => {
					const text = context.messages.map(getMessageText).join("\n");
					expect(text).toContain("no model or tool progress for 300 seconds while waiting for the model");
					return fauxAssistantMessage(fauxToolCall("TaskOutput", { task_id: "1", block: false }), {
						stopReason: "toolUse",
					});
				},
				fauxAssistantMessage("Parent inspected the subagent"),
			]);
			await vi.advanceTimersByTimeAsync(299_999);
			expect(harness.session.getLastAssistantText()).toBe("parent done");
			await vi.advanceTimersByTimeAsync(1);
			await harness.session.waitForIdle();
			expect(harness.session.getLastAssistantText()).toBe("Parent inspected the subagent");
			expect(getToolResult(harness, "TaskOutput").details).toMatchObject({ status: "running" });
			for (const result of await Promise.all(waiting)) {
				expect(result.details).toMatchObject({ status: "running" });
				expect(getMessageText(result)).toContain("The run is still active");
			}
			await vi.advanceTimersByTimeAsync(1_501_000);
			expect(readTaskState(harness.sessionManager).tasks[0].status).toBe("in_progress");
			expect(
				harness.session.messages.filter((m) => m.role === "custom" && m.customType === "pie.subagent-stalled"),
			).toHaveLength(1);
			harness.setResponses([fauxAssistantMessage("Parent handled the stop")]);
			const stop = harness.session.getToolDefinition("TaskStop")!;
			const result = await stop.execute("stop", { task_id: "1" }, undefined, undefined, ctx);
			expect((result.details as SubagentRecord).status).toBe("stopped");
			expect((result.details as SubagentRecord).description).toBe("Task 1");
			expect(readTaskState(harness.sessionManager).tasks[0].status).toBe("pending");
			await harness.session.waitForIdle();
		} finally {
			await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			vi.useRealTimers();
			harness.cleanup();
		}
	});
});
