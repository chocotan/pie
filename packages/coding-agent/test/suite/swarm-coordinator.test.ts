// Drive the coordinator and its workers through their own model requests on one parent board.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentTools,
	type ToolCall,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createSubagentsExtension, type SubagentRecord } from "../../src/extensions/subagents/index.ts";
import { SwarmBoard } from "../../src/extensions/subagents/swarm-board.ts";
import { raceWithAbortSignal } from "../../src/utils/abort.ts";
import { createHarness, createTestUiContext, getMessageText, type Harness } from "./harness.ts";

let h: Harness;
let root: string;

function board() {
	return SwarmBoard.open(join(root, "swarm", h.sessionManager.getSessionId()));
}

function call(name: string, args: ToolCall["arguments"] = {}) {
	return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

function command(args: string) {
	const runner = h.session.extensionRunner;
	return runner.getCommand("swarm")!.handler(args, runner.createCommandContext("interactive"));
}

async function execute(name: string, args: Record<string, unknown> = {}) {
	return (
		await h.session
			.getToolDefinition(name)!
			.execute(name, args, undefined, undefined, h.session.extensionRunner.createToolContext(name, undefined))
	).details;
}

async function result(agent_id: string) {
	return (await execute("get_subagent_result", { agent_id, wait: true })) as SubagentRecord;
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "pie-coordinator-"));
	h = await createHarness({
		models: [{ id: "main" }, { id: "manager" }, { id: "builder" }, { id: "backup" }],
		settings: {
			swarm: {
				coordinatorModel: "faux/manager",
				memberModel: "faux/builder",
				modelPool: "前端任务用 faux/builder，失败可换 faux/backup",
			},
		},
		extensionFactories: [createSubagentsExtension({ agentDir: root })],
		sessionManager: SessionManager.create(root, join(root, "sessions")),
	});
	await h.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext() });
});

afterEach(async () => {
	vi.useRealTimers();
	await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	h.cleanup();
	await rm(root, { recursive: true, force: true });
});

