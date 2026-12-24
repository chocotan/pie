// Swarm management tools bind the caller at registration, never from model arguments.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Static, Type } from "typebox";
import { getPackageDir } from "../../config.ts";
import { StringEnum } from "../../core/extensions/pi-ai-extension-view.ts";
import {
	defineTool,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
} from "../../core/extensions/types.ts";
import { truncateMiddle } from "../../core/tools/truncate.ts";
import { stripFrontmatter } from "../../utils/frontmatter.ts";
import { readTaskState, type TaskRecord } from "../tasks/index.ts";
import { sessionWorkItems } from "../work-panel.ts";
import type { SubagentRecord } from "./index.ts";
import { recordActivity } from "./swarm-activity.ts";
import type { SwarmBoard, SwarmPost } from "./swarm-board.ts";
import { finishSwarm, SwarmReview } from "./swarm-delivery.ts";
import type { SwarmGoal } from "./swarm-goal.ts";
import { resolveAgentModel, swarmPreferences, waitingForModel } from "./swarm-models.ts";
import { SwarmPane } from "./swarm-pane.ts";
import { type SwarmTab, SwarmView } from "./swarm-view.ts";

export const swarmToolNames = new Set([
	"swarm",
	"swarm_finish",
	"swarm_channel",
	"swarm_model",
	"swarm_kill",
	"swarm_recover",
	"post_message",
	"read_board",
	"swarm_status",
	"swarm_wait",
]);

const skillNames = [
	"swarm",
	"swarm-coordination",
	"swarm-sizing",
	"swarm-monitor",
	"swarm-pane",
	"swarm-narrator",
] as const;

export function swarmInstructions(name: (typeof skillNames)[number]): string {
	return stripFrontmatter(readFileSync(join(getPackageDir(), "skills", name, "SKILL.md"), "utf8"));
}

const actions = Type.Object({
	action: StringEnum([
		"status",
		"models",
		"title",
		"add",
		"model",
		"kill",
		"channel",
		"plan",
		"view",
		"review",
		"verify",
	] as const),
	goal_id: Type.Optional(
		Type.String({
			minLength: 1,
			description:
				"For final acceptance, pass the active goal ID from status on both review and verify. Omit for phase checks.",
		}),
	),
	passed: Type.Optional(Type.Boolean()),
	evidence: Type.Optional(Type.Integer({ minimum: 1, description: "Number of the author's result post" })),
	check: Type.Optional(
		Type.String({ maxLength: 4096, description: "Checks performed, observed result and limitations" }),
	),
	name: Type.Optional(Type.String({ maxLength: 40, description: "Member name or numbered group prefix" })),
	title: Type.Optional(Type.String({ maxLength: 400 })),
	brief: Type.Optional(Type.String({ maxLength: 32768 })),
	role: Type.Optional(StringEnum(["worker", "researcher", "reviewer", "verifier", "narrator"] as const)),
	model: Type.Optional(Type.String()),
	fork: Type.Optional(
		Type.String({ description: "Omit for a fresh member. Otherwise coordinator or a saved member name." }),
	),
	workspace: Type.Optional(StringEnum(["inherit", "share", "branch"] as const)),
	n: Type.Optional(Type.Integer({ minimum: 1, maximum: 32 })),
	tasks: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 16384 }), { maxItems: 32 })),
	channels: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 40 }), { maxItems: 32 })),
	op: Type.Optional(StringEnum(["list", "create", "subscribe", "unsubscribe", "archive"] as const)),
	channel: Type.Optional(Type.String({ maxLength: 40 })),
	topic: Type.Optional(Type.String({ maxLength: 400 })),
	plan: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
	view: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});

export type SwarmAction = Static<typeof actions>;

