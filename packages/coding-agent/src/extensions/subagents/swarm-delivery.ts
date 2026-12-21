// Only a verifier can attach a versioned check to a board post. A new activation starts a new review.
import type { ExtensionToolContext } from "../../core/extensions/types.ts";
import type { SwarmBoard, SwarmPost } from "./swarm-board.ts";
import type { Controls, SwarmAction } from "./swarm-controls.ts";
import { swarmRevision } from "./swarm-revision.ts";

type Review = Pick<NonNullable<SwarmPost["verification"]>, "target" | "workspace" | "revision" | "evidence">;

export class SwarmReview {
	private started?: Review;

	get target(): string | undefined {
		return this.started?.target;
	}

	async begin(target: string, workspace: string, board: SwarmBoard, actor: string, signal?: AbortSignal) {
		this.started = undefined;
		const post = currentPosts(board).findLast(
			(p) => !p.kind && !p.verification && p.agent !== "monitor" && p.agent !== actor && p.agent === target,
		);
		if (!post) throw new Error(`Ask ${target} to post evidence before requesting review.`);
		const revision = await swarmRevision(workspace, signal);
		this.started = { target, workspace, revision, evidence: post.seq };
		return { ...this.started, versioned: revision !== undefined, post };
	}

	async report(args: SwarmAction, actor: string, ctx: ExtensionToolContext, controls: Controls, signal?: AbortSignal) {
		const review = this.started;
		if (!review) throw new Error("Use swarm action review before examining the target workspace.");
		const { passed, evidence } = args;
		const check = args.check?.trim();
		if (passed === undefined || !check || !evidence)
			throw new Error("Provide passed, a check summary and an evidence post number.");
		const board = await controls.board(ctx);
		const posts = currentPosts(board);
		const latest = posts.findLast((post) => !post.kind && !post.verification && post.agent === review.target);
		if (review.evidence !== evidence || latest?.seq !== evidence)
			throw new Error(`Use review to inspect the latest evidence from ${review.target} and cite its post number.`);
		const expectedHead = board.head;
		if (review.revision !== (await swarmRevision(review.workspace, signal))) {
			this.started = undefined;
			throw new Error("Workspace changed during review. Start a new review and check the latest files.");
		}
		signal?.throwIfAborted();
		const text = `@coordinator [${passed ? "pass" : "fail"}] ${review.target} #${evidence} (${review.revision ?? "unversioned"}) ${check.replaceAll("@", "@@")}`;
		const result = await controls.publish(actor, text, ctx, undefined, "main", {
			verification: { ...review, check, passed },
			expectedHead,
		});
		this.started = undefined;
		return result;
	}
}

function currentPosts(board: SwarmBoard) {
	const posts = board.allPosts();
	return posts.slice(
		posts.findLastIndex(
			(post) => post.agent === "coordinator" && !post.kind && /^\s*\[(done|blocked)\]/i.test(post.text),
		) + 1,
	);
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
	const board = await controls.board(ctx);
	const expectedHead = board.head;
	if (requestId) {
		const previous = board.allPosts().find((p) => p.agent === "coordinator" && p.request_id === requestId);
		if (previous) {
			if (!/^\s*\[done\]/i.test(previous.text)) throw new Error("This request_id already belongs to another post.");
			return { post: previous, head: expectedHead, duplicate: true, status: "done", pending: [], undelivered: [] };
		}
	}
	const reason = blocker?.trim();
	const posts = currentPosts(board);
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
		if (pending.length)
			throw new Error(`Unfinished Swarm members: ${pending.join(", ")}. Resolve or retire them before delivery.`);
		if (
			!posts.some(
				(post) => !post.kind && post.agent !== "coordinator" && post.agent !== "monitor" && !post.verification,
			)
		)
			throw new Error("Missing worker evidence. Ask for a result on the board.");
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
			if (report.verification.revision !== (await swarmRevision(workspace, signal)))
				throw new Error(`Workspace ${owner} changed after #${report.seq}. Request a fresh verification.`);
		}
	}
	signal?.throwIfAborted();
	const text = reason ? `[blocked] ${summary.trim()} — ${reason}` : `[done] ${summary.trim()}`;
	const result = await controls.publish("coordinator", text.replaceAll("@", "@@"), ctx, requestId, "main", {
		expectedHead,
	});
	return { ...result, status: reason ? "blocked" : "done" };
}
