// The Overview owns panel focus, scroll offsets and human reading state. It only consumes snapshots.
import {
	getKeybindings,
	Input,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { keyHint, keyText } from "../../modes/interactive/components/keybinding-hints.ts";
import { theme } from "../../modes/interactive/theme/theme.ts";
import type { SwarmPost } from "./swarm-board.ts";
import { teamOverview } from "./swarm-dashboard.ts";
import type { SwarmPane } from "./swarm-pane.ts";
import { SwarmReader } from "./swarm-reader.ts";
import type { SwarmSnapshot } from "./swarm-view.ts";

type Section = "Tasks" | "Roster" | "Background" | "Posts" | "Message" | "Details";
type Panel = {
	name: Section;
	info: string;
	rows: readonly string[];
	size: number;
	start: number;
	height: number;
	top: number;
};

/** Give each section a header and at least one row before sharing the remaining height. */
function distribute(panels: Panel[], height: number): void {
	let left = height - panels.length;
	const flexible = panels.filter((panel) => panel.size > 0);
	while (left > 0 && flexible.length) {
		for (const panel of flexible) {
			if (!left) break;
			panel.height++;
			left--;
		}
		for (let i = flexible.length - 1; i >= 0; i--) if (flexible[i].height >= flexible[i].size) flexible.splice(i, 1);
	}
}

export class SwarmOverview {
	private readonly reader: SwarmReader;
	private readonly offsets = new Map<Section, number>();
	private sections: Section[] = [];
	private panels: Panel[] = [];
	private focus: Section = "Posts";
	private zoom = false;
	private showMessage = true;
	private expanded = false;
	private filter?: Input;
	private replay = false;
	private followX = -1;

	constructor(seen: Set<number>) {
		this.reader = new SwarmReader(seen);
	}

	invalidate(): void {
		this.reader.invalidate();
		this.filter?.invalidate();
	}

	private get followLabel(): string {
		return this.replay ? "" : `[Follow ${this.reader.follow ? "on" : "off"}]`;
	}

	private move(name: Section, delta: number): void {
		this.focus = name;
		if (name === "Posts") this.reader.select(this.reader.index + delta);
		else if (name === "Message") {
			this.reader.follow = false;
			this.reader.messageTop = Math.max(0, this.reader.messageTop + delta);
		} else this.offsets.set(name, Math.max(0, (this.offsets.get(name) ?? 0) + delta));
	}

	private toggleMessage(): void {
		this.showMessage = !this.showMessage;
		this.expanded = false;
		this.zoom = false;
		this.focus = "Posts";
	}

	/** Return false for global tab, replay, jump and close actions. */
	handleInput(data: string): boolean {
		const keys = getKeybindings();
		if (this.filter) {
			if (keys.matches(data, "tui.select.cancel")) this.filter = undefined;
			else if (keys.matches(data, "tui.select.confirm") || keys.matches(data, "tui.input.submit")) {
				this.reader.query = this.filter.getValue().trim();
				this.filter = undefined;
			} else this.filter.handleInput(data);
			return true;
		}
		if (keys.matches(data, "tui.select.cancel")) {
			if (this.zoom) this.zoom = false;
			else if (this.expanded) this.expanded = false;
			else if (this.reader.query) this.reader.query = "";
			else return false;
		} else if (keys.matches(data, "app.swarm.filter")) {
			this.filter = new Input({ prompt: "Filter  ", placeholder: "@member  #channel  :handoff  text" });
			this.filter.setValue(this.reader.query);
			this.zoom = this.expanded = false;
			this.focus = "Posts";
		} else if (keys.matches(data, "app.swarm.follow") && !this.replay) this.reader.toggleFollow();
		else if (keys.matches(data, "app.swarm.expand")) {
			this.expanded = !this.expanded;
			this.zoom = false;
			this.showMessage = true;
			this.focus = this.expanded && this.reader.count ? "Message" : "Posts";
			if (this.expanded) this.reader.follow = false;
		} else if (keys.matches(data, "app.swarm.zoom")) this.zoom = !this.zoom;
		else if (keys.matches(data, "app.swarm.next") || keys.matches(data, "app.swarm.previous")) {
			const step = keys.matches(data, "app.swarm.previous") ? -1 : 1;
			if (this.sections.length)
				this.focus =
					this.sections[(this.sections.indexOf(this.focus) + step + this.sections.length) % this.sections.length];
		} else if (keys.matches(data, "tui.select.confirm")) this.toggleMessage();
		else {
			const page = Math.max(1, (this.panels.find((p) => p.name === this.focus)?.height ?? 1) - 1);
			if (keys.matches(data, "tui.select.up") || keys.matches(data, "tui.altScreen.lineUp"))
				this.move(this.focus, -1);
			else if (keys.matches(data, "tui.select.down") || keys.matches(data, "tui.altScreen.lineDown"))
				this.move(this.focus, 1);
			else if (keys.matches(data, "tui.select.pageUp") || keys.matches(data, "tui.altScreen.pageUp"))
				this.move(this.focus, -page);
			else if (keys.matches(data, "tui.select.pageDown") || keys.matches(data, "tui.altScreen.pageDown"))
				this.move(this.focus, page);
			else if (keys.matches(data, "tui.editor.cursorLineStart") || keys.matches(data, "tui.altScreen.top"))
				this.move(this.focus, -Infinity);
			else if (
				!this.replay &&
				(keys.matches(data, "tui.editor.cursorLineEnd") || keys.matches(data, "tui.altScreen.bottom"))
			) {
				if (this.focus === "Posts") {
					if (!this.reader.follow) this.reader.toggleFollow();
				} else this.move(this.focus, Infinity);
			} else return false;
		}
		return true;
	}

	handleMouse(event: TuiMouseEvent, row: number): TuiMouseEventResult | undefined {
		const panel = this.panels.find((item) => row >= item.start && row <= item.start + item.height);
		if (!panel) return undefined;
		if (event.type === "wheel") {
			this.move(panel.name, event.wheelDelta ?? 0);
			return { handled: true, render: true };
		}
		if (event.button !== "left" || (event.type !== "press" && event.type !== "click")) return undefined;
		if (event.type === "press") return { handled: true, render: false };
		this.focus = panel.name;
		if (panel.name === "Posts") {
			if (row === panel.start && this.followX >= 0 && event.x - 1 >= this.followX) this.reader.toggleFollow();
			else if (row > panel.start && this.reader.count) {
				this.reader.select(panel.top + row - panel.start - 1);
				this.showMessage = true;
				this.zoom = false;
			}
		}
		return { handled: true, render: true };
	}

	filterMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		return this.filter?.handleMouse({ ...event, x: event.x - 1, y: 0 });
	}

	footer(width: number, focused: boolean): string {
		if (this.filter) {
			this.filter.focused = focused;
			return this.filter.render(width)[0] ?? "";
		}
		const back = keyHint("tui.select.cancel", this.zoom || this.expanded || this.reader.query ? "back" : "close");
		const hints = [
			keyHint("app.swarm.next", "pane"),
			keyHint("app.swarm.filter", "filter"),
			...(!this.replay ? [keyHint("app.swarm.follow", "follow")] : []),
			keyHint("app.swarm.zoom", this.zoom ? "restore" : "zoom"),
			keyHint("app.swarm.expand", this.expanded ? "shrink" : "expand"),
			keyHint("tui.select.confirm", this.showMessage ? "hide" : "show"),
			back,
			`${keyText("tui.editor.cursorWordRight").split("/")[0]} tab`,
		];
		const gap = width >= 100 ? " · " : "  ";
		while (hints.length > 1 && visibleWidth(hints.join(gap)) > width) hints.pop();
		return hints.join(gap);
	}

	render(
		snapshot: SwarmSnapshot,
		posts: readonly SwarmPost[],
		live: boolean,
		width: number,
		height: number,
		plan: ReturnType<SwarmPane["snapshot"]>["plan"],
		notes: string[],
	): string[] {
		this.replay = !live;
		this.reader.update(posts, snapshot.targets, !live);
		const team = live ? teamOverview(snapshot, plan, width) : undefined;
		const panels: Panel[] = [];
		function add(name: Section, info: string, rows: readonly string[], size = rows.length) {
			panels.push({ name, info, rows, size, top: 0, height: 0, start: 0 });
		}
		if (team) {
			const filled = team.total ? Math.floor((12 * team.done) / team.total) : 0;
			const meter =
				team.total && width >= 66
					? `${theme.fg("success", "━".repeat(filled))}${theme.fg("muted", "─".repeat(12 - filled))}  `
					: "";
			const progress = team.total && width < 58 ? `${team.done}/${team.total} completed` : team.progress;
			add("Tasks", meter + progress, team.tasks);
			if (team.roster.length) add("Roster", team.people, team.roster);
			if (team.background.length)
				add(
					"Background",
					`${team.background.length} ${team.background.length === 1 ? "job" : "jobs"}`,
					team.background,
				);
		}
		add("Posts", "", [], Math.max(1, this.reader.count));
		if (this.showMessage && this.reader.count) add("Message", this.reader.title, this.reader.detail(width));
		if (notes.length) add("Details", "", notes);
		const active = this.expanded ? panels.filter((p) => p.name === "Posts" || p.name === "Message") : panels;
		this.sections = active.map((p) => p.name);
		if (!this.sections.includes(this.focus)) this.focus = "Posts";
		const lines: string[] = [];
		if (team?.goal && !this.zoom && !this.expanded && height > 4)
			lines.push(truncateToWidth(`${theme.fg("accent", theme.bold("Goal"))}  ${team.goal}`, width, "…"));
		const room = height - lines.length;
		// Keep the auxiliary notes available by Tab without spending scarce rows on them by default.
		const crowded = room < 21 && active.reduce((height, panel) => height + panel.size + 1, 0) > room;
		const shown = crowded && this.focus !== "Details" ? active.filter((p) => p.name !== "Details") : active;
		this.panels = this.zoom || shown.length * 2 > room ? active.filter((p) => p.name === this.focus) : shown;
		distribute(this.panels, room);
		if (this.panels.some((p) => p.name === "Message" && p.height > 0)) this.reader.acknowledge();
		this.followX = -1;
		for (const panel of this.panels) {
			const { name, size, height: count } = panel;
			panel.start = lines.length;
			const max = Math.max(0, size - count);
			if (name === "Posts") {
				panel.top = Math.max(0, Math.min(this.reader.index - Math.floor(count / 2), max));
				panel.info = this.reader.status(width);
			} else if (name === "Message") panel.top = this.reader.messageTop = Math.min(this.reader.messageTop, max);
			else {
				panel.top = Math.min(this.offsets.get(name) ?? 0, max);
				this.offsets.set(name, panel.top);
			}
			const range = max && (name !== "Posts" || width >= 52) ? `${panel.top + 1}–${panel.top + count}/${size}` : "";
			const follow = name === "Posts" && width >= 28 ? this.followLabel : "";
			const suffix = [range, follow].filter(Boolean).join("  ");
			const focused = this.focus === name;
			const title = name === "Tasks" && team?.total ? `Tasks (${team.total})` : name;
			const caption = theme.fg(focused ? "accent" : "text", theme.bold(`${focused ? "› " : ""}${title}`));
			const label = truncateToWidth(
				caption + (panel.info ? theme.fg("muted", ` · ${panel.info}`) : ""),
				Math.max(1, width - visibleWidth(suffix) - 2),
				"…",
			);
			const rule = "─".repeat(Math.max(0, width - visibleWidth(label + suffix) - 2));
			lines.push(`${label} ${theme.fg("dim", rule)} ${theme.fg("muted", suffix)}`);
			if (follow) this.followX = width - visibleWidth(follow);
			for (let i = 0; i < count; i++) {
				const idx = panel.top + i;
				lines.push(name === "Posts" ? this.reader.row(idx, width) : panel.rows[idx]);
			}
		}
		return lines;
	}
}
