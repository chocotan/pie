import {
	type Component,
	Container,
	decodePrintableKey,
	type Focusable,
	getKeybindings,
	Input,
	replaceControlCharacters,
	ScrollView,
	stripTerminalSequences,
	Text,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { highlightHover } from "../../modes/interactive/components/hover-style.ts";
import { keyHint, keyText } from "../../modes/interactive/components/keybinding-hints.ts";
import { formatMessageTime } from "../../modes/interactive/components/message-time.ts";
import { theme } from "../../modes/interactive/theme/theme.ts";
import type { TaskRecord } from "../tasks/index.ts";
import type { WorkItem } from "../work-panel.ts";
import type { SwarmMember, SwarmPost } from "./swarm-board.ts";
import { teamOverview } from "./swarm-dashboard.ts";
import type { SwarmGoal } from "./swarm-goal.ts";
import type { SwarmPane } from "./swarm-pane.ts";
import { sequenceDiagram } from "./swarm-sequence.ts";

export type SwarmTab = "overview" | "board" | "members" | "graph";

export interface SwarmSnapshot {
	posts: readonly SwarmPost[];
	members: readonly (SwarmMember & {
		status?: string;
		model?: string;
		desired_model?: string;
		profile?: string;
		channels?: readonly string[];
		activeTool?: string;
		startedAt?: number;
		finishedAt?: number;
		issue?: string;
		description?: string;
		workspace?: string;
		taskId?: string;
	})[];
	targets: (post: SwarmPost) => readonly string[];
	objective?: string;
	goal?: SwarmGoal;
	pane?: SwarmPane;
	work?: () => { tasks: readonly TaskRecord[]; items: readonly WorkItem[] };
}

const tabs: SwarmTab[] = ["overview", "board", "members", "graph"];
type PostRange = { seq: number; start: number; end: number };
type Action = SwarmTab | "close" | "back" | "forward" | "live" | "jump" | "prevMembers" | "nextMembers";

function plain(value: string): string {
	return replaceControlCharacters(stripTerminalSequences(value));
}

function author(post: SwarmPost): string {
	return `#${post.seq} @${plain(post.agent)} · ${plain(post.channel ?? "main")}${post.kind ? ` · ${post.kind}` : ""}`;
}

function memberStatus(member: SwarmSnapshot["members"][number]): string | undefined {
	return member.killed ? "killed" : (member.status ?? (member.wait_since !== undefined ? "waiting" : undefined));
}

function memberLines(member: SwarmSnapshot["members"][number], details: boolean): string {
	const status = memberStatus(member);
	const summary = [
		theme.fg("accent", `@${plain(member.name)}`),
		plain(member.role),
		member.profile && member.profile !== member.role && plain(member.profile),
		status && status !== member.role && plain(status),
		member.activeTool && plain(member.activeTool),
		member.channels?.map((channel) => `#${plain(channel)}`).join(" "),
		`read #${member.last_read_seq}`,
	].filter(Boolean);
	if (!details) return summary.join(" · ");
	const model =
		member.desired_model && member.model !== member.desired_model
			? `${member.model} → ${member.desired_model}`
			: member.model;
	const info = [model, member.taskId && `task ${member.taskId}`, member.workspace, member.description].filter(Boolean);
	const cursors = [
		`posted #${member.last_post_seq}`,
		`nudged #${member.last_nudged_seq}`,
		status === "waiting" &&
			member.wait_since !== undefined &&
			`waiting since #${member.wait_since} (${member.mentions_only ? "mentions" : "all"})`,
	].filter(Boolean);
	const lines = [summary.join(" · "), plain(info.join(" · ")), theme.fg("muted", cursors.join(" · "))];
	return `${lines.filter(Boolean).join("\n")}\n`;
}

function citations(refs: readonly { seq?: number; member?: string }[]): string {
	return theme.fg(
		"accent",
		refs.map((ref) => (ref.seq !== undefined ? `#${ref.seq}` : `@${plain(ref.member!)}`)).join(" "),
	);
}

function overview(snapshot: SwarmSnapshot, posts: readonly SwarmPost[], live: boolean, width: number): string[] {
	const pane = snapshot.pane?.snapshot(snapshot.posts);
	// A plan has no sequence boundary. Showing today's assignments in replay would disclose future work.
	const rows = live ? teamOverview(snapshot, pane?.plan, width) : [];
	const head = posts.at(-1)?.seq ?? 0;
	const view = pane?.view;
	if (view && view.as_of_seq <= head) {
		rows.push(`${theme.bold(`Narrator · as of #${view.as_of_seq}`)}  ${plain(view.headline)}`);
		for (const item of view.attention ?? []) {
			const label = theme.fg("warning", `${item.kind} · ${item.severity}`);
			rows.push(`${label}  ${plain(item.title)} · ${plain(item.why)}  ${citations(item.refs)}`);
		}
		for (const stream of view.workstreams ?? []) {
			const owners = stream.owners.map((name) => `@${plain(name)}`).join(" ");
			const label = `${theme.bold(plain(stream.title))} · ${owners} · ${stream.state}`;
			rows.push(`${label} · ${plain(stream.note)}  ${citations(stream.refs)}`);
		}
		for (const item of view.milestones ?? []) rows.push(`Milestone · ${plain(item.text)}  ${citations(item.refs)}`);
		for (const item of view.risks ?? []) rows.push(`Risk · ${plain(item.text)}  ${citations(item.refs)}`);
	}
	const frames = live ? pane?.screenshots : pane?.screenshots.filter((frame) => frame.seq <= head);
	if (frames?.length) {
		rows.push(theme.bold(`Screenshots (${frames.length})`));
		for (const frame of frames) {
			const source = `#${frame.seq} @${plain(frame.agent)} · ${plain(frame.channel)}`;
			rows.push(`${theme.fg("accent", source)}  ${plain(frame.caption)}\n  ${plain(frame.path)}`);
		}
	}
	const updates = posts.filter((post) => !post.kind);
	if (updates.length) rows.push(`\n${theme.bold("Recent posts")} · ${updates.length} total`);
	for (const post of updates.slice(-5)) {
		// Only the board tab displays unverified screenshot declarations verbatim.
		const summary = pane ? post.text.replace(/^[ \t]*Screenshot:.*$/gm, "").trim() : post.text;
		rows.push(truncateToWidth(`${theme.fg("accent", author(post))}  ${plain(summary)}`, width));
	}
	const channels = new Set(["main"]);
	for (const post of posts) if (post.channel) channels.add(post.channel);
	rows.push(`${theme.bold("Channels")}  ${[...channels].map(plain).join(" · ")}`);
	return rows;
}

/** Read-only board overlay. The replay boundary is a sequence number, never a clock or array offset. */
export class SwarmView implements Component, Focusable {
	focused = false;
	readonly capturesViewportInput = true;
	private readonly tui: TUI;
	private readonly snapshot: () => SwarmSnapshot;
	private readonly done: () => void;
	private readonly timer: NodeJS.Timeout;
	private readonly body = new Container();
	private readonly blocks: Text[] = [];
	private readonly expanded = new Set<number>();
	private readonly previews = new WeakMap<SwarmPost, { clock: string; text: string; summary: string }>();
	private readonly foldable: PostRange[] = [];
	private chronological?: { last: SwarmPost; posts: SwarmPost[] };
	private diagram?: { last: SwarmPost; width: number } & ReturnType<typeof sequenceDiagram>;
	private memberPage = 0;
	private hoveredPost?: number;
	private scroll: ScrollView;
	private tab: SwarmTab;
	private replay?: number;
	private selected?: number;
	private seek = false;
	private input?: Input;
	private error?: string;
	private buttons: { action: Action; x: number; y: number; width: number }[] = [];
	private hovered?: Action;
	private visible: readonly string[] = [];
	private bodyY = 0;

	constructor(tui: TUI, snapshot: () => SwarmSnapshot, done: () => void, initial: SwarmTab = "overview") {
		this.tui = tui;
		this.snapshot = snapshot;
		this.done = done;
		this.tab = initial;
		this.scroll = new ScrollView(this.body, { follow: initial === "board" ? "end" : "none" });
		this.timer = setInterval(() => tui.requestRender(), 1000);
		this.timer.unref();
	}

	dispose(): void {
		clearInterval(this.timer);
	}

	invalidate(): void {
		this.scroll.invalidate();
		this.diagram = undefined;
		this.input?.invalidate();
	}

	private activate(action: Action, digits = ""): void {
		this.hoveredPost = undefined;
		this.error = undefined;
		this.input = undefined;
		switch (action) {
			case "close":
				this.dispose();
				this.done();
				return;
			case "jump":
				this.input = new Input({ prompt: "# ", placeholder: "seq" });
				this.input.setValue(digits);
				break;
			case "prevMembers":
			case "nextMembers": {
				const pages = this.diagram?.pages ?? 1;
				this.memberPage = (this.memberPage + (action === "nextMembers" ? 1 : -1) + pages) % pages;
				break;
			}
			case "back":
			case "forward": {
				const posts = this.snapshot().posts;
				const from = this.selected ?? this.replay ?? posts.at(-1)?.seq ?? 0;
				const next = action === "back" ? posts.findLast((p) => p.seq < from) : posts.find((p) => p.seq > from);
				if (!next && action === "back") return;
				this.replay = next?.seq === posts.at(-1)?.seq ? undefined : next?.seq;
				this.selected = this.replay;
				this.seek = true;
				break;
			}
			case "live":
				this.replay = undefined;
				this.selected = undefined;
				this.seek = true;
				break;
			default:
				this.tab = action;
				this.scroll = new ScrollView(this.body, { follow: action === "board" ? "end" : "none" });
				this.seek = true;
		}
	}

	private jump(seq: number): void {
		if (this.snapshot().posts.some((post) => post.seq === seq)) {
			this.selected = seq;
			if (this.replay !== undefined) this.replay = seq;
			this.activate("board");
		} else {
			this.input = undefined;
			this.error = `Post #${seq} not found`;
		}
	}

	private togglePost(post: PostRange): void {
		if (!this.expanded.delete(post.seq)) this.expanded.add(post.seq);
		// Keep the start in view instead of following the newly revealed tail.
		this.selected = post.seq;
		this.seek = true;
		this.hoveredPost = undefined;
		this.tui.requestRender();
	}

	handleInput(data: string): void {
		const keys = getKeybindings();
		const page = Math.max(1, this.scroll.viewportHeight - 1);
		this.error = undefined;
		if (keys.matches(data, "tui.select.cancel")) {
			if (!this.input) {
				this.activate("close");
				return;
			}
			this.input = undefined;
		} else if (this.input) {
			if (keys.matches(data, "tui.select.confirm") || keys.matches(data, "tui.input.submit")) {
				this.jump(Number(this.input.getValue()));
			} else {
				this.input.handleInput(data);
				const value = this.input.getValue();
				if (!/^\d{0,16}$/.test(value)) this.input.setValue(value.replace(/\D/g, "").slice(0, 16));
			}
		} else if (this.tab === "board" && keys.matches(data, "app.tools.expand")) {
			const top = this.scroll.scrollTop;
			const visible = this.foldable.filter((post) => post.end > top && post.start < top + this.visible.length);
			const post = visible.find((p) => p.seq === this.selected) ?? visible[0];
			if (post) this.togglePost(post);
		} else if (keys.matches(data, "tui.input.tab") || keys.matches(data, "app.question.previous")) {
			const delta = keys.matches(data, "app.question.previous") ? -1 : 1;
			this.activate(tabs[(tabs.indexOf(this.tab) + delta + tabs.length) % tabs.length]);
		} else if (this.tab === "graph" && keys.matches(data, "tui.editor.cursorWordLeft")) this.activate("prevMembers");
		else if (this.tab === "graph" && keys.matches(data, "tui.editor.cursorWordRight")) this.activate("nextMembers");
		else if (keys.matches(data, "tui.editor.cursorLeft")) this.activate("back");
		else if (keys.matches(data, "tui.editor.cursorRight")) this.activate("forward");
		else if (keys.matches(data, "tui.editor.cursorLineEnd") || keys.matches(data, "tui.altScreen.bottom"))
			this.activate("live");
		else if (keys.matches(data, "tui.editor.cursorLineStart") || keys.matches(data, "tui.altScreen.top"))
			this.scroll.scrollToStart();
		else if (keys.matches(data, "tui.select.up") || keys.matches(data, "tui.altScreen.lineUp"))
			this.scroll.scrollBy(-1);
		else if (keys.matches(data, "tui.select.down") || keys.matches(data, "tui.altScreen.lineDown"))
			this.scroll.scrollBy(1);
		else if (keys.matches(data, "tui.select.pageUp") || keys.matches(data, "tui.altScreen.pageUp"))
			this.scroll.scrollBy(-page);
		else if (keys.matches(data, "tui.select.pageDown") || keys.matches(data, "tui.altScreen.pageDown"))
			this.scroll.scrollBy(page);
		else if (keys.matches(data, "tui.editor.jumpForward") || keys.matches(data, "tui.select.confirm"))
			this.activate("jump");
		else {
			const text = decodePrintableKey(data) ?? data;
			if (!/^#?\d{0,16}$/.test(text) || !text) return;
			this.activate("jump", text.replace(/^#/, ""));
		}
		this.tui.requestRender();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const { x, y } = event;
		if (event.type === "wheel") {
			this.scroll.scrollBy(event.wheelDelta ?? 0);
			return { handled: true };
		}
		const action = this.buttons.find((b) => y === b.y && x >= b.x && x < b.x + b.width)?.action;
		const row = y - this.bodyY;
		const index = this.scroll.scrollTop + row;
		const post =
			this.tab === "board" && row >= 0 && row < this.visible.length && x > 0 && x < event.width - 1
				? this.foldable.find((p) => index >= p.start && index < p.end)
				: undefined;
		if (event.type === "move" || event.type === "leave") {
			const moving = event.type === "move" && event.button === "none";
			const hover = moving ? action : undefined;
			const hoverPost = moving ? post?.seq : undefined;
			const changed = hover !== this.hovered || hoverPost !== this.hoveredPost;
			this.hovered = hover;
			this.hoveredPost = hoverPost;
			return hover || hoverPost || changed ? { handled: true, render: changed } : undefined;
		}
		if (event.button !== "left") return undefined;
		if (this.input && y === this.bodyY + this.scroll.viewportHeight)
			return this.input.handleMouse({ ...event, x: x - 1, y: 0 });
		if (action) {
			if (event.type === "press") return { handled: true, render: false };
			if (event.type !== "click") return undefined;
			this.activate(action);
			return { handled: true };
		}
		const line = stripTerminalSequences(this.visible[y - this.bodyY] ?? "");
		for (const match of line.matchAll(/#[1-9]\d*/g)) {
			const start = 1 + visibleWidth(line.slice(0, match.index));
			if (x < start || x >= start + match[0].length) continue;
			if (event.type === "press") return { handled: true, render: false };
			if (event.type !== "click") return undefined;
			const seq = Number(match[0].slice(1));
			if (post?.seq === seq) this.togglePost(post);
			else this.jump(seq);
			return { handled: true };
		}
		if (post && event.type === "press") return { handled: true, render: false };
		if (post && event.type === "click") {
			this.togglePost(post);
			return { handled: true, render: true };
		}
		return undefined;
	}

	private sections(snapshot: SwarmSnapshot, posts: readonly SwarmPost[], width: number): string[] {
		const live = this.replay === undefined;
		if (this.tab === "graph") {
			const last = posts.at(-1);
			if (!last) this.diagram = undefined;
			else if (
				this.diagram?.last !== last ||
				this.diagram.width !== width ||
				this.diagram.page !== this.memberPage
			) {
				this.diagram = { last, width, ...sequenceDiagram(posts, snapshot.targets, width, this.memberPage) };
				this.memberPage = this.diagram.page;
			}
			return this.diagram?.rows.length ? this.diagram.rows : [];
		}
		if (this.tab === "board") {
			return posts.map((post) => {
				let body = this.previews.get(post);
				if (!body) {
					const date = new Date(post.time);
					const clock = Number.isFinite(date.getTime()) ? date.toTimeString().slice(0, 8) : "--:--:--";
					const text = stripTerminalSequences(post.text)
						.replace(/\r\n?/g, "\n")
						.split("\n")
						.map(replaceControlCharacters)
						.join("\n");
					const [first, rest] = text.trim().split("\n", 2);
					body = { clock, text, summary: first.trim() + (rest !== undefined ? " …" : "") };
					this.previews.set(post, body);
				}
				const expanded = this.expanded.has(post.seq);
				const marker = theme.fg("accent", expanded ? "▾" : "▸");
				const time = theme.fg("muted", width < 50 ? body.clock.slice(0, 5) : body.clock);
				const prefix = `${marker} ${time} ${post.seq === this.selected ? "› " : ""}#${post.seq} `;
				const by = theme.fg("accent", `@${plain(post.agent)}`);
				const channel = post.channel && post.channel !== "main" ? plain(post.channel) : "";
				const meta = [channel, post.kind].filter(Boolean).join(" · ");
				const label = by + (meta ? theme.fg("muted", ` · ${meta}`) : "");
				const title = expanded
					? label
					: truncateToWidth(label, Math.max(5, width - visibleWidth(prefix) - 12), "…");
				const line = expanded
					? `${prefix}${title}`
					: truncateToWidth(`${prefix}${title}  ${body.summary}`, width, "…");
				const header = this.hoveredPost === post.seq ? highlightHover(line) : line;
				return expanded ? `${header}\n${body.text}` : header;
			});
		}
		const rows = this.tab === "overview" ? overview(snapshot, posts, live, width) : [];
		if (live) {
			if (this.tab === "overview") return rows;
			rows.push(theme.bold(`Members (${snapshot.members.length})`));
			for (const member of snapshot.members) rows.push(memberLines(member, this.tab === "members"));
		} else {
			// Live worker status and read cursors cannot be reconstructed from board history.
			rows.push(theme.bold("Member activity"));
			const latest = new Map<string, number>();
			for (const post of posts) latest.set(post.agent, post.seq);
			for (const [name, seq] of latest) rows.push(`@${plain(name)} · posted #${seq}`);
		}
		return rows;
	}

	render(width: number): string[] {
		const snapshot = this.snapshot();
		const cutoff = this.replay;
		const posts = cutoff === undefined ? snapshot.posts : snapshot.posts.filter((post) => post.seq <= cutoff);
		const height = Math.max(1, this.tui.terminal.rows);
		const inner = Math.max(1, width - 2);
		const frame = (value: string) => {
			const line = truncateToWidth(value, inner, "");
			return `│${line}${" ".repeat(Math.max(0, inner - visibleWidth(line)))}│`;
		};
		const lines: string[] = [];
		const button = (action: Action, label: string, x: number) => {
			this.buttons.push({ action, x: x + 1, y: lines.length, width: visibleWidth(label) });
			return this.hovered === action ? highlightHover(label) : label;
		};
		this.buttons = [];
		if (height >= 7) lines.push(`╭${"─".repeat(inner)}╮`);
		const last = posts.at(-1);
		const status = cutoff === undefined ? `Live #${last?.seq ?? 0}` : `Replay #${cutoff}`;
		const timestamp = last && Date.parse(last.time);
		const clock =
			timestamp && Number.isFinite(timestamp) ? `  ${theme.fg("muted", formatMessageTime(timestamp))}` : "";
		const title = truncateToWidth(
			`${theme.bold("Swarm")} · ${theme.fg(cutoff === undefined ? "success" : "warning", status)}${clock}`,
			Math.max(0, inner - 4),
		);
		lines.push(
			frame(
				`${title}${" ".repeat(Math.max(0, inner - visibleWidth(title) - 3))}${button("close", "[x]", inner - 3)}`,
			),
		);
		let displayed = posts;
		if (this.tab === "board" && last) {
			// Keep replay boundaries in board order even if the system clock moved backwards.
			if (this.chronological?.last !== last) {
				const ordered = [...posts].sort((a, b) => Date.parse(a.time) - Date.parse(b.time) || a.seq - b.seq);
				this.chronological = { last, posts: ordered };
			}
			displayed = this.chronological.posts;
		}
		const sections = this.sections(snapshot, displayed, inner);
		const graph = this.tab === "graph" ? this.diagram : undefined;
		const paged = graph && graph.pages > 1;
		let bar = "";
		for (const tab of tabs) {
			const name = tab[0].toUpperCase() + tab.slice(1);
			const label = inner >= 33 || tab === this.tab ? name : name[0];
			const styled = tab === this.tab ? theme.fg("accent", `[${label}]`) : theme.fg("muted", ` ${label} `);
			bar += button(tab, styled, visibleWidth(bar));
		}
		if (paged) {
			bar += button("prevMembers", " [◀]", visibleWidth(bar));
			bar += ` Members ${graph.page + 1}/${graph.pages}`;
			bar += button("nextMembers", " [▶]", visibleWidth(bar));
		}
		for (const [action, label] of [
			["back", " [‹]"],
			["forward", " [›]"],
			["live", " [Live]"],
			["jump", " [#]"],
		] as const) {
			if (visibleWidth(bar) + visibleWidth(label) <= inner) bar += button(action, label, visibleWidth(bar));
		}
		lines.push(frame(bar));
		if (height >= 7) lines.push(`├${"─".repeat(inner)}┤`);
		this.bodyY = lines.length;
		const capacity = Math.max(0, height - lines.length - (height >= 7 ? 2 : 1));
		if (!sections.length) sections.push(theme.fg("muted", "No posts yet"));
		this.body.clear();
		this.foldable.length = 0;
		let row = 0;
		let selectedRow = 0;
		for (const [index, section] of sections.entries()) {
			this.blocks[index] ??= new Text("", 0, 0);
			this.blocks[index].setText(section);
			this.body.addChild(this.blocks[index]);
			if (this.tab === "board" && displayed[index]) {
				const post = displayed[index];
				const end = row + this.blocks[index].render(inner).length;
				if (post.seq === this.selected) selectedRow = row;
				this.foldable.push({ seq: post.seq, start: row, end });
				row = end;
			}
		}
		this.blocks.length = sections.length;
		const content = this.scroll.render(inner);
		this.scroll.updateLayout(content.length, capacity, () => this.tui.requestRender());
		if (this.seek) {
			this.seek = false;
			if (graph && cutoff !== undefined) this.scroll.scrollTo(graph.rows.length - capacity);
			else if (this.tab !== "board") this.scroll.scrollToStart();
			else if (this.selected === undefined) this.scroll.scrollToEnd();
			else this.scroll.scrollTo(selectedRow, { disableFollow: true });
		}
		const top = this.scroll.scrollTop;
		const visible = content.slice(top, top + capacity);
		// While scrolling through the arrows, keep the names aligned with their columns.
		if (graph?.header && capacity > 1 && top > 0 && top < graph.rows.length - 1) visible[0] = graph.header;
		this.visible = visible;
		for (let i = 0; i < capacity; i++) lines.push(frame(this.visible[i] ?? ""));
		if (this.input) {
			this.input.focused = this.focused;
			lines.push(frame(this.input.render(inner)[0]));
		} else {
			const hints = [
				...(paged
					? [
							`${keyText("tui.editor.cursorWordLeft").split("/")[0]}/${keyText("tui.editor.cursorWordRight").split("/")[0]} members`,
						]
					: []),
				keyHint("tui.select.cancel", "close"),
				keyHint("tui.input.tab", "tabs"),
				...(this.foldable.length ? [keyHint("app.tools.expand", "expand/collapse")] : []),
				"#seq jump",
				`${keyText("tui.editor.cursorLeft")}/${keyText("tui.editor.cursorRight")} replay`,
				keyHint("tui.editor.cursorLineEnd", "live"),
				`${keyText("tui.select.up")}/${keyText("tui.select.down")} scroll`,
			];
			while (hints.length > 1 && visibleWidth(hints.join(" · ")) > inner) hints.pop();
			lines.push(frame(this.error ? theme.fg("warning", this.error) : hints.join(" · ")));
		}
		const range =
			capacity && content.length > capacity
				? ` ${this.scroll.scrollTop + 1}–${this.scroll.scrollTop + capacity}/${content.length} `
				: "";
		lines.push(`╰${range}${"─".repeat(Math.max(0, inner - visibleWidth(range)))}╯`);
		return lines.slice(0, height).map((line) => truncateToWidth(line, width, ""));
	}
}