export interface Controls {
	activate(): void;
	board(ctx: ExtensionContext): Promise<SwarmBoard>;
	publish(
		actor: string,
		text: string,
		ctx: ExtensionToolContext,
		requestId?: string,
		channel?: string,
		delivery?: { verification?: SwarmPost["verification"]; expectedHead?: number; expectedGoalId?: string },
	): Promise<{ post: SwarmPost; head: number; duplicate: boolean; pending: string[]; undelivered: string[] }>;
	goal(): SwarmGoal | undefined;
	checkGoal(): void;
	startGoal(text: string, board: SwarmBoard, ctx: ExtensionContext): void;
	setGoalStatus(status: "active" | "paused" | "stopped"): void;
	objective(): string | undefined;
	begin(objective: string): void;
	records: Map<string, SubagentRecord>;
	changeModel(record: SubagentRecord, desired: string, ctx: ExtensionToolContext, board: SwarmBoard): Promise<void>;
	retire(name: string, board: SwarmBoard): Promise<string[]>;
	recover(ctx: ExtensionToolContext, board: SwarmBoard, name?: string): Promise<unknown>;
	monitor(active: boolean): boolean;
	triage(ctx: ExtensionToolContext, board: SwarmBoard, name?: string): Promise<void>;
	add(args: SwarmAction, actor: string, ctx: ExtensionToolContext, signal?: AbortSignal): Promise<unknown>;
}

export function swarmResult<T>(value: T) {
	return { content: [{ type: "text" as const, text: JSON.stringify(value) }], details: value };
}

export function swarmMembers(board: SwarmBoard, records: ReadonlyMap<string, SubagentRecord>) {
	return board.listMembers().map((member) => {
		const record = member.agent_id ? records.get(member.agent_id) : undefined;
		const state = member.killed
			? "killed"
			: record?.status === "queued" || record?.status === "running"
				? "working"
				: member.role === "coordinator" ||
						record?.status === "waiting" ||
						record?.status === "completed" ||
						record?.status === "error"
					? "waiting"
					: "stopped";
		return {
			...member,
			state,
			channels: ["main", ...board.memberChannels(member.name)],
			error: record?.error,
			issue: record?.issue,
			waiting_for_model: record && waitingForModel(record),
			status: member.killed
				? "stopped"
				: (record?.status ?? (member.role === "coordinator" ? "coordinator" : "inactive")),
			profile: record?.agent,
			model: record?.model,
			desired_model: record?.desiredModel ?? record?.model,
			applied_model: record?.model,
			workspace: record?.workspace,
			workspace_mode: record?.workspaceMode,
			taskId: record?.taskId,
			startedAt: record?.startedAt,
			finishedAt: record?.finishedAt,
			lastProgressAt: record?.lastProgressAt,
			activeTool: record?.activeTool,
			description: record?.description,
			fork: record?.fork,
		};
	});
}

export function swarmStatus(board: SwarmBoard, controls: Controls, ctx: ExtensionContext) {
	return {
		title: controls.objective(),
		goal: controls.goal(),
		head: board.head,
		directory: board.directory,
		open_board: ctx.mode === "tui" ? "/swarm board" : "",
		channels: board.channels().map((c) => ({ ...c, subscriber_count: c.members.length })),
		members: swarmMembers(board, controls.records).map((m) => {
			const state = m.name === "coordinator" ? (ctx.isIdle() ? "waiting" : "working") : m.state;
			const model = m.name === "coordinator" && ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : m.model;
			return { ...m, model, run_status: m.status, state, status: state };
		}),
	};
}

