import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxToolCall,
	getSystemMessageText,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../../src/core/agent-session.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createSubagentsExtension, type SubagentRecord } from "../../src/extensions/subagents/index.ts";
import { SwarmBoard } from "../../src/extensions/subagents/swarm-board.ts";
import { createHarness, createTestUiContext, getMessageText, type Harness } from "./harness.ts";

let directory: string;
let agentDir: string;
let harness: Harness;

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

function currentRecord(id: string): SubagentRecord {
	let record: SubagentRecord | undefined;
	for (const entry of harness.sessionManager.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== "pie.subagent") continue;
		const candidate = entry.data as SubagentRecord;
		if (candidate.id === id) record = candidate;
	}
	if (!record) throw new Error(`Missing subagent record: ${id}`);
	return record;
}

function isWorker(context: Parameters<FauxResponseFactory>[0]): boolean {
	const system = context.messages.find((message) => message.role === "system");
	return system?.role === "system" && getSystemMessageText(system).includes("You are Swarm member worker");
}

async function startWorker(): Promise<string> {
	const result = await execute("Agent", {
		prompt: "Investigate and report through the board",
		subagent_type: "worker",
		swarm: "worker",
		run_in_background: true,
	});
	return (result.details as SubagentRecord).id;
}

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "pie-swarm-subagents-test-"));
	agentDir = join(directory, "agent");
	harness = await createHarness({
		extensionFactories: [createSubagentsExtension({ agentDir })],
		sessionManager: SessionManager.create(directory, join(directory, "sessions")),
	});
	await harness.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext() });
});

afterEach(async () => {
	await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	harness.cleanup();
	vi.restoreAllMocks();
	await rm(directory, { recursive: true, force: true });
});

