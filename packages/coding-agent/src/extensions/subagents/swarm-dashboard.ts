// Overview and Graph share the same live assignments. Replay derives relationships solely from board events.
import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { type ThemeColor, theme } from "../../modes/interactive/theme/theme.ts";
import { sortTasks, type TaskRecord } from "../tasks/index.ts";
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
		case "in progress":
		case "in review":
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

type Executor = { label: string; tasks: TaskRecord[]; inReview?: boolean };

function sessionRows(snapshot: SwarmSnapshot, width: number) {
	const clip = (text: string, room = width) => truncateToWidth(text, Math.max(0, room), "…");
	const tasks: string[] = [];
	const background: string[] = [];
	const work = snapshot.work?.();
	const ledger = sortTasks(work?.tasks ?? []);
	const owners = new Map<string, Executor>();
	const linked = new Map<string, { executor: Executor; startedAt: number }>();
	const members = new Map<string, Executor>();
	const jobs: { executor: Executor; status: string; time: string }[] = [];
	// Match workGraph's ownership rule in both directions, including runs queued before a claim.
	function register(executor: Executor, id?: string, taskId?: string, startedAt = 0) {
		if (id) owners.set(id, executor);
		if (taskId && startedAt >= (linked.get(taskId)?.startedAt ?? 0)) linked.set(taskId, { executor, startedAt });
	}
	for (const member of snapshot.members) {
		const executor = { label: theme.fg("accent", `@${plain(member.name)}`), tasks: [] };
		members.set(member.name, executor);
		register(executor, member.agent_id, member.killed ? undefined : member.taskId, member.startedAt);
	}
	for (const member of snapshot.members) {
		const target = member.reviewing && members.get(member.reviewing);
		if (target) target.inReview = true;
	}
	for (const item of work?.items ?? []) {
		if (item.kind === "schedule") continue;
		const { id, status, startedAt, finishedAt } = item.record;
		if (item.kind === "agent" && item.record.swarm) {
			const name = item.record.swarm;
			const executor = members.get(name) ?? { label: theme.fg("accent", `@${plain(name)}`), tasks: [] };
			register(executor, id, item.record.taskId, startedAt);
			continue;
		}
		const label =
			item.kind === "shell"
				? `BG ${publicLabel(item.record.name)}`
				: `Agent ${publicLabel(item.record.description || item.record.agent)}`;
		const executor = { label: theme.fg("accent", label), tasks: [] };
		if (item.kind === "shell") register(executor, `bg:${id}`);
		else register(executor, id, item.record.taskId, startedAt);
		jobs.push({ executor, status, time: activationTime(status, startedAt, finishedAt) });
	}
	for (const task of ledger) {
		const executor = task.owner ? owners.get(task.owner) : linked.get(task.id)?.executor;
		executor?.tasks.push(task);
		const deps = task.blockedBy.map((id) => `T${plain(id)}`).join(", ");
		const id = theme.fg("accent", `T${plain(task.id)}`) + (deps ? theme.fg("muted", ` ← ${deps}`) : "");
		const state = theme.fg(
			task.status === "completed" ? "success" : task.status === "pending" ? "warning" : "accent",
			`[${task.status.replaceAll("_", " ")}]`,
		);
		const owner = executor ? `  ${executor.label}${executor.inReview ? theme.fg("accent", " · in review") : ""}` : "";
		const subject = publicLabel(task.subject);
		const room = width - visibleWidth(id + state) - 2;
		if (room < 8) {
			const space = width - visibleWidth(owner) - 2;
			tasks.push(
				clip(`${clip(id, width - visibleWidth(state) - 1)} ${state}`),
				clip(`  ${clip(subject, Math.max(10, space))}${owner}`),
			);
		} else if (room - visibleWidth(owner) < Math.min(12, visibleWidth(subject)))
			tasks.push(`${id} ${clip(subject, room)} ${state}`, clip(owner));
		else tasks.push(`${id} ${clip(subject, room - visibleWidth(owner))} ${state}${owner}`);
	}
	for (const { executor, status, time } of jobs) {
		const ids = executor.tasks.map((task) => `T${plain(task.id)}`).join(", ");
		const meta = `  ${badge(status)}  ${theme.fg("muted", time)}`;
		const job = ids ? `${ids}  ${executor.label}` : executor.label;
		background.push(clip(clip(job, width - visibleWidth(meta)) + meta));
	}

	return { ledger, tasks, members, background };
}