export function swarmTool(pi: ExtensionAPI, controls: Controls, actor = "coordinator", parent?: ExtensionToolContext) {
	const review = new SwarmReview();
	return defineTool({
		name: "swarm",
		label: "Manage Swarm",
		defaultActive: false,
		parameters: actions,
		executionMode: "sequential",
		description:
			"Manage the shared board after the user enables Swarm with /swarm. Check status for model_pool preferences and models for available IDs. Choose a model per task on add (name + brief, optional tasks or n, channels, workspace, fork, role, model). Use model (name + model) to switch one member while running or resume it after a model failure. Other actions: title, kill, channel (op, channel, name), plan or narrator view. Readers use inherit. share and branch start from committed HEAD and are retained. Verifiers start review with name of author, inspect files, then verify with passed, evidence and check. Do not repeat invalid calls.",
		async execute(_id, args, signal, _update, toolContext) {
			const ctx = parent ?? toolContext;
			const board = await controls.board(ctx);
			signal?.throwIfAborted();
			const self = board.getMember(actor);
			if (!self || self.killed) throw new Error("Inactive Swarm caller");
			const coordinator = actor === "coordinator";
			const caller = self.agent_id ? controls.records.get(self.agent_id) : undefined;
			const narrator = caller?.agent === "narrator";
			if (narrator && args.action !== "status" && args.action !== "view")
				throw new Error("Narrators may only inspect status and publish a view");
			const name = args.name?.trim();
			switch (args.action) {
				case "status":
				case "models": {
					const preferences = coordinator ? swarmPreferences(pi) : undefined;
					const choices = { model_pool: preferences?.modelPool, member_model: preferences?.memberModel };
					if (args.action === "status") return swarmResult({ ...swarmStatus(board, controls, ctx), ...choices });
					return swarmResult({
						...choices,
						models: ctx.modelRegistry.getAvailable().map((m) => `${m.provider}/${m.id}`),
					});
				}
				case "title": {
					if (!coordinator || !args.title?.trim())
						throw new Error("Only the coordinator can set a nonempty title");
					controls.begin(args.title.trim());
					return swarmResult({ title: controls.objective() });
				}
				case "add": {
					if (caller?.agent === "verifier") throw new Error("Verifiers cannot delegate work");
					if (!name || (!args.brief?.trim() && !args.tasks?.length))
						throw new Error("Specify a unique name and brief or task slices");
					if (args.n && args.tasks?.length) throw new Error("Use tasks or n, not both");
					if (!coordinator && (args.role === "narrator" || args.fork === "coordinator"))
						throw new Error("Only the coordinator can add a narrator or share its own history");
					if (
						!coordinator &&
						args.fork &&
						args.fork !== "." &&
						args.fork !== actor &&
						board.getMember(args.fork)?.added_by !== actor
					)
						throw new Error("Only fork a helper you created");
					return swarmResult({
						members: await controls.add({ ...args, name }, actor, ctx, signal),
						open_board: ctx.mode === "tui" ? "/swarm board" : "",
					});
				}
				case "kill": {
					if (!name || name === "coordinator" || name === "monitor")
						throw new Error("Specify a worker or group to kill");
					const targets = board.group(name);
					if (
						!coordinator &&
						(name === "all" ||
							!targets.length ||
							targets.some((target) => board.getMember(target)?.added_by !== actor))
					)
						throw new Error("You can only kill helpers you created");
					return swarmResult({ killed: await controls.retire(name, board) });
				}
				case "model": {
					const target = name?.replace(/^@/, "") || actor;
					const binding = board.getMember(target);
					if (!coordinator && actor !== target && binding?.added_by !== actor)
						throw new Error("You may switch only yourself or your own helpers");
					if (!args.model?.trim()) throw new Error("Specify a model ID. Use swarm action models for choices.");
					const model = resolveAgentModel(ctx, args.model.trim());
					if (!ctx.modelRegistry.hasConfiguredAuth(model))
						throw new Error(`No configured credentials for ${model.provider}`);
					const desired = `${model.provider}/${model.id}`;
					if (target === "coordinator") {
						if (!(await pi.setModel(model))) throw new Error(`Cannot switch to ${desired}`);
						recordActivity(pi, { action: "model", actor, text: desired });
						return swarmResult({ member: target, desired_model: desired, applied_model: desired });
					}
					const record = binding?.agent_id ? controls.records.get(binding.agent_id) : undefined;
					if (!record || binding?.killed || record.swarm !== target)
						throw new Error(`Unknown or retired member: ${target}`);
					if (!coordinator && waitingForModel(record))
						throw new Error("Only the coordinator can resume a model failure");
					const resume = waitingForModel(record);
					await controls.changeModel(record, desired, ctx, board);
					const current = controls.records.get(record.id) ?? record;
					const timing = resume
						? "resuming"
						: ["running", "queued"].includes(record.status)
							? "next request"
							: "next activation";
					recordActivity(pi, {
						action: "model",
						actor,
						targets: actor === target ? undefined : [target],
						text: `${desired} · ${timing}`,
					});
					return swarmResult({ member: target, desired_model: desired, applied_model: current.model, timing });
				}
				case "channel": {
					if (!args.op) throw new Error("Specify a channel op");
					if (args.op === "list") return swarmResult({ channels: swarmStatus(board, controls, ctx).channels });
					if (!args.channel) throw new Error("Specify a channel name");
					const post = await board.channel(
						actor,
						args.op,
						args.channel,
						name || undefined,
						args.topic || undefined,
					);
					recordActivity(pi, {
						action: "channel",
						actor,
						seq: post.seq,
						text: [post.text, post.topic].filter(Boolean).join(" · "),
					});
					return swarmResult({ post, channels: board.channels() });
				}
				case "review": {
					if (caller?.agent !== "verifier") throw new Error("Only a verifier may review a delivery");
					const target = name || "coordinator";
					const id = board.getMember(target)?.agent_id;
					const workspace = target === "coordinator" ? ctx.cwd : id && controls.records.get(id)?.workspace;
					if (!workspace) throw new Error(`No workspace for ${target}`);
					if (caller.workspaceMode !== "inherit" && caller.workspace !== workspace)
						throw new Error("Use an inherit verifier to inspect another workspace");
					const started = await review.begin(target, workspace, board, actor, controls, args.goal_id, signal);
					recordActivity(pi, { action: "reviewing", actor, targets: [target], seq: started.evidence });
					return swarmResult(started);
				}
				case "verify": {
					if (caller?.agent !== "verifier") throw new Error("Only a verifier may verify a delivery");
					return swarmResult(await review.report(args, actor, ctx, controls, signal));
				}
				case "plan": {
					if (!coordinator || !args.plan) throw new Error("Only the coordinator may set a plan");
					const plan = await new SwarmPane(board.directory).writePlan(args.plan);
					recordActivity(pi, {
						action: "plan",
						actor,
						text: plan.threads
							.map((thread) => `${thread.title} · ${thread.tasks.map((name) => `@${name}`).join(", ")}`)
							.join(" / "),
					});
					return swarmResult({ saved: "plan.json" });
				}
				case "view": {
					if (!narrator || !args.view) throw new Error("Only a narrator can submit a view");
					await new SwarmPane(board.directory).writeView(args.view, board.allPosts());
					return swarmResult({ saved: "view.json" });
				}
			}
		},
	});
}