describe("Swarm subagent lifecycle", () => {
	it("starts coordination from the objective, but viewing the board never prompts the model", async () => {
		const runner = harness.session.extensionRunner;
		const command = runner.getCommand("swarm")!;
		harness.setResponses([fauxAssistantMessage("Coordinating")]);
		await command.handler("Verify pagination", runner.createCommandContext());
		const directory = join(agentDir, "swarm", harness.sessionManager.getSessionId());
		const agent_id = (await SwarmBoard.open(directory)).getMember("coordinator")!.agent_id!;
		const joinLead = () => execute("get_subagent_result", { agent_id, wait: true });
		expect((await joinLead()).details).toMatchObject({
			agent: "coordinator",
			swarm: "coordinator",
			output: "Coordinating",
			status: "completed",
		});
		const lead = currentRecord(agent_id);
		const transcript = SessionManager.open(lead.sessionFile!);
		expect(transcript.getHeader()?.parentSession).toBe(harness.sessionManager.getSessionFile());
		expect(transcript.buildSessionContext().messages.map(getMessageText).join("\n")).toContain("Verify pagination");
		expect(harness.session.messages.map(getMessageText).join("\n")).not.toContain("swarm_status");
		expect(
			harness.session.messages.filter((m) => m.role === "custom" && m.customType === "pie.swarm-report"),
		).toHaveLength(1);
		expect((await SwarmBoard.open(directory)).head).toBe(0);
		await command.handler("board", runner.createCommandContext());
		expect(harness.eventsOfType("agent_start")).toHaveLength(0);
		harness.setResponses([fauxAssistantMessage("Continuing")]);
		await command.handler("Include the last page", runner.createCommandContext());
		expect((await joinLead()).details).toMatchObject({
			id: agent_id,
			sessionFile: lead.sessionFile,
			output: "Continuing",
		});
		expect(SessionManager.open(harness.sessionManager.getSessionFile()!).getSessionId()).toBe(
			harness.sessionManager.getSessionId(),
		);
	});

	it("releases all four slots while parked and coalesces a duplicate broadcast", async () => {
		const responses: FauxResponseFactory = ({ messages }) => {
			const last = messages.at(-1);
			if (last?.role === "toolResult" && last.toolName === "read_board") {
				const { lastReadSeq } = JSON.parse(getMessageText(last));
				return fauxAssistantMessage(fauxToolCall("swarm_wait", { since: lastReadSeq }), { stopReason: "toolUse" });
			}
			return fauxAssistantMessage(fauxToolCall("read_board", {}), { stopReason: "toolUse" });
		};
		harness.setResponses(Array.from({ length: 20 }, () => responses));
		const ids = await Promise.all(
			Array.from({ length: 5 }, async (_, index) => {
				const result = await execute("Agent", {
					swarm: `worker-${index}`,
					prompt: "Await evidence",
					run_in_background: true,
				});
				return (result.details as SubagentRecord).id;
			}),
		);
		const joinAll = async () => {
			const results = await Promise.all(
				ids.map((agent_id) => execute("get_subagent_result", { agent_id, wait: true })),
			);
			for (const result of results) expect(result.details).toMatchObject({ status: "waiting" });
		};
		await joinAll();
		expect(harness.getPendingResponseCount()).toBe(10);
		const broadcast = { text: "@all sample ready", request_id: "sample" };
		await execute("post_message", broadcast);
		await joinAll();
		expect(harness.getPendingResponseCount()).toBe(0);
		expect((await execute("post_message", broadcast)).details).toMatchObject({ duplicate: true, head: 6 });
		const status = await execute("swarm_status", {});
		for (const agent_id of ids)
			expect(status.details).toMatchObject({
				members: expect.arrayContaining([
					expect.objectContaining({ agent_id, status: "waiting", last_read_seq: 6 }),
				]),
			});
	});

	it("passes evidence directly between peers without waking a bystander or the coordinator", async () => {
		const launch = async (name: string) => {
			const result = await execute("Agent", {
				swarm: name,
				prompt: `Investigate ${name}`,
				run_in_background: false,
			});
			return result.details as SubagentRecord;
		};
		const call = (name: string, args: Record<string, string | number>) =>
			fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
		const handoff: FauxResponseFactory = (context) => {
			if (isWorker(context)) return fauxAssistantMessage("Handed off");
			return context.messages.at(-1)?.role === "toolResult"
				? call("swarm_wait", { since: 4 })
				: call("read_board", {});
		};
		harness.setResponses([
			call("swarm_wait", { since: 1 }),
			call("swarm_wait", { since: 2 }),
			call("post_message", { text: "@verifier check parser evidence #3", agent: "coordinator" }),
			handoff,
			handoff,
			handoff,
		]);
		const verifier = await launch("verifier");
		const other = await launch("other");
		expect((await launch("worker")).status).toBe("completed");
		const joined = await execute("get_subagent_result", { agent_id: verifier.id, wait: true });
		expect(joined.details).toMatchObject({ status: "waiting", sessionFile: verifier.sessionFile });
		expect(currentRecord(other.id).status).toBe("waiting");
		expect(harness.eventsOfType("agent_start")).toHaveLength(0);
		const board = await SwarmBoard.open(join(agentDir, "swarm", harness.sessionManager.getSessionId()));
		expect(board.head).toBe(4);
		expect(board.recent(1)[0]).toMatchObject({ seq: 4, agent: "worker" });
		expect(board.getMember("verifier")).toMatchObject({ last_read_seq: 4, last_nudged_seq: 4, wait_since: 4 });
		expect(board.getMember("other")?.last_read_seq).toBe(2);
	});

	it("parks without completion, survives reload, and resumes the same member on a mention", async () => {
		const response: FauxResponseFactory = (context) => {
			if (!isWorker(context)) return fauxAssistantMessage("Parent saw the board result");
			const results = context.messages.filter((message) => message.role === "toolResult");
			const hasRead = results.some((message) => message.role === "toolResult" && message.toolName === "read_board");
			const hasPost = results.some(
				(message) => message.role === "toolResult" && message.toolName === "post_message",
			);
			const waits = context.messages.filter(
				(message) =>
					message.role === "assistant" &&
					message.content.some((block) => block.type === "toolCall" && block.name === "swarm_wait"),
			);
			if (!hasRead && waits.length === 0)
				return fauxAssistantMessage(fauxToolCall("swarm_wait", { since: 1 }), { stopReason: "toolUse" });
			if (!hasRead) return fauxAssistantMessage(fauxToolCall("read_board", { since: 1 }), { stopReason: "toolUse" });
			if (!hasPost)
				return fauxAssistantMessage(fauxToolCall("post_message", { text: "@coordinator verified result" }), {
					stopReason: "toolUse",
				});
			return fauxAssistantMessage(fauxToolCall("swarm_wait", { since: 2 }), { stopReason: "toolUse" });
		};
		harness.setResponses(Array.from({ length: 12 }, () => response));
		const id = await startWorker();
		await vi.waitFor(() => expect(currentRecord(id).status).toBe("waiting"));
		expect(
			harness.session.messages.some(
				(message) => message.role === "custom" && message.customType === "pie.subagent-completion",
			),
		).toBe(false);

		await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
		await harness.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
		expect(currentRecord(id).status).toBe("waiting");
		await execute("post_message", { text: "@worker please verify the next sample" });

		await vi.waitFor(() => {
			expect(currentRecord(id).status).toBe("waiting");
			expect(harness.session.getLastAssistantText()).toBe("Parent saw the board result");
		});
		expect(currentRecord(id).id).toBe(id);
		const board = await SwarmBoard.open(join(agentDir, "swarm", harness.sessionManager.getSessionId()));
		expect(board.head).toBe(3);
		expect(board.getMember("worker")).toMatchObject({ agent_id: id, last_read_seq: 2, wait_since: 2 });
		expect(
			harness.session.messages.some(
				(message) => message.role === "custom" && message.customType === "pie.swarm-notification",
			),
		).toBe(true);
	});

	it("blocks parking when a mention arrives after the child settles but before its run finalizes", async () => {
		const originalPrompt = AgentSession.prototype.prompt;
		const boundary = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let hold = true;
		vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(async function (this: AgentSession, ...args) {
			const result = await originalPrompt.apply(this, args);
			if (hold && this !== harness.session) {
				hold = false;
				boundary.resolve();
				await release.promise;
			}
			return result;
		});
		const response: FauxResponseFactory = (context) => {
			if (!isWorker(context)) return fauxAssistantMessage("Unexpected parent turn");
			const continued = context.messages.some(
				(message) => message.role === "user" && getMessageText(message).includes("Stop hook blocked"),
			);
			const hasRead = context.messages.some(
				(message) => message.role === "toolResult" && message.toolName === "read_board",
			);
			if (!continued)
				return fauxAssistantMessage(fauxToolCall("swarm_wait", { since: 1 }), { stopReason: "toolUse" });
			if (!hasRead) return fauxAssistantMessage(fauxToolCall("read_board", { since: 1 }), { stopReason: "toolUse" });
			return fauxAssistantMessage(fauxToolCall("swarm_wait", { since: 2 }), { stopReason: "toolUse" });
		};
		harness.setResponses(Array.from({ length: 8 }, () => response));
		const id = await startWorker();
		try {
			await boundary.promise;
			await execute("post_message", { text: "@worker boundary update" });
		} finally {
			release.resolve();
		}

		await vi.waitFor(() => expect(currentRecord(id).status).toBe("waiting"));
		const board = await SwarmBoard.open(join(agentDir, "swarm", harness.sessionManager.getSessionId()));
		expect(board.getMember("worker")).toMatchObject({
			last_park_blocked_seq: 2,
			last_read_seq: 2,
			wait_since: 2,
		});
	});

	it("does not park from a mixed tool batch after the model continues and finishes", async () => {
		let childCalls = 0;
		const response: FauxResponseFactory = (context) => {
			if (!isWorker(context)) return fauxAssistantMessage("Parent handled progress");
			childCalls++;
			if (childCalls > 1) return fauxAssistantMessage("finished normally");
			return fauxAssistantMessage(
				[fauxToolCall("swarm_wait", { since: 1 }), fauxToolCall("post_message", { text: "@coordinator progress" })],
				{ stopReason: "toolUse" },
			);
		};
		harness.setResponses(Array.from({ length: 8 }, () => response));
		const id = await startWorker();
		await vi.waitFor(() => {
			expect(currentRecord(id).status).toBe("completed");
			expect(harness.session.getLastAssistantText()).toBe("Parent handled progress");
		});
		const board = await SwarmBoard.open(join(agentDir, "swarm", harness.sessionManager.getSessionId()));
		expect(board.getMember("worker")?.wait_since).toBeUndefined();
	});

	it("wakes an anything waiter on an ordinary post, then retires the same identity", async () => {
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("swarm_wait", { since: 1, mentions_only: false }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("read_board", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("swarm_wait", { since: 2 }), { stopReason: "toolUse" }),
		]);
		const id = await startWorker();
		const joinRun = () => execute("get_subagent_result", { agent_id: id, wait: true });
		expect((await joinRun()).details).toMatchObject({ status: "waiting" });
		await execute("post_message", { text: "new evidence" });
		expect((await joinRun()).details).toMatchObject({ status: "waiting", id });
		expect(harness.getPendingResponseCount()).toBe(0);
		await expect(execute("Agent", { resume: id, swarm: "another", prompt: "retry" })).rejects.toThrow(/identity/i);
		await execute("stop_subagent", { agent_id: id });
		await expect(execute("Agent", { resume: id, prompt: "retry" })).rejects.toThrow(/stopped|killed/i);
		await execute("post_message", { text: "@worker another request" });
		expect(currentRecord(id).status).toBe("stopped");
	});

	it("reserves names atomically and does not mark a board preview as read", async () => {
		await expect(execute("Agent", { swarm: "all", prompt: "invalid" })).rejects.toThrow(/reserved/i);
		harness.setResponses([fauxAssistantMessage(fauxToolCall("swarm_wait", { since: 1 }), { stopReason: "toolUse" })]);
		const launches = await Promise.allSettled([startWorker(), startWorker()]);
		expect(launches.filter((launch) => launch.status === "fulfilled")).toHaveLength(1);
		const runner = harness.session.extensionRunner;
		await runner.getCommand("swarm")!.handler("board", runner.createCommandContext());
		expect((await execute("read_board", {})).details).toMatchObject({ posts: [{ seq: 1, agent: "coordinator" }] });
	});
});
