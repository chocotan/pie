import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createSubagentsExtension, type SubagentRecord } from "../../src/extensions/subagents/index.ts";
import { SwarmBoard } from "../../src/extensions/subagents/swarm-board.ts";
import tasksPlugin, { readTaskState } from "../../src/extensions/tasks/index.ts";
import { raceWithAbortSignal } from "../../src/utils/abort.ts";
import { createHarness, createTestUiContext, getMessageText, type Harness } from "./harness.ts";

let root: string;
let h: Harness;
const notify = vi.fn();
const wait = (since: number) => fauxAssistantMessage(fauxToolCall("swarm_wait", { since }), { stopReason: "toolUse" });
const read = () => fauxAssistantMessage(fauxToolCall("read_board", {}), { stopReason: "toolUse" });
function execute(name: string, args: Record<string, unknown> = {}) {
	return h.session
		.getToolDefinition(name)!
		.execute(name, args, undefined, undefined, h.session.extensionRunner.createToolContext(name, undefined));
}
async function agent(swarm: string, extra: Record<string, unknown> = {}) {
	const result = await execute("Agent", { swarm, prompt: `Brief for ${swarm}`, run_in_background: false, ...extra });
	return result.details as SubagentRecord;
}
async function joinAgent(agent_id: string) {
	return (await execute("get_subagent_result", { agent_id, wait: true })).details as SubagentRecord;
}
function command(args: string) {
	const runner = h.session.extensionRunner;
	return runner.getCommand("swarm")!.handler(args, runner.createCommandContext("interactive"));
}
async function reload() {
	await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
	await h.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "pie-swarm-controls-"));
	notify.mockClear();
	h = await createHarness({
		models: [{ id: "first" }, { id: "second" }],
		extensionFactories: [tasksPlugin, createSubagentsExtension({ agentDir: root })],
		sessionManager: SessionManager.create(root, join(root, "sessions")),
	});
	await h.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext({ notify }) });
});
afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	h.cleanup();
	await rm(root, { recursive: true, force: true });
});

