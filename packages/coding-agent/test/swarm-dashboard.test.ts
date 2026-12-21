import { getKeybindings, setKeybindings, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { teamOverview } from "../src/extensions/subagents/swarm-dashboard.ts";
import type { SwarmSnapshot } from "../src/extensions/subagents/swarm-view.ts";
import type { TaskRecord } from "../src/extensions/tasks/index.ts";
import type { WorkItem } from "../src/extensions/work-panel.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

const keys = getKeybindings();
const now = Date.parse("2026-01-01T01:00:00Z");
const actions = { open: vi.fn(), select: vi.fn() };
const worker = {
	name: "api",
	role: "worker",
	agent_id: "worker-id",
	last_read_seq: 0,
	last_post_seq: 0,
	last_nudged_seq: 0,
	last_park_blocked_seq: 0,
	mentions_only: true,
	killed: false,
	status: "running",
	startedAt: now - 65_000,
	activeTool: "read",
	model: "faux/local",
	thinking: "high",
} as const;
const plan = {
	goal: { title: "发布接口", line: "先验证再构建" },
	tasks: { api: "检查接口", qa: "验收", docs: "补齐文档" },
	threads: [
		{ id: "api", title: "开发", goal: "通过测试", tasks: ["api", "qa"] },
		{ id: "docs", title: "文档", goal: "发布说明", tasks: ["docs"] },
	],
};
const snapshot: SwarmSnapshot = {
	objective: "旧目标",
	posts: [
		{ agent: "api", time: new Date(now - 120_000).toISOString(), seq: 1, text: "private body" },
		{ agent: "api", time: new Date(now).toISOString(), seq: 2, text: "private control", kind: "control" },
	],
	members: [
		worker,
		{ ...worker, name: "qa", agent_id: "qa-id", status: "waiting", finishedAt: now - 33_000, activeTool: undefined },
	],
	targets: () => [],
	budget: "",
};
const agent: WorkItem = {
	...actions,
	kind: "agent",
	record: {
		id: "agent-id",
		agent: "worker",
		description: "检查依赖",
		status: "queued",
		taskId: "2",
		prompt: "private prompt",
		output: "private output",
		thinking: "private thoughts",
		model: "faux/local",
		startedAt: now - 20_000,
	},
};
const shell: WorkItem = {
	...actions,
	kind: "shell",
	record: {
		id: "build",
		name: "打包",
		description: "private description",
		command: "private command",
		cwd: "/private/cwd",
		outputPath: "/private/log",
		shell: "bash",
		bytesWritten: 0,
		startedAt: now - 40_000,
		finishedAt: now - 32_000,
		status: "failed",
		notifyOnCompletion: true,
		triggerOnCompletion: true,
	},
};
const cron: WorkItem = {
	...actions,
	kind: "schedule",
	record: {
		id: "cron",
		description: "private cron",
		message: "private message",
		cron: "* * * * *",
		status: "scheduled",
		startedAt: now,
		nextRunAt: now + 60_000,
	},
};

function task(id: string, subject: string, changes: Partial<TaskRecord> = {}): TaskRecord {
	return { id, subject, status: "pending", description: "private notes", metadata: {}, blockedBy: [], ...changes };
}

function text(rows: string[]) {
	return rows.map(stripTerminalSequences).join("\n");
}

describe("teamOverview", () => {
	beforeEach(() => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
		vi.useFakeTimers({ now });
	});
	afterEach(() => {
		setKeybindings(keys);
		vi.useRealTimers();
	});

	it("keeps the session ledger, dependency edges and actual executors alongside all plan threads", () => {
		const tasks = [
			task("1", "定义接口", { status: "completed", owner: "worker-id" }),
			task("2", "验证依赖", { blockedBy: ["1"] }),
			task("3", "构建发布包", { status: "in_progress", owner: "bg:build" }),
			task("4", "独立检查", { status: "completed" }),
		];
		const swarm: WorkItem = { ...agent, record: { ...agent.record, id: "qa-id", swarm: "qa", taskId: undefined } };
		const work = vi.fn(() => ({ tasks, items: [agent, shell, swarm, cron] }));
		const view = teamOverview({ ...snapshot, work }, plan, 120);
		expect(work).toHaveBeenCalledOnce();
		expect(stripTerminalSequences(view.goal)).toBe("发布接口 · 先验证再构建");
		expect(view.progress).toBe("2/4 completed · 1 in progress");
		expect(text(view.tasks)).toContain("T1 定义接口 [completed]  @api");
		expect(text(view.tasks)).toContain("T2 ← T1 验证依赖 [pending]  Agent 检查依赖");
		expect(text(view.tasks)).toContain("T3 构建发布包 [in progress]  BG 打包");
		expect(text(view.tasks)).toContain("T4 独立检查 [completed]");
		expect(text(view.tasks)).toMatch(/1\/2.*开发 · 通过测试.*@api.*检查接口.*@qa.*waiting.*验收/);
		expect(text(view.tasks)).toMatch(/0\/1.*文档 · 发布说明.*@docs.*planned.*补齐文档/);
		expect(view.people).toBe("2 members · 1 waiting");
		expect(view.roster).toHaveLength(2);
		expect(text(view.roster)).toMatch(
			/@api.*running.*1m 05s.*T1.*定义接口.*read.*faux\/local \(high\).*posted 2m ago #1/,
		);
		expect(text(view.background)).toMatch(/T2.*Agent 检查依赖.*queued.*—\nT3.*BG 打包.*failed.*8s/);
		expect(view.background).toHaveLength(2);
		expect(text([...view.tasks, ...view.roster, ...view.background])).not.toMatch(/private|in review|cron/);
		expect(actions.open).not.toHaveBeenCalled();
		expect(actions.select).not.toHaveBeenCalled();
	});

	it("shows a verifier's active review separately from a waiting author's task status", () => {
		const view = teamOverview(
			{
				...snapshot,
				members: [
					{ ...worker, status: "waiting", activeTool: undefined },
					{ ...worker, name: "qa", agent_id: "qa-id", reviewing: "api" },
				],
				work: () => ({ tasks: [task("1", "验证搜索", { status: "in_progress", owner: "worker-id" })], items: [] }),
			},
			plan,
			128,
		);
		expect(text(view.tasks)).toContain("T1 验证搜索 [in progress]  @api · in review");
		expect(text(view.roster)).toMatch(/@api.*waiting.*T1.*验证搜索/);
		expect(text(view.roster)).toMatch(/@qa.*running.*Review @api/);
		expect(view.progress).toContain("0/1 completed");
	});

	it("uses the newest queued task link only until an owner claims the task", () => {
		const older: WorkItem = {
			...agent,
			record: { ...agent.record, id: "older", description: "旧执行者", startedAt: now - 90_000 },
		};
		const render = (owner?: string) =>
			teamOverview(
				{
					...snapshot,
					members: [],
					work: () => ({ tasks: [task("2", "编译", { owner })], items: [agent, older, shell] }),
				},
				undefined,
				80,
			);
		expect(text(render().tasks)).toContain("Agent 检查依赖");
		expect(text(render("bg:build").tasks)).toContain("BG 打包");
		expect(text(render("missing").tasks)).not.toMatch(/Agent|BG/);
		expect(text(render("missing").background)).not.toContain("T2");
		expect(render().background).toHaveLength(3);
	});

	it("counts plan assignments without mistaking waiting, missing members or posts for completion", () => {
		const view = teamOverview(snapshot, plan, 100);
		expect(view.progress).toBe("0/3 completed · 1 in progress");
		expect(text(view.tasks)).toMatch(/0\/2.*@api.*running.*@qa.*waiting/);
		expect(text(view.roster)).not.toMatch(/docs|in review/);
		expect(view.background).toEqual([]);
		vi.advanceTimersByTime(60_000);
		const next = teamOverview(snapshot, plan, 100);
		expect(text(next.roster)).toMatch(/2m 05s.*posted 3m ago/);
		expect(text(next.roster)).toMatch(/@qa.*waiting.*32s/);
		expect(text(next.roster).match(/posted/g)).toHaveLength(1);
	});

	it("falls back to the latest brief and objective without inventing progress or a posting date", () => {
		const view = teamOverview(
			{
				...snapshot,
				members: [worker],
				posts: [
					{ seq: 1, agent: "coordinator", kind: "brief", text: "@api 旧分工", time: "" },
					{
						seq: 2,
						agent: "coordinator",
						kind: "brief",
						text: "@api 完成边界测试",
						time: new Date(now).toISOString(),
					},
					{ seq: 3, agent: "api", text: "private", time: "unknown" },
				],
			},
			undefined,
			80,
		);
		expect(stripTerminalSequences(view.goal)).toBe("旧目标");
		expect(view.progress).toBe("");
		expect(text(view.tasks)).toMatch(/@api.*running.*完成边界测试/);
		expect(text(view.roster)).not.toMatch(/posted|旧分工|private/);
		expect(teamOverview({ ...snapshot, members: [], posts: [] }, undefined, 40).tasks).toHaveLength(1);
	});

	it("keeps a member's live task, time and model visible on two narrow lines", () => {
		const member = { ...worker, taskId: "12" };
		const view = teamOverview(
			{ ...snapshot, members: [member], work: () => ({ tasks: [task("12", "验证接口")], items: [] }) },
			undefined,
			40,
		);
		expect(text(view.tasks)).toContain("T12 验证接口 [pending]  @api");
		expect(view.roster).toHaveLength(2);
		expect(text(view.roster)).toMatch(/@api.*running.*1m 05s.*posted 2m ago #1\n.*read.*T12.*faux\/local \(high\)/);
	});

	it("bounds physical rows and strips terminal actions, unsafe details and raw reasoning", () => {
		initTheme("light");
		const input = `测试\r\n\t\u202e\x1b]0;private\x07\x1b[2J中文${"用例".repeat(40)}`;
		const member = { ...worker, activeTool: "bash echo private", thinking: "private reasoning", model: input };
		const data = {
			...snapshot,
			members: [member],
			work: () => ({ tasks: [task("2", input, { blockedBy: ["1"] })], items: [agent, shell, cron] }),
		};
		for (const width of [1, 20, 40, 41, 48, 60, 80, 100, 120, 160]) {
			const view = teamOverview(
				data,
				{ ...plan, goal: { title: input, line: input }, tasks: { ...plan.tasks, api: input } },
				width,
			);
			const rows = [view.goal, view.people, view.progress, ...view.tasks, ...view.roster, ...view.background];
			for (const row of rows) {
				expect(visibleWidth(row)).toBeLessThanOrEqual(width);
				expect(stripTerminalSequences(row)).not.toMatch(/[\p{Cc}\p{Bidi_Control}]|private/u);
				expect(row).not.toMatch(/\x1b\]|\x1b\[2J/);
			}
			if (width >= 40) {
				expect(text(view.tasks)).toMatch(/T2 ← T1.*测试 中文.*pending/);
				expect(text(view.tasks)).toContain("Agent 检查依赖");
				expect(text(view.roster)).toMatch(/@api.*running.*1m 05s/);
				expect(text(view.roster)).toContain("bash");
			}
		}
	});
});
