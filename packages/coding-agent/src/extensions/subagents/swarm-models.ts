// Swarm model preferences guide the coordinator. Only a selected model changes a member's requests.
import { type AgentSession, markRuntimeStreamFunction } from "../../core/agent-session.ts";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { isSwarmModelPool } from "../../core/settings-schema.ts";
import type { SubagentRecord } from "./index.ts";

/** Settings files are not schema-validated at load time. */
export function swarmPreferences(pi: ExtensionAPI) {
	const settings = pi.getSettings().swarm;
	const text = (value: unknown) => (typeof value === "string" ? value.trim() || undefined : undefined);
	return {
		coordinatorModel: text(settings?.coordinatorModel),
		memberModel: text(settings?.memberModel),
		modelPool: isSwarmModelPool(settings?.modelPool) ? text(settings.modelPool) : undefined,
	};
}

/** Prefer an exact provider/model pair even when another provider has a slash in its model ID. */
export function resolveAgentModel(ctx: ExtensionContext, id: string | undefined) {
	if (!id) {
		if (!ctx.model) throw new Error("Unknown or ambiguous model: parent model");
		return ctx.model;
	}
	const slash = id.indexOf("/");
	const exact = slash > 0 && ctx.modelRegistry.find(id.slice(0, slash), id.slice(slash + 1));
	if (exact) return exact;
	const matches = ctx.modelRegistry.getAll().filter((model) => model.id === id);
	if (matches.length !== 1) throw new Error(`Unknown or ambiguous model: ${id}. Use a provider/model ID.`);
	return matches[0];
}

/** A failed request waits for a decision. Ordinary board waits still accept mentions. */
export function waitingForModel(record: SubagentRecord): boolean {
	return record.status === "waiting" && record.error !== undefined;
}

/** Interrupt only the provider stream or retry delay. Tools still use the original run signal. */
export function bindSwarmModel(
	child: AgentSession,
	record: SubagentRecord,
	ctx: ExtensionContext,
	save: (record: SubagentRecord) => void,
): { apply(): Promise<void>; interrupt(): void; unbind(): void; readonly signal: AbortSignal } {
	let change = new AbortController();
	const apply = async () => {
		while (record.desiredModel) {
			const desired = record.desiredModel;
			change = new AbortController();
			if (desired !== record.model) {
				await child.setModel(resolveAgentModel(ctx, desired));
				record.model = desired;
				record.thinking = child.thinkingLevel;
			}
			// Auth can yield to a newer selection. Never lose it or retry the rejected model.
			if (record.desiredModel === desired) delete record.desiredModel;
			save(record);
		}
	};
	// Low-level turn listeners are awaited before request preparation, including after parallel tools.
	const unsubscribe = child.agent.subscribe((event) => {
		if (event.type === "turn_start" && record.desiredModel) return apply();
	});
	const stream = child.agent.streamFunction;
	child.agent.streamFunction = (model, context, options) => {
		if (options?.sessionId !== child.sessionManager.getSessionId()) return stream(model, context, options);
		const signal = options.signal ? AbortSignal.any([options.signal, change.signal]) : change.signal;
		return stream(model, context, { ...options, signal });
	};
	markRuntimeStreamFunction(child.agent.streamFunction, ctx.modelRegistry.getModelRuntime());
	// The subagent loop owns the five retries and the coordinator decision that follows them.
	child.setNativeRetryEnabled(false);
	return {
		apply,
		interrupt: () => change.abort(),
		unbind() {
			unsubscribe();
			child.agent.streamFunction = stream;
		},
		get signal() {
			return change.signal;
		},
	};
}
