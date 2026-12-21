import { type Static, Type } from "typebox";
import { getAgentDir } from "../../config.ts";
import { StringEnum } from "../../core/extensions/pi-ai-extension-view.ts";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionFactory,
	ExtensionToolContext,
} from "../../core/extensions/types.ts";
import { normalizePath } from "../../utils/paths.ts";
import { getPowerShellConfig, getShellConfig } from "../../utils/shell.ts";
import { readTaskState, TASK_RUN_EVENT } from "../tasks/index.ts";
import { clearWorkPanel, showWorkPanel, updateWorkPanel } from "../work-panel.ts";
import {
	BACKGROUND_ACTIVITY_EVENT,
	BackgroundRegistry,
	type BackgroundTask,
	MAX_LOG_BYTES,
	readTaskLogs,
	sortBackgroundTasks,
} from "./registry.ts";
import { renderBackgroundCompletion } from "./renderers.ts";
import {
	readScheduledNotifications,
	SCHEDULE_STATE_ENTRY,
	type ScheduledNotification,
	ScheduleRegistry,
} from "./schedule.ts";
import { BackgroundDetailView } from "./view.ts";

const runSchema = Type.Object({
	command: Type.String({ minLength: 1 }),
	name: Type.String({ minLength: 1, maxLength: 80, description: "Short task name" }),
	description: Type.Optional(Type.String({ maxLength: 400, description: "Purpose shown as the primary panel label" })),
	shell: Type.Optional(
		StringEnum(["bash", "powershell"] as const, {
			description: "Use the same syntax as this Pie shell tool; defaults to bash",
		}),
	),
	timeoutSeconds: Type.Number({
		minimum: 0,
		maximum: 2_147_483.647,
		description: "Maximum runtime in seconds. Set 0 for no timeout.",
	}),
	notifyOnCompletion: Type.Optional(Type.Boolean({ default: true })),
	triggerOnCompletion: Type.Optional(Type.Boolean({ default: true })),
	taskId: Type.Optional(
		Type.String({ description: "Link this job to a pending task; the task status follows the job" }),
	),
});

/** Replacements can carry sandbox/remote behavior for which no background spawn adapter exists. */
export function assertLocalShell(pi: ExtensionAPI, ctx: ExtensionToolContext, shell: "bash" | "powershell"): void {
	const tools = pi.getAllTools();
	const replaced = tools.find(
		(tool) => ["bash", "powershell"].includes(tool.name) && tool.sourceInfo.path !== `builtin:${tool.name}`,
	);
	if (replaced)
		throw new Error(
			`bg_run is unavailable while ${replaced.name} is replaced; a background execution adapter is required`,
		);
	if (!pi.getActiveTools().includes(shell) || !ctx.tools.some((tool) => tool.name === shell))
		throw new Error(`bg_run requires the active, callable ${shell} tool`);
	if (!tools.some((tool) => tool.name === shell && tool.sourceInfo.path === `builtin:${shell}`))
		throw new Error(`bg_run requires Pie's local ${shell} tool`);
}

