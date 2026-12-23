// Live member assignments and linked work for Swarm Overview.
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { type ThemeColor, theme } from "../../modes/interactive/theme/theme.ts";
import { elapsed } from "./swarm-activity.ts";
import type { SwarmPane } from "./swarm-pane.ts";
import { briefAssignment } from "./swarm-sequence.ts";
import type { SwarmSnapshot } from "./swarm-view.ts";
import { workGraph } from "./swarm-work-graph.ts";

type Plan = ReturnType<SwarmPane["snapshot"]>["plan"];
type Member = SwarmSnapshot["members"][number];
type Node = {
	name: string;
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

function team(snapshot: SwarmSnapshot, plan: Plan) {
	const work = snapshot.work?.();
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
	for (const post of snapshot.posts) {
		if (post.kind === "control") continue;
		const sender = node(post.agent);
		if (post.kind === "brief") {
			const brief = briefAssignment(post);
			if (brief) {
				if (post.agent === "coordinator") sender.state = "assigned";
				const child = node(brief.name);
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
	}
	const roster = new Set(snapshot.members.map((member) => member.name));
	for (const name of nodes.keys()) if (!roster.has(name)) nodes.delete(name);
	for (const member of snapshot.members) {
		const item = node(member.name);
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
	const { nodes, work } = team(snapshot, plan);
	const rows: string[] = [];
	const goal = snapshot.goal
		? plain(snapshot.goal.text)
		: plan
			? `${plain(plan.goal.title)} · ${plain(plan.goal.line)}`
			: plain(snapshot.objective ?? "");
	const label = snapshot.goal ? `Goal [${snapshot.goal.status}]` : "Goal";
	if (goal)
		rows.push(truncateToWidth(`${theme.fg("accent", theme.bold(label))}  ${goal}`, Math.max(1, width * 2 - 4), "…"));
	if (snapshot.goal && snapshot.objective && snapshot.objective !== snapshot.goal.text)
		rows.push(truncateToWidth(theme.fg("muted", `Phase  ${plain(snapshot.objective)}`), width, "…"));
	if (!snapshot.goal && plan && snapshot.objective && snapshot.objective !== plan.goal.title)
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