const templates = {
	investigate:
		"Split independent hypotheses between researchers. Ask a verifier to check evidence before proposing a fix.",
	implement:
		"Separate write scopes. Use isolated workspaces for concurrent authors and a verifier to check the patches before integration.",
	write: "Assign separate sections and a fact-checker. Share sources by post number and edit the final document centrally.",
};

export function registerSwarmControls(pi: ExtensionAPI, controls: Controls): void {
	pi.on("resources_discover", () => ({ skillPaths: skillNames.map((name) => join(getPackageDir(), "skills", name)) }));
	const management = swarmTool(pi, controls);
	pi.registerTool(management);
	pi.registerTool({
		name: "swarm_finish",
		label: "Check Swarm delivery",
		defaultActive: false,
		executionMode: "sequential",
		description:
			"Finish only after all goal stages are complete, an independent verifier has accepted the entire goal using goal_id and each author workspace passes review. Never close a goal for a phase milestone. A genuine blocker instead records an incomplete [blocked] outcome. Keeps members and workspaces.",
		parameters: Type.Object({
			summary: Type.String({ minLength: 1, maxLength: 4096 }),
			blocker: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
		}),
		async execute(_id, args, signal, _update, ctx) {
			return swarmResult(await finishSwarm(controls, ctx, args.summary, args.blocker, signal));
		},
	});
	const member = Type.String({ minLength: 1, maxLength: 40 });
	pi.registerTool({
		name: "swarm_channel",
		label: "Swarm channel",
		defaultActive: false,
		executionMode: "sequential",
		description:
			"Create, archive or manage a Swarm channel. Subscribe/unsubscribe requires member. Use swarm_status to list channels.",
		parameters: Type.Object({
			action: StringEnum(["create", "subscribe", "unsubscribe", "archive"] as const),
			channel: member,
			member: Type.Optional(member),
		}),
		async execute(id, args, signal, update, ctx) {
			if ((args.action === "subscribe" || args.action === "unsubscribe") && !args.member)
				throw new Error("Specify the member to subscribe or unsubscribe");
			return management.execute(
				id,
				{ action: "channel", op: args.action, channel: args.channel, name: args.member },
				signal,
				update,
				ctx,
			);
		},
	});
	pi.registerTool({
		name: "swarm_model",
		label: "Swarm model",
		defaultActive: false,
		executionMode: "sequential",
		description:
			"List available provider/model IDs and model pool preferences with no arguments. Set member and model to switch only that member. Running and queued work continues. A member awaiting a model decision resumes immediately. A normal board waiter uses the choice on its next wake.",
		parameters: Type.Object({ member: Type.Optional(member), model: Type.Optional(Type.String({ minLength: 1 })) }),
		async execute(id, args, signal, update, ctx) {
			if (!args.member && !args.model) return management.execute(id, { action: "models" }, signal, update, ctx);
			if (!args.member || !args.model) throw new Error("Specify both member and model");
			return management.execute(id, { action: "model", name: args.member, model: args.model }, signal, update, ctx);
		},
	});
	pi.registerTool({
		name: "swarm_kill",
		label: "Retire Swarm members",
		defaultActive: false,
		executionMode: "sequential",
		description:
			"Stop one named member or 'all' Swarm members. Keeps transcripts and independent workspaces; integrate changes separately.",
		parameters: Type.Object({ member }),
		async execute(_id, args, _signal, _update, ctx) {
			return swarmResult({ stopped: await controls.retire(args.member, await controls.board(ctx)) });
		},
	});
	pi.registerTool({
		name: "swarm_recover",
		label: "Resume Swarm delivery",
		defaultActive: false,
		executionMode: "sequential",
		description:
			"When asked to resume a Swarm, inspect swarm_status and prior side effects first. Call once per requested interrupted or failed member by name. A named model pause retries the same model. Without member, only redeliver missed handoffs to waiting members. This never resumes interrupted runs in bulk.",
		parameters: Type.Object({ member: Type.Optional(member) }),
		async execute(_id, args, signal, _update, ctx) {
			const board = await controls.board(ctx);
			signal?.throwIfAborted();
			return swarmResult(await controls.recover(ctx, board, args.member));
		},
	});
	pi.registerCommand("swarm", {
		description:
			"Swarm <objective> | goal [new objective] | pause | resume | overview | board | members | graph | status | triage [member] | monitor | stop [member]",
		async handler(args, ctx) {
			if (ctx.inputSource === "extension") throw new Error("Only the user may enable Swarm with /swarm.");
			const [command, ...rest] = args.trim().split(/\s+/);
			controls.activate();
			const board = await controls.board(ctx);
			if (command === "goal" || command === "pause" || command === "resume") {
				const goal = controls.goal();
				if (command === "goal" && !rest.length) {
					ctx.ui.notify(
						goal
							? `Goal [${goal.status}] ${goal.text}${goal.blocker ? `\n${goal.blocker}` : ""}`
							: "No Swarm goal",
						"info",
					);
					return;
				}
				if (command === "goal") {
					controls.startGoal(rest.join(" "), board, ctx);
				} else {
					if (!goal || goal.status === "completed" || goal.status === "stopped")
						throw new Error("No open Swarm goal. Start with /swarm <objective>.");
					if (command === "pause") {
						controls.setGoalStatus("paused");
						ctx.ui.notify("Swarm dispatch paused. Active workers can finish their current assignments.", "info");
						return;
					}
					controls.setGoalStatus("active");
				}
				pi.sendUserMessage(
					`Continue Swarm goal: ${controls.goal()!.text}\nInspect status, tasks and board evidence. Resume interrupted work by name after checking side effects. Start the next ready stage directly or delegate it.`,
					{ deliverAs: "steer" },
				);
				return;
			}
			if (command === "triage") return controls.triage(ctx, board, rest[0]?.replace(/^@/, ""));
			if (command === "status") {
				const state = swarmStatus(board, controls, ctx);
				ctx.ui.notify(
					[
						`Swarm #${state.head} ${state.title ?? ""}`,
						...(state.goal ? [`Goal [${state.goal.status}] ${state.goal.text}`] : []),
						...state.members.map(
							(member) =>
								`${member.name} · ${member.status}${member.model ? ` · ${member.model}` : ""} · read #${member.last_read_seq}${member.issue ? ` · ${member.issue}` : ""}`,
						),
					].join("\n"),
					"info",
				);
				return;
			}
			if (command === "stop") {
				const names = await controls.retire(rest[0] ?? "all", board);
				if (!rest.length || rest[0] === "all") controls.setGoalStatus("stopped");
				ctx.ui.notify(`Stopped: ${names.join(", ") || "none"}. Workspaces retained.`, "info");
				return;
			}
			// Do not turn an obsolete settings command into a new model prompt.
			if (command === "budget") {
				ctx.ui.notify("Swarm wakeups and broadcasts are unlimited.", "info");
				return;
			}
			if (command === "monitor") {
				if (rest[0] !== "on" && rest[0] !== "off") throw new Error("Usage: /swarm monitor on|off");
				ctx.ui.notify(`Swarm monitor: ${controls.monitor(rest[0] === "on") ? "running" : "idle"}`, "info");
				return;
			}
			const tab = command || "board";
			if (tab !== "overview" && tab !== "board" && tab !== "members" && tab !== "graph") {
				if (ctx.mode !== "tui" && ctx.mode !== "rpc")
					throw new Error("Swarm requires a persistent TUI or RPC session");
				const template = Object.hasOwn(templates, command)
					? templates[command as keyof typeof templates]
					: undefined;
				const objective = template ? rest.join(" ") : args.trim();
				if (!objective) throw new Error(`Usage: /swarm ${command} <objective>`);
				const { coordinatorModel, modelPool } = swarmPreferences(pi);
				if (coordinatorModel) {
					const model = resolveAgentModel(ctx, coordinatorModel);
					if ((model.id !== ctx.model?.id || model.provider !== ctx.model.provider) && !(await pi.setModel(model)))
						throw new Error(`Cannot switch Swarm coordinator to ${model.provider}/${model.id}`);
				}
				controls.startGoal(objective, board, ctx);
				const guide = ["swarm", "swarm-sizing", "swarm-coordination", "swarm-pane"] as const;
				const preferences = modelPool
					? `Model pool preferences for member selection only (check swarm action models for current IDs):\n${modelPool}\n\n`
					: "";
				pi.sendUserMessage(
					`${guide.map(swarmInstructions).join("\n\n")}\n\n${preferences}${template ?? ""}\nObjective: ${objective}`,
					{ deliverAs: "steer" },
				);
				return;
			}
			const pane = new SwarmPane(board.directory);
			let leaf: string | null | undefined;
			let tasks: TaskRecord[] = [];
			const work = () => {
				// A timer redraw should not clone the session's task ledger every second.
				const current = ctx.sessionManager.getLeafId();
				if (current !== leaf) {
					tasks = readTaskState(ctx.sessionManager).tasks;
					leaf = current;
				}
				return { tasks, items: sessionWorkItems(ctx.sessionManager) };
			};
			const snapshot = () => {
				return {
					pane,
					work,
					posts: board.allPosts(),
					members: swarmMembers(board, controls.records).map((member) =>
						member.role === "coordinator" ? { ...member, status: ctx.isIdle() ? "waiting" : "working" } : member,
					),
					objective: controls.objective(),
					goal: controls.goal(),
					targets: board.targets.bind(board),
				};
			};
			if (ctx.mode === "tui" && ctx.hasUI) {
				await ctx.ui.custom<void>((ui, _theme, _keys, done) => new SwarmView(ui, snapshot, done, tab as SwarmTab), {
					overlay: true,
					overlayOptions: { width: "100%", maxHeight: "100%", margin: 0 },
				});
				return;
			}
			const state = snapshot();
			const members = state.members.map((m) => `${m.name} · ${m.status} · read #${m.last_read_seq}`);
			const posts = board
				.recent(20)
				.map((post) => `#${post.seq} ${post.agent}: ${truncateMiddle(post.text, 500).content}`);
			ctx.ui.notify([...members, ...posts].join("\n"), "info");
		},
	});
}
