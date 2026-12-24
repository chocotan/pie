import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentTools,
	getSystemMessageText,
	type ToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { loadSkills } from "../../src/core/skills.ts";
import { createSubagentsExtension } from "../../src/extensions/subagents/index.ts";
import { SwarmBoard } from "../../src/extensions/subagents/swarm-board.ts";
import { raceWithAbortSignal } from "../../src/utils/abort.ts";
import { createHarness, createTestUiContext, getMessageText, type Harness } from "./harness.ts";

let root: string;
let directory: string;
let h: Harness;
const notify = vi.fn();
const select = vi.fn<() => Promise<string | undefined>>();

function command(args: string) {
	const runner = h.session.extensionRunner;
	return runner.getCommand("swarm")!.handler(args, runner.createCommandContext("interactive"));
}

async function execute(name: string, args: Record<string, unknown> = {}) {
	const result = await h.session
		.getToolDefinition(name)!
		.execute(name, args, undefined, undefined, h.session.extensionRunner.createToolContext(name, undefined));
	return result.details;
}

async function add(args: Record<string, unknown>) {
	const result = await execute("swarm", { action: "add", ...args });
	expect(result).toMatchObject({ open_board: "", members: expect.any(Array) });
	return (result as { members: { name: string; agent_id: string }[] }).members;
}

function call(name: string, args: ToolCall["arguments"] = {}) {
	return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

function readOrWait({ messages }: TranscriptContext) {
	const last = messages.at(-1);
	if (last?.role !== "toolResult" || last.toolName !== "read_board") return call("read_board");
	return call("swarm_wait", { since: JSON.parse(getMessageText(last)).lastReadSeq });
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "pie-swarm-native-"));
	h = await createHarness({
		extensionFactories: [createSubagentsExtension({ agentDir: root })],
		sessionManager: SessionManager.create(root, join(root, "sessions")),
	});
	directory = join(root, "swarm", h.sessionManager.getSessionId());
	notify.mockReset();
	select.mockReset().mockResolvedValue(undefined);
	await h.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext({ notify, select }) });
});

afterEach(async () => {
	await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	h.cleanup();
	await rm(root, { recursive: true, force: true });
});

