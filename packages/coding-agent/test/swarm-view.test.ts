import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	getKeybindings,
	setKeybindings,
	stripTerminalSequences,
	type TUI,
	type TuiMouseEvent,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { SwarmPost } from "../src/extensions/subagents/swarm-board.ts";
import { SwarmPane } from "../src/extensions/subagents/swarm-pane.ts";
import { type SwarmSnapshot, type SwarmTab, SwarmView } from "../src/extensions/subagents/swarm-view.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

const previousKeys = getKeybindings();
const post = (seq: number, text: string, agent = "worker"): SwarmPost => ({
	seq,
	agent,
	text,
	time: "2026-01-01T00:00:00Z",
});

function setup(initial?: SwarmTab, rows = 25) {
	const snapshot: SwarmSnapshot = {
		objective: "Check parser",
		posts: [
			{ ...post(1, "prepare", "lead"), kind: "brief" },
			{ ...post(3, "created channel", "lead"), kind: "control", channel: "dev" },
			{ ...post(5, "earlier evidence"), channel: "dev" },
			post(9, "参见 #5, final report"),
		],
		members: [
			{
				name: "worker",
				role: "worker",
				last_read_seq: 3,
				last_post_seq: 9,
				last_nudged_seq: 1,
				last_park_blocked_seq: 0,
				mentions_only: true,
				killed: false,
				model: "faux/local",
				activeTool: "read",
				status: "running",
				description: "Review parser",
				workspace: "src/parser",
				taskId: "t-2",
			},
		],
		targets: (item) => (item.seq === 9 ? ["reviewer", "lead"] : ["lead", "lead"]),
	};
	const done = vi.fn();
	const requestRender = vi.fn();
	const terminal = { rows };
	const view = new SwarmView({ terminal, requestRender } as unknown as TUI, () => snapshot, done, initial);
	const screen = () => view.render(100).map(stripTerminalSequences);
	const text = () => screen().join("\n");
	const mouse = (label: string, type: TuiMouseEvent["type"] = "click", wheelDelta?: number) => {
		const lines = screen();
		const y = lines.findIndex((line) => line.includes(label));
		expect(y).toBeGreaterThanOrEqual(0);
		const x = visibleWidth(lines[y].slice(0, lines[y].indexOf(label)));
		return view.handleMouse({
			type,
			button: type === "move" || type === "wheel" ? "none" : "left",
			x,
			y,
			screenX: x,
			screenY: y,
			width: 100,
			height: rows,
			shift: false,
			alt: false,
			ctrl: false,
			wheelDelta,
		});
	};
	return { view, text, snapshot, done, requestRender, mouse, terminal };
}

