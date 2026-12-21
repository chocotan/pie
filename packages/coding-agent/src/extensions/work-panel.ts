// One floating list for session-owned subagents, background shell jobs, and cron notifications.
import {
	type Component,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { ExtensionContext } from "../core/extensions/types.ts";
import type { ReadonlySessionManager } from "../core/session-manager.ts";
import { ActivityDot } from "../modes/interactive/components/activity-dot.ts";
import { highlightHover } from "../modes/interactive/components/hover-style.ts";
import { formatMessageTime } from "../modes/interactive/components/message-time.ts";
import { theme } from "../modes/interactive/theme/theme.ts";
import type { BackgroundTask } from "./background/registry.ts";
import type { ScheduledNotification } from "./background/schedule.ts";
import type { SubagentRecord } from "./subagents/index.ts";

export type WorkItem = (
	| { kind: "agent"; record: SubagentRecord }
	| { kind: "shell"; record: BackgroundTask }
	| { kind: "schedule"; record: ScheduledNotification }
) & {
	open: () => void;
	select: () => void;
};

interface PanelState {
	sources: Map<WorkItem["kind"], readonly WorkItem[]>;
	dismissed: boolean;
}

const panels = new WeakMap<ReadonlySessionManager, PanelState>();

/** Read this session's agents and shell jobs even when the floating panel is dismissed. */
export function sessionWorkItems(manager: ReadonlySessionManager): readonly WorkItem[] {
	const sources = panels.get(manager)?.sources;
	return [...(sources?.get("agent") ?? []), ...(sources?.get("shell") ?? [])];
}

/** Replace one plugin's rows without disturbing the other plugin or reopening a dismissed panel. */
export function updateWorkPanel(kind: WorkItem["kind"], items: readonly WorkItem[], ctx: ExtensionContext): void {
	if (!ctx.hasUI || ctx.mode !== "tui") return;
	let state = panels.get(ctx.sessionManager);
	if (!state) {
		state = { sources: new Map(), dismissed: false };
		panels.set(ctx.sessionManager, state);
	}
	state.sources.set(kind, items);
	renderPanel(state, ctx);
}

/** Reopen the shared panel from either /agents or /jobs. */
export function showWorkPanel(ctx: ExtensionContext): void {
	const state = panels.get(ctx.sessionManager);
	if (!state) return;
	state.dismissed = false;
	renderPanel(state, ctx);
}

/** Release one plugin's rows and forget dismissal when the session's last owner shuts down. */
export function clearWorkPanel(kind: WorkItem["kind"], ctx: ExtensionContext): void {
	const state = panels.get(ctx.sessionManager);
	if (!state) return;
	state.sources.delete(kind);
	if (!state.sources.size) panels.delete(ctx.sessionManager);
	renderPanel(state, ctx);
}

function renderPanel(state: PanelState, ctx: ExtensionContext): void {
	const items = [...state.sources.values()].flat();
	ctx.ui.setWidget(
		"pie.work",
		state.dismissed || !items.length
			? undefined
			: (tui) =>
					new WorkPanel(
						tui,
						items,
						(items) => {
							const labels = items.map(
								(item) =>
									`${item.kind === "agent" ? "Agent" : item.kind === "schedule" ? "Cron" : "BG"} · ${item.record.description} · ${item.record.status} · ${item.record.id}`,
							);
							void ctx.ui
								.select("Background work", labels)
								.then((selected) => {
									const item = items[labels.indexOf(selected ?? "")];
									item?.select();
								})
								.catch((error: unknown) => ctx.ui.notify(String(error), "error"));
						},
						() => {
							state.dismissed = true;
							renderPanel(state, ctx);
						},
					),
		{ placement: "floating", order: 20 },
	);
}

/** Compact mixed work list with direct details, overflow, and a shared activity animation. */
export class WorkPanel implements Component {
	private readonly ui: TUI;
	private readonly items: readonly WorkItem[];
	private readonly more: (items: readonly WorkItem[]) => void;
	private readonly close: () => void;
	private rows: Array<WorkItem | undefined> = [];
	private width = 0;
	private hoveredRow: number | undefined;
	private spinner?: ActivityDot;

	constructor(ui: TUI, items: readonly WorkItem[], more: (items: readonly WorkItem[]) => void, close: () => void) {
		this.ui = ui;
		this.items = [...items].sort((a, b) => b.record.startedAt - a.record.startedAt);
		this.more = more;
		this.close = close;
	}

	invalidate(): void {}

	dispose(): void {
		this.spinner?.dispose();
		this.spinner = undefined;
	}

	render(width: number): string[] {
		this.width = width;
		this.rows = [];
		if (!this.items.length || width < 1) {
			this.dispose();
			return [];
		}
		const capacity = Math.max(1, Math.floor(this.ui.terminal.rows * 0.35) - 2);
		let count = Math.min(5, this.items.length, capacity);
		if (count < this.items.length) count = Math.min(count, capacity - 1);
		const items = this.items.slice(0, count);
		const hidden = this.items.length - count;
		if (!items.some(({ record }) => record.status === "running" || record.status === "queued")) this.dispose();
		const title = truncateToWidth(`Background · ${items.length}/${this.items.length}`, Math.max(0, width - 8), "…");
		const close = this.hoveredRow === 0 ? highlightHover("[x]") : "[x]";
		const lines = [
			`╭ ${theme.fg("accent", theme.bold(title))}${" ".repeat(Math.max(0, width - visibleWidth(title) - 7))}${close} ╮`,
		];
		const inner = Math.max(0, width - 4);
		for (const item of items) {
			const record = item.record;
			const running = record.status === "running" || record.status === "queued";
			const color =
				record.status === "completed"
					? "success"
					: record.status === "error" || record.status === "failed"
						? "error"
						: "muted";
			let icon = theme.fg(color, "●");
			if (running) {
				this.spinner ??= new ActivityDot(this.ui);
				icon = this.spinner.renderDot();
			}
			const end =
				item.kind === "schedule"
					? item.record.startedAt
					: (item.record.finishedAt ?? (running ? Date.now() : item.record.startedAt));
			const progress =
				item.kind === "agent" && item.record.turns !== undefined && item.record.maxTurns !== undefined
					? ` ${item.record.turns}/${item.record.maxTurns}`
					: "";
			const duration =
				item.kind === "schedule"
					? ` ${item.record.cron}`
					: `${progress} ${formatMessageTime(record.startedAt)} · ${Math.max(0, Math.floor((end - record.startedAt) / 1000))}s`;
			const label = item.kind === "agent" ? "Agent" : item.kind === "schedule" ? "Cron" : "BG";
			const description = truncateToWidth(
				record.description ||
					(item.kind === "agent"
						? item.record.agent
						: item.kind === "shell"
							? item.record.name
							: item.record.cron),
				Math.max(0, inner - visibleWidth(duration) - label.length - 3),
				"…",
			);
			const text = truncateToWidth(
				`${icon} ${theme.fg("muted", label)} ${theme.bold(description)}${theme.fg("muted", duration)}`,
				inner,
				"",
			);
			lines.push(`│ ${text}${" ".repeat(Math.max(0, inner - visibleWidth(text)))} │`);
			this.rows.push(item);
		}
		if (hidden) {
			const text = truncateToWidth(theme.fg("muted", `+${hidden} hidden · view all`), inner, "…");
			lines.push(`│ ${text}${" ".repeat(Math.max(0, inner - visibleWidth(text)))} │`);
			this.rows.push(undefined);
		}
		lines.push(`╰${"─".repeat(Math.max(0, width - 2))}╯`);
		return lines.map((line, row) =>
			truncateToWidth(row > 0 && row === this.hoveredRow ? highlightHover(line) : line, width, ""),
		);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const closing = event.y === 0 && event.x >= Math.max(0, this.width - 6);
		const item = event.y >= 1 && event.y <= this.rows.length;
		if (event.type === "move" || event.type === "leave") {
			const hovered = event.type === "move" && event.button === "none" && (closing || item) ? event.y : undefined;
			const changed = hovered !== this.hoveredRow;
			this.hoveredRow = hovered;
			return hovered !== undefined || changed ? { handled: true, render: changed } : undefined;
		}
		if (event.button !== "left" || (!closing && !item)) return undefined;
		if (event.type === "press") return { handled: true, render: false };
		if (event.type !== "click") return undefined;
		if (closing) this.close();
		else {
			const row = this.rows[event.y - 1];
			if (row) row.open();
			else this.more(this.items);
		}
		return { handled: true };
	}
}
