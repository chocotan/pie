// Only a verifier can attach a versioned check to a board post. A new activation starts a new review.
import type { ExtensionToolContext } from "../../core/extensions/types.ts";
import type { SwarmBoard, SwarmPost } from "./swarm-board.ts";
import type { Controls, SwarmAction } from "./swarm-controls.ts";
import type { SwarmGoal } from "./swarm-goal.ts";
import { swarmRevision } from "./swarm-revision.ts";

type Review = Pick<
	NonNullable<SwarmPost["verification"]>,
	"target" | "workspace" | "revision" | "evidence" | "goal_id"
>;

function activeGoal(controls: Controls, id: string) {
	const goal = controls.goal();
	if (goal?.id !== id)
		throw new Error(`Swarm goal ${id} is no longer active. Check swarm status and review the current goal.`);
	if (goal.status === "paused" || goal.status === "blocked")
		throw new Error(`Swarm goal ${id} is ${goal.status}. Use /swarm resume before verification or delivery.`);
	if (goal.status !== "active") throw new Error(`Swarm goal ${id} is already ${goal.status}. Check swarm status.`);
	return goal;
}

function memberRecord(name: string, board: SwarmBoard, controls: Controls) {
	const id = board.getMember(name)?.agent_id;
	return id ? controls.records.get(id) : undefined;
}

function authorResult(post: SwarmPost, board: SwarmBoard, controls: Controls) {
	if (post.kind || post.verification || post.agent === "monitor") return false;
	if (post.agent === "coordinator") return !/^\s*\[(done|blocked)\]/i.test(post.text);
	const record = memberRecord(post.agent, board, controls);
	return record?.swarm === post.agent && record.agent !== "verifier" && record.agent !== "narrator";
}

export class SwarmReview {
	private started?: { review: Review; head: number };

	async begin(
		target: string,
		workspace: string,
		board: SwarmBoard,
		actor: string,
		controls: Controls,
		goalId?: string,
		signal?: AbortSignal,
	) {
		this.started = undefined;
		const goal = goalId === undefined ? undefined : activeGoal(controls, goalId);
		const head = board.head;
		const post = currentPosts(board, goal).findLast(
			(p) => !p.kind && !p.verification && p.agent !== "monitor" && p.agent !== actor && p.agent === target,
		);
		if (goal && (!post || !authorResult(post, board, controls)))
			throw new Error(`Review an author's result posted after the start of goal ${goal.id}.`);
		if (!post) throw new Error(`Ask ${target} to post evidence before requesting review.`);
		const revision = await swarmRevision(workspace, signal);
		if (goal) activeGoal(controls, goal.id);
		const review = { target, workspace, revision, evidence: post.seq, ...(goal && { goal_id: goal.id }) };
		this.started = { review, head };
		return { ...review, versioned: revision !== undefined, post, ...(goal && { goal }) };
	}

	async report(args: SwarmAction, actor: string, ctx: ExtensionToolContext, controls: Controls, signal?: AbortSignal) {
		if (!this.started) throw new Error("Use swarm action review before examining the target workspace.");
		const { review, head } = this.started;
		if (review.goal_id !== args.goal_id) throw new Error("Use the same goal_id for review and verify.");
		const { passed, evidence } = args;
		const check = args.check?.trim();
		if (passed === undefined || !check || !evidence)
			throw new Error("Provide passed, a check summary and an evidence post number.");
		const board = await controls.board(ctx);
		const goal = review.goal_id === undefined ? undefined : activeGoal(controls, review.goal_id);
		const posts = currentPosts(board, goal);
		if (goal && posts.some((post) => post.seq > head && authorResult(post, board, controls)))
			throw new Error("New author evidence during goal review. Review the current goal again.");
		const latest = posts.findLast((post) => !post.kind && !post.verification && post.agent === review.target);
		if (review.evidence !== evidence || latest?.seq !== evidence)
			throw new Error(`Use review to inspect the latest evidence from ${review.target} and cite its post number.`);
		const expectedHead = board.head;
		if (review.revision !== (await swarmRevision(review.workspace, signal))) {
			this.started = undefined;
			throw new Error("Workspace changed during review. Start a new review and check the latest files.");
		}
		signal?.throwIfAborted();
		if (goal) activeGoal(controls, goal.id);
		const text = `@coordinator [${passed ? "pass" : "fail"}] ${review.target} #${evidence} (${review.revision ?? "unversioned"}) ${check.replaceAll("@", "@@")}`;
		const result = await controls.publish(actor, text, ctx, undefined, "main", {
			verification: { ...review, check, passed },
			expectedHead,
			expectedGoalId: goal?.id,
		});
		this.started = undefined;
		return result;
	}
}

function currentPosts(board: SwarmBoard, goal?: SwarmGoal) {
	const posts = board.allPosts();
	// A resumed goal still owns the workspaces from before its blocker.
	if (goal) return posts.filter((post) => post.seq > goal.startSeq);
	return posts.slice(
		posts.findLastIndex(
			(post) => post.agent === "coordinator" && !post.kind && /^\s*\[(done|blocked)\]/i.test(post.text),
		) + 1,
	);
}

