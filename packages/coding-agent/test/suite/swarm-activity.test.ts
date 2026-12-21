import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall, type ToolCall } from "@earendil-works/pi-ai";
import { stripTerminalSequences, type TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createBackgroundExtension } from "../../src/extensions/background/index.ts";
import { createSubagentsExtension, type SubagentRecord } from "../../src/extensions/subagents/index.ts";
import { SWARM_ACTIVITY, type SwarmActivity } from "../../src/extensions/subagents/swarm-activity.ts";
import tasksPlugin, { readTaskState } from "../../src/extensions/tasks/index.ts";
import { initTheme, theme } from "../../src/modes/interactive/theme/theme.ts";
import { createHarness, createTestUiContext, getMessageText, type Harness } from "./harness.ts";

let root: string;
let h: Harness;

function activities(manager = h.sessionManager) {
	return manager
		.getBranch()
		.flatMap((entry) =>
			entry.type === "custom" && entry.customType === SWARM_ACTIVITY ? [entry.data as SwarmActivity] : [],
		);
}

async function execute(name: string, args: Record<string, unknown> = {}) {
	const result = await h.session
		.getToolDefinition(name)!
		.execute(name, args, undefined, undefined, h.session.extensionRunner.createToolContext(name, undefined));
	return result.details;
}

async function launch(swarm?: string) {
	return (await execute("Agent", {
		swarm,
		prompt: "Check parser inputs",
		run_in_background: false,
	})) as SubagentRecord;
}

function call(name: string, args: ToolCall["arguments"] = {}) {
	return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "pie-swarm-activity-"));
	const sessionManager = SessionManager.create(root, join(root, "sessions"));
	// Start the session file without prompting the coordinator.
	sessionManager.appendMessage({ role: "user", content: "Review the parser", timestamp: Date.now() });
	h = await createHarness({
		extensionFactories: [
			tasksPlugin,
			createBackgroundExtension({ agentDir: root }),
			createSubagentsExtension({ agentDir: root }),
		],
		sessionManager,
	});
	await h.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext() });
});

afterEach(async () => {
	await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	h.cleanup();
	await rm(root, { recursive: true, force: true });
});

