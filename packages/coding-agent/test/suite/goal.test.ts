import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EventBus } from "../../src/core/event-bus.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { BACKGROUND_ACTIVITY_EVENT } from "../../src/extensions/background/registry.ts";
import goalPlugin, {
	createGoalExtension,
	GOAL_CHANGED_EVENT,
	GOAL_ROUND_MESSAGE,
	type GoalExtensionOptions,
	readGoalState,
} from "../../src/extensions/goal/index.ts";
import { SUBAGENT_ENTRY } from "../../src/extensions/subagents/index.ts";
import { createHarness, createTestUiContext, getMessageText, getToolResult, type Harness } from "./harness.ts";

const call = (name: string, args: Parameters<typeof fauxToolCall>[1] = {}) =>
	fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

describe("DSH-style goal extension", () => {
	const harnesses: Harness[] = [];

	afterEach(async () => {
		while (harnesses.length) {
			const h = harnesses.pop()!;
			await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			h.cleanup();
		}
	});

	async function setup(options: { sessionManager?: SessionManager; goalOptions?: GoalExtensionOptions } = {}) {
		const notify = vi.fn();
		const confirm = vi.fn(async () => {
			throw new Error("Goal must never open a confirmation dialog");
		});
		const select = vi.fn(async () => {
			throw new Error("Goal must never open a selection dialog");
		});
		let events!: EventBus;
		const harness = await createHarness({
			extensionFactories: [
				options.goalOptions ? createGoalExtension(options.goalOptions) : goalPlugin,
				(pi) => {
					events = pi.events;
				},
			],
			sessionManager: options.sessionManager ?? SessionManager.inMemory(),
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({ notify, confirm, select }),
		});
		return {
			harness,
			events,
			notify,
			confirm,
			select,
			goal: () => readGoalState(harness.sessionManager),
			rounds: () =>
				harness.sessionManager
					.getBranch()
					.filter((entry) => entry.type === "custom_message" && entry.customType === GOAL_ROUND_MESSAGE),
		};
	}

	it("registers only DSH tools (get_goal, create_goal, update_goal) and never opens approval dialogs", async () => {
		const { harness, goal, rounds, confirm, select } = await setup();
		expect(harness.session.getToolDefinition("get_goal")).toBeDefined();
		expect(harness.session.getToolDefinition("create_goal")).toBeDefined();
		expect(harness.session.getToolDefinition("update_goal")).toBeDefined();
		expect(harness.session.getToolDefinition("GoalPlan")).toBeUndefined();
		expect(harness.session.getToolDefinition("GoalClarify")).toBeUndefined();
		expect(harness.session.getToolDefinition("GoalPropose")).toBeUndefined();

		harness.setResponses([
			call("create_goal", { objective: "Migrate the store and run tests", max_goal_rounds: 5 }),
			fauxAssistantMessage("Created goal and started work."),
			() => {
				const current = goal()!;
				return call("update_goal", {
					goal_id: current.id,
					revision: current.revision,
					action: "complete",
				});
			},
			fauxAssistantMessage("Migration complete and verified."),
		]);

		await harness.session.prompt("Please migrate the store and run all tests.");
		expect(goal()).toMatchObject({
			objective: "Migrate the store and run tests",
			phase: "complete",
			roundsStarted: 1,
			maxGoalRounds: 5,
		});
		expect(rounds()).toHaveLength(1);
		expect(confirm).not.toHaveBeenCalled();
		expect(select).not.toHaveBeenCalled();
	});

	it("injects <goal_complete> wrap-up context after autonomous round completes", async () => {
		const { harness, goal } = await setup();
		let wrapupPrompt = "";
		harness.setResponses([
			call("create_goal", { objective: "Ship docs", max_goal_rounds: 4 }),
			fauxAssistantMessage("Started."),
			() => {
				const current = goal()!;
				return call("update_goal", { goal_id: current.id, revision: current.revision, action: "complete" });
			},
			({ messages }) => {
				wrapupPrompt = messages.map(getMessageText).join("\n");
				return fauxAssistantMessage("All docs shipped.");
			},
		]);

		await harness.session.prompt("Ship the docs.");
		expect(wrapupPrompt).toContain("<goal_complete>");
		expect(wrapupPrompt).toContain("Ship docs");
		expect(goal()?.phase).toBe("complete");
	});

	it("enforces blockedAfterConsecutiveRounds in automatic rounds and injects <goal_blocked> wrap-up", async () => {
		const { harness, goal, rounds } = await setup({ goalOptions: { blockedAfterConsecutiveRounds: 2 } });
		let wrapupPrompt = "";
		harness.setResponses([
			call("create_goal", { objective: "Deploy build", max_goal_rounds: 5 }),
			fauxAssistantMessage("Working."),
			// Round 1: blocked rejected because roundsStarted (1) < 2
			() => {
				const current = goal()!;
				return call("update_goal", {
					goal_id: current.id,
					revision: current.revision,
					action: "blocked",
					blocked_reason: "Missing credentials",
				});
			},
			fauxAssistantMessage("Will retry in next round."),
			// Round 2: blocked accepted because roundsStarted (2) >= 2
			() => {
				const current = goal()!;
				return call("update_goal", {
					goal_id: current.id,
					revision: current.revision,
					action: "blocked",
					blocked_reason: "Missing credentials",
				});
			},
			({ messages }) => {
				wrapupPrompt = messages.map(getMessageText).join("\n");
				return fauxAssistantMessage("Blocked on missing credentials.");
			},
		]);

		await harness.session.prompt("Deploy the build.");
		expect(rounds()).toHaveLength(2);
		expect(goal()).toMatchObject({
			phase: "blocked",
			roundsStarted: 2,
			blockedReason: { code: "model-reported", message: "Missing credentials" },
		});
		expect(wrapupPrompt).toContain("<goal_blocked>");
		expect(wrapupPrompt).toContain("Missing credentials");
	});

	it("blocks the goal with code round-limit when maxGoalRounds is exhausted", async () => {
		const { harness, goal, rounds } = await setup({ goalOptions: { defaultMaxGoalRounds: 2 } });
		harness.setResponses([
			call("create_goal", { objective: "Long investigation" }),
			fauxAssistantMessage("Initial pass."),
			fauxAssistantMessage("Round 1 pass."),
			fauxAssistantMessage("Round 2 pass."),
			fauxAssistantMessage("Unexpected round 3."),
		]);

		await harness.session.prompt("Run a long investigation.");
		expect(rounds()).toHaveLength(2);
		expect(goal()).toMatchObject({
			phase: "blocked",
			roundsStarted: 2,
			maxGoalRounds: 2,
			blockedReason: { code: "round-limit" },
		});
		expect(harness.faux.state.callCount).toBe(4);
	});

	it("forbids create_goal, edit, pause, and resume during automatic goal rounds (direct human required)", async () => {
		const { harness, goal } = await setup();
		let roundErrors: string[] = [];
		harness.setResponses([
			call("create_goal", { objective: "Original objective", max_goal_rounds: 3 }),
			fauxAssistantMessage("Created."),
			// In Round 1, attempt edit, pause, create_goal -> all must fail
			() => {
				const current = goal()!;
				return fauxAssistantMessage(
					[
						fauxToolCall("update_goal", {
							goal_id: current.id,
							revision: current.revision,
							action: "edit",
							objective: "Mutated",
						}),
						fauxToolCall("update_goal", {
							goal_id: current.id,
							revision: current.revision,
							action: "pause",
						}),
						fauxToolCall("create_goal", { objective: "Replacement" }),
					],
					{ stopReason: "toolUse" },
				);
			},
			() => {
				roundErrors = harness.session.messages
					.filter((m) => m.role === "toolResult" && m.isError)
					.map((m) => getMessageText(m));
				const current = goal()!;
				return call("update_goal", { goal_id: current.id, revision: current.revision, action: "complete" });
			},
			fauxAssistantMessage("Done."),
		]);

		await harness.session.prompt("Start the work.");
		expect(roundErrors).toHaveLength(3);
		expect(roundErrors.every((text) => text.includes("direct human turn"))).toBe(true);
		expect(goal()?.objective).toBe("Original objective");
		expect(goal()?.phase).toBe("complete");
	});

	it("allows direct human turn to pause and rejects model update_goal resume on a durably paused goal", async () => {
		const { harness, goal, rounds } = await setup();
		harness.setResponses([
			call("create_goal", { objective: "Long refactor", max_goal_rounds: 5 }),
			fauxAssistantMessage("Started."),
			() => {
				const current = goal()!;
				return call("update_goal", { goal_id: current.id, revision: current.revision, action: "complete" });
			},
			fauxAssistantMessage("Done."),
		]);
		// Test direct-human pause instead:
		harness.setResponses([
			call("create_goal", { objective: "Long refactor", max_goal_rounds: 5 }),
			() => {
				const current = goal()!;
				return call("update_goal", { goal_id: current.id, revision: current.revision, action: "pause" });
			},
			fauxAssistantMessage("Paused as requested."),
		]);
		await harness.session.prompt("Start refactor then pause immediately.");
		expect(goal()?.phase).toBe("paused");
		expect(rounds()).toHaveLength(0);

		// Model attempts update_goal(resume) on paused goal -> rejected with GOAL_TOOL_RESUME_PAUSED
		harness.setResponses([
			() => {
				const current = goal()!;
				return call("update_goal", { goal_id: current.id, revision: current.revision, action: "resume" });
			},
			fauxAssistantMessage("Please run /goal resume."),
		]);
		await harness.session.prompt("Continue the paused goal.");
		const res = getToolResult(harness, "update_goal");
		expect(res.isError).toBe(true);
		expect(getMessageText(res)).toContain("the model cannot resume a paused goal");
		expect(goal()?.phase).toBe("paused");
		expect(rounds()).toHaveLength(0);
	});

	it("starts disarmed on restored/reloaded sessions and lets direct human rearm an active disarmed goal via update_goal resume", async () => {
		const manager = SessionManager.inMemory();
		const first = await setup({ sessionManager: manager, goalOptions: { driveOnCommand: false } });
		first.harness.setResponses([
			call("create_goal", { objective: "Multi-session task", max_goal_rounds: 4 }),
			fauxAssistantMessage("Initial work."),
			() => {
				// Simulate aborting/ending before completion by stopping via error on round 1
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "Network blip" });
			},
		]);
		await first.harness.session.prompt("Begin task");
		expect(first.goal()).toMatchObject({ phase: "active", roundsStarted: 1 });

		// Fresh session instance over same branch: must start disarmed, so asking a question triggers 0 rounds
		const second = await setup({ sessionManager: manager });
		second.harness.setResponses([fauxAssistantMessage("Status is active and disarmed.")]);
		await second.harness.session.prompt("What is the status?");
		expect(second.rounds()).toHaveLength(1); // still only the old round 1
		expect(second.harness.faux.state.callCount).toBe(1);

		// Human asks to continue -> model calls update_goal(resume) to rearm active disarmed goal
		second.harness.setResponses([
			() => {
				const current = second.goal()!;
				return call("update_goal", { goal_id: current.id, revision: current.revision, action: "resume" });
			},
			fauxAssistantMessage("Resumed."),
			() => {
				const current = second.goal()!;
				return call("update_goal", { goal_id: current.id, revision: current.revision, action: "complete" });
			},
			fauxAssistantMessage("All done."),
		]);
		await second.harness.session.prompt("Please continue the task.");
		expect(second.goal()).toMatchObject({ phase: "complete", roundsStarted: 2 });
		expect(second.rounds()).toHaveLength(2);
	});

	it("disarms on error and max-tokens without mutating durable active phase", async () => {
		const { harness, goal, rounds } = await setup();
		// Case 1: max-tokens (stopReason: "length") disarms
		harness.setResponses([
			call("create_goal", { objective: "Write big report", max_goal_rounds: 5 }),
			fauxAssistantMessage("Truncated output...", { stopReason: "length" }),
			fauxAssistantMessage("Unexpected round."),
		]);
		await harness.session.prompt("Write the big report.");
		expect(goal()?.phase).toBe("active");
		expect(rounds()).toHaveLength(0);
		expect(harness.faux.state.callCount).toBe(2);

		// Follow-up question does NOT resume continuation while disarmed
		harness.setResponses([fauxAssistantMessage("It truncated.")]);
		await harness.session.prompt("Did it finish?");
		expect(rounds()).toHaveLength(0);
		expect(harness.faux.state.callCount).toBe(3);

		// Case 2: re-arm and hit provider error -> disarms again
		harness.setResponses([
			() => {
				const current = goal()!;
				return call("update_goal", { goal_id: current.id, revision: current.revision, action: "resume" });
			},
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "Service down" }),
			fauxAssistantMessage("Unexpected round."),
		]);
		await harness.session.prompt("Continue the report.");
		expect(goal()?.phase).toBe("active");
		expect(rounds()).toHaveLength(0);
	});

	it("durably pauses when an automatic goal round is aborted, but only disarms when a normal turn is aborted", async () => {
		// Part A: abort during a normal human turn -> disarms only (phase remains active)
		const first = await setup();
		first.harness.setResponses([
			call("create_goal", { objective: "Abort test A", max_goal_rounds: 5 }),
			async () => {
				void first.harness.session.abort();
				return fauxAssistantMessage("Aborted mid-turn", { stopReason: "aborted" });
			},
		]);
		await first.harness.session.prompt("Start abort test A");
		expect(first.goal()?.phase).toBe("active");
		expect(first.rounds()).toHaveLength(0);
		// Confirm disarmed: next question triggers 0 rounds
		first.harness.setResponses([fauxAssistantMessage("Still active, disarmed.")]);
		await first.harness.session.prompt("Just checking.");
		expect(first.rounds()).toHaveLength(0);

		// Part B: abort during an automatic goal round -> durably paused!
		const second = await setup();
		second.harness.setResponses([
			call("create_goal", { objective: "Abort test B", max_goal_rounds: 5 }),
			fauxAssistantMessage("Finished initial turn."),
			async () => {
				void second.harness.session.abort();
				return fauxAssistantMessage("Interrupted in round 1", { stopReason: "aborted" });
			},
		]);
		await second.harness.session.prompt("Start abort test B");
		expect(second.rounds()).toHaveLength(1);
		expect(second.goal()?.phase).toBe("paused");
	});

	it("handles /goal command grammar, idle auto-drive, host /goal pause abort, and extension source rejection", async () => {
		const { harness, events, goal, rounds, notify } = await setup();
		const changedEvents: unknown[] = [];
		events.on(GOAL_CHANGED_EVENT, (ev) => changedEvents.push(ev));

		// Empty /goal shows usage
		await harness.session.prompt("/goal");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("No goal is currently set"), "info");

		// /goal <objective> creates and immediately drives Round 1 when idle
		harness.setResponses([
			() => {
				const current = goal()!;
				return call("update_goal", { goal_id: current.id, revision: current.revision, action: "complete" });
			},
			fauxAssistantMessage("Finished via /goal."),
		]);
		const settledBefore = harness.eventsOfType("agent_settled").length;
		await harness.session.prompt("/goal Build and verify the widget");
		await vi.waitFor(() => expect(harness.eventsOfType("agent_settled").length).toBe(settledBefore + 1));
		expect(goal()).toMatchObject({
			objective: "Build and verify the widget",
			phase: "complete",
			roundsStarted: 1,
		});
		expect(rounds()).toHaveLength(1);
		expect(changedEvents.length).toBeGreaterThanOrEqual(2);

		// /goal pause during an active run pauses AND aborts the live run
		harness.setResponses([
			async () => {
				await harness.session.prompt("/goal pause");
				return fauxAssistantMessage("Should be aborted");
			},
			fauxAssistantMessage("Unexpected continuation"),
		]);
		const settled2 = harness.eventsOfType("agent_settled").length;
		await harness.session.prompt("/goal Second long task");
		await vi.waitFor(() => expect(harness.eventsOfType("agent_settled").length).toBe(settled2 + 1));
		expect(goal()?.phase).toBe("paused");
		expect(rounds()).toHaveLength(2);

		// Cannot replace a paused goal with /goal <objective>; must use edit or clear
		await harness.session.prompt("/goal Third task");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("A goal is already paused"), "warning");
		expect(goal()?.objective).toBe("Second long task");

		// Extension-originated /goal command is rejected
		const errors: string[] = [];
		harness.session.extensionRunner.onError((err) => errors.push(err.error));
		await harness.session.prompt("/goal clear", { source: "extension" });
		expect(errors.some((msg) => msg.includes("direct human"))).toBe(true);
		expect(goal()).not.toBeNull();
	});

	it("waits while subagents or background shell jobs are running instead of launching a redundant goal round", async () => {
		const { harness, events: bus, goal, rounds } = await setup({ goalOptions: { driveOnCommand: false } });

		// Subagent running on branch -> 0 rounds
		harness.sessionManager.appendCustomEntry(SUBAGENT_ENTRY, { id: "sub-1", status: "running" });
		harness.setResponses([
			call("create_goal", { objective: "Wait for child", max_goal_rounds: 5 }),
			fauxAssistantMessage("Waiting on subagent."),
		]);
		await harness.session.prompt("Kick off work.");
		expect(goal()?.phase).toBe("active");
		expect(rounds()).toHaveLength(0);

		// Subagent finishes, background shell busy -> still 0 rounds
		harness.sessionManager.appendCustomEntry(SUBAGENT_ENTRY, { id: "sub-1", status: "completed" });
		bus.emit(BACKGROUND_ACTIVITY_EVENT, { running: 1 });
		harness.setResponses([fauxAssistantMessage("Waiting on background shell.")]);
		await harness.session.prompt("Check again.");
		expect(rounds()).toHaveLength(0);

		// Background shell finishes -> next turn schedules Round 1 and completes
		bus.emit(BACKGROUND_ACTIVITY_EVENT, { running: 0 });
		harness.setResponses([
			fauxAssistantMessage("Background finished."),
			() => {
				const current = goal()!;
				return call("update_goal", { goal_id: current.id, revision: current.revision, action: "complete" });
			},
			fauxAssistantMessage("Verified and complete."),
		]);
		await harness.session.prompt("Proceed.");
		expect(rounds()).toHaveLength(1);
		expect(goal()?.phase).toBe("complete");
	});

	it("rejects stale compare-and-set revisions on update_goal", async () => {
		const { harness, goal } = await setup();
		harness.setResponses([
			call("create_goal", { objective: "First", max_goal_rounds: 5 }),
			() => {
				const current = goal()!;
				return call("update_goal", {
					goal_id: current.id,
					revision: current.revision + 99,
					action: "edit",
					objective: "Stale edit",
				});
			},
			() => {
				const current = goal()!;
				return call("update_goal", {
					goal_id: current.id,
					revision: current.revision,
					action: "complete",
				});
			},
			fauxAssistantMessage("Done."),
		]);
		await harness.session.prompt("Test stale CAS.");
		const errors = harness.session.messages
			.filter((m) => m.role === "toolResult" && m.isError)
			.map((m) => getMessageText(m));
		expect(errors).toHaveLength(1);
		expect(errors[0]).toContain("stale goal ref");
		expect(goal()?.phase).toBe("complete");
	});

	it("rejects state-changing goal tools invoked outside an open turn", async () => {
		const { harness } = await setup();
		const createTool = harness.session.getToolDefinition("create_goal")!;
		await expect(
			createTool.execute(
				"direct-1",
				{ objective: "Unauthorized" },
				undefined,
				undefined,
				harness.session.extensionRunner.createToolContext("direct-1", undefined),
			),
		).rejects.toThrow("goal tools require an open model turn");
	});

	it("allows increasing max_goal_rounds on a round-limit blocked goal and then resuming", async () => {
		const { harness, goal, rounds } = await setup({ goalOptions: { defaultMaxGoalRounds: 1 } });
		harness.setResponses([
			call("create_goal", { objective: "Two-stage migration" }),
			fauxAssistantMessage("Initial work."),
			fauxAssistantMessage("Round 1 incomplete."),
		]);
		await harness.session.prompt("Start migration.");
		expect(goal()).toMatchObject({ phase: "blocked", roundsStarted: 1, maxGoalRounds: 1 });

		// Increase cap via edit and rearm via resume in a direct human turn
		harness.setResponses([
			() => {
				const current = goal()!;
				return call("update_goal", {
					goal_id: current.id,
					revision: current.revision,
					action: "edit",
					max_goal_rounds: 3,
				});
			},
			() => {
				const current = goal()!;
				return call("update_goal", {
					goal_id: current.id,
					revision: current.revision,
					action: "resume",
				});
			},
			fauxAssistantMessage("Budget expanded."),
			() => {
				const current = goal()!;
				return call("update_goal", {
					goal_id: current.id,
					revision: current.revision,
					action: "complete",
				});
			},
			fauxAssistantMessage("Migration complete."),
		]);
		await harness.session.prompt("Give it 3 rounds and continue.");
		expect(rounds()).toHaveLength(2);
		expect(goal()).toMatchObject({ phase: "complete", roundsStarted: 2, maxGoalRounds: 3 });
	});

	it("does not re-pause a goal when host /goal pause is immediately followed by /goal resume during an aborted round", async () => {
		const { harness, goal } = await setup({ goalOptions: { driveOnCommand: false } });
		harness.setResponses([
			call("create_goal", { objective: "Fence test", max_goal_rounds: 5 }),
			fauxAssistantMessage("Initial."),
			async () => {
				await harness.session.prompt("/goal pause");
				await harness.session.prompt("/goal resume");
				return fauxAssistantMessage("Aborted round", { stopReason: "aborted" });
			},
		]);
		await harness.session.prompt("Start fence test.");
		// Revision bumped on pause (rev 2) and resume (rev 3), so aborted round (rev 1) must not re-pause it.
		expect(goal()?.phase).toBe("active");
	});

	it("stays armed when an earlier boundary handler retries a transient error, and still disarms if retries give up", async () => {
		let retried = false;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_start", () => {
						pi.setNativeRetryEnabled(false);
					});
					pi.on("agent_before_settle", (event) => {
						if (event.outcome === "error" && !retried) {
							retried = true;
							return {
								entries: [
									...event.entries,
									{
										type: "custom_message" as const,
										customType: "pie.retry-retry",
										content: "Retry the previous request.",
										display: false,
									},
								],
								continue: true,
							};
						}
					});
				},
				goalPlugin,
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({ mode: "tui", uiContext: createTestUiContext() });

		const currentGoal = () => readGoalState(harness.sessionManager);
		const roundCount = () =>
			harness.sessionManager
				.getBranch()
				.filter((entry) => entry.type === "custom_message" && entry.customType === GOAL_ROUND_MESSAGE).length;

		harness.setResponses([
			call("create_goal", { objective: "Survive transient error", max_goal_rounds: 5 }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "Transient 500" }),
			fauxAssistantMessage("Recovered on retry."),
			// Round 1 runs because retry kept the goal armed; now an unretried error hits -> must disarm
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "Persistent 500" }),
			fauxAssistantMessage("Unexpected round 2."),
		]);

		await harness.session.prompt("Start resilient task.");
		expect(retried).toBe(true);
		expect(roundCount()).toBe(1);
		expect(currentGoal()).toMatchObject({ phase: "active", roundsStarted: 1 });

		// Confirm disarmed after the unretried error: a follow-up question starts 0 new rounds
		harness.setResponses([fauxAssistantMessage("Disarmed after unretried error.")]);
		await harness.session.prompt("Status?");
		expect(roundCount()).toBe(1);
	});
});