describe("Native Swarm actions", () => {
	it("discovers the six packaged guides independently of Ponytail", async () => {
		const { skillPaths } = await h.session.extensionRunner.emitResourcesDiscover(root, "startup");
		const { skills, diagnostics } = loadSkills({
			cwd: root,
			agentDir: root,
			includeDefaults: false,
			skillPaths: skillPaths.map((s) => s.path),
		});
		expect(diagnostics).toEqual([]);
		expect(skills.map((s) => s.name).sort()).toEqual([
			"swarm",
			"swarm-coordination",
			"swarm-monitor",
			"swarm-narrator",
			"swarm-pane",
			"swarm-sizing",
		]);
	});

	it("shows a repeated tool failure once, then targets only the chosen member from triage", async () => {
		await command("");
		const failed = () => call("swarm", { action: "title", title: "Denied" });
		h.setResponses([failed(), failed(), failed(), failed(), readOrWait, readOrWait, readOrWait, readOrWait]);
		const [{ agent_id }] = await add({ name: "owner", brief: "Investigate" });
		const wait = () => execute("get_subagent_result", { agent_id, wait: true });
		expect(await wait()).toMatchObject({ status: "waiting" });
		expect(notify.mock.calls.filter(([message]) => message.includes("/swarm triage owner"))).toHaveLength(1);
		await command("status");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("owner · waiting"), "info");
		await command("triage owner");
		expect((await SwarmBoard.open(directory)).head).toBe(1);
		select.mockResolvedValueOnce("Remind");
		await command("triage @owner");
		expect(await wait()).toMatchObject({ status: "waiting" });
		const board = await SwarmBoard.open(directory);
		expect(board.allPosts().at(-1)?.text).toMatch(/^@owner /);
		expect(board.getMember("owner")?.last_read_seq).toBe(2);
		select.mockResolvedValueOnce("Stop");
		await command("triage owner");
		expect((await SwarmBoard.open(directory)).getMember("owner")?.killed).toBe(true);
		expect(h.eventsOfType("agent_start")).toHaveLength(0);
	});

	it("recovers a missed handoff from triage without creating another post", async () => {
		await command("");
		h.setResponses([readOrWait, readOrWait, readOrWait, readOrWait]);
		const [{ agent_id }] = await add({ name: "reader", brief: "Read evidence" });
		const wait = () => execute("get_subagent_result", { agent_id, wait: true });
		expect(await wait()).toMatchObject({ status: "waiting" });
		await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
		await (await SwarmBoard.open(directory)).append("coordinator", "@reader verify");
		await h.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
		await command("");
		await execute("read_board", { status: true });
		select.mockResolvedValueOnce("Recover");
		await command("triage reader");
		expect(await wait()).toMatchObject({ status: "waiting" });
		const board = await SwarmBoard.open(directory);
		expect(board.head).toBe(2);
		expect(board.getMember("reader")?.last_read_seq).toBe(2);
	});

	it("reconciles old channel reads and tolerates a stale, ahead or omitted wait cursor", async () => {
		const board = await SwarmBoard.open(directory);
		await board.ensureMember("coordinator", "coordinator");
		await board.ensureMember("author", "worker");
		const { post: missed } = await board.append("author", "@coordinator missed");
		const { post: seen } = await board.append("author", "@coordinator seen");
		h.sessionManager.appendMessage({
			role: "toolResult",
			toolName: "read_board",
			toolCallId: "old-read",
			content: [],
			isError: false,
			timestamp: Date.now(),
			details: { posts: [seen], lastReadSeq: 0, head: 2 },
		});
		await command("");
		expect(await execute("swarm_wait", { since: 289 })).toMatchObject({ status: "NOT_DONE", matching: missed });
		expect(await execute("read_board", { channel: "main", since: 0, limit: 1 })).toMatchObject({
			lastReadSeq: 2,
			posts: [missed],
		});
		for (const args of [{ since: 0 }, { since: 289 }, {}])
			expect(await execute("swarm_wait", args)).toMatchObject({ status: "DONE", since: 2 });
	});

	it("parks the coordinator and wakes it exactly once for a worker handoff", async () => {
		await command("");
		h.setResponses([call("swarm_wait", { since: 0 })]);
		await h.session.prompt("Wait for the next handoff");
		expect((await SwarmBoard.open(directory)).getMember("coordinator")?.wait_since).toBe(0);
		const next: FauxResponseStep = (context) =>
			getCurrentTools(context.messages).some((tool) => tool.name === "Agent")
				? fauxAssistantMessage("Received evidence")
				: readOrWait(context);
		h.setResponses([call("post_message", { text: "@coordinator evidence" }), next, next, next]);
		const [{ agent_id }] = await add({ name: "author", brief: "Report to the coordinator" });
		expect(await execute("get_subagent_result", { agent_id, wait: true })).toMatchObject({ status: "waiting" });
		await vi.waitFor(() => expect(h.session.getLastAssistantText()).toBe("Received evidence"));
		await h.session.waitForIdle();
		expect(h.eventsOfType("agent_start")).toHaveLength(2);
		const member = (await SwarmBoard.open(directory)).getMember("coordinator");
		expect(member?.wait_since).toBeUndefined();
		expect(member?.last_nudged_seq).toBe(2);
	});

	it("binds helper permissions to the creator and allows more than eight helpers", async () => {
		await command("");
		const errors: string[] = [];
		let helperTools: string[] = [];
		let helperId = "";
		const respond: FauxResponseStep = (context) => {
			const system = context.messages.find((m) => m.role === "system");
			if (system && /Swarm member (helper|extra-\d+)\./.test(getSystemMessageText(system))) {
				helperTools = getCurrentTools(context.messages).map((tool) => tool.name);
				return readOrWait(context);
			}
			const results = context.messages.filter((m) => m.role === "toolResult" && m.toolName === "swarm");
			const last = context.messages.at(-1);
			if (last?.role === "toolResult" && last.toolName === "swarm") {
				if (last.isError) errors.push(getMessageText(last));
				else helperId = JSON.parse(getMessageText(last)).members[0].agent_id;
			}
			switch (results.length) {
				case 0:
					return call("swarm", { action: "add", name: "extra", n: 9, brief: "Review" });
				case 1:
					return call("swarm", { action: "title", title: "Replace the objective" });
				case 2:
					return call("swarm", { action: "add", name: "helper", brief: "Check evidence" });
				default:
					return readOrWait(context);
			}
		};
		h.setResponses(Array.from({ length: 30 }, () => respond));
		const [{ agent_id }] = await add({ name: "owner", brief: "Research", role: "researcher" });
		expect(await execute("get_subagent_result", { agent_id, wait: true })).toMatchObject({ status: "waiting" });
		expect(errors).toEqual([expect.stringMatching(/coordinator/)]);
		expect(await execute("get_subagent_result", { agent_id: helperId, wait: true })).toMatchObject({
			status: "waiting",
		});
		expect(helperTools).toContain("read");
		expect(helperTools).not.toContain("write");
		expect(helperTools).not.toContain("edit");
		const board = await SwarmBoard.open(directory);
		expect(board.getMember("helper")?.added_by).toBe("owner");
		expect(board.listMembers().filter((m) => m.added_by === "owner")).toHaveLength(10);
	});

	it("briefs a numbered group in its first channel, wakes both by prefix and retires by name or group", async () => {
		// A persisted member without an attached run is stopped, but has not been killed.
		await (await SwarmBoard.open(directory)).ensureMember("idle", "worker");
		await command("");
		const title = "Check parser inputs";
		expect(await execute("swarm", { action: "title", title })).toEqual({ title });
		await execute("swarm", { action: "channel", op: "create", channel: "ui", topic: "Inputs" });
		const release = Promise.withResolvers<void>();
		const start: FauxResponseStep = async (context, options) => {
			await raceWithAbortSignal(release.promise, options?.signal);
			return readOrWait(context);
		};
		h.setResponses([start, start, start, start]);
		const members = await add({ name: "parser", brief: "Check inputs", tasks: ["one", "two"], channels: ["ui"] });
		const names = ["parser-1", "parser-2"];
		const parsers = (status: string) => names.map((name) => expect.objectContaining({ name, status }));
		try {
			expect(members).toMatchObject(names.map((name) => ({ name, agent_id: expect.any(String) })));
			expect(await execute("swarm", { action: "status" })).toMatchObject({
				title,
				head: expect.any(Number),
				open_board: "",
				channels: expect.arrayContaining([
					expect.objectContaining({ name: "ui", topic: "Inputs", members: expect.arrayContaining(names) }),
				]),
				members: expect.arrayContaining([
					...parsers("working"),
					expect.objectContaining({ name: "idle", status: "stopped" }),
				]),
			});
		} finally {
			release.resolve();
		}
		const joinMembers = async () => {
			for (const { agent_id } of members) {
				expect(await execute("get_subagent_result", { agent_id, wait: true })).toMatchObject({ status: "waiting" });
			}
		};
		await joinMembers();
		expect(await execute("read_board", { status: true })).toMatchObject({
			members: expect.arrayContaining(parsers("waiting")),
		});
		expect(await execute("read_board")).toMatchObject({
			posts: expect.arrayContaining(
				["one", "two"].map((task, index) =>
					expect.objectContaining({
						kind: "brief",
						channel: "ui",
						text: expect.stringMatching(new RegExp(`@${names[index]}.*Check inputs.*${task}`, "s")),
					}),
				),
			),
		});
		h.setResponses([readOrWait, readOrWait, readOrWait, readOrWait]);
		const handoff = (await execute("post_message", { text: "@parser retest" })) as { head: number };
		await joinMembers();
		expect(await execute("swarm", { action: "status" })).toMatchObject({
			members: expect.arrayContaining(
				names.map((name) => expect.objectContaining({ name, status: "waiting", last_read_seq: handoff.head })),
			),
		});
		expect(await execute("swarm", { action: "kill", name: names[0] })).toEqual({ killed: [names[0]] });
		expect(await execute("swarm", { action: "kill", name: "parser" })).toEqual({ killed: [names[1]] });
		expect(await execute("swarm", { action: "status" })).toMatchObject({
			members: expect.arrayContaining(parsers("killed")),
		});
	});

	it("gives the narrator only board tools and accepts a structured view only from that role", async () => {
		await command("");
		const view = {
			version: 1,
			as_of_seq: 1,
			headline: "Review started",
			milestones: [{ id: "brief", text: "First assignment", refs: [{ seq: 1 }] }],
		};
		for (const role of ["worker", "narrator"]) {
			let tools: string[] = [];
			let error = false;
			let response = "";
			h.setResponses([
				({ messages }) => {
					tools = getCurrentTools(messages)
						.map((tool) => tool.name)
						.sort();
					return call("swarm", { action: "view", view });
				},
				({ messages }) => {
					const result = messages.at(-1);
					if (result?.role !== "toolResult" || result.toolName !== "swarm") throw new Error("Missing view result");
					error = result.isError;
					response = getMessageText(result);
					return call("read_board");
				},
				readOrWait,
			]);
			const [{ agent_id }] = await add({ name: role, role, brief: "Review progress" });
			expect(await execute("get_subagent_result", { agent_id, wait: true })).toMatchObject({ status: "waiting" });
			if (role === "worker") {
				expect(error).toBe(true);
				expect(response).toMatch(/only a narrator/i);
				await expect(readFile(join(directory, "view.json"))).rejects.toMatchObject({ code: "ENOENT" });
			} else {
				expect(tools).toEqual(["read_board", "swarm", "swarm_status", "swarm_wait"]);
				expect(error).toBe(false);
				expect(JSON.parse(await readFile(join(directory, "view.json"), "utf8"))).toMatchObject(view);
			}
		}
	});
});