describe("Swarm activity", () => {
	it("records peer handoffs once without a coordinator turn or model-visible activity, even after reload", async () => {
		const projection = h.sessionManager.buildSessionProjection().messages;
		const messages = [...h.session.messages];
		const text = "@verifier check parser evidence #2";
		const post = () => call("post_message", { text, request_id: "parser-evidence" });
		const duplicates: boolean[] = [];
		const respond: FauxResponseFactory = ({ messages }) => {
			const last = messages.at(-1);
			if (last?.role === "toolResult" && last.toolName === "post_message") {
				duplicates.push(JSON.parse(getMessageText(last)).duplicate);
				return duplicates.length === 1 ? post() : fauxAssistantMessage("Handed off");
			}
			return last?.role === "toolResult" && last.toolName === "read_board"
				? call("swarm_wait", { since: JSON.parse(getMessageText(last)).lastReadSeq })
				: call("read_board");
		};
		h.setResponses([call("swarm_wait", { since: 1 }), post(), respond, respond, respond, respond]);
		const verifier = await launch("verifier");
		expect(verifier.status).toBe("waiting");
		expect((await launch("worker")).status).toBe("completed");
		expect(await execute("get_subagent_result", { agent_id: verifier.id, wait: true })).toMatchObject({
			status: "waiting",
		});
		expect(duplicates).toEqual([false, true]);
		expect(h.getPendingResponseCount()).toBe(0);
		const entries = activities();
		await execute("read_board");
		await execute("swarm_status");
		await execute("swarm", { action: "status" });
		expect(activities()).toEqual(entries);
		await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
		await h.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
		expect(activities()).toEqual(entries);
		const reopened = SessionManager.open(h.sessionManager.getSessionFile()!);
		expect(activities(reopened)).toEqual(entries);
		expect(reopened.buildSessionProjection().messages).toEqual(projection);
		expect(h.sessionManager.buildSessionProjection().messages).toEqual(projection);
		expect(h.session.messages).toEqual(messages);
		expect(h.eventsOfType("agent_start")).toHaveLength(0);
		expect(entries.filter((entry) => entry.action === "assigned")).toMatchObject([
			{ actor: "coordinator", targets: ["verifier"], seq: 1 },
			{ actor: "coordinator", targets: ["worker"], seq: 2 },
		]);
		expect(entries.filter((entry) => entry.action === "handoff")).toMatchObject([
			{ actor: "worker", targets: ["verifier"], text, seq: 3 },
		]);
		expect(entries).toContainEqual(expect.objectContaining({ action: "waiting", actor: "verifier" }));
		expect(entries).not.toContainEqual(expect.objectContaining({ action: "completed", actor: "verifier" }));
	});

	it("records a manual stop of a waiting member without completing it", async () => {
		h.setResponses([call("swarm_wait", { since: 1 })]);
		const worker = await launch("worker");
		expect(worker.status).toBe("waiting");
		expect(await execute("stop_subagent", { agent_id: worker.id })).toMatchObject({ status: "stopped" });
		expect(
			activities()
				.filter((entry) => entry.actor === "worker")
				.map((entry) => entry.action),
		).toEqual(["waiting", "stopped"]);
	});

	it("shows a member's automatic final report as one completion without a second handoff", async () => {
		const summary = "All parser inputs passed";
		h.setResponses([fauxAssistantMessage(summary), fauxAssistantMessage("Received report")]);
		expect((await launch("worker")).status).toBe("completed");
		await vi.waitFor(() => expect(h.session.getLastAssistantText()).toBe("Received report"));
		await h.session.waitForIdle();
		expect(activities().filter((entry) => entry.actor === "worker")).toMatchObject([
			{ action: "completed", text: expect.stringContaining(summary) },
		]);
	});

	it("surfaces successful writes and the public report without duplicating the model notification in the TUI", async () => {
		await h.session.bindExtensions({ mode: "tui", uiContext: createTestUiContext() });
		h.setResponses([
			call("write", { path: "feature.txt", content: "private raw payload" }),
			call("write", { path: "feature.txt", content: "second private payload" }),
			call("edit", { path: "absent.txt", edits: [{ oldText: "absent", newText: "missing" }] }),
			fauxAssistantMessage("Added parser coverage"),
			fauxAssistantMessage("Received"),
		]);
		expect((await launch("author")).status).toBe("completed");
		await vi.waitFor(() => expect(h.session.getLastAssistantText()).toBe("Received"));
		await h.session.waitForIdle();
		expect(activities()).toMatchObject([
			{ action: "assigned", actor: "coordinator", targets: ["author"] },
			{
				action: "completed",
				actor: "author",
				targets: ["coordinator"],
				seq: 2,
				text: "Added parser coverage",
				files: ["feature.txt"],
			},
		]);
		expect(h.eventsOfType("agent_start")).toHaveLength(1);
		const notices = h.session.messages.filter(
			(m) => m.role === "custom" && m.customType === "pie.swarm-notification",
		);
		expect(notices).toMatchObject([{ display: false }]);
		expect(h.session.extensionRunner.getEntryRenderer(SWARM_ACTIVITY)).toBeDefined();
		expect(
			h
				.eventsOfType("entry_appended")
				.filter((e) => e.entry.type === "custom" && e.entry.customType === SWARM_ACTIVITY),
		).toHaveLength(2);
	});

	it("announces changed objectives, validated plans and delivery outcomes without a model request", async () => {
		await execute("swarm", { action: "title", title: "Repair search" });
		await execute("swarm", { action: "title", title: "Repair search" });
		await expect(execute("swarm", { action: "plan", plan: {} })).rejects.toThrow();
		await execute("swarm", {
			action: "plan",
			plan: {
				goal: { title: "Repair search", line: "Index data" },
				tasks: { parser: "Tokenize input" },
				threads: [{ id: "index", title: "Indexing", goal: "Read input", tasks: ["parser"] }],
			},
		});
		await execute("swarm_finish", { summary: "Review pending", blocker: "Awaiting input" });
		expect(activities()).toMatchObject([
			{ action: "objective", text: "Repair search" },
			{ action: "plan", text: "Indexing · @parser" },
			{ action: "blocked", text: expect.stringContaining("Awaiting input") },
		]);
		expect(h.eventsOfType("agent_start")).toHaveLength(0);
	});

	it("links real session tasks, Swarm members, ordinary agents and BG jobs in the live command views", async () => {
		initTheme("dark");
		const ui = createTestUiContext();
		const overlays = vi.spyOn(ui, "custom");
		await h.session.bindExtensions({ mode: "tui", uiContext: ui });
		await execute("swarm", { action: "title", title: "Improve input handling" });
		for (const subject of ["Check edge cases", "Run smoke checks", "Read examples"])
			await execute("TaskCreate", { subject, description: "Task requirements", agentType: "worker" });
		h.setResponses([call("swarm_wait", { since: 1 }), fauxAssistantMessage("Reviewed examples")]);
		await execute("TaskExecute", { task_ids: ["1"], swarm: true });
		await execute("TaskOutput", { task_id: "1", block: true });
		await execute("Agent", {
			prompt: "Look at fixtures",
			description: "Examples",
			task_id: "3",
			run_in_background: false,
		});
		await execute("bg_run", {
			name: "Smoke",
			command: "printf smoke",
			taskId: "2",
			timeoutSeconds: 10,
			triggerOnCompletion: false,
		});
		await vi.waitFor(() =>
			expect(readTaskState(h.sessionManager).tasks.find((t) => t.id === "2")?.status).toBe("completed"),
		);
		for (const tab of ["overview", "graph"]) {
			await h.session.prompt(`/swarm ${tab}`);
			const factory = overlays.mock.calls.at(-1)![0];
			const view = await factory(
				{ terminal: { rows: 42 }, requestRender() {} } as TUI,
				theme,
				new KeybindingsManager(),
				() => {},
			);
			try {
				const text = view.render(112).map(stripTerminalSequences).join("\n");
				expect(text).toContain("Improve input handling");
				expect(text).toContain("@task-1");
				expect(text).toContain("Check edge cases");
				expect(text).not.toContain("printf smoke");
				if (tab === "overview") {
					expect(text).toContain("2/3 completed");
					expect(text).toContain("T1 Check edge cases [in progress]  @task-1");
					expect(text).toMatch(/@task-1\s+◷ waiting/);
					expect(text).toContain("Background · 2 jobs");
					expect(text).toContain("T2  BG Smoke  ✓ completed");
					expect(text).toContain("T3  Agent Examples  ✓ completed");
				} else {
					expect(text).toContain("BG Smoke [completed]");
					expect(text).toContain("Agent Examples [completed]");
					expect(text).toContain("└─ @task-1 [waiting]");
				}
			} finally {
				view.dispose?.();
			}
		}
		expect(h.eventsOfType("agent_start")).toHaveLength(0);
	});

	it("keeps human read marks across both Overview entry points without consuming a coordinator handoff", async () => {
		initTheme("dark");
		const ui = createTestUiContext();
		const overlays = vi.spyOn(ui, "custom");
		await h.session.bindExtensions({ mode: "tui", uiContext: ui });
		const open = async (command: string) => {
			await h.session.prompt(command);
			const factory = overlays.mock.calls.at(-1)![0];
			const view = await factory(
				{ terminal: { rows: 32 }, requestRender() {} } as TUI,
				theme,
				new KeybindingsManager(),
				() => {},
			);
			try {
				return view.render(108).map(stripTerminalSequences).join("\n");
			} finally {
				view.dispose?.();
			}
		};
		await execute("post_message", { text: "First report" });
		expect(await open("/swarm")).toContain("Posts · 1 · 0 unread");
		await execute("post_message", { text: "Second report" });
		await execute("post_message", { text: "Third report" });
		expect(await open("/swarm overview")).toContain("Posts · 3 · 1 unread");
		expect(await execute("read_board", { status: true })).toMatchObject({
			head: 3,
			members: [{ name: "coordinator", last_read_seq: 0 }],
		});
		expect(h.eventsOfType("agent_start")).toHaveLength(0);
	});

	it("does not record ordinary subagents", async () => {
		h.setResponses([fauxAssistantMessage("Checked parser inputs")]);
		expect((await launch()).status).toBe("completed");
		expect(activities()).toEqual([]);
	});
});
