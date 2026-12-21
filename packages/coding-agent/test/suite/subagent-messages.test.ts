import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { createSubagentsExtension, type SubagentRecord } from "../../src/extensions/subagents/index.ts";
import { createHarness, createTestUiContext, getMessageText, getToolResult, getUserTexts } from "./harness.ts";

describe("native worker messages", () => {
	it.each(["idle", "busy"])("delivers an update to the %s parent before completion", async (state) => {
		const agentDir = join(tmpdir(), `pie-test-${randomUUID()}`);
		const harness = await createHarness({ extensionFactories: [createSubagentsExtension({ agentDir })] });
		const { session } = harness;
		const send = Promise.withResolvers<void>();
		const sent = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const description = "Inspect the parser";
		const message = "Found a failing input";
		let parentInput = "";
		try {
			await session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext() });
			const afterDelegation: FauxResponseFactory = async ({ messages }) => {
				const last = messages.at(-1);
				if (last?.role === "toolResult" && last.toolName === "Agent") {
					if (state === "idle") return fauxAssistantMessage("Delegated");
					send.resolve();
					await sent.promise;
					// Steering reaches the very next tool boundary; a follow-up would wait for the run to end.
					return fauxAssistantMessage(fauxToolCall("list_subagents", {}), { stopReason: "toolUse" });
				}
				await send.promise;
				const args: Record<string, string> =
					state === "idle" ? { message } : { message, agentId: "fake", agent: "reviewer", description: "fake" };
				return fauxAssistantMessage(fauxToolCall("send_parent_message", args), { stopReason: "toolUse" });
			};
			const afterSend: FauxResponseFactory = async ({ messages }) => {
				const last = messages.at(-1);
				if (last?.role === "toolResult" && last.toolName === "send_parent_message") {
					sent.resolve();
					await finish.promise;
					return fauxAssistantMessage("Parser verified");
				}
				parentInput = getMessageText(last);
				return fauxAssistantMessage("Update received");
			};
			harness.setResponses([
				fauxAssistantMessage(
					fauxToolCall("Agent", { prompt: "Check parser inputs", description, run_in_background: true }),
					{ stopReason: "toolUse" },
				),
				afterDelegation,
				afterDelegation,
				afterSend,
				afterSend,
				fauxAssistantMessage("Completion received"),
			]);

			await session.prompt("Delegate");
			const { id } = getToolResult(harness, "Agent").details as SubagentRecord;
			if (state === "idle") {
				expect(session.isIdle).toBe(true);
				send.resolve();
			}
			await vi.waitFor(() => expect(session.getLastAssistantText()).toBe("Update received"));
			await session.waitForIdle();
			expect(harness.eventsOfType("agent_start")).toHaveLength(state === "idle" ? 2 : 1);
			expect(parentInput).toContain(id);
			expect(parentInput).toContain(message);
			const notices = () => session.messages.filter((entry) => entry.role === "custom");
			const update = {
				customType: "pie.subagent-message",
				display: true,
				content: expect.stringContaining(message),
				details: { agentId: id, agent: "worker", description, message },
			};
			expect(notices()).toMatchObject([update]);

			finish.resolve();
			await vi.waitFor(() => expect(session.getLastAssistantText()).toBe("Completion received"));
			await session.waitForIdle();
			expect(notices()).toMatchObject([
				update,
				{ customType: "pie.subagent-completion", details: { id, status: "completed", output: "Parser verified" } },
			]);
			expect(getUserTexts(harness)).toEqual(["Delegate"]);
		} finally {
			send.resolve();
			sent.resolve();
			finish.resolve();
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			harness.cleanup();
		}
	});
});