describe("Dedicated Swarm coordinator", () => {
	it("assigns, waits, wakes on a worker result and finishes without prompting or switching the main agent", async () => {
		const release = Promise.withResolvers<void>();
		const leadTools = new Set<string>();
		const workerTools = new Set<string>();
		const errors: string[] = [];
		let step = 0;
		const respond: FauxResponseFactory = async ({ messages }, _options, _state, model) => {
			const latest = messages.at(-1);
			if (latest?.role === "toolResult" && latest.isError) errors.push(getMessageText(latest));
			const tools = model.id === "manager" ? leadTools : workerTools;
			for (const tool of getCurrentTools(messages)) tools.add(tool.name);
			if (model.id === "builder") {
				await release.promise;
				return fauxAssistantMessage("Independent evidence");
			}
			switch (step++) {
				case 0:
					return call("swarm", { action: "add", name: "web", brief: "Check a page", role: "researcher" });
				case 1:
					return call("read_board");
				case 2:
					return call("swarm_wait", { since: 1 });
				case 3:
					return call("read_board");
				case 4:
					return call("swarm_finish", { summary: "Checked pagination" });
				default:
					return fauxAssistantMessage("Report delivered");
			}
		};
		h.setResponses(Array.from({ length: 7 }, () => respond));
		await command("investigate pagination");
		const id = (await board()).getMember("coordinator")!.agent_id!;
		try {
			expect(await result(id)).toMatchObject({ status: "waiting", model: "faux/manager" });
			expect(await execute("swarm", { action: "status" })).toMatchObject({
				members: expect.arrayContaining([
					expect.objectContaining({
						name: "coordinator",
						agent_id: id,
						model: "faux/manager",
						status: "waiting",
						wait_since: 1,
					}),
					expect.objectContaining({ name: "web", model: "faux/builder", added_by: "coordinator" }),
				]),
			});
		} finally {
			release.resolve();
		}
		await vi.waitFor(() =>
			expect(h.session.messages.some((m) => m.role === "custom" && m.customType === "pie.swarm-report")).toBe(true),
		);
		expect(errors).toEqual([]);
		expect([...leadTools]).toEqual(
			expect.arrayContaining(["swarm", "swarm_finish", "swarm_model", "swarm_recover", "swarm_kill"]),
		);
		expect(workerTools.has("swarm_finish")).toBe(false);
		expect((await board()).allPosts().map((p) => p.text)).toEqual([
			"@web Check a page",
			"@coordinator Independent evidence",
			"[done] Checked pagination",
		]);
		expect(h.session.model?.id).toBe("main");
		expect(h.eventsOfType("agent_start")).toHaveLength(0);
	});

	it("delivers an exhausted worker's model decision to the sleeping coordinator, which switches and resumes it", async () => {
		h.setResponses([call("swarm_wait", { since: 0 })]);
		await command("Prepare the team");
		const id = (await board()).getMember("coordinator")!.agent_id!;
		const lead = await result(id);
		expect(lead.status).toBe("waiting");
		const started = Promise.withResolvers<void>();
		let decision = "";
		const requests: string[] = [];
		const respond: FauxResponseFactory = ({ messages }, _options, _state, model) => {
			requests.push(model.id);
			if (model.id === "builder") {
				started.resolve();
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider failed" });
			}
			if (model.id === "backup") return call("swarm_wait", { since: 1 });
			if (!decision) {
				decision = getMessageText(messages.at(-1));
				return call("swarm_model", { member: "web", model: "faux/backup" });
			}
			return call("swarm_wait", { since: 0 });
		};
		h.setResponses(Array.from({ length: 9 }, () => respond));
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const worker = (await execute("Agent", {
			swarm: "web",
			prompt: "Check the frontend",
			run_in_background: true,
		})) as SubagentRecord;
		await started.promise;
		await vi.advanceTimersByTimeAsync(31_001);
		vi.useRealTimers();
		await vi.waitFor(() => expect(requests).toContain("backup"));
		expect(await result(worker.id)).toMatchObject({ status: "waiting", model: "faux/backup", id: worker.id });
		expect(await result(id)).toMatchObject({
			status: "waiting",
			model: "faux/manager",
			sessionFile: lead.sessionFile,
		});
		expect(decision).toContain("Swarm @web");
		expect(decision).toContain("5 retries");
		expect(requests.filter((id) => id === "builder")).toHaveLength(6);
		expect(h.eventsOfType("agent_start")).toHaveLength(0);
	});

	it("switches only a running coordinator and routes worker messages back to its transcript", async () => {
		h.settingsManager.setSwarmMemberModel(undefined);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const requests: string[] = [];
		h.setResponses([
			async (_context, options, _state, model) => {
				requests.push(model.id);
				started.resolve();
				await raceWithAbortSignal(release.promise, options?.signal);
				return fauxAssistantMessage("old response");
			},
			(_context, _options, _state, model) => {
				requests.push(model.id);
				return call("swarm_wait", { since: 0 });
			},
		]);
		await command("Manage search");
		const id = (await board()).getMember("coordinator")!.agent_id!;
		try {
			await started.promise;
			await execute("swarm_model", { member: "coordinator", model: "faux/backup" });
			expect(await result(id)).toMatchObject({ status: "waiting", model: "faux/backup" });
		} finally {
			release.resolve();
		}
		expect(requests).toEqual(["manager", "backup"]);
		let privateReport = "";
		const respond: FauxResponseFactory = ({ messages }) => {
			if (getCurrentTools(messages).some((tool) => tool.name === "swarm_finish")) {
				privateReport = getMessageText(messages.at(-1));
				return call("swarm_wait", { since: 0 });
			}
			return call("swarm_wait", { since: 1 });
		};
		h.setResponses([call("send_parent_message", { message: "Need layout guidance" }), respond, respond]);
		const worker = await execute("Agent", { swarm: "web", prompt: "Check layout", run_in_background: false });
		expect(worker).toMatchObject({ status: "waiting", model: "faux/backup" });
		expect(await result(id)).toMatchObject({ status: "waiting", model: "faux/backup" });
		expect(privateReport).toContain("Need layout guidance");
		expect((await board()).head).toBe(1);
		expect(h.session.model?.id).toBe("main");
		expect(h.eventsOfType("agent_start")).toHaveLength(0);
	});

	it("keeps the private coordinator across reload, model changes, follow-ups and group stop", async () => {
		await expect(execute("Agent", { swarm: "coordinator", prompt: "Impersonate" })).rejects.toThrow(/reserved/i);
		h.setResponses([call("swarm_wait", { since: 0 })]);
		await command("Original objective");
		const id = (await board()).getMember("coordinator")!.agent_id!;
		const lead = await result(id);
		expect(lead.status).toBe("waiting");
		await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
		await h.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
		h.setResponses([fauxAssistantMessage("Ordinary reply")]);
		await h.session.prompt("An unrelated question");
		expect((await board()).getMember("coordinator")?.wait_since).toBe(0);
		await execute("swarm_model", { member: "coordinator", model: "backup" });
		let history = "";
		h.setResponses([
			({ messages }) => {
				history = messages.map(getMessageText).join("\n");
				return call("swarm_wait", { since: 0 });
			},
		]);
		await execute("swarm", { action: "coordinate", brief: "Add another check" });
		expect(await result(id)).toMatchObject({
			status: "waiting",
			sessionFile: lead.sessionFile,
			model: "faux/backup",
		});
		expect(history).toContain("Original objective");
		expect(history).toContain("Add another check");
		expect(history).not.toContain("An unrelated question");
		expect(h.session.model?.id).toBe("main");
		await command("stop");
		expect(await result(id)).toMatchObject({ status: "stopped" });
		h.setResponses([fauxAssistantMessage("Resumed")]);
		await command("Next objective");
		expect(await result(id)).toMatchObject({ status: "completed", sessionFile: lead.sessionFile, output: "Resumed" });
	});
});
