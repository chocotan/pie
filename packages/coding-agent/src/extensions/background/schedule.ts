// Session-owned cron notifications with durable configuration and in-process timers.
import { randomUUID } from "node:crypto";
import { Cron } from "croner";
import { type Static, Type } from "typebox";
import { Compile } from "typebox/compile";
import type { ReadonlySessionManager } from "../../core/session-manager.ts";

export const SCHEDULE_STATE_ENTRY = "pie.background-schedules";

const scheduleSchema = Type.Object({
	id: Type.String(),
	description: Type.String({ minLength: 1, maxLength: 400 }),
	cron: Type.String({ minLength: 1, maxLength: 100 }),
	message: Type.String({ minLength: 1, maxLength: 4000 }),
	status: Type.Literal("scheduled"),
	startedAt: Type.Number(),
	nextRunAt: Type.Number(),
});
const stateSchema = Compile(Type.Object({ schedules: Type.Array(scheduleSchema) }));

export type ScheduledNotification = Static<typeof scheduleSchema>;
export type ScheduleInput = Pick<ScheduledNotification, "description" | "cron" | "message">;

interface ScheduleOptions {
	onChange: () => void;
	onTrigger: (schedule: ScheduledNotification) => void;
	onError: (error: unknown) => void;
}

/** Restore only the latest valid schedule snapshot from the active session branch. */
export function readScheduledNotifications(sessionManager: ReadonlySessionManager): ScheduledNotification[] {
	const branch = sessionManager.getBranch();
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry?.type === "custom" && entry.customType === SCHEDULE_STATE_ENTRY) {
			return stateSchema.Check(entry.data) ? entry.data.schedules : [];
		}
	}
	return [];
}

/** Owns cron timers for one session activation; persisted files never own a live timer. */
export class ScheduleRegistry {
	private readonly options: ScheduleOptions;
	private readonly schedules = new Map<string, ScheduledNotification>();
	private readonly jobs = new Map<string, Cron>();

	constructor(options: ScheduleOptions) {
		this.options = options;
	}

	list(): ScheduledNotification[] {
		return [...this.schedules.values()].map((schedule) => ({ ...schedule }));
	}

	resolve(id: string): ScheduledNotification {
		const exact = this.schedules.get(id);
		if (exact) return { ...exact };
		const matches = [...this.schedules.values()].filter((schedule) => schedule.id.startsWith(id));
		if (matches.length !== 1)
			throw new Error(matches.length ? `Ambiguous schedule ID: ${id}` : `Unknown schedule: ${id}`);
		return { ...matches[0] };
	}

	create(input: ScheduleInput): ScheduledNotification {
		const description = input.description.trim();
		const cron = input.cron.trim();
		const message = input.message.trim();
		// Schema-checked tool arguments may still be whitespace-only.
		if (!description || !message) throw new Error("Schedule description and message must be nonempty");
		const validation = Cron.validate(cron, { mode: "5-part" });
		if (!validation.valid) throw new Error(`Invalid cron expression: ${validation.message}`);
		const schedule: ScheduledNotification = {
			id: `c${randomUUID().replaceAll("-", "")}`,
			description,
			cron,
			message,
			status: "scheduled",
			startedAt: Date.now(),
			nextRunAt: 0,
		};
		const job = this.arm(schedule);
		this.schedules.set(schedule.id, schedule);
		this.jobs.set(schedule.id, job);
		this.options.onChange();
		return { ...schedule };
	}

	restore(schedules: readonly ScheduledNotification[]): void {
		this.stopTimers();
		this.schedules.clear();
		for (const saved of schedules) {
			const schedule = { ...saved, status: "scheduled" as const };
			try {
				const job = this.arm(schedule);
				this.schedules.set(schedule.id, schedule);
				this.jobs.set(schedule.id, job);
			} catch (error) {
				this.options.onError(error);
			}
		}
		this.options.onChange();
	}

	delete(id: string): ScheduledNotification {
		const schedule = this.resolve(id);
		this.jobs.get(schedule.id)?.stop();
		this.jobs.delete(schedule.id);
		this.schedules.delete(schedule.id);
		this.options.onChange();
		return schedule;
	}

	shutdown(): void {
		this.stopTimers();
		this.jobs.clear();
		this.schedules.clear();
	}

	private arm(schedule: ScheduledNotification): Cron {
		const job = new Cron(
			schedule.cron,
			{
				mode: "5-part",
				unref: true,
				catch: (error) => this.options.onError(error),
			},
			() => {
				const current = this.schedules.get(schedule.id);
				if (!current) return;
				current.nextRunAt = job.nextRun(new Date())?.getTime() ?? current.nextRunAt;
				this.options.onChange();
				this.options.onTrigger({ ...current });
			},
		);
		const next = job.nextRun();
		if (next === null) {
			job.stop();
			throw new Error(`Cron expression has no future occurrence: ${schedule.cron}`);
		}
		schedule.nextRunAt = next.getTime();
		return job;
	}

	private stopTimers(): void {
		for (const job of this.jobs.values()) job.stop();
		this.jobs.clear();
	}
}
