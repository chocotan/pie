import {
	isJsonRpcNotification,
	isJsonRpcRequest,
	isJsonRpcResponse,
	JSON_RPC_ERROR_CODES,
	type JsonRpcId,
	type JsonRpcMessage,
	type JsonRpcRequest,
	StdioTransport,
} from "@earendil-works/pi-mcp";
import { type Static, Type } from "typebox";
import { Compile } from "typebox/compile";
import { APP_NAME, VERSION } from "../../config.ts";

export type AgyAcpUpdate =
	| { kind: "text"; text: string }
	| { kind: "thinking"; text: string }
	| { kind: "tool"; id: string; title?: string; status?: string };

export interface AgyPermissionRequest {
	title: string;
	detail?: string;
	options: Array<{ optionId: string; name: string; kind: string }>;
}

export interface AgyAcpOptions {
	cwd: string;
	prompt: string;
	model?: string;
	thinking?: string;
	resume?: string;
	signal: AbortSignal;
	onSession: (session: { sessionId: string; model: string; thinking: string }) => void;
	onUpdate: (update: AgyAcpUpdate) => void;
	requestPermission: (request: AgyPermissionRequest) => Promise<string | undefined>;
}

const selectOption = Type.Object({ value: Type.String(), name: Type.String() });
const configOptions = Type.Array(
	Type.Object({
		id: Type.String(),
		currentValue: Type.String(),
		options: Type.Optional(
			Type.Array(
				Type.Union([selectOption, Type.Object({ group: Type.String(), options: Type.Array(selectOption) })]),
			),
		),
	}),
);
const initializeResult = Compile(
	Type.Object({
		protocolVersion: Type.Number(),
		agentCapabilities: Type.Optional(Type.Object({ loadSession: Type.Optional(Type.Boolean()) })),
	}),
);
const sessionResult = Compile(
	Type.Object({
		sessionId: Type.Optional(Type.String()),
		models: Type.Object({ currentModelId: Type.String() }),
		configOptions: Type.Optional(configOptions),
	}),
);
const configResult = Compile(Type.Object({ configOptions }));
const promptResult = Compile(Type.Object({ stopReason: Type.String() }));
const permissionParams = Compile(
	Type.Object({
		sessionId: Type.String(),
		toolCall: Type.Object({
			toolCallId: Type.String(),
			title: Type.Optional(Type.String()),
			rawInput: Type.Optional(Type.Unknown()),
		}),
		options: Type.Array(Type.Object({ optionId: Type.String(), name: Type.String(), kind: Type.String() })),
	}),
);
const updateParams = Compile(
	Type.Object({
		sessionId: Type.String(),
		update: Type.Object({ sessionUpdate: Type.String() }, { additionalProperties: true }),
	}),
);
const contentUpdate = Compile(Type.Object({ content: Type.Object({ type: Type.String() }) }));
const textUpdate = Compile(Type.Object({ content: Type.Object({ type: Type.Literal("text"), text: Type.String() }) }));
const toolUpdate = Compile(
	Type.Object({
		toolCallId: Type.String(),
		title: Type.Optional(Type.String()),
		status: Type.Optional(Type.String()),
	}),
);