export function createBackgroundExtension(options: { agentDir?: string } = {}): ExtensionFactory {
	return (pi) => {
		pi.registerMessageRenderer("background-task-notification", renderBackgroundCompletion);
		let registry: BackgroundRegistry | undefined;
		let schedules: ScheduleRegistry | undefined;
		let context: ExtensionContext | undefined;
		let closeDetail: (() => void) | undefined;
		const taskLinks = new Map<string, { taskId: string; owner: string }>();
		const report = (error: unknown) => context?.ui.notify(`Background tasks: ${String(error)}`, "error");
		const current = (ctx: ExtensionContext): BackgroundRegistry => {
			if (!registry || ctx.sessionManager.getSessionId() !== context?.sessionManager.getSessionId())
				throw new Error("Background task session is not active");
			return registry;
		};
		const currentSchedules = (ctx: ExtensionContext): ScheduleRegistry => {
			if (!schedules || ctx.sessionManager.getSessionId() !== context?.sessionManager.getSessionId())
				throw new Error("Background task session is not active");
			return schedules;
		};
		const persistSchedules = (owner: ScheduleRegistry, before: ScheduledNotification[]) => {
			try {
				pi.appendEntry(SCHEDULE_STATE_ENTRY, { schedules: owner.list() });
			} catch (error) {
				owner.restore(before);
				throw error;
			}
		};
		const result = (value: unknown) => ({
			content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
			details: value,
		});
		const detail = async (task: BackgroundTask, ctx: ExtensionContext) => {
			const owner = current(ctx);
			if (!ctx.hasUI || ctx.mode !== "tui") {
				const logs = await readTaskLogs(owner.resolve(task.id));
				pi.sendMessage({
					customType: "pie.background-detail",
					content: `${task.description}\n${logs.text}`,
					display: true,
				});
				return;
			}
			if (closeDetail) return;
			try {
				await ctx.ui.custom<void>(
					(tui, _theme, _keys, done) => {
						closeDetail = () => done();
						return new BackgroundDetailView(tui, () => owner.resolve(task.id), closeDetail);
					},
					{ overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", margin: 0 } },
				);
			} finally {
				closeDetail = undefined;
			}
		};
		const all = async (ctx: ExtensionContext) => {
			const items = [
				...sortBackgroundTasks(current(ctx).list()).map((record) => ({ kind: "shell" as const, record })),
				...currentSchedules(ctx)
					.list()
					.map((record) => ({ kind: "schedule" as const, record })),
			].sort((a, b) => b.record.startedAt - a.record.startedAt);
			if (!ctx.hasUI) {
				pi.sendMessage({
					customType: "pie.background-list",
					content: JSON.stringify(items, null, 2),
					display: true,
				});
				return;
			}
			if (!items.length) {
				ctx.ui.notify("No background work", "info");
				return;
			}
			const labels = items.map(
				(item) =>
					`${item.kind === "shell" ? "BG" : "Cron"} · ${item.record.description} · ${item.record.status} · ${item.record.id}`,
			);
			const selected = await ctx.ui.select("Background tasks", labels);
			const item = items[labels.indexOf(selected ?? "")];
			if (item?.kind === "shell") await detail(item.record, ctx);
			if (item?.kind === "schedule") scheduleDetail(item.record, ctx);
		};
		const refresh = () => {
			if (!context || !registry) return;
			const ctx = context;
			updateWorkPanel(
				"shell",
				registry.list().map((record) => ({
					kind: "shell",
					record,
					open: () => void detail(record, ctx).catch(report),
					select: () => void detail(record, ctx).catch(report),
				})),
				ctx,
			);
		};
		const scheduleDetail = (schedule: ScheduledNotification, ctx: ExtensionContext) => {
			const current = currentSchedules(ctx).resolve(schedule.id);
			const next = new Date(current.nextRunAt).toLocaleString();
			ctx.ui.notify(`${current.description} · ${current.cron} · next ${next}`, "info");
		};
		const refreshSchedules = () => {
			if (!context || !schedules) return;
			const ctx = context;
			updateWorkPanel(
				"schedule",
				schedules.list().map((record) => ({
					kind: "schedule",
					record,
					open: () => scheduleDetail(record, ctx),
					select: () => scheduleDetail(record, ctx),
				})),
				ctx,
			);
		};
		pi.on("session_start", async (_event, ctx) => {
			await registry?.shutdown();
			schedules?.shutdown();
			taskLinks.clear();
			context = ctx;
			registry = new BackgroundRegistry({
				agentDir: options.agentDir ?? getAgentDir(),
				sessionId: ctx.sessionManager.getSessionId(),
				onChange: () => {
					refresh();
					const running = registry?.list().filter((task) => task.status === "running").length ?? 0;
					pi.events.emit(BACKGROUND_ACTIVITY_EVENT, { running });
				},
				onError: report,
				onStall: (task, idleSeconds) => {
					const details = {
						taskId: task.id,
						description: task.description,
						idleSeconds,
						bytesWritten: task.bytesWritten,
					};
					const content = `Background job ${task.id} has produced no stdout or stderr for ${idleSeconds} seconds. It is still running. Inspect its status or logs with bg_status or bg_logs, then decide whether to keep it running, stop it, or continue independent work.\n${JSON.stringify(details)}`;
					const busy = !ctx.isIdle();
					pi.sendMessage(
						{ customType: "pie.background-stalled", content, display: true, details },
						{ deliverAs: "followUp", triggerTurn: task.notifyOnCompletion && task.triggerOnCompletion },
					);
					if (busy && ctx.hasUI)
						ctx.ui.notify(`Background job ${task.name} has been silent for ${idleSeconds}s.`, "warning");
				},
				onCompletion: (task) => {
					const link = taskLinks.get(task.id);
					if (link) {
						taskLinks.delete(task.id);
						pi.events.emit(TASK_RUN_EVENT, {
							taskId: link.taskId,
							status: task.status === "completed" ? "completed" : "pending",
							owner: link.owner,
						});
					}
					pi.sendMessage(
						{
							customType: "background-task-notification",
							display: true,
							details: task,
							content: `<background-task-notification>\n${JSON.stringify({ taskId: task.id, description: task.description, status: task.status, exitCode: task.exitCode, error: task.error, outputPath: task.outputPath })}\nTask finished and output is closed. Any persistence or cleanup error is included above. Use bg_logs only if output is needed; do not poll bg_status to reconfirm.\n</background-task-notification>`,
						},
						{ deliverAs: "steer", triggerTurn: task.triggerOnCompletion },
					);
				},
			});
			refresh();
			schedules = new ScheduleRegistry({
				onChange: refreshSchedules,
				onError: report,
				onTrigger: (schedule) => {
					if (context !== ctx) return;
					pi.sendMessage(
						{
							customType: "pie.scheduled-notification",
							display: true,
							details: schedule,
							content: `<scheduled-notification>\n${JSON.stringify({ id: schedule.id, description: schedule.description, cron: schedule.cron })}\n${schedule.message}\n</scheduled-notification>`,
						},
						{ deliverAs: "followUp", triggerTurn: true },
					);
				},
			});
			schedules.restore(readScheduledNotifications(ctx.sessionManager));
		});
		pi.on("session_tree", (_event, ctx) => {
			schedules?.restore(readScheduledNotifications(ctx.sessionManager));
		});
		pi.on("session_shutdown", async () => {
			closeDetail?.();
			if (context) {
				clearWorkPanel("shell", context);
				clearWorkPanel("schedule", context);
			}
			context = undefined;
			schedules?.shutdown();
			schedules = undefined;
			await registry?.shutdown();
		});
		pi.registerTool({
			name: "bg_run",
			label: "Background shell",
			parameters: runSchema,
			executionMode: "sequential",
			description:
				"Start a background shell command and return its ID, PID and log path immediately. Output is capped at 20MiB; exceeding the cap stops the process tree. Uses Pie's Bash/PowerShell policy. Requires a TUI or RPC session. Shell replacements require an adapter and are rejected.",
			promptSnippet: "Start a long-running background shell command",
			promptGuidelines: [
				"Completion notifications and steering turns are enabled by default. After bg_run continue independent work or end your turn; do not poll or sleep waiting. Use bg_status/bg_logs only for deliberate inspection. All tasks stop on session shutdown or reload.",
				"Pass taskId to keep a linked task's status in step with the job instead of updating it by hand.",
			],
			async execute(_id, args: Static<typeof runSchema>, signal, _update, ctx) {
				if (ctx.mode !== "tui" && ctx.mode !== "rpc")
					throw new Error("Background shell tasks require a persistent TUI or RPC session");
				if (args.taskId) {
					const state = readTaskState(ctx.sessionManager);
					const task = state.tasks.find((item) => item.id === args.taskId);
					if (!task) throw new Error(`Unknown task: ${args.taskId}`);
					if (task.status !== "pending")
						throw new Error(`Task ${args.taskId} must be pending to link a job (it is ${task.status})`);
					const blocked = task.blockedBy.filter(
						(id) => state.tasks.find((item) => item.id === id)?.status !== "completed",
					);
					if (blocked.length) throw new Error(`Task ${args.taskId} is blocked by ${blocked.join(", ")}`);
				}
				const shellName = args.shell ?? "bash";
				assertLocalShell(pi, ctx, shellName);
				const settings = pi.getSettings();
				const shell =
					shellName === "powershell"
						? getPowerShellConfig()
						: getShellConfig(settings.shellPath ? normalizePath(settings.shellPath) : undefined);
				const prefix =
					shellName === "bash"
						? settings.shellCommandPrefix
						: "try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}";
				const task = await current(ctx).start(
					prefix ? `${prefix}\n${args.command}` : args.command,
					ctx.cwd,
					shell,
					args,
					signal,
				);
				if (args.taskId) {
					const owner = `bg:${task.id}`;
					try {
						pi.events.emit(TASK_RUN_EVENT, { taskId: args.taskId, status: "in_progress", owner });
						taskLinks.set(task.id, { taskId: args.taskId, owner });
					} catch (error) {
						await current(ctx)
							.stop(task.id)
							.catch(() => {});
						throw error;
					}
				}
				return result({
					task,
					guidance: task.notifyOnCompletion
						? task.triggerOnCompletion
							? "Completion will notify and steer an active run or start a turn when idle; do not poll."
							: "Completion will notify without starting a turn."
						: "Completion notifications are disabled; inspect deliberately with bg_status/bg_logs.",
				});
			},
		});
		pi.registerTool({
			name: "bg_status",
			label: "Background status",
			parameters: Type.Object({ taskId: Type.Optional(Type.String()) }),
			description:
				"Inspect one background shell task by ID/prefix, or list this session's active/recent tasks. This is not a waiting primitive.",
			annotations: { readOnlyHint: true },
			async execute(_id, args, _signal, _update, ctx) {
				const owner = current(ctx);
				return result(args.taskId ? owner.resolve(args.taskId) : sortBackgroundTasks(owner.list()));
			},
		});
		pi.registerTool({
			name: "bg_logs",
			label: "Background logs",
			parameters: Type.Object({
				taskId: Type.String(),
				maxBytes: Type.Optional(Type.Integer({ minimum: 1, default: MAX_LOG_BYTES })),
				tail: Type.Optional(Type.Boolean({ default: true })),
			}),
			description:
				"Read an owned task's combined stdout/stderr, capped at 50KiB, from head or tail. Returns the full file path and omission metadata.",
			annotations: { readOnlyHint: true },
			async execute(_id, args, _signal, _update, ctx) {
				const task = current(ctx).resolve(args.taskId);
				const logs = await readTaskLogs(task, args.maxBytes, args.tail);
				return {
					content: [
						{
							type: "text",
							text: `${logs.text || "(no output yet)"}\n\n[${logs.bytesRead}/${logs.totalBytes} bytes${logs.truncated ? "; truncated" : ""}. Full output: ${task.outputPath}]`,
						},
					],
					details: { task, ...logs },
				};
			},
		});
		pi.registerTool({
			name: "bg_kill",
			label: "Stop background shell",
			parameters: Type.Object({ taskId: Type.String() }),
			executionMode: "sequential",
			description:
				"Stop an owned running background shell process tree (TERM, then force if needed), close logs, and save its terminal state. Errors if already terminal.",
			async execute(_id, args, _signal, _update, ctx) {
				return result(await current(ctx).stop(args.taskId));
			},
		});
		pi.registerTool({
			name: "schedule_create",
			label: "Schedule notification",
			parameters: Type.Object({
				description: Type.String({ minLength: 1, maxLength: 400 }),
				cron: Type.String({ minLength: 1, maxLength: 100, description: "Standard five-field crontab expression" }),
				message: Type.String({
					minLength: 1,
					maxLength: 4000,
					description: "Message injected when the schedule triggers",
				}),
			}),
			executionMode: "sequential",
			description:
				"Create a session-owned cron notification with a description and injected message. Uses local time and standard five-field crontab syntax. The schedule persists across reloads; missed occurrences while Pie is not running are not replayed.",
			promptSnippet: "Create a cron-triggered notification",
			promptGuidelines: [
				"Use schedule_create only when the user asks for a recurring notification or agent prompt; the trigger starts a turn when idle and queues a follow-up while busy.",
			],
			async execute(_id, args, _signal, _update, ctx) {
				if (ctx.mode !== "tui" && ctx.mode !== "rpc")
					throw new Error("Scheduled notifications require a persistent TUI or RPC session");
				const owner = currentSchedules(ctx);
				const before = owner.list();
				const schedule = owner.create(args);
				persistSchedules(owner, before);
				return result({
					schedule,
					nextRun: new Date(schedule.nextRunAt).toISOString(),
					guidance:
						"The message will trigger a turn when idle or queue as a follow-up while busy; use schedule_delete with its ID to cancel.",
				});
			},
		});
		pi.registerTool({
			name: "schedule_delete",
			label: "Delete scheduled notification",
			parameters: Type.Object({ scheduleId: Type.String({ minLength: 1 }) }),
			executionMode: "sequential",
			description: "Delete one of this session's scheduled notifications by ID or unambiguous ID prefix.",
			async execute(_id, args, _signal, _update, ctx) {
				if (ctx.mode !== "tui" && ctx.mode !== "rpc")
					throw new Error("Scheduled notifications require a persistent TUI or RPC session");
				const owner = currentSchedules(ctx);
				const before = owner.list();
				const schedule = owner.delete(args.scheduleId);
				persistSchedules(owner, before);
				return result({ deleted: schedule });
			},
		});
		pi.registerCommand("jobs", {
			description: "Show background work and output",
			async handler(args, ctx) {
				showWorkPanel(ctx);
				refresh();
				if (args.trim()) await detail(current(ctx).resolve(args.trim()), ctx);
				else await all(ctx);
			},
		});
	};
}
export default createBackgroundExtension();