/** Build independent, single-line sections for the live dashboard. */
export function teamOverview(
	snapshot: SwarmSnapshot,
	plan: Plan,
	width: number,
): {
	goal: string;
	progress: string;
	total: number;
	done: number;
	tasks: string[];
	roster: string[];
	background: string[];
	people: string;
} {
	const clip = (text: string) => truncateToWidth(text, width, "…");
	const title = plain(plan?.goal.title ?? snapshot.objective ?? "");
	const line = plain(plan?.goal.line ?? "");
	const goal =
		line && line !== title
			? `${theme.bold(truncateToWidth(title, Math.max(width - visibleWidth(line) - 3, Math.floor(width * 0.65)), "…"))} · ${theme.fg("muted", line)}`
			: title && theme.bold(title);
	const { ledger, tasks, members, background } = sessionRows(snapshot, width);
	const roster: string[] = [];
	const posts = new Map<string, SwarmPost>();
	const briefs = new Map<string, string>();
	for (const post of snapshot.posts) {
		if (!post.kind) posts.set(post.agent, post);
		if (post.kind === "brief") {
			const brief = briefAssignment(post);
			if (brief) briefs.set(brief.name, plain(brief.task));
		}
	}
	const states = new Map<string, string>();
	const nameWidth = Math.min(
		24,
		Math.floor(width * 0.4),
		Math.max(0, ...[...members.values()].map((m) => visibleWidth(m.label))),
	);
	let waiting = 0;
	for (const member of snapshot.members) {
		const { name } = member;
		const executor = members.get(name)!;
		const task = executor.tasks.find((task) => task.status === "in_progress") ?? executor.tasks.at(-1);
		const state = liveState(member);
		if (state === "waiting") waiting++;
		states.set(name, executor.inReview ? "in review" : (task?.status.replaceAll("_", " ") ?? state));
		const assignment = task
			? `T${plain(task.id)} · ${publicLabel(task.subject)}`
			: member.role === "coordinator"
				? "Coordinate the team"
				: name === "monitor"
					? "Check stalled handoffs"
					: plain(plan?.tasks[name] || briefs.get(name) || member.description || member.profile || member.role);
		const unlisted = member.taskId && !task && !ledger.some((task) => task.id === member.taskId) ? member.taskId : "";
		const label = unlisted ? `${/^\d+$/.test(unlisted) ? "T" : ""}${plain(unlisted)} · ${assignment}` : assignment;
		const pending = task?.blockedBy.filter((id) => ledger.find((other) => other.id === id)?.status !== "completed");
		const activity = member.reviewing
			? `Review @${plain(member.reviewing)} · ${label}`
			: pending?.length
				? `${label} · waiting for ${pending.map((id) => `T${plain(id)}`).join(", ")}`
				: label;
		roster.push(
			...memberRows(member, pad(executor.label, nameWidth), state, activity, lastPosted(posts.get(name)), width),
		);
		if (
			!plan &&
			!ledger.length &&
			member.role === "worker" &&
			!briefs.has(name) &&
			!/^(?:monitor|narrator)(?:-\d+)?$/.test(name)
		)
			briefs.set(name, activity);
	}
	const planned: string[] = [];
	if (plan) {
		for (const thread of plan.threads) {
			const statuses = thread.tasks.map((name) => states.get(name) ?? "planned");
			planned.push(...statuses);
			const count = `${statuses.filter((state) => state === "completed").length}/${statuses.length}`;
			const heading = `${theme.fg("accent", "•")} ${count}  ${theme.bold(plain(thread.title))} · ${plain(thread.goal)}`;
			const parts = thread.tasks.map((name, i) => assignmentRow(name, statuses[i], plan.tasks[name], width - 2));
			const group = [heading, ...parts].join("  ");
			if (visibleWidth(group) <= width) tasks.push(group);
			else tasks.push(clip(heading), ...parts.map((part) => clip(`  ${part}`)));
		}
	} else {
		for (const [name, assignment] of briefs) {
			if (members.get(name)?.tasks.length) continue;
			tasks.push(assignmentRow(name, states.get(name) ?? "assigned", assignment, width));
		}
	}
	if (!tasks.length) tasks.push(clip(theme.fg("muted", "No assignments yet")));
	const statuses = ledger.length ? ledger.map((task) => task.status.replaceAll("_", " ")) : planned;
	const done = statuses.filter((s) => s === "completed").length;
	const running = statuses.filter((s) => s === "in progress" || s === "running" || s === "working").length;
	const progress = statuses.length
		? `${done}/${statuses.length} completed${running ? ` · ${running} in progress` : ""}`
		: "";
	const people = `${members.size} ${members.size === 1 ? "member" : "members"} · ${waiting} waiting`;
	return {
		goal: clip(goal),
		progress: clip(progress),
		total: statuses.length,
		done,
		tasks,
		roster,
		background,
		people: clip(people),
	};
}

