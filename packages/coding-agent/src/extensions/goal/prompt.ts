/**
 * Model-visible goal policy guidance, continuation round prompt, and terminal wrap-up
 * instructions adapted directly from DeepSeek-Harness's goal packages.
 */

import type { GoalView } from "./types.ts";

const GROUNDING =
	"Report only what earlier rounds and tool results in this session actually establish; " +
	"when a detail is not in the session, say so instead of inventing it. ";

/** Render the shared tool-goal policy guidance with its configured blocked threshold. */
export function renderGoalGuidance(blockedAfterConsecutiveRounds: number): string {
	return (
		"Before starting substantive multi-step work from a direct human request in any language " +
		"(such as a broad codebase review, multi-file refactor, audit-and-fix, or multi-deliverable task), " +
		"call create_goal first—before TaskCreate, delegation, or edits—without waiting for a /goal command " +
		'or the word "goal". Include the full deliverables, success criteria, and user constraints. ' +
		"Skip create_goal for single-turn questions, status checks, plan-only or handoff-document requests, " +
		"and small one-off edits. " +
		"After session resume or fork, an active goal is disarmed: when " +
		"a human asks to continue or resume in any wording or language, use update_goal action " +
		"resume to rearm it. " +
		"When the user directly asks to stop, pause, or hand off without continuing, use update_goal action pause. " +
		"Mark complete only when the objective is actually achieved. Mark " +
		`blocked only after the same blocking condition persists for at least ${blockedAfterConsecutiveRounds} ` +
		"consecutive goal rounds, and report that concrete condition in blocked_reason; difficulty, uncertainty, " +
		"or useful remaining work is not blocked."
	);
}

/** Render the complete continuation round prompt retained in session history. */
export function renderGoalRoundPrompt(goal: GoalView, round: number): string {
	return (
		"<goal_round>\n" +
		`Objective: ${JSON.stringify(goal.objective)}\n` +
		`Round: ${round}/${goal.maxGoalRounds}\n\n` +
		"Continue working toward the objective in this same session. Treat the current workspace, " +
		"tool results, and durable session state as authoritative; inspect them instead of assuming " +
		"earlier narration is still current. Make concrete progress and verify the result. Before " +
		"claiming completion, gather evidence that the whole objective is achieved, read the current " +
		"goal, and mark it complete. If work remains, leave the goal active for the next round. Follow " +
		"the configured goal-tool policy before reporting a blocker.\n" +
		"</goal_round>"
	);
}

/**
 * Render the closing-message instruction injected after an autonomous goal round reports
 * `complete` or `blocked`, so the model still addresses the user once before the run ends.
 */
export function renderWrapupContext(objective: string, blockedReason?: string): string {
	const heading = `Objective: ${JSON.stringify(objective)}\n`;
	if (blockedReason === undefined) {
		return (
			"<goal_complete>\n" +
			heading +
			"The goal is marked complete and this autonomous run is ending. Write the closing " +
			"message to the user now: state the outcome, summarize what was done and how it was " +
			"verified, and point to the concrete results (files, commits, or other artifacts). " +
			GROUNDING +
			"Note anything the user should review or do next. Address the user directly. Do not " +
			"call any more tools in this run; further work waits for the user's next instruction.\n" +
			"</goal_complete>"
		);
	}
	return (
		"<goal_blocked>\n" +
		heading +
		`Blocked: ${JSON.stringify(blockedReason)}\n` +
		"The goal is marked blocked and this autonomous run is ending. Write the closing " +
		"message to the user now: state what has been completed so far, describe the concrete " +
		"blocking condition and what you tried, and say exactly what you need from the user to " +
		"continue. " +
		GROUNDING +
		"Address the user directly. Do not call any more tools in this run; further work " +
		"waits for the user's next instruction.\n" +
		"</goal_blocked>"
	);
}
