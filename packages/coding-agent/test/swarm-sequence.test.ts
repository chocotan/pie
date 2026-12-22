import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getKeybindings, setKeybindings, stripTerminalSequences, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { SwarmBoard } from "../src/extensions/subagents/swarm-board.ts";
import { sequenceDiagram } from "../src/extensions/subagents/swarm-sequence.ts";
import { SwarmView } from "../src/extensions/subagents/swarm-view.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

async function setup() {
	const directory = await mkdtemp(join(tmpdir(), "pie-swarm-sequence-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const board = await SwarmBoard.open(directory);
	await board.ensureMember("coordinator", "coordinator");
	await board.ensureMember("builder", "worker", "coordinator");
	await board.ensureMember("helper", "worker", "builder");
	await board.ensureMember("verifier", "worker", "coordinator");
	await board.append("coordinator", "@builder Fix parser", undefined, "builder");
	await board.append("builder", "@helper Add cases", undefined, "helper");
	await board.append("helper", "@verifier Try inputs");
	const { post } = await board.append("helper", "@builder Cases ready");
	const verification = {
		target: "helper",
		workspace: "/private/checkout",
		revision: "deadbeef1234",
		evidence: post.seq,
		check: "Suite green",
		passed: true,
	};
	await board.append(
		"verifier",
		`@coordinator [pass] helper #${post.seq} (${verification.revision}) ${verification.check}`,
		undefined,
		undefined,
		"main",
		{ verification },
	);
	await board.append("coordinator", "[done] Patch shipped");
	const view = new SwarmView(
		{ terminal: { rows: 50 }, requestRender: vi.fn() } as unknown as TUI,
		() => ({ posts: board.allPosts(), members: board.listMembers(), targets: (p) => board.targets(p) }),
		vi.fn(),
		"graph",
	);
	onTestFinished(() => view.dispose());
	const render = (width = 160) => view.render(width).map(stripTerminalSequences).join("\n");
	return { view, render, board };
}

function expectSequence(graph: string, through: number) {
	const events = [
		["Assign", "Fix parser", "▶"],
		["Assign", "Add cases", "▶"],
		["Handoff", "Try inputs", "▶"],
		["Return", "Cases ready", "◀"],
		["Verified", "Suite green", "◀"],
		["Done", "Patch shipped"],
	] as const;
	const rows = graph.split("\n").filter((line) => /^│#\d+\s/.test(line));
	expect(rows).toHaveLength(through);
	for (const [index, row] of rows.entries()) {
		expect(row).toMatch(new RegExp(`#${index + 1}\\b`));
		for (const field of events[index]) expect(row).toContain(field);
	}
}

describe("Swarm Graph sequence", () => {
	beforeEach(() => {
		const previous = getKeybindings();
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
		return () => setKeybindings(previous);
	});

	it("orders member columns and shows each directed post in board sequence", async () => {
		const { render } = await setup();
		const graph = render();
		expect(graph).toMatch(/@coordinator.*@builder.*@helper.*@verifier/);
		expectSequence(graph, 6);
		expect(graph).not.toMatch(/private\/checkout|deadbeef/);
	});

	it("opens the original post from its verification step without duplicating reports below the sequence", async () => {
		const { view, render } = await setup();
		const graph = render();
		expect(graph).not.toMatch(/Team flow|╭─ @|Tasks \(/);
		expect(graph.match(/Suite green/g)).toHaveLength(1);
		const lines = graph.split("\n");
		const y = lines.findIndex((line) => line.startsWith("│#5 ") && line.includes("Verified"));
		const x = visibleWidth(lines[y].slice(0, lines[y].indexOf("#5")));
		expect(
			view.handleMouse({
				type: "click",
				button: "left",
				x,
				y,
				screenX: x,
				screenY: y,
				width: 160,
				height: 50,
				ctrl: false,
				alt: false,
				shift: false,
			}),
		).toMatchObject({ handled: true });
		expect(render()).toContain("› #5 @verifier");
	});

	it("aligns the original assignment, peer handback, resubmission and verdict with their actual recipients", async () => {
		const { board, render } = await setup();
		await board.append("builder", "@verifier 检查空输入");
		await board.append("verifier", "@builder 漏掉了空行");
		await board.append("builder", "@verifier 已修正，请复验");
		await board.append("verifier", "@builder 复验完成");
		const rows = render().split("\n");
		const row = (prefix: string) => rows.find((line) => line.startsWith(`│${prefix} `))!;
		const col = (step: string, mark: string) => {
			const line = row(step);
			expect(line).toContain(mark);
			return visibleWidth(line.slice(0, line.indexOf(mark)));
		};
		expect(col("#7", "●")).toBe(col("#1", "▶"));
		expect(col("#8", "◀")).toBe(col("#7", "●"));
		expect(col("#8", "●")).toBe(col("#7", "▶"));
		expect(col("#5", "◀")).toBe(col("#1", "●"));
		expect(row("#8")).toMatch(/◀┄.*Return\s+漏掉了空行/);
		expect(row("#9")).toMatch(/Handoff\s+已修正，请复验\s+×2/);
		expect(row("#10")).toMatch(/Return\s+复验完成\s+×2/);
	});

	it("keeps broadcasts, plain updates and failed checks distinct without leaking terminal escapes", async () => {
		const { board, render } = await setup();
		await board.append("builder", "@all 复查\\@helper");
		await board.append("helper", "@builder 收到");
		await board.append("builder", "记录\x1b]52;c;hidden\x07\x1b[2J进展");
		await board.append("verifier", "@coordinator [fail]", undefined, undefined, "main", {
			verification: {
				target: "builder",
				workspace: "/private/checkout",
				revision: "deadbeef",
				evidence: 9,
				check: "Bad output",
				passed: false,
			},
		});
		await board.append("coordinator", "[blocked] Fix needed");
		const { rows } = sequenceDiagram(board.allPosts(), (post) => board.targets(post), 150);
		const text = rows.map(stripTerminalSequences);
		expect(text[7].match(/[◀▶]/g)).toHaveLength(3);
		expect(text[9]).toMatch(/Post\s+记录进展/);
		expect(text[9]).not.toMatch(/[◀▶]/);
		expect(text[10]).toMatch(/Rejected\s+@builder #9 · Bad output/);
		expect(text[11]).toMatch(/Blocked\s+Fix needed/);
		const graph = render();
		expect(graph.match(/Bad output/g)).toHaveLength(1);
		expect(rows.join("\n")).not.toMatch(/\x1b\]|\x1b\[2J|\x07|hidden|private\/checkout|deadbeef/);
		for (const width of [22, 42, 80, 140])
			expect(
				render(width)
					.split("\n")
					.every((line) => visibleWidth(line) <= width),
			).toBe(true);
	});

	it("keeps earlier returns after a newer post and wraps a long recipient on narrow screens", async () => {
		const { board, render } = await setup();
		const name = "integration-reviewer-for-parser-tests";
		await board.ensureMember(name, "worker", "coordinator");
		await board.append(name, "@helper Check empty lines");
		await board.append("helper", `@${name} 已修复空行`);
		await board.append("helper", "Independent progress");
		const screen = render(62);
		expect(screen).toMatch(/#4\s+Return\s+@helper → @builder/);
		expect(screen).toContain(`@${name}`);
		expect(screen).toContain("已修复空行");
		expect(screen).toContain("Independent progress");
		expect(screen.split("\n").every((line) => visibleWidth(line) <= 62)).toBe(true);
	});

	it("keeps only routes through the selected replay post", async () => {
		const { view, render } = await setup();
		view.handleInput("\x1b[D");
		view.handleInput("\x1b[D");
		const replay = render();
		expect(replay).toContain("Replay #4");
		expectSequence(replay, 4);
		expect(replay).not.toContain("Recorded activity");
		expect(replay).not.toMatch(/#5\b|#6\b|Suite green|Patch shipped/);
		view.handleInput("\x1b[D");
		expect(render()).not.toContain("Cases ready");
		view.handleInput("\x1b[F");
		expectSequence(render(), 6);
	});

	it("pages crowded lanes while keeping the coordinator, time axis and off-page handoffs", async () => {
		const { view, render, board } = await setup();
		for (let i = 1; i <= 9; i++) {
			await board.ensureMember(`team-${i}`, "worker", "coordinator");
			await board.append("coordinator", `@team-${i} 检查组件 ${i}`, undefined, `team-${i}`);
		}
		await board.append("team-9", "@builder 交回");
		await board.append("team-8", "@team-9 复核");
		const first = render(80);
		expect(first).toContain("Members 1/4");
		expect(first).toMatch(/@coordinator.*@builder.*@helper.*@verifier.*….*Event/);
		expect(first).toMatch(/#16\s+│.*◀.*●\s+Handoff\s+@team-9 {2}交回/);
		expect(first).toMatch(/#17\s+@team-8 → @team-9\s+Handoff\s+复核/);
		view.handleInput("\x1b[1;5D");
		const last = render(80);
		expect(last).toContain("Members 4/4");
		expect(last).toMatch(/@coordinator.*@team-7.*@team-8.*@team-9.*Event/);
		expect(last).toMatch(/#17\s+│.*●─+▶.*Handoff\s+复核/);
		for (const text of [first, last]) {
			expect(text.split("\n").filter((row) => row.startsWith("│#"))).toHaveLength(17);
			expect(text.split("\n").every((row) => visibleWidth(row) <= 80)).toBe(true);
		}
		const x = visibleWidth(last.split("\n")[2].split("[▶]")[0]) + 1;
		expect(
			view.handleMouse({
				type: "click",
				button: "left",
				x,
				y: 2,
				screenX: x,
				screenY: 2,
				width: 80,
				height: 50,
				ctrl: false,
				alt: false,
				shift: false,
			}),
		).toMatchObject({ handled: true });
		expect(render(80)).toContain("Members 1/4");
		view.handleInput("\x1b[1;5C");
		expect(render(80)).toContain("Members 2/4");
		view.handleInput("\x1b[D");
		expect(render(80)).toContain("Replay #16");
		expect(render(80)).not.toContain("复核");
		expect(render(200)).not.toMatch(/Members \d+\//);
		expect(render(42)).toContain("@team-9 → @builder");
	});

	it("names the actual recipients on narrow screens, including the verification report", async () => {
		const { render } = await setup();
		const graph = render(42);
		expect(graph).toContain("@coordinator → @builder");
		expect(graph).toContain("@builder → @helper");
		expect(graph).toContain("@helper → @verifier");
		expect(graph).toContain("@helper → @builder");
		expect(graph).toContain("@verifier → @coordinator");
		expect(graph).toContain("Suite green");
		expect(graph).not.toMatch(/@verifier → @helper|private\/checkout|deadbeef/);
	});
});
