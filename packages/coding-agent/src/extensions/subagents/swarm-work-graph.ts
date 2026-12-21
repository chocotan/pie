// Live task dependencies and their session-owned executors.
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { theme } from "../../modes/interactive/theme/theme.ts";
import type { TaskRecord } from "../tasks/index.ts";
import type { WorkItem } from "../work-panel.ts";
import { elapsed } from "./swarm-activity.ts";

type Job = Exclude<WorkItem, { kind: "schedule" }>;

/** Render only the supplied session snapshot, without consulting history or opening job details. */
export function workGraph(
	tasks: readonly TaskRecord[],
	items: readonly WorkItem[],
	width: number,
	title = "Tasks",
): string[] {
	if (width < 1) return [];
	const owners = new Map<string, Job>();
	const linked = new Map<string, Job>();
	const unbound = new Set<Job>();
	for (const item of items) {
		if (item.kind === "schedule") continue;
		if (item.kind === "shell" || !item.record.swarm) unbound.add(item);
		if (item.kind === "shell") {
			owners.set(`bg:${item.record.id}`, item);
			continue;
		}
		const { id, taskId, startedAt } = item.record;
		owners.set(id, item);
		// A queued run can already reference a task before its dependencies let it claim ownership.
		if (taskId) {
			const previous = linked.get(taskId);
			if (!previous || startedAt >= previous.record.startedAt) linked.set(taskId, item);
		}
	}

	const lines: string[] = [];
	if (tasks.length) lines.push(theme.bold(`${title} (${tasks.length})`));
	for (const task of tasks) {
		const job = task.owner ? owners.get(task.owner) : linked.get(task.id);
		const id = theme.fg("accent", `T${plain(task.id)}`);
		const deps = task.blockedBy.map((id) => `T${plain(id)}`).join(", ");
		const edge = deps ? theme.fg("muted", ` ← ${deps}`) : "";
		const room = Math.max(4, width - task.status.length - 3);
		const split = deps && visibleWidth(id + edge) + 5 > room;
		const title = `${id}${split ? "" : edge} ${truncateToWidth(plain(task.subject), 40, "…")}`;
		lines.push(`${truncateToWidth(title, room, "…")} ${badge(task.status)}`);
		if (split) lines.push(theme.fg("muted", `${job ? "├─" : "└─"} ← ${deps}`));
		if (job) {
			unbound.delete(job);
			lines.push(...jobRows(job, "└─", width));
		}
	}
	if (unbound.size) lines.push(theme.bold(`Unbound (${unbound.size})`));
	let remaining = unbound.size;
	for (const item of unbound) lines.push(...jobRows(item, --remaining ? "├─" : "└─", width));
	return lines.map((line) => truncateToWidth(line, width, "…"));
}

function plain(value: string): string {
	return stripTerminalSequences(value)
		.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ")
		.replace(/(?:[a-zA-Z]:[\\/]|\\\\|(?<![\w.])\/)\S+/g, "…")
		.replace(/#(?=\d)/g, "＃") // The board treats #digits anywhere in the viewport as a post link.
		.trim();
}

function jobRows(item: Job, branch: "├─" | "└─", width: number): string[] {
	const label =
		item.kind === "shell"
			? `BG ${plain(item.record.name)}`
			: item.record.swarm
				? `@${plain(item.record.swarm)}`
				: `Agent ${plain(item.record.description)}`;
	const { status, startedAt, finishedAt } = item.record;
	const time = elapsed(status === "queued" ? undefined : startedAt, finishedAt);
	const detail = `${badge(status)} ${theme.fg("muted", time)}`;
	const room = width - visibleWidth(detail) - 1;
	const node = `${theme.fg("muted", branch)} ${theme.fg("accent", label)}`;
	if (room < Math.min(12, visibleWidth(node))) return [node, `${branch === "├─" ? "│" : " "}  ${detail}`];
	return [`${truncateToWidth(node, Math.min(room, 48), "…")} ${detail}`];
}

function badge(status: TaskRecord["status"] | Job["record"]["status"]): string {
	const color =
		status === "completed"
			? "success"
			: status === "failed" || status === "error"
				? "error"
				: status === "running" || status === "in_progress"
					? "accent"
					: "warning";
	return theme.fg(color, `[${status.replaceAll("_", " ")}]`);
}
