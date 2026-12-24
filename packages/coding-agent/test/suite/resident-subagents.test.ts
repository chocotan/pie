// A waiting agent keeps its session while giving up its execution slot.
import { chmod, copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { cleanupSessionResources, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentSession } from "../../src/core/agent-session.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createSubagentsExtension, type SubagentRecord } from "../../src/extensions/subagents/index.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

let root: string;
let h: Harness;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "pie-resident-"));
	h = await createHarness({
		models: [{ id: "first" }, { id: "second" }],
		extensionFactories: [createSubagentsExtension({ agentDir: root })],
		sessionManager: SessionManager.create(root, join(root, "sessions")),
	});
	await h.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext() });
});

afterEach(async () => {
	await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	h.cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

async function execute(name: string, args: Record<string, unknown>) {
	const ctx = h.session.extensionRunner.createToolContext(name, undefined);
	return (await h.session.getToolDefinition(name)!.execute(name, args, undefined, undefined, ctx)).details;
}

async function launch(args: Record<string, unknown>) {
	return (await execute("Agent", { prompt: "Check the parser", run_in_background: false, ...args })) as SubagentRecord;
}

function observeSessions() {
	const sessions: AgentSession[] = [];
	const original = AgentSession.prototype.prompt;
	vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(function (this: AgentSession, ...args) {
		sessions.push(this);
		return original.apply(this, args);
	});
	return sessions;
}

it("reuses one Swarm session through waits and model changes, releasing it on retirement", async () => {
	await h.session.prompt("/swarm");
	const sessions = observeSessions();
	const dispose = vi.spyOn(AgentSession.prototype, "dispose");
	const wait = (since: number) =>
		fauxAssistantMessage(fauxToolCall("swarm_wait", { since }), { stopReason: "toolUse" });
	const read = () => fauxAssistantMessage(fauxToolCall("read_board", {}), { stopReason: "toolUse" });
	h.setResponses([wait(1), read(), wait(2), read(), wait(3)]);
	const first = await launch({ swarm: "parser" });
	expect(first.status).toBe("waiting");
	const session = sessions[0];
	const stream = session.agent.streamFunction;
	expect(dispose.mock.contexts).not.toContain(session);
	await execute("swarm_model", { member: "parser", model: "second" });
	for (const text of ["@parser check again", "@parser check empty input"]) {
		await execute("post_message", { text });
		const next = await execute("get_subagent_result", { agent_id: first.id, wait: true });
		expect(next).toMatchObject({ status: "waiting", model: "faux/second", turns: 2, sessionFile: first.sessionFile });
		expect(sessions.at(-1)).toBe(session);
		expect(session.agent.streamFunction).toBe(stream);
		expect(session.model?.id).toBe("second");
		expect(dispose.mock.contexts).not.toContain(session);
	}
	expect(sessions).toHaveLength(3);
	await execute("swarm_kill", { member: "parser" });
	expect(dispose.mock.contexts.filter((child) => child === session)).toHaveLength(1);
});

it("keeps the ordinary native session until parent shutdown and rebinds tools on resume", async () => {
	const sessions = observeSessions();
	const dispose = vi.spyOn(AgentSession.prototype, "dispose");
	h.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
	const first = await launch({});
	const session = sessions[0];
	const oldTool = session.getToolDefinition("send_parent_message");
	const next = await launch({ resume: first.id });
	expect(next.output).toBe("second");
	expect(sessions[1]).toBe(session);
	expect(session.getToolDefinition("send_parent_message")).not.toBe(oldTool);
	expect(dispose.mock.contexts).not.toContain(session);
	await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
	expect(dispose.mock.contexts.filter((child) => child === session)).toHaveLength(1);
});

it("never runs two prompts on the same transcript and releases the idle child on SDK cleanup", async () => {
	const sessions = observeSessions();
	const dispose = vi.spyOn(AgentSession.prototype, "dispose");
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	h.setResponses([
		fauxAssistantMessage("ready"),
		async () => {
			started.resolve();
			await release.promise;
			return fauxAssistantMessage("done");
		},
	]);
	const first = await launch({});
	const next = launch({ resume: first.id });
	try {
		await started.promise;
		await expect(launch({ resume: first.id })).rejects.toThrow(/already running/);
	} finally {
		release.resolve();
	}
	await next;
	cleanupSessionResources(h.session.sessionId);
	expect(dispose.mock.contexts.filter((child) => child === sessions[0])).toHaveLength(1);
});

it.skipIf(process.platform === "win32")(
	"keeps an external ACP process alive across assignments and closes it with the parent",
	async () => {
		const executable = join(root, "agy");
		await copyFile(new URL("../fixtures/resident-acp.mjs", import.meta.url), executable);
		await chmod(executable, 0o700);
		vi.stubEnv("PATH", [root, dirname(process.execPath)].join(delimiter));
		const first = await launch({ subagent_type: "agy" });
		expect(first.status, first.error).toBe("completed");
		expect(first.output).toMatch(/^\d+\/1$/);
		const pid = Number(first.output.split("/")[0]);
		expect(process.kill(pid, 0)).toBe(true);
		// Ordinary result retention must not evict the only handle to a live ACP process.
		h.setResponses(Array.from({ length: 11 }, () => fauxAssistantMessage("unrelated")));
		for (let i = 0; i < 11; i++) await launch({});
		const next = await launch({ resume: first.id });
		expect(next.output, next.error).toBe(`${pid}/2`);
		expect(next.acpSessionId).toBe(first.acpSessionId);
		await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
	},
);
