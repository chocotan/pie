// Durable transcript rows for people watching a Swarm. These entries never enter model context.
import {
	MouseRegion,
	replaceControlCharacters,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { Compile } from "typebox/compile";
import type { EntryRenderer, ExtensionAPI, MessageRenderer } from "../../core/extensions/types.ts";
import { truncateMiddle } from "../../core/tools/truncate.ts";
import { highlightHover } from "../../modes/interactive/components/hover-style.ts";
import { formatMessageTime, TIME_RIGHT_RESERVE } from "../../modes/interactive/components/message-time.ts";
import { RenderCache } from "../../modes/interactive/components/render-cache.ts";
import type { Theme, ThemeColor } from "../../modes/interactive/theme/theme.ts";
import type { SubagentRecord } from "./index.ts";
import type { SwarmPost } from "./swarm-board.ts";

export const SWARM_ACTIVITY = "pie.swarm-activity";

/** Show an activation's running time, frozen at the point it settled. */
export function elapsed(startedAt?: number, finishedAt = Date.now()): string {
	if (startedAt === undefined) return "—";
	const seconds = Math.max(0, Math.floor((finishedAt - startedAt) / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
	return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
}

const labels = {
	assigned: "Assigned",
	resumed: "Resumed",
	waiting: "Waiting",
	completed: "Completed",
	stopped: "Stopped",
	failed: "Failed",
	interrupted: "Interrupted",
	handoff: "Handoff",
	posted: "Posted",
	undelivered: "Undelivered",
	plan: "Plan updated",
	channel: "Channel",
	model: "Model selected",
	reviewing: "Reviewing",
	passed: "Verified",
	rejected: "Review failed",
	stall: "Stalled",
	done: "Delivered",
	blocked: "Blocked",
	objective: "Objective",
};
const colors: Partial<Record<keyof typeof labels, ThemeColor>> = {
	passed: "success",
	completed: "success",
	done: "success",
	failed: "error",
	rejected: "error",
	blocked: "error",
	undelivered: "warning",
	interrupted: "warning",
	stall: "warning",
	waiting: "muted",
	stopped: "muted",
};
const activitySchema = Type.Object({
	action: Type.Enum(Object.keys(labels) as (keyof typeof labels)[]),
	actor: Type.String(),
	targets: Type.Optional(Type.Array(Type.String())),
	seq: Type.Optional(Type.Integer({ minimum: 1 })),
	channel: Type.Optional(Type.String()),
	text: Type.Optional(Type.String()),
	files: Type.Optional(Type.Array(Type.String())),
	duration: Type.Optional(Type.String()),
});
const validate = Compile(activitySchema);
export type SwarmActivity = Static<typeof activitySchema>;

/** Only a coordinator verdict closes the objective on the restored branch. */
export function endsSwarm(data: unknown): boolean {
	return validate.Check(data) && data.actor === "coordinator" && (data.action === "done" || data.action === "blocked");
}

export function recordActivity(pi: ExtensionAPI, event: SwarmActivity): void {
	// Briefs and final reports can span many pages. The board keeps the full source by sequence number.
	pi.appendEntry(SWARM_ACTIVITY, {
		...event,
		text: event.text ? truncateMiddle(event.text.trim(), 2048).content : undefined,
	});
}

export function postActivity(post: SwarmPost, targets: string[]): SwarmActivity {
	const { agent: actor, seq, channel, text, verification } = post;
	if (verification)
		return {
			actor,
			seq,
			channel,
			action: verification.passed ? "passed" : "rejected",
			targets,
			text: `@${verification.target} #${verification.evidence} · ${verification.check}`,
		};
	if (actor === "coordinator" && /^\s*\[(done|blocked)\]/i.test(text))
		return {
			actor,
			seq,
			channel,
			action: /^\s*\[done\]/i.test(text) ? "done" : "blocked",
			text: text.replace(/^\s*\[\w+\]\s*/, "").replaceAll("@@", "@"),
		};
	if (actor === "monitor")
		return {
			actor,
			seq,
			channel,
			action: "stall",
			targets,
			text: `${text.replace(/^@\S+ \[stall\] /, "")} · /swarm triage`,
		};
	return { actor, seq, channel, action: targets.length ? "handoff" : "posted", targets, text };
}

export function recordMemberState(
	pi: ExtensionAPI,
	record: SubagentRecord,
	files?: Set<string>,
	final?: SwarmPost,
): void {
	if (!record.swarm || record.status === "queued" || record.status === "running") return;
	const action = record.status === "error" ? "failed" : record.status;
	const text =
		action === "completed"
			? record.output
			: action === "waiting"
				? record.issue && `${record.issue} · /swarm triage ${record.swarm}`
				: record.error || record.stopReason;
	recordActivity(pi, {
		action,
		actor: record.swarm,
		text,
		seq: final?.seq,
		channel: final?.channel,
		targets: final ? ["coordinator"] : undefined,
		files: files?.size ? [...files] : undefined,
		duration: record.finishedAt === undefined ? undefined : elapsed(record.startedAt, record.finishedAt),
	});
}

function clean(text: string): string {
	return replaceControlCharacters(stripTerminalSequences(text))
		.replace(/[\s\p{Bidi_Control}]+/gu, " ")
		.trim();
}

// Older saved notifications still carry the original board post in their details.
export const renderSwarmNotification: MessageRenderer<SwarmPost> = (message, options, theme) => {
	const post = message.details;
	if (!post || typeof post.text !== "string" || typeof post.agent !== "string") return undefined;
	return activityRow(postActivity(post, ["coordinator"]), Date.parse(post.time), options.expanded, theme);
};

export const renderSwarmActivity: EntryRenderer = (entry, options, theme) => {
	// A replayed session may contain entries from a newer extension.
	if (!validate.Check(entry.data)) return undefined;
	return activityRow(entry.data, Date.parse(entry.timestamp), options.expanded, theme);
};

function activityRow(data: SwarmActivity, timestamp: number, expanded: boolean, theme: Theme) {
	const { actor, action, seq, targets = [], text, files = [], channel, duration } = data;
	const heading = `${theme.fg("muted", `Swarm${seq ? ` #${seq}` : ""}`)} ${theme.fg(colors[action] ?? "accent", theme.bold(labels[action]))}`;
	const author = theme.bold(`@${clean(actor)}`);
	const group = targets.map((name) => `@${clean(name)}`);
	const topic = theme.fg(
		"muted",
		`${channel && channel !== "main" ? ` · #${clean(channel)}` : ""}${duration ? ` · ${clean(duration)}` : ""}`,
	);
	let body = clean(text ?? "");
	if (targets.length && body.startsWith("@")) {
		const recipient = body.split(/\s/, 1)[0];
		if (group.includes(recipient)) body = body.slice(recipient.length).trim();
	}
	const paths = files.map(clean);
	const cache = new RenderCache();
	let hovered = false;
	return new MouseRegion(
		{
			invalidate() {
				cache.invalidate();
			},
			render(width) {
				if (width < 1) return [];
				const clock = width >= 48 && Number.isFinite(timestamp) ? formatMessageTime(timestamp) : "";
				return cache.render(`${width}|${clock}|${expanded}|${hovered}`, () => {
					const limit = Math.max(1, width - TIME_RIGHT_RESERVE - (clock ? visibleWidth(clock) + 2 : 0));
					const recipients = !expanded && group.length > 2 ? `${group[0]} +${group.length - 1}` : group.join(", ");
					const route = recipients
						? `${author} ${theme.fg("muted", "→")} ${theme.fg("accent", recipients)}`
						: author;
					const header = ` ${expanded ? "▾" : "▸"} ${heading}  ${route}${topic}`;
					const combined = body ? `${header}  ${body}` : header;
					const inline = !expanded && visibleWidth(combined) <= limit;
					const rows = inline ? [combined] : wrapTextWithAnsi(header, limit);
					if (clock)
						rows[0] +=
							" ".repeat(Math.max(2, width - visibleWidth(rows[0]) - visibleWidth(clock) - TIME_RIGHT_RESERVE)) +
							theme.fg("muted", clock);
					if (hovered) rows[0] = highlightHover(rows[0]);
					if (!inline && body)
						rows.push(
							...(expanded ? wrapTextWithAnsi(`   ${body}`, width) : [truncateToWidth(`   ${body}`, width)]),
						);
					if (paths.length) {
						const changed = theme.fg("muted", `   Files (${paths.length})  ${paths.join(" · ")}`);
						rows.push(...(expanded ? wrapTextWithAnsi(changed, width) : [truncateToWidth(changed, width)]));
					}
					return rows.map((row) => truncateToWidth(row, width, ""));
				});
			},
		},
		(event) => {
			if (event.type === "move" || event.type === "leave") {
				const next = event.type === "move" && event.button === "none" && event.y === 0;
				const changed = next !== hovered;
				hovered = next;
				return changed || next ? { handled: true, render: changed } : undefined;
			}
			if (event.button !== "left" || event.y !== 0) return undefined;
			if (event.type === "press") return { handled: true, render: false };
			if (event.type !== "click") return undefined;
			expanded = !expanded;
			return { handled: true, render: true };
		},
	);
}
