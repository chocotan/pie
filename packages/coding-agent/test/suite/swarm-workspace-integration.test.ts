import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentTools,
	type JsonObject,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getPackageDir } from "../../src/config.ts";
import { isToolCallEventType, type ToolCallEvent, type ToolResultEvent } from "../../src/core/extensions/types.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createSubagentsExtension, type SubagentRecord } from "../../src/extensions/subagents/index.ts";
import { createHarness, createTestUiContext, getMessageText, getToolResult, type Harness } from "./harness.ts";

let agentDir: string;
let harness: Harness;
const calls: ToolCallEvent[] = [];
const results: ToolResultEvent[] = [];

beforeEach(async () => {
	calls.length = 0;
	results.length = 0;
	agentDir = await mkdtemp(join(tmpdir(), "pie-swarm-agent-"));
	harness = await createHarness({
		sessionManager: SessionManager.create(agentDir, join(agentDir, "sessions")),
		extensionFactories: [
			createSubagentsExtension({ agentDir }),
			(pi) => {
				pi.on("tool_call", (event) => {
					if (!event.parentToolCallId) return;
					calls.push(event);
					if (isToolCallEventType("write", event)) event.input.content += " via parent";
				});
				pi.on("tool_result", (event) => {
					if (event.parentToolCallId) results.push(event);
				});
			},
		],
	});
	// The harness runs built-ins in tempDir; the agent's checkouts must live outside that repository.
	const env = {
		...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
		GIT_CONFIG_GLOBAL: devNull,
		GIT_CONFIG_NOSYSTEM: "1",
	};
	const git = (...args: string[]) => execFileSync("git", args, { cwd: harness.tempDir, env, stdio: "pipe" });
	git("init", "-b", "main");
	const file = join(harness.tempDir, "tracked.txt");
	await writeFile(file, "committed");
	git("add", "tracked.txt");
	git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "base");
	await writeFile(file, "parent draft");
	harness.settingsManager.setProjectTrusted(true);
	await harness.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext() });
	await harness.session.prompt("/swarm");
});

afterEach(async () => {
	await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	harness.cleanup();
	await rm(agentDir, { recursive: true, force: true });
});

function call(name: string, args: JsonObject) {
	return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

async function delegate(args: JsonObject, ...child: FauxResponseStep[]) {
	harness.setResponses([call("Agent", { ...args, run_in_background: false }), ...child, fauxAssistantMessage("Done")]);
	await harness.session.prompt("Delegate this task to the swarm");
	return getToolResult(harness, "Agent");
}

describe.each(["share", "branch"] as const)("Swarm %s workspace", (mode) => {
	const args = { swarm: "author", workspace_mode: mode, prompt: "Edit tracked.txt and write a report" };

	it("reads trusted skills and untracked OpenSpec inputs through the parent from a coordinator fork", async () => {
		const projectSkill = join(harness.tempDir, ".agents/skills/openspec/SKILL.md");
		const builtinSkill = join(getPackageDir(), "skills/ponytail/SKILL.md");
		await mkdir(join(harness.tempDir, ".agents/skills/openspec"), { recursive: true });
		await mkdir(join(harness.tempDir, "openspec/changes"), { recursive: true });
		await writeFile(projectSkill, "Project skill");
		await writeFile(join(harness.tempDir, "openspec/config.yaml"), "schema: spec-driven");
		const result = await delegate(
			{
				...args,
				prompt: "Read the project instructions",
				subagent_type: "researcher",
				fork: "coordinator",
				inherit_context: true,
			},
			call("read", { path: projectSkill }),
			call("read", { path: builtinSkill, limit: 3 }),
			call("read", { path: "openspec/config.yaml" }),
			call("swarm_wait", { since: 1 }),
		);
		expect(result.details).toMatchObject({ status: "waiting", workspaceMode: mode });
		const { workspace } = result.details as SubagentRecord;
		expect(calls).toMatchObject([
			{ toolName: "read", input: { path: projectSkill } },
			{ toolName: "read", input: { path: builtinSkill } },
			{ toolName: "read", input: { path: join(workspace!, "openspec/config.yaml") } },
		]);
		expect(results.map((r) => r.isError)).toEqual([false, false, false]);
		expect(getMessageText(results[0])).toContain("Project skill");
		expect(getMessageText(results[1])).toContain("ponytail");
		expect(getMessageText(results[2])).toContain("spec-driven");
	});

	it("rebases built-in file calls through the parent's hooks and preserves the parent draft", async () => {
		const parentTools = harness.session.getAllTools();
		for (const name of ["edit", "write"]) {
			expect(parentTools.find((tool) => tool.name === name)?.sourceInfo.path).toBe(`builtin:${name}`);
		}
		const result = await delegate(
			args,
			call("edit", { path: "tracked.txt", edits: [{ oldText: "committed", newText: "child edit" }] }),
			call("write", { path: "report.txt", content: "child report" }),
			fauxAssistantMessage("Updated"),
		);
		expect(result.details, getMessageText(result)).toMatchObject({ status: "completed", workspaceMode: mode });
		const { workspace } = result.details as SubagentRecord;
		if (!workspace) throw new Error("Missing swarm workspace");
		expect((await stat(join(workspace, ".git"))).isFile()).toBe(mode === "share");
		const tracked = join(workspace, "tracked.txt");
		const report = join(workspace, "report.txt");
		const parentToolCallId = result.toolCallId;
		expect(calls).toMatchObject([
			{ parentToolCallId, toolName: "edit", input: { path: tracked } },
			{ parentToolCallId, toolName: "write", input: { path: report } },
		]);
		expect(results).toMatchObject([
			{ parentToolCallId, toolName: "edit", isError: false },
			{ parentToolCallId, toolName: "write", isError: false },
		]);
		expect(await readFile(tracked, "utf8")).toBe("child edit");
		expect(await readFile(report, "utf8")).toBe("child report via parent");
		expect(await readFile(join(harness.tempDir, "tracked.txt"), "utf8")).toBe("parent draft");
		expect(existsSync(join(harness.tempDir, "report.txt"))).toBe(false);
	});

	it("rejects an untrusted project before creating a checkout", async () => {
		harness.settingsManager.setProjectTrusted(false);
		const result = await delegate(args);
		expect(result.isError).toBe(true);
		expect(getMessageText(result)).toMatch(/project trust/i);
		expect(existsSync(join(agentDir, "swarm", harness.sessionManager.getSessionId(), "workspaces"))).toBe(false);
	});
});

it("lets a swarm verifier read through the parent without exposing bash, edit or write", async () => {
	const forbidden = ["bash", "edit", "write"];
	expect(harness.session.getCallableToolNames()).toEqual(expect.arrayContaining(forbidden));
	let tools: string[] = [];
	const result = await delegate(
		{ swarm: "auditor", subagent_type: "verifier", prompt: "Check tracked.txt" },
		({ messages }) => {
			tools = getCurrentTools(messages).map((tool) => tool.name);
			return call("read", { path: "tracked.txt" });
		},
		fauxAssistantMessage("Checked"),
	);
	expect(result.details, getMessageText(result)).toMatchObject({ agent: "verifier", status: "completed" });
	expect(tools).toContain("read");
	for (const name of forbidden) expect(tools).not.toContain(name);
	expect(results).toMatchObject([{ parentToolCallId: result.toolCallId, toolName: "read", isError: false }]);
	expect(getMessageText(results[0])).toContain("parent draft");
});
