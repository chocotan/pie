import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isToolCallEventType } from "../../src/core/extensions/types.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createSubagentsExtension, SUBAGENT_ENTRY, type SubagentRecord } from "../../src/extensions/subagents/index.ts";
import { createHarness, createTestUiContext, getMessageText, getUserTexts, type Harness } from "./harness.ts";

let agentDir: string;
let h: Harness;
const input = vi.fn<() => Promise<string | undefined>>(async () => undefined);
const intercept = vi.fn();

beforeEach(async () => {
	input.mockClear();
	intercept.mockClear();
	agentDir = await mkdtemp(join(tmpdir(), "pie-fork-sub-"));
	h = await createHarness({
		sessionManager: SessionManager.create(agentDir, join(agentDir, "sessions")),
		extensionFactories: [
			createSubagentsExtension({ agentDir }),
			(pi) => {
				pi.on("tool_call", (event) => {
					if (isToolCallEventType("read", event) && event.input.path === "requested.txt") {
						intercept(event.parentToolCallId);
						event.input.path = "actual.txt";
					}
				});
			},
		],
	});
	await h.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext({ input }) });
});

afterEach(async () => {
	await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	h.cleanup();
	await rm(agentDir, { recursive: true, force: true });
});

function latestRecord() {
	const entry = h.sessionManager.getBranch().findLast((e) => e.type === "custom" && e.customType === SUBAGENT_ENTRY);
	if (entry?.type === "custom") return entry.data as SubagentRecord;
	return undefined;
}

function read(path: string) {
	return fauxAssistantMessage(fauxToolCall("read", { path }), { stopReason: "toolUse" });
}

describe.each(["fork-sub", "fork-sub-nohis"])("/%s", (command) => {
	it("starts a background worker with the requested history and reports completion to the same parent", async () => {
		await writeFile(join(h.tempDir, "history.txt"), "old file contents");
		const started = Promise.withResolvers<readonly Message[]>();
		const finish = Promise.withResolvers<void>();
		const notified = Promise.withResolvers<void>();
		h.setResponses([
			read("history.txt"),
			fauxAssistantMessage("old answer"),
			async ({ messages }) => {
				started.resolve(messages);
				await finish.promise;
				return fauxAssistantMessage("worker output");
			},
			() => {
				notified.resolve();
				return fauxAssistantMessage("completion received");
			},
		]);
		await h.session.prompt("old question");
		const parentId = h.sessionManager.getSessionId();
		try {
			await h.session.prompt(`/${command} new task`);
			const messages = (await started.promise).filter((m) => m.role !== "system");
			expect(h.faux.state.callCount).toBe(3);
			expect(h.eventsOfType("agent_start")).toHaveLength(1);
			expect(h.session.isIdle).toBe(true);
			expect(latestRecord()).toMatchObject({ agent: "worker", prompt: "new task", status: "running" });
			const history =
				command === "fork-sub"
					? [
							["user", "old question"],
							["assistant", ""],
							["toolResult", "old file contents"],
							["assistant", "old answer"],
						]
					: [];
			expect(messages.map((m) => [m.role, getMessageText(m)])).toEqual([...history, ["user", "new task"]]);
			if (command === "fork-sub") {
				expect(messages[1]).toMatchObject({ content: [{ type: "toolCall", name: "read" }] });
			}
		} finally {
			finish.resolve();
		}
		await notified.promise;
		await h.session.waitForIdle();
		expect(h.sessionManager.getSessionId()).toBe(parentId);
		expect(getUserTexts(h)).toEqual(["old question"]);
		expect(h.session.getLastAssistantText()).toBe("completion received");
		expect(h.faux.state.callCount).toBe(4);
		const record = latestRecord();
		expect(record).toMatchObject({ status: "completed", output: "worker output" });
		expect(record?.swarm).toBeUndefined();
		if (!record?.sessionFile) throw new Error("Missing worker session");
		const child = SessionManager.open(record.sessionFile);
		expect(child.getSessionId()).not.toBe(parentId);
		expect(child.buildSessionContext().messages.slice(-2).map(getMessageText)).toEqual(["new task", "worker output"]);
		expect(
			h.session.messages.filter((m) => m.role === "custom" && m.customType === "pie.subagent-completion"),
		).toMatchObject([{ display: true, details: { id: record.id, status: "completed", output: "worker output" } }]);
	});

	it("does nothing when the task input is cancelled", async () => {
		await h.session.prompt(`/${command}`);
		expect(input).toHaveBeenCalledTimes(1);
		expect(latestRecord()).toBeUndefined();
		expect(h.faux.state.callCount).toBe(0);
		expect(h.session.messages).toEqual([]);
	});
});

