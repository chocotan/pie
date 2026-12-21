import { getKeybindings, setKeybindings, stripTerminalSequences, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { SwarmPost } from "../src/extensions/subagents/swarm-board.ts";
import { type SwarmSnapshot, SwarmView } from "../src/extensions/subagents/swarm-view.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

const previous = getKeybindings();
function post(seq: number, agent: string, text: string, channel = "main"): SwarmPost {
	return { seq, agent, text, channel, time: new Date().toISOString() };
}
function open(posts: SwarmPost[], seen = new Set<number>(), rows = 34) {
	const snapshot: SwarmSnapshot = {
		objective: "交付搜索模块",
		members: [
			{
				name: "coordinator",
				role: "coordinator",
				status: "waiting",
				last_read_seq: 0,
				last_nudged_seq: 0,
				last_park_blocked_seq: 0,
				last_post_seq: 0,
				mentions_only: true,
				killed: false,
			},
		],
		posts,
		targets: (p) => (p.seq === 3 ? ["api"] : []),
		budget: "5 wakes",
	};
	const close = vi.fn();
	const terminal = { rows };
	const view = new SwarmView(
		{ terminal, requestRender: vi.fn() } as unknown as TUI,
		() => snapshot,
		close,
		"overview",
		seen,
	);
	onTestFinished(() => view.dispose());
	const screen = (width = 118) => view.render(width).map(stripTerminalSequences);
	const text = () => screen().join("\n");
	const key = (...keys: string[]) => {
		for (const key of keys) {
			view.handleInput(key);
			text();
		}
		return text();
	};
	const click = (label: string, wheel?: number) => {
		const lines = screen();
		const y = lines.findIndex((line) => line.includes(label));
		expect(y).toBeGreaterThanOrEqual(0);
		const x = visibleWidth(lines[y].slice(0, lines[y].indexOf(label)));
		return view.handleMouse({
			type: wheel === undefined ? "click" : "wheel",
			button: wheel === undefined ? "left" : "none",
			wheelDelta: wheel,
			x,
			y,
			screenX: x,
			screenY: y,
			width: 118,
			height: rows,
			alt: false,
			shift: false,
			ctrl: false,
		});
	};
	return { screen, text, close, click, key, snapshot, seen, terminal };
}

describe("Swarm Overview", () => {
	beforeEach(() => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
	});
	afterEach(() => {
		setKeybindings(previous);
		vi.unstubAllGlobals();
	});

	it("follows new posts, preserves manual selection and changes only the human read marks", () => {
		const posts = [post(1, "api", "first"), post(3, "audit", "@api second")];
		const { text, click, key, snapshot, seen } = open(posts);
		expect(text()).toContain("Posts · 2 · 1 unread");
		expect(text()).toContain("Message · #3 @audit");
		expect(text()).toContain("[Follow on]");
		expect(click("first")?.handled).toBe(true);
		expect(text()).toContain("Message · #1 @api");
		posts.push(post(7, "api", "third"));
		expect(text()).toContain("[Follow off]");
		expect(text()).toContain("Posts · 3 · 1 unread");
		expect(text()).toContain("Message · #1 @api");
		expect(click("[Follow off]")?.handled).toBe(true);
		expect(text()).toContain("Message · #7 @api");
		expect(key("\r")).not.toContain("Message ·");
		posts.push(post(11, "api", "fourth"));
		expect(text()).toContain("1 unread");
		expect(key("\r")).toContain("Message · #11 @api");
		expect([...seen]).toEqual([3, 1, 7, 11]);
		expect(snapshot.members[0].last_read_seq).toBe(0);
		expect(open(posts, seen).text()).toContain("0 unread");
		expect(open(posts).text()).toContain("3 unread");
	});

	it("filters by author or recipient, channel, routed event, and text and can dismiss an empty filter", () => {
		const { text, key, close } = open([
			{ ...post(1, "coordinator", "@api Parse input"), kind: "brief" },
			post(2, "api", "started"),
			post(3, "audit", "@api Verify evidence", "ui"),
			post(4, "other", "Unrelated"),
		]);
		expect(text()).toContain("4 · 3 unread");
		expect(key("p")).toContain("@member");
		expect(key(..."@api #ui :handoff verify", "\r")).toContain("Posts · 1/4 · 0 unread");
		expect(text()).toContain("Message · #3 @audit");
		expect(text()).not.toContain("Unrelated");
		expect(key("p", "x", "\x1b")).toContain("Message · #3 @audit");
		expect(key("\x1b")).toContain("Unrelated");
		expect(key("p", ...":assign", "\r")).toContain("Message · #1 @coordinator");
		expect(key("\x1b", "p", ..."missing", "\r")).toContain("No matching posts");
		expect(text()).not.toContain("Message ·");
		expect(key("\x1b")).toContain("4 · ");
		expect(close).not.toHaveBeenCalled();
	});

	it("scrolls the message independently, zooms the active pane, and navigates to a cited Board post", () => {
		const body = Array.from({ length: 45 }, (_, i) => `- item-${i}`).join("\n");
		const { text, key, click, close } = open(
			[post(1, "a", "first"), post(2, "b", `## Result\n\nSee #1 now\n\n${body}`)],
			undefined,
			25,
		);
		expect(text()).toContain("Message · #2");
		expect(key(" ")).not.toContain("Roster");
		expect(text()).toContain("› Message");
		expect(key("z")).not.toContain("Posts ·");
		expect(key("\x1b[F")).toContain("item-44");
		expect(key("\x1b[H")).toContain("See #1 now");
		expect(click("See #1 now", 6)?.handled).toBe(true);
		expect(text()).not.toContain("See #1 now");
		key("\x1b[H", "\x1b", "\x1b");
		expect(text()).toContain("Roster");
		expect(close).not.toHaveBeenCalled();
		expect(click("#1 now")?.handled).toBe(true);
		expect(text()).toContain("[Board]");
		expect(text()).toContain("› #1 @a");
	});

	it("uses configurable pane keys, supports page navigation and leaves the old tabs reachable", () => {
		setKeybindings(
			new KeybindingsManager({
				"app.swarm.next": "n",
				"app.swarm.previous": "b",
				"app.swarm.follow": "g",
				"app.swarm.filter": "q",
				"app.swarm.expand": "i",
				"app.swarm.zoom": "o",
			}),
		);
		const { text, key } = open(
			Array.from({ length: 20 }, (_, i) => post(i + 1, "api", `result-${i + 1}`)),
			undefined,
			24,
		);
		expect(text()).toContain("n pane");
		expect(key("n")).toContain("› Message");
		expect(key("b")).toContain("› Posts");
		expect(key("o")).not.toContain("Roster");
		expect(key("\x1b[5~")).toContain("[Follow off]");
		expect(key("g")).toContain("[Follow on]");
		expect(key("o", "i")).not.toContain("Roster");
		expect(key("i", "q")).toContain("Filter");
		expect(key("\x1b", "\x1b[1;5C")).toContain("[Board]");
		expect(key("\x1b[1;5D")).toContain("[Overview]");
	});

	it("renders safe Markdown, does not fetch links, and keeps future details and activity out of replay", () => {
		initTheme("light");
		const fetch = vi.fn();
		vi.stubGlobal("fetch", fetch);
		const posts = [
			post(2, "old", "Earlier"),
			post(
				8,
				"author",
				"## Summary\n\n**Review** `input.ts`\n\n[external](https://example.invalid/)\n\n```js\nconst value = 4;\n```\n\x1b]52;c;private\x07\x1b[2J",
			),
			post(9, "other", "future result"),
		];
		const { key, seen, text, screen, terminal } = open(posts, undefined, 43);
		text();
		const replay = key("\x1b[D");
		expect(replay).toContain("Replay #8");
		expect(replay).toContain("Review input.ts");
		expect(replay).toContain("const value = 4;");
		expect(replay).not.toMatch(/private|future result|Roster|交付搜索/);
		expect(seen.has(8)).toBe(false);
		expect(fetch).not.toHaveBeenCalled();
		for (const [width, rows] of [
			[1, 3],
			[16, 8],
			[42, 18],
			[80, 24],
			[132, 50],
		]) {
			terminal.rows = rows;
			const output = screen(width);
			expect(output).toHaveLength(rows);
			expect(output.every((line) => visibleWidth(line) <= width)).toBe(true);
		}
	});
});
