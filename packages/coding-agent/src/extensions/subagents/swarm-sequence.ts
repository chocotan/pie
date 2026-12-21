// Each board post is one step in time. The board supplies recipients as they were at that step.
import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { type ThemeColor, theme } from "../../modes/interactive/theme/theme.ts";
import { postActivity } from "./swarm-activity.ts";
import { parseMentions, type SwarmPost } from "./swarm-board.ts";

type Step = {
	seq: number;
	from: string;
	to: string[];
	label: string;
	text: string;
	color: ThemeColor;
	returning: boolean;
};

export type SwarmReturns = ReadonlyMap<string, readonly Step[]>;

/** Briefs address exactly one new member. Mentions in the instructions are not handoffs. */
export function briefAssignment(post: SwarmPost) {
	const match = /^@([a-z][a-z0-9-]*)\s+([\s\S]*)$/.exec(post.text);
	return match && { name: match[1], task: match[2] };
}

function plain(value: string): string {
	return stripTerminalSequences(value)
		.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ")
		.trim();
}

/** Resolve assignments, replies and verdicts once for a board prefix, without rendering terminal rows. */
export function sequenceSteps(posts: readonly SwarmPost[], targets: (post: SwarmPost) => readonly string[]) {
	const participants = new Set<string>();
	const parents = new Map<string, string>();
	const steps: Step[] = [];
	const routes = new Map<string, { count: number; pending: boolean }>();
	for (const post of posts) {
		if (post.kind === "control") continue;
		const from = post.agent;
		const brief = post.kind === "brief" ? briefAssignment(post) : undefined;
		if (post.kind === "brief" && !brief) continue;
		const to = brief ? [brief.name] : [...new Set(targets(post))].filter((name) => name !== from);
		participants.add(from);
		for (const name of to) participants.add(name);
		if (brief) parents.set(brief.name, from);
		// Only direct calls open a return path. A broadcast cannot turn every later reply into a handback.
		const direct = !brief && to.length === 1 && parseMentions(post.text).includes(to[0]);
		const reverse = direct ? routes.get(`${to[0]}:${from}`) : undefined;
		const returning =
			direct &&
			from !== "coordinator" &&
			from !== "monitor" &&
			(to[0] === parents.get(from) || to[0] === "coordinator" || reverse?.pending === true);
		if (returning && reverse) reverse.pending = false;
		const repeats: string[] = [];
		if (!brief)
			for (const name of to) {
				const key = `${from}:${name}`;
				const route = routes.get(key) ?? { count: 0, pending: false };
				route.count++;
				if (direct) route.pending = !returning && from !== "monitor";
				routes.set(key, route);
				if (route.count > 1) repeats.push(`${to.length > 1 ? `@${plain(name)} ` : ""}×${route.count}`);
			}
		const activity = postActivity(post, to);
		let label = brief ? "Assign" : returning ? "Return" : to.length ? "Handoff" : "Post";
		let color: ThemeColor = to.length ? "accent" : "muted";
		if (post.verification) {
			label = post.verification.passed ? "Verified" : "Rejected";
			color = post.verification.passed ? "success" : "error";
		} else if (activity.action === "done") {
			label = "Done";
			color = "success";
		} else if (activity.action === "blocked" || activity.action === "stall") {
			label = activity.action === "blocked" ? "Blocked" : "Stalled";
			color = "warning";
		}
		let text = plain(brief ? brief.task : (activity.text ?? ""));
		if (to.length === 1 && text.startsWith(`@${to[0]} `)) text = text.slice(to[0].length + 2);
		if (post.channel && post.channel !== "main") text = `#${plain(post.channel)} · ${text}`;
		if (repeats.length) text = `${text}  ${repeats.join(" · ")}`;
		steps.push({ seq: post.seq, from, to, label, text, color, returning });
	}
	return { steps, participants };
}

/** Use participant columns when they fit, otherwise name both ends of every arrow. */
export function sequenceDiagram(
	posts: readonly SwarmPost[],
	targets: (post: SwarmPost) => readonly string[],
	width: number,
) {
	const { steps, participants } = sequenceSteps(posts, targets);
	const rows: string[] = [];
	const returns = new Map<string, Step[]>();
	if (!steps.length) return { header: "", rows, returns };
	const gutter = Math.max(4, String(steps.at(-1)!.seq).length + 2);
	const positions = new Map<string, number>();
	let heading = "";
	let lanes = 0;
	for (const name of participants) {
		const title = `@${plain(name)}`;
		const span = Math.max(8, visibleWidth(title) + 2);
		positions.set(name, lanes + Math.floor(span / 2));
		lanes += span;
		const left = Math.floor((span - visibleWidth(title)) / 2);
		heading += " ".repeat(left) + title + " ".repeat(span - visibleWidth(title) - left);
	}
	const room = width - gutter - lanes - 11;
	const header = room >= 12 ? theme.bold(`${"↓".padEnd(gutter)}${heading}  Event    Summary`) : "";
	if (header) rows.push(header);
	for (const step of steps) {
		// Both layouts must agree on the route, including peer replies and the current replay boundary.
		if (step.returning) {
			const replies = returns.get(step.from) ?? [];
			replies.push(step);
			returns.set(step.from, replies);
		}
		const seq = theme.fg("accent", `#${step.seq}`.padEnd(gutter));
		const tag = theme.fg(step.color, step.label.padEnd(9));
		if (!header) {
			const recipients = step.to.map((name) => `@${plain(name)}`).join(", ");
			const route = `@${plain(step.from)}${recipients ? ` → ${recipients}` : ""}`;
			rows.push(...wrapTextWithAnsi(`${seq}${tag}${route}`, Math.max(1, width)));
			if (step.text) rows.push(truncateToWidth(`  ${step.text}`, width, "…"));
			continue;
		}
		const start = positions.get(step.from)!;
		const ends = step.to.map((name) => positions.get(name)!);
		const left = Math.min(start, ...ends);
		const right = Math.max(start, ...ends);
		const track = Array<string>(lanes).fill(" ");
		for (const col of positions.values()) track[col] = "│";
		for (let col = left + 1; col < right; col++) track[col] = track[col] === " " ? (step.returning ? "┄" : "─") : "┼";
		track[start] = "●";
		for (const end of ends) track[end] = end < start ? "◀" : "▶";
		const path =
			theme.fg("dim", track.slice(0, left).join("")) +
			theme.fg(step.color, track.slice(left, right + 1).join("")) +
			theme.fg("dim", track.slice(right + 1).join(""));
		rows.push(`${seq}${path}  ${tag}${truncateToWidth(step.text, room, "…")}`);
	}
	return { header, rows, returns };
}