it("keeps the dispatch-time branch while the worker waits for a free slot", async () => {
	const full = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const history = Promise.withResolvers<string[]>();
	let running = 0;
	const hold = async () => {
		if (++running === 4) full.resolve();
		await release.promise;
		return fauxAssistantMessage("free slot");
	};
	h.setResponses([fauxAssistantMessage("first answer"), hold, hold, hold, hold, fauxAssistantMessage("later answer")]);
	try {
		await h.session.prompt("first question");
		for (let index = 0; index < 4; index++) await h.session.prompt(`/fork-sub-nohis hold ${index}`);
		await full.promise;
		await h.session.prompt("/fork-sub queued task");
		expect(latestRecord()).toMatchObject({ status: "queued", prompt: "queued task" });
		await h.session.prompt("later question");
		expect(h.session.getLastAssistantText()).toBe("later answer");
		h.appendResponses(
			Array.from({ length: 8 }, () => ({ messages }) => {
				if (getMessageText(messages.at(-1)) === "queued task")
					history.resolve(messages.filter((m) => m.role !== "system").map(getMessageText));
				return fauxAssistantMessage("received");
			}),
		);
	} finally {
		release.resolve();
	}
	expect(await history.promise).toEqual(["first question", "first answer", "queued task"]);
	await vi.waitFor(() => expect(latestRecord()?.output).toBe("received"));
	await h.session.waitForIdle();
});

it("uses the current edited history and excludes an unfinished tool batch", async () => {
	const manager = h.sessionManager;
	const question = manager.appendMessage({ role: "user", content: "old question", timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("answer"));
	manager.appendContextEdit(question, { content: "edited question" });
	manager.appendMessage(read("not-yet-read.txt"));
	const started = Promise.withResolvers<readonly Message[]>();
	const notified = Promise.withResolvers<void>();
	h.setResponses([
		({ messages }) => {
			started.resolve(messages);
			return fauxAssistantMessage("checked");
		},
		() => {
			notified.resolve();
			return fauxAssistantMessage("received");
		},
	]);
	input.mockResolvedValueOnce("  check this  ");
	await h.session.prompt("/fork-sub");
	const messages = (await started.promise).filter((m) => m.role !== "system");
	expect(messages.map(getMessageText)).toEqual(["edited question", "answer", "check this"]);
	await notified.promise;
	await h.session.waitForIdle();
});

it("branches an in-memory TUI conversation without writing a transcript", async () => {
	const memory = await createHarness({ extensionFactories: [createSubagentsExtension({ agentDir })] });
	try {
		await memory.session.bindExtensions({ mode: "tui", uiContext: createTestUiContext() });
		const started = Promise.withResolvers<readonly Message[]>();
		const notified = Promise.withResolvers<void>();
		memory.setResponses([
			fauxAssistantMessage("earlier answer"),
			({ messages }) => {
				started.resolve(messages);
				return fauxAssistantMessage("subagent result");
			},
			() => {
				notified.resolve();
				return fauxAssistantMessage("received");
			},
		]);
		await memory.session.prompt("earlier question");
		await memory.session.prompt("/fork-sub check this");
		const messages = (await started.promise).filter((m) => m.role !== "system");
		expect(messages.map(getMessageText)).toEqual(["earlier question", "earlier answer", "check this"]);
		await notified.promise;
		await memory.session.waitForIdle();
		const entry = memory.sessionManager
			.getBranch()
			.findLast((e) => e.type === "custom" && e.customType === SUBAGENT_ENTRY);
		expect(entry).toMatchObject({ data: { status: "completed", sessionFile: undefined } });
	} finally {
		await memory.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		memory.cleanup();
	}
});

it("routes a first-command /fork-sub-nohis read through the parent's tool_call hook", async () => {
	await writeFile(join(h.tempDir, "actual.txt"), "redirected by parent");
	const result = Promise.withResolvers<Message | undefined>();
	const notified = Promise.withResolvers<void>();
	h.setResponses([
		read("requested.txt"),
		({ messages }) => {
			result.resolve(messages.at(-1));
			return fauxAssistantMessage("read complete");
		},
		() => {
			notified.resolve();
			return fauxAssistantMessage("received");
		},
	]);
	await h.session.prompt("/fork-sub-nohis read the file");
	const message = await result.promise;
	await notified.promise;
	await h.session.waitForIdle();
	expect(intercept).toHaveBeenCalledExactlyOnceWith(expect.any(String));
	expect(message).toMatchObject({ role: "toolResult", toolName: "read", isError: false });
	expect(getMessageText(message)).toBe("redirected by parent");
	expect(latestRecord()).toMatchObject({ status: "completed", output: "read complete" });
});
