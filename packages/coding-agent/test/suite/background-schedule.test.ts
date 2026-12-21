import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBackgroundExtension } from "../../src/extensions/background/index.ts";
import { readScheduledNotifications, type ScheduledNotification } from "../../src/extensions/background/schedule.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

let directory: string;
let harness: Harness;

function execute(name: string, args: Record<string, unknown>) {
	return harness.session
		.getToolDefinition(name)!
		.execute(
			`test-${name}`,
			args,
			undefined,
			undefined,
			harness.session.extensionRunner.createToolContext(`test-${name}`, undefined),
		);
}

async function createSchedule(message = "Review the scheduled report") {
	const result = await execute("schedule_create", {
		description: "Daily report reminder",
		cron: "* * * * *",
		message,
	});
	return (result.details as { schedule: ScheduledNotification; nextRun: string }).schedule;
}

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "pie-background-schedule-test-"));
	harness = await createHarness({ extensionFactories: [createBackgroundExtension({ agentDir: directory })] });
	await harness.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext() });
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-01-01T00:00:30"));
});

afterEach(async () => {
	await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	harness.cleanup();
	vi.useRealTimers();
	await rm(directory, { recursive: true, force: true });
});

describe("background cron notifications", () => {
	it("creates a described schedule and injects its message as a triggering follow-up", async () => {
		const schedule = await createSchedule();
		expect(schedule).toMatchObject({
			description: "Daily report reminder",
			cron: "* * * * *",
			status: "scheduled",
		});
		expect(readScheduledNotifications(harness.sessionManager)).toEqual([schedule]);
		harness.setResponses([fauxAssistantMessage("Scheduled report reviewed")]);

		await vi.advanceTimersByTimeAsync(30_000);
		await harness.session.waitForIdle();

		const notifications = harness.session.messages.filter(
			(message) => message.role === "custom" && message.customType === "pie.scheduled-notification",
		);
		expect(notifications).toHaveLength(1);
		const notification = notifications[0];
		if (notification?.role !== "custom") throw new Error("Missing scheduled notification");
		expect(notification.content).toContain("Daily report reminder");
		expect(notification.content).toContain("Review the scheduled report");
		expect(harness.session.getLastAssistantText()).toBe("Scheduled report reviewed");

		harness.setResponses([fauxAssistantMessage("Second scheduled report reviewed")]);
		await vi.advanceTimersByTimeAsync(60_000);
		await harness.session.waitForIdle();
		expect(
			harness.session.messages.filter(
				(message) => message.role === "custom" && message.customType === "pie.scheduled-notification",
			),
		).toHaveLength(2);
		expect(harness.session.getLastAssistantText()).toBe("Second scheduled report reviewed");
	});

	it("deletes by ID prefix, persists the deletion, and stops future injection", async () => {
		const schedule = await createSchedule();
		const result = await execute("schedule_delete", { scheduleId: schedule.id.slice(0, 12) });
		expect(result.details).toMatchObject({ deleted: { id: schedule.id } });
		expect(readScheduledNotifications(harness.sessionManager)).toEqual([]);

		await vi.advanceTimersByTimeAsync(60_000);
		expect(
			harness.session.messages.some(
				(message) => message.role === "custom" && message.customType === "pie.scheduled-notification",
			),
		).toBe(false);
	});

	it("restores a persisted schedule after reload without replaying a missed occurrence", async () => {
		await createSchedule();
		await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(
			harness.session.messages.some(
				(message) => message.role === "custom" && message.customType === "pie.scheduled-notification",
			),
		).toBe(false);

		await harness.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
		harness.setResponses([fauxAssistantMessage("Restored schedule ran")]);
		await vi.advanceTimersByTimeAsync(30_000);
		await harness.session.waitForIdle();
		expect(
			harness.session.messages.filter(
				(message) => message.role === "custom" && message.customType === "pie.scheduled-notification",
			),
		).toHaveLength(1);
	});

	it("rejects invalid cron and whitespace-only content without persisting work", async () => {
		await expect(
			execute("schedule_create", { description: "Invalid", cron: "not cron", message: "Do work" }),
		).rejects.toThrow("Invalid cron expression");
		await expect(
			execute("schedule_create", { description: "   ", cron: "* * * * *", message: "   " }),
		).rejects.toThrow("must be nonempty");
		expect(readScheduledNotifications(harness.sessionManager)).toEqual([]);
	});
});