function assignmentRow(name: string, state: string, title: string, width: number): string {
	const label = truncateToWidth(`@${plain(name)}`, Math.floor(width * 0.4), "…");
	return truncateToWidth(`${theme.fg("accent", label)} ${badge(state)}  ${plain(title)}`, width, "…");
}

function memberRows(
	member: Member,
	name: string,
	state: string,
	assignment: string,
	posted: string,
	width: number,
): string[] {
	const time = theme.fg("muted", activationTime(member.status ?? state, member.startedAt, member.finishedAt));
	const status = badge(state);
	const label = `${name}  ${pad(status, 13)}  ${pad(time, 7)}`;
	// Native file tools include a relative path. Shell titles can contain the entire command.
	const tool = member.activeTool?.match(/^(?:read|edit|write|find|grep|ls) (.+)$/)
		? publicLabel(member.activeTool)
		: member.activeTool?.match(/^[\w.-]+/)?.[0];
	const channels =
		member.channels && member.channels.length > 1 ? member.channels.map((c) => `#${plain(c)}`).join(" ") : "";
	const role = [member.profile && member.profile !== "worker" && plain(member.profile), channels]
		.filter(Boolean)
		.join(" · ");
	const action = tool && theme.fg("accent", tool);
	const activity = [assignment, action, role].filter(Boolean).join(" · ");
	const level =
		member.thinking && /^(off|none|minimal|low|medium|high|xhigh|max|default)$/i.test(member.thinking)
			? `(${member.thinking})`
			: "";
	const modelWidth = Math.max(12, Math.floor(width * 0.28) - level.length);
	const modelId = plain(member.model ?? "");
	const modelName = visibleWidth(modelId) > modelWidth ? modelId.slice(modelId.indexOf("/") + 1) : modelId;
	const model = [truncateToWidth(modelName, modelWidth, "…"), level].filter(Boolean).join(" ");
	const details = [model, posted].filter(Boolean).join("  ");
	const suffix = details ? theme.fg("muted", `  ${details}`) : "";
	const room = width - visibleWidth(label + suffix) - 2;
	if (room >= Math.min(14, visibleWidth(activity))) {
		const clipped = visibleWidth(activity) > room;
		const primary = action ? `${action} · ${assignment}` : assignment;
		const rows = [`${label}  ${pad(clipped ? primary : activity, room)}${suffix}`];
		if (role && clipped && width >= 90)
			rows.push(truncateToWidth(theme.fg("muted", `  ${" ".repeat(visibleWidth(name))}${role}`), width, "…"));
		return rows;
	}
	const compact = `${name} ${status} ${time}`;
	const age = posted.replace(/^posted /, "").replace(/ ago #\d+$/, " ago");
	if (width >= 65) {
		const suffix = [model, age].filter(Boolean).join("  ");
		const space = width - visibleWidth(compact + suffix) - 4;
		if (space >= 12)
			return [
				`${compact}  ${pad(action ? `${action} · ${assignment}` : assignment, space)}  ${theme.fg("muted", suffix)}`,
			];
	}
	const remaining = width - visibleWidth(compact) - 2;
	const last = [posted, age].find((value) => visibleWidth(value) <= remaining) ?? "";
	const space = Math.max(12, width - visibleWidth(model) - 4);
	const short = action ? `${action} · ${assignment}` : assignment;
	return [
		truncateToWidth(`${compact}  ${theme.fg("muted", last)}`, width, "…"),
		truncateToWidth(`  ${pad(short, space)}  ${theme.fg("muted", model)}`, width, "…"),
	];
}

function publicLabel(text: string): string {
	return plain(text)
		.replace(/(?:[a-zA-Z]:[\\/]|\\\\|(?<![\w.])\/)\S+/g, "…")
		.replace(/#(?=\d)/g, "＃");
}

function activationTime(state: string, startedAt?: number, finishedAt?: number): string {
	if (state === "queued" || (finishedAt === undefined && state !== "running" && state !== "working")) return "—";
	return elapsed(startedAt, finishedAt);
}

function lastPosted(post?: SwarmPost): string {
	if (!post) return "";
	const seconds = Math.floor((Date.now() - Date.parse(post.time)) / 1000);
	if (!Number.isFinite(seconds) || seconds < 0) return "";
	const age =
		seconds < 60
			? `${seconds}s`
			: seconds < 3600
				? `${Math.floor(seconds / 60)}m`
				: seconds < 86400
					? `${Math.floor(seconds / 3600)}h`
					: `${Math.floor(seconds / 86400)}d`;
	return `posted ${age} ago #${post.seq}`;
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
