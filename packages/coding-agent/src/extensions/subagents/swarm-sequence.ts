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

/** Keep the complete timeline on every page. Reserve the last lane for off-page endpoints. */
export function sequenceDiagram(
	posts: readonly SwarmPost[],
	targets: (post: SwarmPost) => readonly string[],
	width: number,
	requestedPage = 0,
) {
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
	const rows: string[] = [];
	if (!steps.length) return { header: "", rows, page: 0, pages: 1 };
	const gutter = Math.max(4, String(steps.at(-1)!.seq).length + 2);
	const positions = new Map<string, number>();
	let heading = "";
	let lanes = 0;
	const names = [...participants];
	const natural = names.map((name) => Math.max(8, visibleWidth(plain(name)) + 3));
	const crowded = natural.reduce((sum, span) => sum + span, 0) > width - gutter - 23;
	const pin = participants.has("coordinator") ? 15 : 0;
	const others = pin ? names.filter((name) => name !== "coordinator") : names;
	// Reserve 11 columns for the event, 13 for its summary and 5 for the off-page lane.
	const space = width - gutter - 11 - 13 - pin - 5;
	const perPage = Math.floor(space / 10);
	const paged = crowded && width >= 62 && perPage >= 2 && others.length > perPage;
	const pages = paged ? Math.ceil(others.length / perPage) : 1;
	const page = Math.max(0, Math.min(requestedPage, pages - 1));
	const visible = paged ? others.slice(page * perPage, (page + 1) * perPage) : names;
	if (paged && pin) visible.unshift("coordinator");
	const laneWidth = 10;
	const labels = new Set<string>();
	for (const [index, name] of visible.entries()) {
		const span = paged ? (name === "coordinator" ? pin : laneWidth) : natural[index];
		const full = `@${plain(name)}`;
		let title = full;
		if (paged && visibleWidth(full) > span - 1) {
			const suffix = full.slice(-3);
			title = `${truncateToWidth(full, span - 1 - visibleWidth(suffix), "…")}${suffix}`;
			if (labels.has(title)) title = `${truncateToWidth(full, span - 5, "…")}·${index + 1}`;
		}
		labels.add(title);
		positions.set(name, lanes + Math.floor(span / 2));
		lanes += span;
		const left = Math.floor((span - visibleWidth(title)) / 2);
		heading += " ".repeat(left) + title + " ".repeat(span - visibleWidth(title) - left);
	}
	if (paged) {
		lanes = pin + perPage * laneWidth + 5;
		heading += `${" ".repeat(lanes - visibleWidth(heading) - 5)}  …  `;
	}
	const room = width - gutter - lanes - 11;
	const header = room >= 12 ? theme.bold(`${"↓".padEnd(gutter)}${heading}  Event    Summary`) : "";
	if (header) rows.push(header);
	for (const step of steps) {
		const seq = theme.fg("accent", `#${step.seq}`.padEnd(gutter));
		const tag = theme.fg(step.color, step.label.padEnd(9));
		if (!header) {
			const recipients = step.to.map((name) => `@${plain(name)}`).join(", ");
			const route = `@${plain(step.from)}${recipients ? ` → ${recipients}` : ""}`;
			rows.push(...wrapTextWithAnsi(`${seq}${tag}${route}`, Math.max(1, width)));
			if (step.text) rows.push(truncateToWidth(`  ${step.text}`, width, "…"));
			continue;
		}
		const outside = lanes - 3;
		const start = positions.get(step.from) ?? outside;
		const ends = step.to.map((name) => positions.get(name) ?? outside);
		let summary = step.text;
		if (paged && (start === outside || ends.includes(outside))) {
			const hidden = step.to.filter((name) => !positions.has(name));
			const destinations = hidden.length
				? `@${plain(hidden[0])}${hidden.length > 1 ? ` +${hidden.length - 1}` : ""}`
				: "";
			const origin = start === outside ? `@${plain(step.from)}` : "";
			const route = [origin, destinations].filter(Boolean).join(" → ");
			if (start === outside && ends.every((col) => col === outside)) {
				rows.push(
					`${seq}${theme.fg("muted", truncateToWidth(route, lanes, "…", true))}  ${tag}${truncateToWidth(summary, room, "…")}`,
				);
				continue;
			}
			summary = `${route}  ${summary}`;
		}
		const left = Math.min(start, ...ends);
		const right = Math.max(start, ...ends);
		const track = Array<string>(lanes).fill(" ");
		for (const col of positions.values()) track[col] = "│";
		for (let col = left + 1; col < right; col++) track[col] = track[col] === " " ? (step.returning ? "┄" : "─") : "┼";
		track[start] = "●";
		for (const end of ends) if (end !== start) track[end] = end < start ? "◀" : "▶";
		const path =
			theme.fg("dim", track.slice(0, left).join("")) +
			theme.fg(step.color, track.slice(left, right + 1).join("")) +
			theme.fg("dim", track.slice(right + 1).join(""));
		rows.push(`${seq}${path}  ${tag}${truncateToWidth(summary, room, "…")}`);
	}
	return { header, rows, page, pages };
}
