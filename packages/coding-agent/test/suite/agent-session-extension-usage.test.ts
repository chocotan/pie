// Usage an extension records with pi.appendUsage() must count in the session's totals. appendUsage only
// writes the entry; the counting happens in the stats and breakdown code, which must not filter by `kind`.
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, type Usage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../../src/core/agent-session.ts";
import type { ExtensionAPI, UsageRecord } from "../../src/core/extensions/types.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { getUsageCostBreakdown } from "../../src/core/usage-totals.ts";
import { createSubagentsExtension, SUBAGENT_ENTRY, type SubagentRecord } from "../../src/extensions/subagents/index.ts";
import { createHarness, type Harness } from "./harness.ts";

const subagentUsage: Usage = {
	input: 10,
	output: 20,
	cacheRead: 30,
	cacheWrite: 40,
	totalTokens: 100,
	cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
};

describe("pi.appendUsage", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it.each(["subagent", "subagent_summary", "plugin_usage"])(
		"counts %s usage without adding model context and emits the appended entry once",
		async (kind) => {
			let api!: ExtensionAPI;
			const harness = await createHarness({
				extensionFactories: [
					(pi) => {
						api = pi;
					},
				],
			});
			harnesses.push(harness);

			await harness.session.prompt("one");
			const before = harness.session.getSessionStats();
			const contextBefore = harness.sessionManager.buildSessionProjection().messages;
			const record: UsageRecord = {
				kind,
				provider: "subagent-provider",
				model: "subagent-model",
				usage: subagentUsage,
				note: "Delegated work",
			};
			api.appendUsage(record);
			const after = harness.session.getSessionStats();
			const entries = harness.sessionManager.getEntries().filter((entry) => entry.type === "usage");

			expect(entries).toMatchObject([{ type: "usage", ...record }]);
			expect(harness.eventsOfType("entry_appended").filter((event) => event.entry.type === "usage")).toEqual([
				{ type: "entry_appended", entry: entries[0] },
			]);
			expect(harness.sessionManager.buildSessionProjection().messages).toEqual(contextBefore);
			expect(after.tokens.input).toBe(before.tokens.input + subagentUsage.input);
			expect(after.tokens.output).toBe(before.tokens.output + subagentUsage.output);
			expect(after.tokens.cacheRead).toBe(before.tokens.cacheRead + subagentUsage.cacheRead);
			expect(after.tokens.cacheWrite).toBe(before.tokens.cacheWrite + subagentUsage.cacheWrite);
			expect(after.cost).toBeCloseTo(before.cost + subagentUsage.cost.total);
			expect(getUsageCostBreakdown(harness.sessionManager.getEntries())).toContainEqual({
				key: "subagent-provider/subagent-model",
				cost: 1,
				tokens: 100,
			});
		},
	);

	it("rejects usage recorded by a stale extension instance", async () => {
		let api!: ExtensionAPI;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					api = pi;
				},
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.session.extensionRunner.invalidate();

		expect(() =>
			api.appendUsage({ kind: "subagent", provider: "faux", model: "faux-1", usage: subagentUsage }),
		).toThrow("stale");
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "usage")).toEqual([]);
	});

	it("forwards only new assistant, explicit and summary usage from a resumed Pie subagent", async () => {
		const harness = await createHarness({
			extensionFactories: [createSubagentsExtension({ agentDir: join(tmpdir(), `pie-test-${randomUUID()}`) })],
		});
		harnesses.push(harness);
		const model = harness.getModel();
		const manager = SessionManager.create(harness.tempDir, join(harness.tempDir, "child"));
		manager.appendMessage({ ...fauxAssistantMessage("Previous result"), usage: subagentUsage });
		manager.appendUsage("cache_warm", model.provider, model.id, subagentUsage, "Previous refresh");
		harness.sessionManager.appendCustomEntry(SUBAGENT_ENTRY, {
			id: "previous",
			agent: "worker",
			description: "Previous task",
			prompt: "Previous prompt",
			status: "completed",
			model: `${model.provider}/${model.id}`,
			thinking: "off",
			startedAt: 1,
			output: "Previous result",
			sessionFile: manager.getSessionFile(),
		} satisfies SubagentRecord);
		await harness.session.bindExtensions({});
		const originalPrompt = AgentSession.prototype.prompt;
		let childUsage!: Usage;
		const prompt = vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(async function (
			this: AgentSession,
			text,
			options,
		) {
			const child = this.sessionManager;
			child.appendUsage("cache_warm", "warm-provider", "warm-model", subagentUsage, "New refresh");
			child.appendCompaction("Compacted context", child.getLeafId(), 100, undefined, true, subagentUsage);
			child.branchWithSummary(child.getLeafId(), "Branch context", undefined, true, subagentUsage);
			await originalPrompt.call(this, text, options);
			const last = this.messages.at(-1);
			if (last?.role !== "assistant") throw new Error("Missing child response");
			childUsage = last.usage;
		});
		try {
			harness.setResponses([fauxAssistantMessage("Resumed result")]);
			const result = await harness.session
				.getToolDefinition("Agent")!
				.execute(
					"resume",
					{ prompt: "Continue", resume: "previous", run_in_background: false },
					undefined,
					undefined,
					harness.session.extensionRunner.createToolContext("resume", undefined),
				);
			expect(result.details).toMatchObject({ status: "completed", output: "Resumed result" });
			const entries = harness.sessionManager.getEntries().filter((entry) => entry.type === "usage");
			expect(entries).toMatchObject([
				{
					kind: "subagent",
					provider: "warm-provider",
					model: "warm-model",
					usage: subagentUsage,
					note: "New refresh",
				},
				{ kind: "subagent_summary", provider: model.provider, model: model.id, usage: subagentUsage },
				{ kind: "subagent_summary", provider: model.provider, model: model.id, usage: subagentUsage },
				{ kind: "subagent", provider: model.provider, model: model.id, usage: childUsage },
			]);
			expect(
				harness
					.eventsOfType("entry_appended")
					.filter((event) => event.entry.type === "usage")
					.map((event) => event.entry),
			).toEqual(entries);
			expect(harness.session.getSessionStats()).toMatchObject({
				assistantMessages: 0,
				tokens: {
					input: 30 + childUsage.input,
					output: 60 + childUsage.output,
					cacheRead: 90 + childUsage.cacheRead,
					cacheWrite: 120 + childUsage.cacheWrite,
					total: 300 + childUsage.totalTokens,
				},
				cost: 3 + childUsage.cost.total,
			});
			expect(harness.session.messages).toEqual([]);
		} finally {
			prompt.mockRestore();
		}
	});
});