/** Runs one prompt through agy's ACP process and closes the process tree before returning. */
export async function runAgyAcp(options: AgyAcpOptions): Promise<string> {
	options.signal.throwIfAborted();
	const transport = new StdioTransport({ command: "agy", args: ["acp"], cwd: options.cwd });
	const pending = new Map<JsonRpcId, { resolve: (result: unknown) => void; reject: (error: Error) => void }>();
	const permissions = new Set<() => void>();
	let nextId = 0;
	let sessionId: string | undefined = options.resume;
	let configs: Static<typeof configOptions> = [];
	let prompting = false;
	let failure: Error | undefined;
	let rejectFailure: (error: Error) => void = () => {};
	const failed = new Promise<never>((_resolve, reject) => {
		rejectFailure = reject;
	});
	// A failure may arrive between requests; the next request still observes it.
	void failed.catch(() => {});
	const fail = (error: Error) => {
		if (failure) return;
		failure = error;
		for (const request of pending.values()) request.reject(error);
		pending.clear();
		rejectFailure(error);
	};
	const send = (message: JsonRpcMessage) => {
		void transport.send(message).catch(fail);
	};
	const request = (method: string, params: unknown): Promise<unknown> => {
		if (failure) return Promise.reject(failure);
		return new Promise((resolve, reject) => {
			const id = ++nextId;
			pending.set(id, { resolve, reject });
			send({ jsonrpc: "2.0", id, method, params });
		});
	};
	const handlePermission = (message: JsonRpcRequest) => {
		const params = message.params;
		if (!permissionParams.Check(params)) {
			send({
				jsonrpc: "2.0",
				id: message.id,
				error: { code: JSON_RPC_ERROR_CODES.invalidParams, message: "Invalid ACP permission request" },
			});
			return;
		}
		let finished = false;
		const finish = (optionId?: string) => {
			if (finished) return;
			finished = true;
			permissions.delete(cancel);
			const selected = optionId !== undefined && params.options.some((option) => option.optionId === optionId);
			send({
				jsonrpc: "2.0",
				id: message.id,
				result: { outcome: selected ? { outcome: "selected", optionId } : { outcome: "cancelled" } },
			});
		};
		const cancel = () => finish();
		if (params.sessionId !== sessionId || options.signal.aborted) {
			cancel();
			return;
		}
		permissions.add(cancel);
		Promise.resolve()
			.then(() => {
				if (finished) return undefined;
				const rawInput = params.toolCall.rawInput;
				return options.requestPermission({
					title: params.toolCall.title ?? params.toolCall.toolCallId,
					...(rawInput === undefined
						? {}
						: { detail: typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput, null, 2) }),
					options: params.options,
				});
			})
			.then(finish, () => finish());
	};
	const unsubscribers = [
		transport.onError(fail),
		transport.onClose(() =>
			fail(new Error(`agy ACP connection closed${transport.stderr ? `: ${transport.stderr}` : ""}`)),
		),
		transport.onMessage((message) => {
			try {
				if (isJsonRpcResponse(message)) {
					const entry = pending.get(message.id);
					if (!entry) throw new Error(`Unexpected agy ACP response id: ${message.id}`);
					pending.delete(message.id);
					// JSON-RPC is a fixed wire union; changing its discriminator requires a protocol change.
					if ("error" in message)
						entry.reject(new Error(`agy ACP error ${message.error.code}: ${message.error.message}`));
					else entry.resolve(message.result);
				} else if (isJsonRpcRequest(message)) {
					if (message.method === "session/request_permission") handlePermission(message);
					else
						send({
							jsonrpc: "2.0",
							id: message.id,
							error: {
								code: JSON_RPC_ERROR_CODES.methodNotFound,
								message: `Unsupported ACP client method: ${message.method}`,
							},
						});
				} else if (isJsonRpcNotification(message)) {
					if (message.method !== "session/update")
						throw new Error(`Unknown agy ACP notification: ${message.method}`);
					if (!updateParams.Check(message.params)) throw new Error("Invalid agy ACP session/update");
					if (message.params.sessionId !== sessionId) return;
					const update = message.params.update;
					if (update.sessionUpdate === "config_option_update") {
						if (!configResult.Check(update)) throw new Error("Invalid agy ACP configuration update");
						configs = update.configOptions;
					} else if (prompting) {
						// session/load may replay prior turns; only this prompt's updates belong in its result.
						forwardUpdate(update, options.onUpdate);
					}
				} else {
					throw new Error("Invalid agy ACP JSON-RPC message");
				}
			} catch (error) {
				fail(error instanceof Error ? error : new Error(String(error)));
			}
		}),
	];
	const abort = () => {
		for (const cancel of permissions) cancel();
		if (sessionId) send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
		fail(new DOMException("agy ACP request aborted", "AbortError"));
	};
	options.signal.addEventListener("abort", abort, { once: true });
	try {
		if (options.signal.aborted) abort();
		await Promise.race([transport.start(), failed]);
		const initialized = await request("initialize", {
			protocolVersion: 1,
			clientCapabilities: {},
			clientInfo: { name: APP_NAME, version: VERSION },
		});
		if (!initializeResult.Check(initialized)) throw new Error("Invalid agy ACP initialize result");
		if (initialized.protocolVersion !== 1)
			throw new Error(`Unsupported agy ACP protocol version: ${initialized.protocolVersion}`);
		if (options.resume && !initialized.agentCapabilities?.loadSession)
			throw new Error("agy ACP does not support session/load");
		const session = await request(options.resume ? "session/load" : "session/new", {
			cwd: options.cwd,
			mcpServers: [],
			...(options.resume ? { sessionId: options.resume } : {}),
		});
		if (!sessionResult.Check(session)) throw new Error("Invalid agy ACP session result");
		sessionId = options.resume ?? session.sessionId;
		if (!sessionId) throw new Error("agy ACP session/new did not return a sessionId");
		let model = session.models.currentModelId;
		configs = session.configOptions ?? [];
		if (options.model !== undefined && options.model !== model) {
			await request("session/set_model", { sessionId, modelId: options.model });
			model = options.model;
		}
		if (options.thinking !== undefined) {
			const thought = configs.find((config) => config.id === "thought_level");
			// ACP select options use a fixed wire union without a shared tag.
			const values =
				thought?.options?.flatMap((option) =>
					"value" in option ? [option.value] : option.options.map((entry) => entry.value),
				) ?? [];
			// These aliases match Pie's thinking vocabulary; the resulting value must still be advertised by agy.
			const value = options.thinking === "off" ? "none" : options.thinking === "minimal" ? "low" : options.thinking;
			if (!values.includes(value))
				throw new Error(
					`Unsupported agy ACP thinking level: ${options.thinking} (available: ${values.join(", ") || "none"})`,
				);
			const configured = await request("session/set_config_option", { sessionId, configId: "thought_level", value });
			if (!configResult.Check(configured)) throw new Error("Invalid agy ACP configuration result");
			configs = configured.configOptions;
			if (configs.find((config) => config.id === "thought_level")?.currentValue !== value)
				throw new Error(`agy ACP did not apply thinking level: ${value}`);
		}
		options.onSession({
			sessionId,
			model,
			thinking: configs.find((config) => config.id === "thought_level")?.currentValue ?? "default",
		});
		prompting = true;
		const result = await request("session/prompt", { sessionId, prompt: [{ type: "text", text: options.prompt }] });
		if (!promptResult.Check(result)) throw new Error("Invalid agy ACP prompt result");
		return result.stopReason;
	} finally {
		options.signal.removeEventListener("abort", abort);
		for (const cancel of permissions) cancel();
		for (const unsubscribe of unsubscribers) unsubscribe();
		await transport.close();
	}
}

function forwardUpdate(update: Record<string, unknown>, onUpdate: AgyAcpOptions["onUpdate"]): void {
	// ACP stdout is a trust boundary; only validated fields reach the host callbacks.
	const kind = update.sessionUpdate;
	switch (kind) {
		case "agent_message_chunk":
		case "agent_thought_chunk":
		case "user_message_chunk":
			if (!contentUpdate.Check(update)) throw new Error("Invalid agy ACP content update");
			if (update.content.type !== "text") return;
			if (!textUpdate.Check(update)) throw new Error("Invalid agy ACP text update");
			if (kind !== "user_message_chunk")
				onUpdate({
					kind: kind === "agent_message_chunk" ? "text" : "thinking",
					text: update.content.text,
				});
			return;
		case "tool_call":
		case "tool_call_update":
			if (!toolUpdate.Check(update)) throw new Error("Invalid agy ACP tool update");
			onUpdate({ kind: "tool", id: update.toolCallId, title: update.title, status: update.status });
			return;
		case "plan":
		case "available_commands_update":
		case "current_mode_update":
		case "config_option_update":
		case "session_info_update":
		case "usage_update":
			return;
		default:
			throw new Error(`Unknown agy ACP session update: ${String(kind)}`);
	}
}