describe("Swarm coordinator", () => {
	it.each([true, false])("runs the dependent only after a successful prerequisite: %s", async (success) => {
		for (const subject of ["author", "check"])
			await execute("TaskCreate", { subject, description: "Work", agentType: "worker" });
		await execute("TaskUpdate", { taskId: "2", addBlockedBy: ["1"] });
		const ready = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let verifierRan = false;
		h.setResponses([
			async (_ctx, options) => {
				ready.resolve();
				await raceWithAbortSignal(release.promise, options?.signal);
				return fauxAssistantMessage(fauxToolCall("post_message", { text: "patch ready" }), {
					stopReason: "toolUse",
				});
			},
			fauxAssistantMessage("author done"),
			read(),
			(context) => {
				const result = context.messages.at(-1);
				const page = JSON.parse(getMessageText(result));
				verifierRan = page.posts.some((post: { text: string }) => post.text === "patch ready");
				return wait(page.lastReadSeq);
			},
		]);
		const result = await execute("TaskExecute", { swarm: true, task_ids: ["2", "1"] });
		const [dependent, source] = JSON.parse(getMessageText(result));
		try {
			await ready.promise;
			expect(readTaskState(h.sessionManager).tasks.map((task) => task.status)).toEqual(["in_progress", "pending"]);
			if (!success) await execute("stop_subagent", { agent_id: source.agentId });
		} finally {
			release.resolve();
		}
		expect((await joinAgent(dependent.agentId)).status).toBe(success ? "waiting" : "interrupted");
		expect(verifierRan).toBe(success);
		expect(readTaskState(h.sessionManager).tasks[1].status).toBe(success ? "in_progress" : "pending");
	});

	it("switches models on wake and preserves session identity and history across reload", async () => {
		let actual = "";
		let seen = "";
		h.setResponses([
			wait(1),
			(context, _options, _state, model) => {
				actual = model.id;
				seen = context.messages.map(getMessageText).join("\n");
				return read();
			},
			wait(2),
		]);
		const member = await agent("author");
		const provider = h.getModel().provider;
		await expect(execute("swarm_model", { member: "author", model: "unknown" })).rejects.toThrow(/unknown/i);
		expect((await execute("swarm_model", { member: "author", model: "second" })).details).toMatchObject({
			desired_model: `${provider}/second`,
			applied_model: `${provider}/first`,
		});
		await reload();
		await execute("post_message", { text: "@author review" });
		expect(await joinAgent(member.id)).toMatchObject({
			status: "waiting",
			model: `${provider}/second`,
			sessionFile: member.sessionFile,
		});
		expect(actual).toBe("second");
		expect(seen).toContain("Brief for author");
	});

	it("applies configured coordinator and member models while explicit member models win", async () => {
		const provider = h.getModel().provider;
		const modelPool = `默认用 ${provider}/first，前端和复杂任务用 ${provider}/second`;
		h.settingsManager.applyOverrides({
			swarm: { coordinatorModel: `${provider}/second`, memberModel: `${provider}/first`, modelPool },
		});
		await command("board");
		expect(h.session.model?.id).toBe("first");
		let instructions = "";
		h.setResponses([
			({ messages }, _options, _state, model) => {
				instructions = messages.map(getMessageText).join("\n");
				return fauxAssistantMessage(`Coordinating with ${model.id}`);
			},
		]);
		await command("implement Build a frontend");
		const board = await SwarmBoard.open(join(root, "swarm", h.sessionManager.getSessionId()));
		const id = board.getMember("coordinator")!.agent_id!;
		expect(await joinAgent(id)).toMatchObject({
			agent: "coordinator",
			swarm: "coordinator",
			model: `${provider}/second`,
			output: "Coordinating with second",
		});
		expect(h.session.model?.id).toBe("first");
		expect(h.eventsOfType("agent_start")).toHaveLength(0);
		expect(h.session.messages.map(getMessageText).join("\n")).not.toContain(modelPool);
		expect(instructions).toContain(modelPool);
		expect(h.settingsManager.getDefaultModel()).toBeUndefined();
		expect((await execute("swarm_model")).details).toMatchObject({
			model_pool: modelPool,
			member_model: `${provider}/first`,
			models: expect.arrayContaining([`${provider}/first`, `${provider}/second`]),
		});
		h.settingsManager.setSwarmModelPool("前端任务交给 first");
		expect((await execute("swarm", { action: "status" })).details).toMatchObject({
			model_pool: "前端任务交给 first",
		});
		h.settingsManager.setSwarmMemberModel(`${provider}/first`);
		h.setResponses([wait(1), wait(2), fauxAssistantMessage("ordinary")]);
		const configured = await agent("configured-model");
		const explicit = await agent("explicit-model", { model: "second" });
		expect(configured.model).toBe(`${provider}/first`);
		expect(explicit.model).toBe(`${provider}/second`);
		expect((await execute("Agent", { prompt: "ordinary", run_in_background: false })).details).toMatchObject({
			model: `${provider}/first`,
		});
	});

	it("switches a pending provider request before its first token and keeps the same member and history", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const calls: string[] = [];
		let history = "";
		h.setResponses([
			async (_ctx, options, _state, model) => {
				calls.push(model.id);
				entered.resolve();
				await raceWithAbortSignal(release.promise, options?.signal);
				return fauxAssistantMessage("old generation");
			},
			({ messages }, _options, _state, model) => {
				calls.push(model.id);
				history = messages.map(getMessageText).join("\n");
				return wait(1);
			},
		]);
		const member = await agent("web", { run_in_background: true });
		try {
			await entered.promise;
			const prior = (await execute("get_subagent_result", { agent_id: member.id })).details as SubagentRecord;
			await expect(execute("swarm_model", { member: "web", model: "unknown" })).rejects.toThrow(/unknown/i);
			expect((await execute("swarm", { action: "model", name: "@web", model: "second" })).details).toMatchObject({
				desired_model: "faux/second",
				timing: "next request",
			});
			expect(await joinAgent(member.id)).toMatchObject({
				id: member.id,
				status: "waiting",
				model: "faux/second",
				sessionFile: prior.sessionFile,
				workspace: prior.workspace,
			});
			expect(calls).toEqual(["first", "second"]);
			expect(history).toContain("Brief for web");
			expect(h.session.model?.id).toBe("first");
			expect(h.eventsOfType("agent_start")).toHaveLength(0);
		} finally {
			release.resolve();
		}
	});

	it("lets a running tool finish once and sends its result to the newly selected model", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const original = SwarmBoard.prototype.read;
		const calls = vi.spyOn(SwarmBoard.prototype, "read").mockImplementation(async function (
			this: SwarmBoard,
			...args
		) {
			entered.resolve();
			await release.promise;
			return original.apply(this, args);
		});
		let result = "";
		h.setResponses([
			read(),
			({ messages }, _options, _state, model) => {
				result = `${model.id} ${getMessageText(messages.at(-1))}`;
				return wait(1);
			},
		]);
		const member = await agent("reader", { run_in_background: true });
		try {
			await entered.promise;
			await execute("swarm_model", { member: "reader", model: "second" });
		} finally {
			release.resolve();
		}
		expect(await joinAgent(member.id)).toMatchObject({ status: "waiting", model: "faux/second" });
		expect(calls).toHaveBeenCalledOnce();
		expect(result).toMatch(/^second .*lastReadSeq/);
	});

	it("switches during backoff without another request to the old model", async () => {
		const started = Promise.withResolvers<void>();
		const requests: string[] = [];
		h.setResponses([
			(_ctx, _options, _state, model) => {
				requests.push(model.id);
				started.resolve();
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "quota" });
			},
			(_ctx, _options, _state, model) => {
				requests.push(model.id);
				return wait(1);
			},
		]);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const member = await agent("retry", { run_in_background: true });
		await started.promise;
		await vi.advanceTimersByTimeAsync(1);
		await execute("swarm_model", { member: "retry", model: "second" });
		expect(await joinAgent(member.id)).toMatchObject({ status: "waiting", model: "faux/second" });
		expect(requests).toEqual(["first", "second"]);
	});

	it("pauses after five retries, keeps dependencies pending and resumes on the coordinator's model decision", async () => {
		for (const subject of ["author", "verify"])
			await execute("TaskCreate", { subject, description: "assignment", agentType: "worker" });
		await execute("TaskUpdate", { taskId: "2", addBlockedBy: ["1"] });
		const started = Promise.withResolvers<void>();
		const calls: string[] = [];
		h.setResponses([
			...Array.from({ length: 6 }, () => () => {
				started.resolve();
				calls.push("failure");
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "unclassified failure" });
			}),
			fauxAssistantMessage("Waiting for a decision"),
		]);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const batch = await execute("TaskExecute", { task_ids: ["1", "2"], swarm: true });
		const [first, next] = JSON.parse(getMessageText(batch));
		await started.promise;
		await vi.advanceTimersByTimeAsync(31_001);
		vi.useRealTimers();
		const paused = await joinAgent(first.agentId);
		expect(paused).toMatchObject({
			status: "waiting",
			error: expect.stringContaining("unclassified failure"),
			issue: expect.stringContaining("5 retries"),
		});
		expect(calls).toHaveLength(6);
		await vi.waitFor(() => expect(h.session.getLastAssistantText()).toBe("Waiting for a decision"));
		expect(
			h.session.messages.filter((m) => m.role === "custom" && m.customType === "pie.swarm-model-decision"),
		).toHaveLength(1);
		expect(readTaskState(h.sessionManager).tasks.map((t) => t.status)).toEqual(["in_progress", "pending"]);
		await expect(execute("swarm_finish", { summary: "premature" })).rejects.toThrow(/Unfinished/);
		expect((await execute("post_message", { text: "@task-1 please read" })).details).toMatchObject({
			pending: ["task-1"],
		});
		expect((await execute("swarm_recover")).details).toMatchObject({ recovered: [] });
		expect((await execute("swarm_status")).details).toMatchObject({
			members: expect.arrayContaining([expect.objectContaining({ name: "task-1", waiting_for_model: true })]),
		});
		await execute("swarm_model", { member: "task-2", model: "second" });
		const selected: string[] = [];
		h.setResponses([
			read(),
			(_ctx, _options, _state, model) => {
				selected.push(model.id);
				return fauxAssistantMessage(fauxToolCall("post_message", { text: "ready" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("done"),
			(_ctx, _options, _state, model) => {
				selected.push(model.id);
				return wait(2);
			},
		]);
		await execute("swarm_model", { member: "task-1", model: "second" });
		expect(await joinAgent(first.agentId)).toMatchObject({
			status: "completed",
			model: "faux/second",
			sessionFile: paused.sessionFile,
		});
		expect(await joinAgent(next.agentId)).toMatchObject({ status: "waiting", model: "faux/second" });
		expect(selected).toEqual(["second", "second"]);
		expect(readTaskState(h.sessionManager).tasks.map((t) => t.status)).toEqual(["completed", "in_progress"]);
	});

	it("forks a settled transcript without aliasing the session or adding charges to the parent", async () => {
		h.setResponses([wait(1), wait(2)]);
		const first = await agent("first");
		const second = await agent("second", { fork: "first" });
		expect(second.status).toBe("waiting");
		expect(second.id).not.toBe(first.id);
		expect(second.sessionFile).not.toBe(first.sessionFile);
		const clone = SessionManager.open(second.sessionFile!);
		expect(clone.getHeader()?.parentSession).toBe(first.sessionFile);
		const history = (file: string) =>
			SessionManager.open(file)
				.getBranch()
				.flatMap((entry) =>
					entry.type === "message" && entry.message.role === "user" ? [getMessageText(entry.message)] : [],
				);
		expect(history(second.sessionFile!)).toEqual(["Brief for first", "Brief for second"]);
		expect(history(first.sessionFile!)).toEqual(["Brief for first"]);
		expect(h.sessionManager.getEntries().filter((e) => e.type === "usage")).toHaveLength(0);
	});

	it.each(["coordinator", "."])(
		"accepts fork %s during a live coordinator tool call without duplicate history",
		async (fork) => {
			let received = "";
			h.setResponses([
				fauxAssistantMessage(
					fauxToolCall("Agent", {
						prompt: "Review evidence",
						subagent_type: "researcher",
						swarm: "analysis",
						fork,
						inherit_context: true,
						resume: "",
						model: "",
						task_id: "",
						workspace_mode: "inherit",
						run_in_background: false,
					}),
					{ stopReason: "toolUse" },
				),
				({ messages }) => {
					received = messages.map(getMessageText).join("\n");
					return wait(1);
				},
				fauxAssistantMessage("Delegated"),
			]);
			await h.session.prompt("Coordinator-only sample 637");
			expect(received.match(/Coordinator-only sample 637/g)).toHaveLength(1);
			expect(received).toContain("Review evidence");
			const result = h.session.messages.find((m) => m.role === "toolResult" && m.toolName === "Agent");
			if (result?.role !== "toolResult") throw new Error("Missing delegation");
			const member = result.details as SubagentRecord;
			expect(member).toMatchObject({ status: "waiting", swarm: "analysis" });
			expect(SessionManager.open(member.sessionFile!).getHeader()?.parentSession).toBe(
				h.sessionManager.getSessionFile(),
			);
		},
	);

	it("allows explicit inherit for ordinary Agent and TaskExecute and explains incompatible modes", async () => {
		h.setResponses([
			fauxAssistantMessage("ordinary"),
			fauxAssistantMessage("verified"),
			fauxAssistantMessage("received"),
		]);
		expect(
			(await execute("Agent", { prompt: "read", workspace_mode: "inherit", run_in_background: false })).details,
		).toMatchObject({ status: "completed" });
		await execute("TaskCreate", { subject: "Check", description: "Check", agentType: "verifier" });
		await expect(execute("TaskExecute", { task_ids: ["1"], swarm: false, workspace_mode: "share" })).rejects.toThrow(
			/swarm: true/,
		);
		const batch = await execute("TaskExecute", {
			task_ids: ["1"],
			swarm: false,
			workspace_mode: "inherit",
			model: "",
		});
		const [run] = JSON.parse(getMessageText(batch));
		expect(await joinAgent(run.agentId)).toMatchObject({ status: "completed", output: "verified" });
		await h.session.waitForIdle();
		expect(readTaskState(h.sessionManager).tasks[0].status).toBe("completed");
	});

	it("explains how to fix an unknown fork before admitting a new member", async () => {
		await expect(agent("new", { fork: "missing" })).rejects.toThrow(/omit fork/i);
		expect((await execute("swarm_status")).details).toMatchObject({ head: 0 });
	});

	it("honors dependency gates and keeps the task assigned while sleeping", async () => {
		for (const subject of ["First", "Second"])
			await execute("TaskCreate", { subject, description: "test", agentType: "worker" });
		await execute("TaskUpdate", { taskId: "2", addBlockedBy: ["1"] });
		await expect(agent("blocked", { task_id: "2" })).rejects.toThrow(/blocked/);
		await execute("TaskUpdate", { taskId: "1", status: "completed" });
		h.setResponses([wait(1)]);
		await execute("TaskExecute", { task_ids: ["2"], swarm: true });
		const task = () => readTaskState(h.sessionManager).tasks.find((t) => t.id === "2")!;
		expect(await joinAgent(task().owner!)).toMatchObject({ swarm: "task-2", status: "waiting" });
		expect(task().status).toBe("in_progress");
		await execute("TaskStop", { task_id: "2" });
		expect(task().status).toBe("pending");
	});

	it("routes a channel handoff only to subscribers and replays historical visibility", async () => {
		h.setResponses([wait(1), wait(2), read(), wait(5)]);
		const first = await agent("first");
		const second = await agent("second");
		await execute("swarm_channel", { action: "create", channel: "ui" });
		await execute("swarm_channel", { action: "subscribe", channel: "ui", member: "first" });
		await reload();
		await execute("post_message", { text: "@#ui retest", channel: "ui" });
		expect(await joinAgent(first.id)).toMatchObject({ status: "waiting" });
		expect(await joinAgent(second.id)).toMatchObject({ status: "waiting", startedAt: second.startedAt });
		expect((await execute("swarm_status")).details).toMatchObject({
			members: expect.arrayContaining([
				expect.objectContaining({ name: "first", last_read_seq: 5 }),
				expect.objectContaining({ name: "second", last_read_seq: 2 }),
			]),
		});
	});

	it("reconciles an unnotified durable handoff after reload and does not re-run a read post", async () => {
		h.setResponses([wait(1), read(), wait(2)]);
		const member = await agent("worker");
		await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
		const board = await SwarmBoard.open(join(root, "swarm", h.sessionManager.getSessionId()));
		await board.append("coordinator", "@worker finish checking");
		await h.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("worker #2"), "warning");
		expect((await execute("swarm_recover")).details).toMatchObject({ recovered: ["worker"] });
		expect(await joinAgent(member.id)).toMatchObject({ status: "waiting" });
		expect((await execute("swarm_recover")).details).toMatchObject({ recovered: [] });
	});

	it("limits broadcasts and wakeups across reload and preserves blocked posts for recovery", async () => {
		h.setResponses([wait(1), read(), wait(2)]);
		await command("budget 1 1 60");
		const member = await agent("a");
		const broadcast = { text: "@all sample", request_id: "one" };
		const copies = await Promise.all([execute("post_message", broadcast), execute("post_message", broadcast)]);
		expect(copies.map((copy) => JSON.parse(getMessageText(copy)).duplicate)).toEqual([false, true]);
		await joinAgent(member.id);
		await reload();
		expect((await execute("post_message", broadcast)).details).toMatchObject({ duplicate: true });
		await expect(execute("post_message", { text: "@all again" })).rejects.toThrow(/cooldown/);
		expect((await execute("post_message", { text: "@a review" })).details).toMatchObject({
			head: 3,
			undelivered: ["a"],
		});
		expect((await execute("swarm_status")).details).toMatchObject({
			budget: { wakes: 1, limits: { wakes: 1, burst: 1, broadcastSeconds: 60 } },
		});
		expect((await joinAgent(member.id)).status).toBe("waiting");
	});

	it("ignores exhausted token counters from saved sessions and writes only wake limits", async () => {
		h.sessionManager.appendCustomEntry("pie.swarm-budget", {
			limits: { wakes: 64, burst: 8, tokens: 2_000_000, broadcastSeconds: 60 },
			wakes: 11,
			tokens: 2_050_864,
			recent: [],
		});
		await reload();
		h.setResponses([wait(1), read(), wait(2), wait(3)]);
		const first = await agent("first");
		expect(first.status).toBe("waiting");
		await execute("post_message", { text: "@first continue" });
		expect((await joinAgent(first.id)).status).toBe("waiting");
		expect((await agent("second")).status).toBe("waiting");
		const limits = { wakes: 64, burst: 8, broadcastSeconds: 60 };
		expect(JSON.parse(getMessageText(await execute("swarm_status"))).budget).toEqual({ limits, wakes: 12 });
		const entries = h.sessionManager
			.getEntries()
			.filter((e) => e.type === "custom" && e.customType === "pie.swarm-budget");
		expect(entries).toHaveLength(2);
		const latest = entries.at(-1);
		expect(latest?.type === "custom" && latest.data).toEqual({
			limits,
			wakes: 12,
			recent: [{ member: "first", time: expect.any(Number) }],
		});
		expect(h.sessionManager.getEntries().some((e) => e.type === "usage")).toBe(false);
		await command("budget");
		expect(notify.mock.lastCall?.[0]).not.toMatch(/tokens|cost/i);
	});

	it("retires waiting and active members but leaves the independent worker running", async () => {
		const entered = Promise.withResolvers<void>();
		const active = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		h.setResponses([
			wait(1),
			async (_ctx, options) => {
				entered.resolve();
				await raceWithAbortSignal(finish.promise, options?.signal);
				return fauxAssistantMessage("not expected");
			},
			async (_ctx, options) => {
				active.resolve();
				await raceWithAbortSignal(finish.promise, options?.signal);
				return fauxAssistantMessage("independent");
			},
		]);
		const waiting = await agent("waiting");
		const running = await agent("running", { run_in_background: true });
		await entered.promise;
		const independent = execute("Agent", { prompt: "ordinary", run_in_background: false });
		try {
			await active.promise;
			await command("stop");
			expect((await joinAgent(waiting.id)).status).toBe("stopped");
			expect((await joinAgent(running.id)).status).toBe("stopped");
			expect((await execute("swarm_status")).details).toMatchObject({ monitor: false });
		} finally {
			finish.resolve();
		}
		expect((await independent).details).toMatchObject({ status: "completed", output: "independent" });
	});
});
