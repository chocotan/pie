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
import { theme } from "../../modes/interactive/theme/theme.ts";
import type { SwarmMember, SwarmPost } from "./swarm-board.ts";
import type { SwarmPane } from "./swarm-pane.ts";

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
		description?: string;
		workspace?: string;
		taskId?: string;
	})[];
	targets: (post: SwarmPost) => readonly string[];
	budget: string;
	objective?: string;
	pane?: SwarmPane;
}

const tabs: SwarmTab[] = ["overview", "board", "members", "graph"];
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
	const rows: string[] = [];
	const pane = snapshot.pane?.snapshot(snapshot.posts);
	// A plan has no sequence boundary. Showing today's assignments in replay would disclose future work.
	const plan = live ? pane?.plan : undefined;
	const head = posts.at(-1)?.seq ?? 0;
	if (plan) rows.push(`${theme.bold("Goal")}  ${plain(plan.goal.title)} · ${plain(plan.goal.line)}`);
	if (snapshot.objective) rows.push(`${theme.bold("Objective")}  ${plain(snapshot.objective)}`);
	if (live) rows.push(`${theme.bold("Budget")}  ${plain(snapshot.budget)}`);
	const channels = new Set(["main"]);
	for (const post of posts) if (post.channel) channels.add(post.channel);
	rows.push(`${theme.bold("Channels")}  ${[...channels].map(plain).join(" · ")}`);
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
	if (plan) {
		const members = new Map(snapshot.members.map((member) => [member.name, member]));
		rows.push(theme.bold("Threads"));
		for (const thread of plan.threads) {
			rows.push(`${theme.fg("accent", plain(thread.title))} · ${plain(thread.goal)}`);
			for (const name of thread.tasks) {
				const member = members.get(name);
				const status = member && memberStatus(member);
				const task = [
					`  @${plain(name)}`,
					plain(plan.tasks[name]),
					status && plain(status),
					member?.last_post_seq && `#${member.last_post_seq}`,
				];
				rows.push(task.filter(Boolean).join(" · "));
			}
		}
	}
	const frames = live ? pane?.screenshots : pane?.screenshots.filter((frame) => frame.seq <= head);
	if (frames?.length) {
		rows.push(theme.bold(`Screenshots (${frames.length})`));
		for (const frame of frames) {
			const source = `#${frame.seq} @${plain(frame.agent)} · ${plain(frame.channel)}`;
			rows.push(`${theme.fg("accent", source)}  ${plain(frame.caption)}\n  ${plain(frame.path)}`);
		}
	}
	rows.push(`\n${theme.bold("Recent posts")} · ${posts.length} total`);
	for (const post of posts.slice(-5)) {
		// Only the board tab displays unverified screenshot declarations verbatim.
		const summary = pane ? post.text.replace(/^[ \t]*Screenshot:.*$/gm, "").trim() : post.text;
		rows.push(truncateToWidth(`${theme.fg("accent", author(post))}  ${plain(summary)}`, width));
	}
	return rows;
}

function graph(snapshot: SwarmSnapshot, posts: readonly SwarmPost[], live: boolean): string[] {
	const nodes = new Set(live ? snapshot.members.map((member) => member.name) : []);
	const edges = new Map<string, number[]>();
	for (const post of posts) {
		nodes.add(post.agent);
		if (post.kind) continue;
		for (const target of new Set(snapshot.targets(post))) {
			nodes.add(target);
			const edge = `@${plain(post.agent)} → @${plain(target)}`;
			const refs = edges.get(edge) ?? [];
			refs.push(post.seq);
			edges.set(edge, refs);
		}
	}
	const lines = [
		theme.bold(`Members (${nodes.size})`),
		[...nodes]
			.sort()
			.map((name) => `@${plain(name)}`)
			.join("  "),
	];
	lines.push(`\n${theme.bold("Handoffs")}`);
	if (!edges.size) lines.push(theme.fg("muted", "No handoffs yet"));
	for (const edge of [...edges.keys()].sort()) {
		const refs = edges.get(edge)!;
		lines.push(`${theme.fg("accent", edge)} ×${refs.length}  ${refs.map((seq) => `#${seq}`).join(" ")}`);
	}
	return lines;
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
		this.input?.invalidate();
	}

	private activate(action: Action, digits = ""): void {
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
		} else if (keys.matches(data, "tui.input.tab") || keys.matches(data, "app.question.previous")) {
			const delta = keys.matches(data, "app.question.previous") ? -1 : 1;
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
			this.scroll.scrollBy(event.wheelDelta ?? 0);
			return { handled: true };
		}
		const action = this.buttons.find((b) => y === b.y && x >= b.x && x < b.x + b.width)?.action;
		if (event.type === "move" || event.type === "leave") {
			const hover = event.type === "move" && event.button === "none" ? action : undefined;
			const changed = hover !== this.hovered;
			this.hovered = hover;
			return hover || changed ? { handled: true, render: changed } : undefined;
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
			this.jump(Number(match[0].slice(1)));
			return { handled: true };
		}
		return undefined;
	}

	private sections(snapshot: SwarmSnapshot, posts: readonly SwarmPost[], width: number): string[] {
		const live = this.replay === undefined;
		if (this.tab === "graph") return graph(snapshot, posts, live);
		if (this.tab === "board") {
			return posts.map((post) => {
				const selected = post.seq === this.selected;
				const title = theme.fg("accent", `${selected ? "› " : ""}${author(post)}`);
				const text = stripTerminalSequences(post.text).split("\n").map(replaceControlCharacters).join("\n");
				return `${selected ? theme.bold(title) : title}  ${theme.fg("dim", plain(post.time))}\n${text}\n`;
			});
		}
		const rows = this.tab === "overview" ? overview(snapshot, posts, live, width) : [];
		if (live) {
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
		const title = truncateToWidth(
			`${theme.bold("Swarm")} · ${theme.fg(cutoff === undefined ? "success" : "warning", status)}  ${plain(last?.time ?? "")}`,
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
		const sections = this.sections(snapshot, posts, inner);
		if (!sections.length) sections.push(theme.fg("muted", "No posts yet"));
		this.body.clear();
		for (const [index, section] of sections.entries()) {
			this.blocks[index] ??= new Text("", 0, 0);
			this.blocks[index].setText(section);
			this.body.addChild(this.blocks[index]);
		}
		this.blocks.length = sections.length;
		const content = this.scroll.render(inner);
		this.scroll.updateLayout(content.length, capacity, () => this.tui.requestRender());
		if (this.seek) {
			this.seek = false;
			if (this.tab !== "board") this.scroll.scrollToStart();
			else if (this.selected === undefined) this.scroll.scrollToEnd();
			else {
				let row = 0;
				for (const [i, post] of posts.entries()) {
					if (post.seq === this.selected) break;
					row += this.blocks[i].render(inner).length;
				}
				this.scroll.scrollTo(row, { disableFollow: true });
			}
		}
		this.visible = content.slice(this.scroll.scrollTop, this.scroll.scrollTop + capacity);
		for (let i = 0; i < capacity; i++) lines.push(frame(this.visible[i] ?? ""));
		if (this.input) {
			this.input.focused = this.focused;
			lines.push(frame(this.input.render(inner)[0]));
		} else {
			const hints = [
				keyHint("tui.select.cancel", "close"),
				keyHint("tui.input.tab", "tabs"),
				"#seq jump",
				`${keyText("tui.editor.cursorLeft")}/${keyText("tui.editor.cursorRight")} replay`,
				keyHint("tui.editor.cursorLineEnd", "live"),
				`${keyText("tui.select.up")}/${keyText("tui.select.down")} scroll`,
			];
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