describe("SwarmView", () => {
	beforeEach(() => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
		vi.useFakeTimers();
	});
	afterEach(() => {
		setKeybindings(previousKeys);
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it("renders the live snapshot, follows remapped bindings and stops refreshing on close", () => {
		setKeybindings(
			new KeybindingsManager({ "tui.input.tab": "n", "tui.select.cancel": "ctrl+q", "tui.editor.cursorLeft": "p" }),
		);
		const { view, text, requestRender, done } = setup();
		vi.advanceTimersByTime(1000);
		expect(requestRender).toHaveBeenCalledOnce();
		expect(text()).toContain("[Overview]");
		expect(text()).toContain("Check parser");
		expect(text()).not.toContain("Wake limits");
		expect(text()).toContain("ctrl+q close");
		view.handleInput("n");
		expect(text()).toContain("[Board]");
		expect(text()).toContain("dev · control");
		view.handleInput("n");
		for (const field of [
			"[Members]",
			"running",
			"read #3",
			"posted #9",
			"faux/local",
			"src/parser",
			"t-2",
			"Review parser",
		]) {
			expect(text()).toContain(field);
		}
		view.handleInput("p");
		expect(text()).toContain("Replay #5");
		expect(text()).not.toContain("running");
		view.handleInput("\x11");
		expect(done).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
		view.dispose();
	});

	it("combines a plan with public worker status and optional cited narration without loading resources", async () => {
		const { view, snapshot, text, mouse } = setup("overview", 40);
		const directory = await mkdtemp(join(tmpdir(), "pie-swarm-overview-"));
		onTestFinished(() => rm(directory, { recursive: true, force: true }));
		const fetch = vi.fn();
		vi.stubGlobal("fetch", fetch);
		const worker = {
			...snapshot.members[0],
			profile: "auditor",
			channels: ["main", "review"],
			thinking: "private reasoning",
			output: "private transcript",
		};
		snapshot.members = [worker];
		snapshot.pane = new SwarmPane(directory);
		await snapshot.pane.writePlan({
			goal: { title: "Repair the parser output", line: "Check all callers" },
			tasks: { worker: "Review empty text" },
			threads: [{ id: "t-input", title: "Inputs", goal: "Allow empty strings", tasks: ["worker"] }],
		});
		const live = text();
		expect(live).toContain("Goal  Repair the parser output · Check all callers");
		expect(live).toContain("Inputs · Allow empty strings");
		expect(live).toMatch(/@worker\s+● running\s+—\s+t-2 · Review empty text · read · auditor · #main #review\s+#9/);
		expect(live).toMatch(/Member\s+State\s+Elapsed\s+Task \/ activity/);
		expect(live).toContain("Channels  main · dev");
		expect(live).toContain("#main #review");
		expect(live).not.toMatch(/Narrator|private/);
		await snapshot.pane.writeView(
			{
				version: 1,
				as_of_seq: 5,
				headline: "<img src=https://example.invalid/>\x1b]52;c;secret\x07\x1b[2J",
				milestones: [{ id: "m-5", text: "Found the issue", refs: [{ seq: 5 }] }],
				attention: [
					{
						id: "a-5",
						title: "Clarify",
						kind: "decision",
						severity: "med",
						why: "New case",
						refs: [{ member: "worker" }],
					},
				],
				workstreams: [
					{
						id: "w",
						title: "Parser",
						state: "review",
						owners: ["worker"],
						note: "Evidence posted",
						refs: [{ seq: 5 }],
					},
				],
			},
			snapshot.posts,
		);
		expect(text()).toContain("Narrator · as of #5  <img src=https://example.invalid/>");
		expect(text()).toContain("decision · med  Clarify · New case  @worker");
		expect(text()).toContain("Parser · @worker · review · Evidence posted  #5");
		expect(text()).toContain("Milestone · Found the issue  #5");
		expect(view.render(100).join("\n")).not.toMatch(/\x1b\]|\x1b\[2J|\x07/);
		expect(fetch).not.toHaveBeenCalled();
		view.handleInput("\x1b[D");
		expect(text()).toContain("Narrator · as of #5");
		expect(text()).not.toMatch(/Review empty text|running|#review|#9/);
		view.handleInput("\x1b[D");
		expect(text()).not.toMatch(/Narrator|Found the issue|#5/);
		mouse("[Live]");
		mouse("Members");
		expect(text()).toContain("#main #review");
		expect(text()).not.toContain("private");
		view.dispose();
	});

	it("replays only validated screenshots through the selected post and jumps to their board evidence", async () => {
		const { view, snapshot, text, mouse } = setup("overview", 35);
		const directory = await mkdtemp(join(tmpdir(), "pie-swarm-timeline-"));
		onTestFinished(() => rm(directory, { recursive: true, force: true }));
		const folder = join(directory, "artifacts", "worker");
		await mkdir(folder, { recursive: true });
		const before = join(folder, "before.png");
		const after = join(folder, "after.jpg");
		await writeFile(before, "image");
		await writeFile(after, "image");
		snapshot.pane = new SwarmPane(directory);
		snapshot.posts = [
			post(1, "Screenshot: https://example.invalid/t.png | unverified"),
			{ ...post(5, `Screenshot: ${before} | Baseline`), channel: "dev" },
			post(9, `Screenshot: ${after} | Aligned headers`),
		];
		expect(text()).toContain("Screenshots (2)");
		expect(text()).toContain("#5 @worker · dev  Baseline");
		expect(text()).toContain("#9 @worker · main  Aligned headers");
		expect(text()).not.toContain("unverified");
		view.handleInput("\x1b[D");
		expect(text()).toContain("Screenshots (1)");
		expect(text()).not.toMatch(/after.jpg|Aligned headers/);
		view.handleInput("\x1b[D");
		expect(text()).not.toMatch(/Screenshots|before.png/);
		view.handleInput("\x1b[C");
		expect(mouse("#5 @worker")?.handled).toBe(true);
		expect(text()).toContain("[Board]");
		expect(text()).toContain("› #5 @worker");
		expect(text()).not.toContain("Aligned headers");
		view.dispose();
	});

	it.each(["dark", "light"])(
		"keeps live tasks and elapsed time in Overview and only the sequence in Graph in %s mode",
		(appearance) => {
			initTheme(appearance);
			const { view, text, snapshot, mouse } = setup("overview", 40);
			const now = Date.now();
			const worker = snapshot.members[0];
			snapshot.objective = "检查解析与测试";
			snapshot.members = [
				{
					...worker,
					name: "coordinator",
					role: "coordinator",
					taskId: undefined,
					activeTool: undefined,
					status: "working",
				},
				{
					...worker,
					added_by: "coordinator",
					agent_id: "a",
					taskId: "12",
					startedAt: now - 65000,
					activeTool: "edit parser.ts",
				},
				{
					...worker,
					name: "test",
					added_by: "worker",
					taskId: undefined,
					startedAt: now - 85000,
					finishedAt: now - 53000,
					status: "completed",
					activeTool: undefined,
				},
				{
					...worker,
					name: "audit",
					added_by: "coordinator",
					taskId: "13",
					status: "queued",
					activeTool: undefined,
					startedAt: now - 200000,
				},
			];
			snapshot.posts = [
				{ ...post(1, "@worker Original brief", "coordinator"), kind: "brief" },
				{ ...post(2, "@test 增加边界测试", "worker"), kind: "brief" },
				post(3, "@worker 已添加测试", "test"),
				{ ...post(4, "@audit Later assignment", "coordinator"), kind: "brief" },
			];
			snapshot.targets = (p) => (p.seq === 3 ? ["worker"] : []);
			snapshot.work = () => ({
				tasks: [
					{
						id: "12",
						subject: "修复空格处理",
						status: "in_progress",
						description: "private notes",
						metadata: {},
						blockedBy: [],
						owner: "a",
					},
					{
						id: "13",
						subject: "验收",
						status: "pending",
						description: "private notes",
						metadata: {},
						blockedBy: ["12"],
					},
					{
						id: "14",
						subject: "构建发布包",
						status: "pending",
						description: "private notes",
						metadata: {},
						blockedBy: ["13"],
					},
				],
				items: [],
			});
			expect(text()).toContain("Goal  检查解析与测试");
			expect(text()).toMatch(/@worker\s+● running\s+1m 05s\s+T12 · 修复空格处理 · edit parser.ts/);
			expect(text()).toMatch(/@test\s+✓ completed\s+32s\s+增加边界测试/);
			expect(text()).toMatch(/@audit\s+◷ queued\s+—\s+T13 · 验收 · waiting for T12/);
			expect(text()).toContain("Tasks (3)");
			expect(text()).toContain("T12 修复空格处理 [in progress]");
			expect(text()).toContain("T13 ← T12 验收 [pending]");
			expect(text()).toContain("T14 ← T13 构建发布包 [pending]");
			expect(text()).not.toContain("private notes");
			vi.advanceTimersByTime(5000);
			expect(text()).toContain("1m 10s");
			expect(text()).toContain("32s");
			mouse("Graph");
			const graph = text();
			expect(graph).not.toMatch(/Team flow|Tasks \(|edit parser.ts|1m 10s|T13 ← T12/);
			expect(graph).toMatch(/@coordinator\s+@worker\s+@test\s+@audit/);
			expect(graph).toMatch(/#2\s+│\s+●─+▶\s+│\s+Assign\s+增加边界测试/);
			expect(graph).toMatch(/#3\s+│\s+◀┄+●\s+│\s+Return\s+已添加测试/);
			const narrow = view.render(42).map(stripTerminalSequences);
			expect(narrow.every((line) => visibleWidth(line) <= 42)).toBe(true);
			expect(narrow.join("\n")).toContain("Original brief");
			expect(narrow.join("\n")).toContain("@test → @worker");
			expect(narrow.join("\n")).toContain("已添加测试");
			view.handleInput("\x1b[D");
			expect(text()).toContain("Replay #3");
			expect(text()).not.toMatch(/@audit|Later assignment|edit parser.ts|构建发布包|completed|1m 10s/);
			expect(text()).toContain("Original brief");
			view.dispose();
		},
	);

	it("shows each routed post once, skips controls and replays a stable sequence across tabs", () => {
		const { view, text, snapshot } = setup("graph");
		const live = text();
		expect(live).toMatch(/@worker\s+@lead\s+@reviewer/);
		expect(live).toMatch(/#5\s+●─+▶\s+│\s+Handoff\s+#dev · earlier evidence/);
		expect(live).toMatch(/#9\s+●─+▶─+▶\s+Handoff\s+参见 #5, final report\s+@lead ×2/);
		expect(live.match(/Handoff/g)).toHaveLength(2);
		expect(live).not.toContain("created channel");
		view.handleInput("\x1b[D");
		const replay = text();
		expect(replay).toContain("Replay #5");
		expect(replay).toMatch(/#5\s+●─+▶\s+Handoff\s+#dev · earlier evidence/);
		expect(replay).not.toContain("×2");
		expect(replay).not.toContain("reviewer");
		snapshot.posts = [...snapshot.posts, post(12, "incoming")];
		vi.advanceTimersByTime(2000);
		expect(text()).toBe(replay);
		view.handleInput("\t");
		expect(text()).not.toContain("Check parser");
		view.handleInput("\t");
		expect(text()).not.toContain("final report");
		view.handleInput("\x1b[D");
		expect(text()).toContain("Replay #3");
		expect(text()).not.toContain("earlier evidence");
		view.handleInput("\x1b[C");
		expect(text()).toContain("earlier evidence");
		view.handleInput("\x1b[F");
		expect(text()).toContain("Live #12");
		expect(text()).toContain("incoming");
		view.dispose();
	});

	it("keeps column names visible on scroll and the selected step visible on replay", () => {
		const { view, snapshot, text, mouse } = setup("graph", 14);
		snapshot.posts = Array.from({ length: 24 }, (_, i) => post(i + 1, `evidence-${i + 1}`));
		snapshot.targets = () => ["lead"];
		expect(text()).toContain("evidence-1");
		mouse("evidence-1", "wheel", 10);
		expect(text()).toMatch(/@worker\s+@lead\s+Event/);
		expect(text()).toContain("evidence-11");
		view.handleInput("\x1b[D");
		expect(text()).toContain("evidence-23");
		expect(text()).not.toContain("evidence-24");
		view.handleInput("\x1b[D");
		const narrow = view.render(32).map(stripTerminalSequences).join("\n");
		expect(narrow).toContain("evidence-22");
		expect(narrow).not.toContain("evidence-23");
		view.dispose();
	});

	it("shows one chronological row per post and expands only the clicked row", () => {
		const { view, snapshot, text, mouse } = setup("board", 38);
		const first = "one\ntwo\nthree\nfour\nfive";
		const long = `${first}\nsix`;
		snapshot.posts = [post(1, first), post(4, long), post(8, "甲\n乙\n丙\n丁\n戊\n己\n庚")];
		const rows = text().split("\n").slice(4, 7);
		expect(rows.map((line) => line.match(/▸ \d\d:\d\d:\d\d #(\d+)/)?.[1])).toEqual(["1", "4", "8"]);
		expect(text()).not.toContain("five");
		expect(text()).not.toMatch(/six|己|庚/);
		expect(mouse("#4 @worker", "move")?.render).toBe(true);
		expect(mouse("#4 @worker", "press")?.handled).toBe(true);
		expect(text()).not.toContain("six");
		expect(mouse("#4 @worker")?.handled).toBe(true);
		expect(text()).toContain("six");
		expect(text()).not.toContain("己");
		expect(mouse("甲")?.handled).toBe(true);
		expect(text()).toContain("庚");
		expect(text().match(/▾ /g)).toHaveLength(2);
		expect(mouse("six")?.handled).toBe(true);
		expect(text()).not.toContain("six");
		expect(text()).toContain("庚");
		expect(snapshot.posts[1].text).toBe(long);
		view.dispose();
	});

	it("orders by timestamp with stable ties and toggles even a single-line post", () => {
		const { view, snapshot, text, mouse } = setup("board");
		snapshot.posts = [
			{ ...post(1, "latest"), time: "2026-01-02T00:00:00Z" },
			post(2, "earlier"),
			post(3, "same time"),
		];
		const rows = text().split("\n").slice(4, 7);
		expect(rows.map((line) => line.match(/#(\d+) @/)?.[1])).toEqual(["2", "3", "1"]);
		expect(mouse("earlier")?.handled).toBe(true);
		expect(text()).toContain("› #2 @worker");
		expect(text()).toContain("│earlier");
		expect(mouse("earlier")?.handled).toBe(true);
		expect(text()).not.toContain("│earlier");
		view.dispose();
	});

	it("recounts wrapped CJK rows on resize and respects the configured expand binding", () => {
		setKeybindings(new KeybindingsManager({ "app.tools.expand": "v" }));
		const { view, snapshot } = setup("board", 24);
		snapshot.posts = [post(9, `${"界".repeat(100)}tail`)];
		const screen = (width: number) => view.render(width).map(stripTerminalSequences);
		expect(screen(100).filter((line) => line.includes("界"))).toHaveLength(1);
		const narrow = screen(42);
		expect(narrow.filter((line) => line.includes("界"))).toHaveLength(1);
		expect(narrow.join("\n")).toContain("…");
		expect(narrow.join("\n")).not.toContain("tail");
		view.handleInput("v");
		expect(screen(42).join("\n")).toContain("tail");
		expect(screen(100).join("\n")).toContain("tail");
		expect(screen(42).join("\n")).toContain("▾");
		view.handleInput("v");
		expect(screen(42).join("\n")).not.toContain("tail");
		view.dispose();
	});

	it("keeps post links clickable, anchors expanded content and preserves folds across replay and new posts", () => {
		const { view, snapshot, mouse, text } = setup("board", 16);
		const report = ["参见 #2, earlier", ...Array.from({ length: 20 }, (_, i) => `result-${i}`)].join("\n");
		snapshot.posts = [post(2, "original"), post(7, report)];
		expect(mouse("#2, earlier")?.handled).toBe(true);
		expect(text()).toContain("› #2 @worker");
		expect(text()).not.toContain("result-4");
		expect(mouse("参见")?.handled).toBe(true);
		expect(text()).toContain("result-4");
		expect(text()).not.toContain("result-19");
		snapshot.posts = [...snapshot.posts, post(11, "new tail")];
		vi.advanceTimersByTime(1000);
		expect(text()).not.toContain("new tail");
		expect(mouse("result-4", "wheel", 15)?.handled).toBe(true);
		expect(text()).toContain("result-19");
		expect(mouse("result-19")?.handled).toBe(true);
		expect(text()).not.toContain("result-19");
		view.handleInput("#7");
		view.handleInput("\r");
		expect(text()).toContain("› #7 @worker");
		expect(mouse("参见")?.handled).toBe(true);
		view.handleInput("\x1b[D");
		expect(text()).toContain("Replay #2");
		expect(text()).not.toContain("result-");
		view.handleInput("\x1b[C");
		expect(text()).toContain("Replay #7");
		expect(text()).toContain("result-4");
		expect(text()).not.toContain("new tail");
		view.dispose();
	});

	it("jumps to wrapped posts by actual sequence, handles missing floors and resumes following only at the end", () => {
		const { view, text, snapshot, mouse } = setup("board", 12);
		snapshot.posts = Array.from({ length: 30 }, (_, i) => post(2 * i + 1, `item-${i}: ${"界".repeat(80)}`));
		expect(text()).toContain("item-29:");
		for (const key of ["#", "1", "3", "\r"]) view.handleInput(key);
		expect(text()).toContain("› #13 @worker");
		expect(text()).toContain("item-6:");
		view.handleInput("#14");
		view.handleInput("\r");
		expect(text()).toContain("Post #14 not found");
		expect(text()).toContain("item-6:");
		expect(mouse("item-6:", "wheel", 1)?.handled).toBe(true);
		expect(text()).toContain("item-7:");
		view.handleInput("\x1b[5~");
		expect(text()).toContain("item-6:");
		snapshot.posts = [...snapshot.posts, post(61, "new tail")];
		expect(text()).not.toContain("new tail");
		view.handleInput("\x1b[F");
		expect(text()).toContain("new tail");
		view.dispose();
	});

	it("uses terminal columns for mouse targets and jumps from references in board and graph", () => {
		const { mouse, text, done } = setup();
		expect(mouse("Board", "move")?.render).toBe(true);
		expect(mouse("Board", "press")?.handled).toBe(true);
		expect(mouse("Board")?.handled).toBe(true);
		expect(mouse("#5, final")?.handled).toBe(true);
		expect(text()).toContain("› #5 @worker");
		mouse("Graph");
		mouse("#5  ");
		expect(text()).toContain("[Board]");
		expect(text()).toContain("› #5 @worker");
		mouse("[‹]");
		expect(text()).toContain("Replay #3");
		mouse("[Live]");
		expect(text()).toContain("Live #9");
		mouse("[x]");
		expect(done).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("renders untrusted content literally without terminal actions or resource loading", () => {
		const fetch = vi.fn();
		vi.stubGlobal("fetch", fetch);
		const { view, text, snapshot } = setup("board");
		const payload = "![pic](https://example.invalid/x)\n$(echo unsafe)\x1b]52;c;abc\x07\x1b[2J\x9b31m\r";
		snapshot.posts = [post(1, payload, "bad\x1b]8;;https://example.invalid\x07")];
		expect(text()).toContain("![pic](https://example.invalid/x)");
		expect(text()).not.toContain("$(echo unsafe)");
		view.handleInput("\x0f");
		expect(text()).toContain("$(echo unsafe)");
		expect(view.render(100).join("\n")).not.toMatch(/\x1b\]|\x1b\[2J|\x9b|\r|\x07/);
		expect(fetch).not.toHaveBeenCalled();
		view.dispose();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("bounds every tab on resize and lets escape cancel input then dismiss an empty board", () => {
		const { view, text, snapshot, terminal, done } = setup();
		for (let i = 0; i < 4; i++) {
			for (const width of [1, 2, 8, 22, 40, 100]) {
				terminal.rows = width < 8 ? 3 : 20;
				const lines = view.render(width);
				expect(lines).toHaveLength(terminal.rows);
				expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
			}
			view.handleInput("\t");
		}
		snapshot.posts = [];
		view.handleInput("\t");
		view.invalidate();
		expect(text()).toContain("No posts yet");
		view.handleInput("#");
		view.handleInput("\x1b");
		expect(done).not.toHaveBeenCalled();
		view.handleInput("\x1b");
		expect(done).toHaveBeenCalledOnce();
	});
});
