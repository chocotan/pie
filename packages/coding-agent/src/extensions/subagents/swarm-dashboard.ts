// Overview and Graph share the same live assignments. Replay derives relationships solely from board events.
import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { type ThemeColor, theme } from "../../modes/interactive/theme/theme.ts";
import { elapsed } from "./swarm-activity.ts";
import type { SwarmPost } from "./swarm-board.ts";
import type { SwarmPane } from "./swarm-pane.ts";
import { briefAssignment, type SwarmReturns } from "./swarm-sequence.ts";
import type { SwarmSnapshot } from "./swarm-view.ts";
import { workGraph } from "./swarm-work-graph.ts";

type Plan = ReturnType<SwarmPane["snapshot"]>["plan"];
type Member = SwarmSnapshot["members"][number];
type Node = {
	name: string;
	parent?: string;
	assignment: string;
	state: string;
	time: string;
	tool?: string;
	profile?: string;
	ref?: number;
};

function plain(value: string): string {
	return stripTerminalSequences(value)
		.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ")
		.trim();
}

function pad(value: string, width: number): string {
	const clipped = truncateToWidth(value, width, "…");
	return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

function badge(state: string): string {
	let color: ThemeColor = "muted";
	let mark = "○";
	switch (state) {
		case "running":
		case "working":
			color = "accent";
			mark = "●";
			break;
		case "completed":
		case "delivered":
		case "verified":
			color = "success";
			mark = "✓";
			break;
		case "error":
		case "blocked":
		case "interrupted":
		case "failed":
			color = "error";
			mark = "!";
			break;
		case "queued":
		case "waiting":
			color = "warning";
			mark = "◷";
			break;
		case "killed":
		case "stopped":
			mark = "×";
			break;
	}
	return theme.fg(color, `${mark} ${plain(state)}`);
}

function liveState(member: Member): string {
	if (member.killed) return "killed";
	if (member.issue) return "blocked";
	if (member.name === "monitor") return "monitor";
	return member.status ?? (member.wait_since === undefined ? "idle" : "waiting");
}

function team(snapshot: SwarmSnapshot, posts: readonly SwarmPost[], plan: Plan, live: boolean) {
	const work = live ? snapshot.work?.() : undefined;
	const tasks = new Map(work?.tasks.map((task) => [task.id, task]));
	const nodes = new Map<string, Node>();
	const node = (name: string) => {
		let value = nodes.get(name);
		if (!value) {
			value = { name, assignment: "", state: "seen", time: "—" };
			nodes.set(name, value);
		}
		return value;
	};
	for (const post of posts) {
		if (post.kind === "control") continue;
		const sender = node(post.agent);
		if (post.kind === "brief") {
			const brief = briefAssignment(post);
			if (brief) {
				if (post.agent === "coordinator") sender.state = "assigned";
				const child = node(brief.name);
				child.parent = post.agent;
				child.assignment = plain(brief.task);
				child.state = "assigned";
				child.ref = post.seq;
			}
			continue;
		}
		sender.ref = post.seq;
		sender.state = post.verification ? (post.verification.passed ? "verified" : "failed") : "posted";
		if (post.agent === "coordinator" && /^\s*\[(done|blocked)\]/i.test(post.text))
			sender.state = /^\s*\[done\]/i.test(post.text) ? "delivered" : "blocked";
		if (!live) for (const name of snapshot.targets(post)) node(name);
	}
	if (live) {
		const roster = new Set(snapshot.members.map((member) => member.name));
		for (const name of nodes.keys()) if (!roster.has(name)) nodes.delete(name);
		for (const member of snapshot.members) {
			const item = node(member.name);
			item.parent = member.added_by ?? item.parent;
			const state = liveState(member);
			if (member.role !== "coordinator" || !["delivered", "blocked"].includes(item.state) || state === "working")
				item.state = state;
			if (member.status !== "queued" && (member.status === "running" || member.finishedAt !== undefined))
				item.time = elapsed(member.startedAt, member.finishedAt);
			item.profile = [
				member.profile && member.profile !== "worker" && plain(member.profile),
				member.channels && member.channels.length > 1 && member.channels.map((name) => `#${plain(name)}`).join(" "),
			]
				.filter(Boolean)
				.join(" · ");
			const linked = member.taskId ? tasks.get(member.taskId) : undefined;
			const task = !member.killed && (!linked?.owner || linked.owner === member.agent_id) ? linked : undefined;
			const taskId = task?.id ?? (!linked ? member.taskId : undefined);
			const taskLabel = taskId ? `${/^\d+$/.test(taskId) ? "T" : ""}${plain(taskId)} · ` : "";
			const title =
				task?.subject ||
				plan?.tasks[member.name] ||
				item.assignment ||
				member.description ||
				member.profile ||
				member.role;
			item.assignment =
				member.role === "coordinator"
					? plain(snapshot.objective || plan?.goal.title || "Coordinate the team")
					: `${taskLabel}${plain(title)}`;
			if (member.name === "monitor") item.assignment = "Check stalled handoffs";
			const pending = task?.blockedBy.filter((id) => tasks.get(id)?.status !== "completed");
			const current =
				member.issue ||
				member.activeTool ||
				(pending?.length ? `waiting for ${pending.map((id) => `T${id}`).join(", ")}` : undefined);
			if (current) item.tool = plain(current);
		}
		for (const [name, assignment] of Object.entries(plan?.tasks ?? {})) {
			if (!nodes.has(name)) nodes.set(name, { name, assignment: plain(assignment), state: "planned", time: "—" });
		}
	}
	return { nodes, work };
}

function totals(nodes: Iterable<Node>): string {
	const counts = new Map<string, number>();
	for (const item of nodes) {
		if (item.name === "coordinator" || item.name === "monitor") continue;
		counts.set(item.state, (counts.get(item.state) ?? 0) + 1);
	}
	return [...counts].map(([state, n]) => `${badge(state)} ${theme.bold(String(n))}`).join("   ");
}

function summary(item: Node): string {
	return [item.assignment, item.tool && theme.fg("accent", item.tool), item.profile && theme.fg("muted", item.profile)]
		.filter(Boolean)
		.join(theme.fg("muted", " · "));
}

/** Put current work and ownership ahead of historical posts and diagnostics. */
export function teamOverview(snapshot: SwarmSnapshot, plan: Plan, width: number): string[] {
	const { nodes, work } = team(snapshot, snapshot.posts, plan, true);
	const rows: string[] = [];
	const goal = plan ? `${plain(plan.goal.title)} · ${plain(plan.goal.line)}` : plain(snapshot.objective ?? "");
	if (goal)
		rows.push(truncateToWidth(`${theme.fg("accent", theme.bold("Goal"))}  ${goal}`, Math.max(1, width * 2 - 4), "…"));
	if (plan && snapshot.objective && snapshot.objective !== plan.goal.title)
		rows.push(truncateToWidth(theme.fg("muted", `Objective  ${plain(snapshot.objective)}`), width, "…"));
	if (work?.tasks.length) {
		const total = work.tasks.length;
		const done = work.tasks.filter((task) => task.status === "completed").length;
		const running = work.tasks.filter((task) => task.status === "in_progress").length;
		const filled = Math.floor((12 * done) / total);
		const meter = theme.fg("success", "━".repeat(filled)) + theme.fg("muted", "─".repeat(12 - filled));
		const counts = width >= 58 ? `   ${running} in progress · ${total - done - running} pending` : "";
		rows.push(`${theme.bold("Tasks")}  ${width >= 32 ? `${meter}  ` : ""}${done}/${total} completed${counts}`);
	}
	const people = [...nodes.values()];
	if (people.length) {
		rows.push(`${theme.bold("Team")}  ${totals(people)}`);
		const nameWidth = Math.min(24, Math.max(10, ...people.map((m) => visibleWidth(plain(m.name)) + 1)));
		const wide = width >= nameWidth + 52;
		if (wide)
			rows.push(
				theme.fg(
					"muted",
					`${pad("Member", nameWidth)}  ${pad("State", 13)}  ${pad("Elapsed", 8)}  Task / activity`,
				),
			);
		const seen = new Set<string>();
		function add(item: Node) {
			if (seen.has(item.name)) return;
			seen.add(item.name);
			const name = theme.fg("accent", theme.bold(`@${plain(item.name)}`));
			const time = theme.fg("muted", item.time);
			const ref = item.ref ? theme.fg("muted", `  #${item.ref}`) : "";
			const label = wide
				? `${pad(name, nameWidth)}  ${pad(badge(item.state), 13)}  ${pad(time, 8)}  `
				: `${name}  ${badge(item.state)}  ${time}`;
			const detail = summary(item);
			if (wide)
				rows.push(`${label}${truncateToWidth(detail, Math.max(1, width - visibleWidth(label + ref)), "…")}${ref}`);
			else {
				rows.push(label);
				rows.push(`  ${truncateToWidth(detail, Math.max(1, width - visibleWidth(ref) - 2), "…")}${ref}`);
			}
		}
		const lead = nodes.get("coordinator");
		if (lead) {
			lead.assignment = "Coordinate the team";
			add(lead);
		}
		for (const thread of plan?.threads ?? []) {
			rows.push(
				truncateToWidth(
					`${theme.fg("accent", "──")} ${theme.bold(plain(thread.title))} · ${plain(thread.goal)}`,
					width,
					"…",
				),
			);
			for (const name of thread.tasks) add(nodes.get(name)!);
		}
		for (const item of people) add(item);
	}
	if (work?.tasks.length) {
		const allTasks = workGraph(work.tasks, work.items, width, "Tasks");
		rows.push("", ...allTasks);
	}
	return rows;
}

/** Keep the event order separate from the current ownership and execution state. */
export function teamGraph(
	snapshot: SwarmSnapshot,
	posts: readonly SwarmPost[],
	live: boolean,
	width: number,
	returns?: SwarmReturns,
) {
	const { nodes, work } = team(snapshot, posts, live ? snapshot.pane?.snapshot(posts).plan : undefined, live);
	const rows = [
		live ? `${theme.bold("Team")}  ${totals(nodes.values())}` : theme.bold("Recorded activity · board events only"),
	];
	const children = new Map<string, Node[]>();
	for (const item of nodes.values()) {
		if (!item.parent || !nodes.has(item.parent)) continue;
		const siblings = children.get(item.parent) ?? [];
		siblings.push(item);
		children.set(item.parent, siblings);
	}
	const drawn = new Set<string>();
	function draw(item: Node, indent: string, last: boolean, root = false) {
		if (drawn.has(item.name)) return;
		drawn.add(item.name);
		const links = children.get(item.name) ?? [];
		const replies = returns?.get(item.name) ?? [];
		// Only a return to the assigning member connects back to the tree trunk.
		const lastBack = root ? -1 : replies.findLastIndex((reply) => reply.to[0] === item.parent);
		const prefix = root ? "" : last && lastBack < 0 ? "└──▶ " : "├──▶ ";
		const stem = indent + (root ? "" : last ? "     " : "│    ");
		const name = theme.fg("accent", theme.bold(`@${plain(item.name)}`));
		const meta = `${badge(item.state)}${item.time !== "—" ? `  ${theme.fg("muted", item.time)}` : ""}`;
		const ref = item.ref && item.ref !== replies.at(-1)?.seq ? theme.fg("muted", `  #${item.ref}`) : "";
		const span = width - visibleWidth(stem);
		const detail = summary(item);
		const boxed = span >= 42 && nodes.size <= 7;
		const branch = root ? indent : `${indent}│    `;
		if (boxed) {
			const room = Math.max(1, span - visibleWidth(meta + ref) - 8);
			const title = truncateToWidth(name, room, "…");
			const line = "─".repeat(Math.max(0, room - visibleWidth(title)));
			rows.push(
				`${theme.fg("muted", `${branch}╭─ `)}${title} ${theme.fg("muted", line)} ${meta}${ref}${theme.fg("muted", " ─╮")}`,
			);
			rows.push(`${theme.fg("muted", `${indent}${prefix}│ `)}${pad(detail, span - 4)}${theme.fg("muted", " │")}`);
		} else {
			const first = `${theme.fg("muted", indent + prefix)}${name}  ${meta}`;
			const moveRef = visibleWidth(first + ref) > width;
			rows.push(first + (moveRef ? "" : ref));
			if (detail || moveRef)
				rows.push(
					`${theme.fg("muted", lastBack < 0 ? stem : branch)}${truncateToWidth(detail, Math.max(1, span - (moveRef ? visibleWidth(ref) : 0)), "…")}${moveRef ? ref : ""}`,
				);
		}
		for (const [index, reply] of replies.entries()) {
			const target = reply.to[0];
			const back = !root && target === item.parent;
			const rail = index < lastBack ? branch : stem;
			const connector = back
				? theme.fg("muted", indent) +
					theme.fg(reply.color, `${last && index === lastBack ? "╰" : "├"}◀┄┄${boxed ? "┄┤ " : " "}`)
				: theme.fg("muted", `${rail}${boxed ? "│ " : ""}`) + theme.fg(reply.color, "↩ ");
			const route = `${theme.fg("accent", `#${reply.seq}`)} ${theme.fg(reply.color, reply.label)} → ${theme.bold(`@${plain(target)}`)}`;
			const available = Math.max(1, width - visibleWidth(connector) - (boxed ? 2 : 0));
			const lines = wrapTextWithAnsi(route, available);
			if (reply.text) {
				if (available - visibleWidth(lines.at(-1)!) < 12) lines.push(reply.text);
				else lines[lines.length - 1] += `  ${reply.text}`;
			}
			const continuation = theme.fg("muted", rail + (boxed ? "│ " : "") + (back ? "" : "  "));
			for (const [i, line] of lines.entries()) {
				const body = boxed
					? `${pad(line, available)}${theme.fg("muted", " │")}`
					: truncateToWidth(line, available, "…");
				rows.push((i ? continuation : connector) + body);
			}
		}
		if (boxed) rows.push(theme.fg("muted", `${stem}╰─${links.length ? "┬" : "─"}${"─".repeat(span - 4)}╯`));
		const next = stem.length + 7 < width - 14 ? `${stem}  ` : "";
		for (const [index, child] of links.entries()) draw(child, next, index === links.length - 1);
	}
	for (const item of nodes.values()) if (!item.parent || !nodes.has(item.parent)) draw(item, "", true, true);
	for (const item of nodes.values()) if (!drawn.has(item.name)) draw(item, "", true, true);
	if (work) {
		const jobs = workGraph(work.tasks, work.items, width);
		if (jobs.length) rows.push("", ...jobs);
	}
	return rows;
}