function checkAcceptance(goal: SwarmGoal, posts: SwarmPost[], board: SwarmBoard, controls: Controls, cwd: string) {
	const report = posts.findLast((post) => post.verification?.goal_id === goal.id);
	const check = report?.verification;
	if (!report || !check?.passed)
		throw new Error(
			`Missing passing independent verifier report for goal ${goal.id}. Use its goal_id in review and verify.`,
		);
	const verifier = memberRecord(report.agent, board, controls);
	const evidence = posts.findLast((post) => post.agent === check.target && authorResult(post, board, controls));
	if (
		verifier?.agent !== "verifier" ||
		verifier.swarm !== report.agent ||
		report.agent === check.target ||
		!evidence ||
		evidence.seq !== check.evidence ||
		evidence.seq >= report.seq ||
		(check.target === "coordinator" ? cwd : memberRecord(check.target, board, controls)?.workspace) !==
			check.workspace ||
		posts.some(
			(post) =>
				post.seq > report.seq &&
				(authorResult(post, board, controls) ||
					(post.agent === "coordinator" && /^\s*\[blocked\]/i.test(post.text))),
		)
	)
		throw new Error(`Invalid or stale goal verification #${report.seq}. Request a fresh independent goal review.`);
	return check;
}

/** Close the current assignment without deleting retained checkouts or silently stopping active workers. */
export async function finishSwarm(
	controls: Controls,
	ctx: ExtensionToolContext,
	summary: string,
	blocker?: string,
	signal?: AbortSignal,
	requestId?: string,
) {
	if (!summary.trim()) throw new Error("Provide a delivery summary.");
	const initial = controls.goal();
	const goal = initial?.status === "completed" || initial?.status === "stopped" ? undefined : initial;
	if (goal) activeGoal(controls, goal.id);
	const board = await controls.board(ctx);
	if (controls.goal()?.id !== initial?.id)
		throw new Error("Swarm goal changed while loading the board. Retry delivery.");
	const expectedHead = board.head;
	if (requestId) {
		const previous = board.allPosts().find((p) => p.agent === "coordinator" && p.request_id === requestId);
		if (previous) {
			if (goal)
				throw new Error("This request_id belongs to a previous delivery. Use a new request_id for this goal.");
			if (!/^\s*\[done\]/i.test(previous.text)) throw new Error("This request_id already belongs to another post.");
			return { post: previous, head: expectedHead, duplicate: true, status: "done", pending: [], undelivered: [] };
		}
	}
	const reason = blocker?.trim();
	const posts = currentPosts(board, goal);
	const first = posts[0]?.seq ?? expectedHead + 1;
	const workspaces = new Map<string, string>();
	const pending: string[] = [];
	let verifier = false;
	for (const member of board.listMembers()) {
		const record = member.agent_id ? controls.records.get(member.agent_id) : undefined;
		if (!record || record.agent === "narrator") continue;
		if (record.status === "queued" || record.status === "running") pending.push(member.name);
		if ((member.joined_seq ?? 0) < first - 1 && member.last_post_seq < first && (record.activationSeq ?? 0) < first)
			continue;
		if (record.agent === "verifier") verifier = true;
		else if (
			record.workspace &&
			(record.agent === "worker" || record.allowedTools?.some((tool) => tool === "edit" || tool === "write"))
		)
			workspaces.set(record.workspace, member.name);
		if (!member.killed && (record.status === "error" || record.status === "interrupted" || record.issue))
			pending.push(member.name);
	}
	if (!reason) {
		if (posts.some((post) => post.agent === "coordinator" && authorResult(post, board, controls)))
			workspaces.set(ctx.cwd, "coordinator");
		if (goal) controls.checkGoal();
		if (pending.length)
			throw new Error(`Unfinished Swarm members: ${pending.join(", ")}. Resolve or retire them before delivery.`);
		if (!posts.some((post) => authorResult(post, board, controls)))
			throw new Error("Missing author evidence. Post a result on the board.");
		const acceptance = goal && checkAcceptance(goal, posts, board, controls, ctx.cwd);
		for (const post of posts) {
			if (!post.verification) continue;
			const { target } = post.verification;
			const id = board.getMember(target)?.agent_id;
			const workspace = target === "coordinator" ? ctx.cwd : id && controls.records.get(id)?.workspace;
			if (workspace) workspaces.set(workspace, target);
		}
		if (verifier && !workspaces.size) workspaces.set(ctx.cwd, "coordinator");
		for (const [workspace, owner] of workspaces) {
			const report = posts.findLast((p) => p.verification?.workspace === workspace);
			if (!report?.verification?.passed)
				throw new Error(
					`Missing passing verifier report for ${owner}. Have a verifier review this workspace and submit verify.`,
				);
			if (
				!report.verification.revision &&
				posts.some((post) => post.seq > report.seq && !post.kind && post.agent === report.verification?.target)
			)
				throw new Error(`New evidence after #${report.seq}. Request a fresh verification.`);
			if (acceptance?.workspace === workspace && acceptance.revision !== report.verification.revision)
				throw new Error(`Workspace ${owner} changed since goal verification. Request a fresh goal review.`);
			if (report.verification.revision !== (await swarmRevision(workspace, signal)))
				throw new Error(`Workspace ${owner} changed after #${report.seq}. Request a fresh verification.`);
		}
	}
	signal?.throwIfAborted();
	if (goal) {
		activeGoal(controls, goal.id);
		if (!reason) controls.checkGoal();
	} else if (controls.goal()?.id !== initial?.id) {
		throw new Error("Swarm goal changed during delivery. Check swarm status before finishing.");
	}
	const text = reason ? `[blocked] ${summary.trim()} — ${reason}` : `[done] ${summary.trim()}`;
	const result = await controls.publish("coordinator", text.replaceAll("@", "@@"), ctx, requestId, "main", {
		expectedHead,
		expectedGoalId: goal?.id,
	});
	return { ...result, status: reason ? "blocked" : "done" };
}
