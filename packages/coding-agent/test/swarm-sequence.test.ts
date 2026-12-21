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
		undefined,
		{ verification },
	);
	await board.append("coordinator", "[done] Patch shipped");
	const view = new SwarmView(
		{ terminal: { rows: 50 }, requestRender: vi.fn() } as unknown as TUI,
		() => ({ posts: board.allPosts(), members: board.listMembers(), targets: (p) => board.targets(p), budget: "" }),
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

	it("connects returns to the assigning member and opens a tree report at its board post", async () => {
		const { view, render } = await setup();
		const graph = render();
		const tree = graph.slice(graph.indexOf("Team"));
		expect(tree).toMatch(/╭─ @helper[\s\S]+╰◀┄┄┄┤ #4 Return → @builder {2}Cases ready/);
		expect(tree).toMatch(/╭─ @verifier[\s\S]+╰◀┄┄┄┤ #5 Verified → @coordinator {2}@helper #4 · Suite green/);
		expect(tree).not.toContain("Try inputs");
		const lines = graph.split("\n");
		const y = lines.findIndex((line) => line.includes("#5 Verified → @coordinator"));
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
		const replies = rows.filter((line) => line.includes("↩"));
		expect(replies).toHaveLength(2);
		expect(replies[0]).toContain("↩ #8 Return → @builder  漏掉了空行");
		expect(replies[1]).toContain("↩ #10 Return → @builder  复验完成  ×2");
	});

	it("keeps broadcasts, plain updates and failed checks distinct without leaking terminal escapes", async () => {
		const { board, render } = await setup();
		await board.append("builder", "@all 复查\\@helper");
		await board.append("helper", "@builder 收到");
		await board.append("builder", "记录\x1b]52;c;hidden\x07\x1b[2J进展");
		await board.append("verifier", "@coordinator [fail]", undefined, undefined, "main", undefined, {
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
		const tree = graph.slice(graph.indexOf("Team"));
		expect(tree).toContain("#10 Rejected → @coordinator  @builder #9 · Bad output");
		expect(tree).not.toMatch(/复查|记录进展|private\/checkout|deadbeef/);
		expect(rows.join("\n")).not.toMatch(/\x1b\]|\x1b\[2J|\x07|hidden|private\/checkout|deadbeef/);
		for (const width of [22, 42, 80, 140])
			expect(
				render(width)
					.split("\n")
					.every((line) => visibleWidth(line) <= width),
			).toBe(true);
	});

	it("keeps earlier returns after a newer post and wraps a long recipient inside the sender's card", async () => {
		const { board, render } = await setup();
		const name = "integration-reviewer-for-parser-tests";
		await board.ensureMember(name, "worker", "coordinator");
		await board.append(name, "@helper Check empty lines");
		await board.append("helper", `@${name} 已修复空行`);
		await board.append("helper", "Independent progress");
		const screen = render(62);
		const tree = screen.slice(screen.indexOf("Team"));
		expect(tree).toMatch(/╭─ @helper .*#9/);
		expect(tree).toContain("#4 Return → @builder");
		expect(tree).toContain("↩ #8 Return");
		expect(tree).toContain(`@${name}`);
		expect(tree).toContain("已修复空行");
		expect(tree).not.toContain("Independent progress");
		expect(tree.split("\n").every((line) => visibleWidth(line) <= 62)).toBe(true);
	});

	it("keeps only routes through the selected replay post", async () => {
		const { view, render } = await setup();
		view.handleInput("\x1b[D");
		view.handleInput("\x1b[D");
		const replay = render();
		expect(replay).toContain("Replay #4");
		expectSequence(replay, 4);
		expect(replay).toContain("#4 Return → @builder  Cases ready");
		expect(replay).not.toMatch(/#5\b|#6\b|Suite green|Patch shipped/);
		view.handleInput("\x1b[D");
		expect(render()).not.toContain("Cases ready");
		view.handleInput("\x1b[F");
		expect(render()).toContain("#5 Verified → @coordinator");
	});

	it("names the actual recipients on narrow screens, including the verification report", async () => {
		const { render } = await setup();
		const graph = render(42);
		expect(graph).toContain("@coordinator → @builder");
		expect(graph).toContain("@builder → @helper");
		expect(graph).toContain("@helper → @verifier");
		expect(graph).toContain("@helper → @builder");
		expect(graph).toContain("@verifier → @coordinator");
		const tree = graph.slice(graph.indexOf("Team"));
		expect(tree).toContain("#4 Return → @builder");
		expect(tree).toContain("#5 Verified → @coordinator");
		expect(tree).toContain("Suite green");
		expect(graph).not.toMatch(/@verifier → @helper|private\/checkout|deadbeef/);
	});
});
