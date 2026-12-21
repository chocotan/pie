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
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { highlightHover } from "../../modes/interactive/components/hover-style.ts";
import { keyHint, keyText } from "../../modes/interactive/components/keybinding-hints.ts";
import { formatMessageTime } from "../../modes/interactive/components/message-time.ts";
import { theme } from "../../modes/interactive/theme/theme.ts";
import type { TaskRecord } from "../tasks/index.ts";
import type { WorkItem } from "../work-panel.ts";
import type { SwarmMember, SwarmPost } from "./swarm-board.ts";
import { teamGraph } from "./swarm-dashboard.ts";
import { SwarmOverview } from "./swarm-overview.ts";
import type { SwarmPane } from "./swarm-pane.ts";
import { sequenceDiagram } from "./swarm-sequence.ts";

export type SwarmTab = "overview" | "board" | "members" | "graph";

export interface SwarmSnapshot {
	posts: readonly SwarmPost[];
	members: readonly (SwarmMember & {
		status?: string;
		model?: string;
		thinking?: string;
		reviewing?: string;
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
	budget: string;
	objective?: string;
	pane?: SwarmPane;
	work?: () => { tasks: readonly TaskRecord[]; items: readonly WorkItem[] };
}

const tabs: SwarmTab[] = ["overview", "board", "members", "graph"];
const previewLines = 5;
type PostRange = { seq: number; start: number; end: number };
type Action = SwarmTab | "close" | "back" | "forward" | "live" | "jump";

function plain(value: string): string {
	return replaceControlCharacters(stripTerminalSequences(value));
}

function author(post: SwarmPost): string {
	return `#${post.seq} @${plain(post.agent)} · ${plain(post.channel ?? "main")}${post.kind ? ` · ${post.kind}` : ""}`;
}

function memberStatus(member: SwarmSnapshot["members"][number]): string | undefined {
	return member.killed ? "killed" : (member.status ?? (member.wait_since !== undefined ? "waiting" : undefined));
}

function memberLines(member: SwarmSnapshot["members"][number]): string {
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

function memberActivity(posts: readonly SwarmPost[]): string[] {
	const latest = new Map<string, number>();
	for (const post of posts) latest.set(post.agent, post.seq);
	return [theme.bold("Member activity"), ...Array.from(latest, ([name, seq]) => `@${plain(name)} · posted #${seq}`)];
}

function overviewNotes(
	snapshot: SwarmSnapshot,
	posts: readonly SwarmPost[],
	live: boolean,
	pane: ReturnType<SwarmPane["snapshot"]> | undefined,
): string[] {
	const rows: string[] = [];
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
			rows.push(`${theme.fg("accent", source)}  ${plain(frame.caption)}`, `  ${plain(frame.path)}`);
		}
	}
	if (!live) rows.push(...memberActivity(posts));
	else if (pane?.plan && snapshot.objective && snapshot.objective !== pane.plan.goal.title)
		rows.push(`${theme.bold("Objective")}  ${plain(snapshot.objective)}`);
	const channels = new Set(["main"]);
	for (const post of posts) if (post.channel) channels.add(post.channel);
	rows.push(`${theme.bold("Channels")}  ${[...channels].map(plain).join(" · ")}`);
	if (live) rows.push(`${theme.bold("Wake limits")}  ${plain(snapshot.budget)}`);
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
	private readonly overview: SwarmOverview;
	private readonly body = new Container();
	private readonly blocks: Text[] = [];
	private readonly expanded = new Set<number>();
	private readonly previews = new WeakMap<
		SwarmPost,
		{ width: number; text: string; preview: string; hidden: number }
	>();
	private readonly foldable: PostRange[] = [];
	private diagram?: { last: SwarmPost; width: number } & ReturnType<typeof sequenceDiagram>;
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
	private capacity = 0;

	constructor(
		tui: TUI,
		snapshot: () => SwarmSnapshot,
		done: () => void,
		initial: SwarmTab = "overview",
		seen = new Set<number>(),
	) {
		this.tui = tui;
		this.overview = new SwarmOverview(seen);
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
		this.overview.invalidate();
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
		if (!this.input && this.tab === "overview" && this.overview.handleInput(data)) {
			this.tui.requestRender();
			return;
		}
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
		} else if (
			keys.matches(data, "tui.input.tab") ||
			keys.matches(data, "app.question.previous") ||
			keys.matches(data, "tui.editor.cursorWordRight") ||
			keys.matches(data, "tui.editor.cursorWordLeft")
		) {
			const delta =
				keys.matches(data, "app.question.previous") || keys.matches(data, "tui.editor.cursorWordLeft") ? -1 : 1;
			this.activate(tabs[(tabs.indexOf(this.tab) + delta + tabs.length) % tabs.length]);
		} else if (keys.matches(data, "tui.editor.cursorLeft")) this.activate("back");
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
			if (this.tab === "overview") return this.overview.handleMouse(event, y - this.bodyY);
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
		if (y === this.bodyY + this.capacity) {
			if (this.input) return this.input.handleMouse({ ...event, x: x - 1, y: 0 });
			if (this.tab === "overview") return this.overview.filterMouse(event);
		}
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
			this.jump(Number(match[0].slice(1)));
			return { handled: true };
		}
		if (this.tab === "overview") return this.overview.handleMouse(event, row);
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
			// A board prefix is immutable. Reuse its arrows and return events while member clocks tick.
			if (!last) this.diagram = undefined;
			else if (this.diagram?.last !== last || this.diagram.width !== width)
				this.diagram = { last, width, ...sequenceDiagram(posts, snapshot.targets, width) };
			const team = teamGraph(snapshot, posts, live, width, this.diagram?.returns);
			return this.diagram ? [...this.diagram.rows, ...team] : team;
		}
		if (this.tab === "board") {
			return posts.map((post) => {
				const selected = post.seq === this.selected;
				const title = theme.fg("accent", `${selected ? "› " : ""}${author(post)}`);
				// Posts are immutable. Rewrap only on resize, not on each live refresh.
				let body = this.previews.get(post);
				if (body?.width !== width) {
					const text = stripTerminalSequences(post.text).split("\n").map(replaceControlCharacters).join("\n");
					const lines = wrapTextWithAnsi(text, width);
					body = {
						width,
						text,
						preview: lines.slice(0, previewLines).join("\n"),
						hidden: lines.length - previewLines,
					};
					this.previews.set(post, body);
				}
				const header = `${selected ? theme.bold(title) : title}  ${theme.fg("dim", plain(post.time))}`;
				if (body.hidden <= 0) return `${header}\n${body.text}\n`;
				const expanded = this.expanded.has(post.seq);
				const label = expanded
					? "▾ Collapse"
					: `▸ Show ${body.hidden} more ${body.hidden === 1 ? "line" : "lines"}`;
				const toggle = theme.fg("accent", truncateToWidth(label, width, "…"));
				return `${header}\n${expanded ? body.text : body.preview}\n${this.hoveredPost === post.seq ? highlightHover(toggle) : toggle}\n`;
			});
		}
		// Historical activity has no reliable live tool state or member cursors.
		if (!live) return memberActivity(posts);
		return [theme.bold(`Members (${snapshot.members.length})`), ...snapshot.members.map(memberLines)];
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
		let bar = "";
		for (const tab of tabs) {
			const name = tab[0].toUpperCase() + tab.slice(1);
			const label = inner >= 33 || tab === this.tab ? name : name[0];
			const styled = tab === this.tab ? theme.fg("accent", `[${label}]`) : theme.fg("muted", ` ${label} `);
			bar += button(tab, styled, visibleWidth(bar));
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
		this.capacity = capacity;
		let range = "";
		if (this.tab === "overview") {
			this.seek = false;
			this.foldable.length = 0;
			const pane = snapshot.pane?.snapshot(snapshot.posts);
			this.visible = this.overview.render(
				snapshot,
				posts,
				cutoff === undefined,
				inner,
				capacity,
				pane?.plan,
				overviewNotes(snapshot, posts, cutoff === undefined, pane),
			);
		} else range = this.renderScrolled(snapshot, posts, inner, capacity);
		for (let i = 0; i < capacity; i++) lines.push(frame(this.visible[i] ?? ""));
		if (this.input) {
			this.input.focused = this.focused;
			lines.push(frame(this.input.render(inner)[0]));
		} else if (this.error) lines.push(frame(theme.fg("warning", this.error)));
		else if (this.tab === "overview") lines.push(frame(this.overview.footer(inner, this.focused)));
		else {
			const hints = [
				keyHint("tui.select.cancel", "close"),
				keyHint("tui.input.tab", "tabs"),
				...(this.foldable.length ? [keyHint("app.tools.expand", "expand/collapse")] : []),
				"#seq jump",
				`${keyText("tui.editor.cursorLeft")}/${keyText("tui.editor.cursorRight")} replay`,
				keyHint("tui.editor.cursorLineEnd", "live"),
				`${keyText("tui.select.up")}/${keyText("tui.select.down")} scroll`,
			];
			while (hints.length > 1 && visibleWidth(hints.join(" · ")) > inner) hints.pop();
			lines.push(frame(hints.join(" · ")));
		}
		lines.push(`╰${range}${"─".repeat(Math.max(0, inner - visibleWidth(range)))}╯`);
		return lines.slice(0, height).map((line) => truncateToWidth(line, width, ""));
	}

	private renderScrolled(
		snapshot: SwarmSnapshot,
		posts: readonly SwarmPost[],
		inner: number,
		capacity: number,
	): string {
		const sections = this.sections(snapshot, posts, inner);
		const graph = this.tab === "graph" ? this.diagram : undefined;
		if (!sections.length) sections.push(theme.fg("muted", "No posts yet"));
		this.body.clear();
		this.foldable.length = 0;
		let row = 0;
		let selectedRow = 0;
		for (const [index, section] of sections.entries()) {
			this.blocks[index] ??= new Text("", 0, 0);
			this.blocks[index].setText(section);
			this.body.addChild(this.blocks[index]);
			if (this.tab === "board" && posts[index]) {
				const post = posts[index];
				const end = row + this.blocks[index].render(inner).length;
				if (post.seq === this.selected) selectedRow = row;
				if (this.previews.get(post)!.hidden > 0) this.foldable.push({ seq: post.seq, start: row, end: end - 1 });
				row = end;
			}
		}
		this.blocks.length = sections.length;
		const content = this.scroll.render(inner);
		this.scroll.updateLayout(content.length, capacity, () => this.tui.requestRender());
		if (this.seek) {
			this.seek = false;
			if (graph && this.replay !== undefined) this.scroll.scrollTo(graph.rows.length - capacity);
			else if (this.tab !== "board") this.scroll.scrollToStart();
			else if (this.selected === undefined) this.scroll.scrollToEnd();
			else this.scroll.scrollTo(selectedRow, { disableFollow: true });
		}
		const top = this.scroll.scrollTop;
		const visible = content.slice(top, top + capacity);
		// While scrolling through the arrows, keep the names aligned with their columns.
		if (graph?.header && capacity > 1 && top > 0 && top < graph.rows.length - 1) visible[0] = graph.header;
		this.visible = visible;
		return capacity && content.length > capacity ? ` ${top + 1}–${top + capacity}/${content.length} ` : "";
	}
}
