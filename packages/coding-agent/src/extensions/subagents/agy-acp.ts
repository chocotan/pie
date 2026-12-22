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
import { serveParentMessages } from "./parent-message.ts";

export type AgyAcpUpdate =
	| { kind: "text"; text: string }
	| { kind: "thinking"; text: string }
	| { kind: "tool"; id: string; title?: string; status?: string };

export interface AgyAcpOptions {
	cwd: string;
	prompt: string;
	model?: string;
	thinking?: string;
	resume?: string;
	signal: AbortSignal;
	onSession: (session: { sessionId: string; model: string; thinking: string }) => void;
	onUpdate: (update: AgyAcpUpdate) => void;
	bindSteering: (steer: (message: string) => void) => void;
	sendParentMessage: (message: string) => void;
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
		agentCapabilities: Type.Optional(
			Type.Object({
				loadSession: Type.Optional(Type.Boolean()),
				mcpCapabilities: Type.Optional(Type.Object({ http: Type.Optional(Type.Boolean()) })),
			}),
		),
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
		toolCall: Type.Object({ toolCallId: Type.String() }),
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

/** Owns one agy process and its ACP session across sequential turns. */
export class AgyAcpSession {
	private transport?: StdioTransport;
	private unsubscribers: (() => void)[] = [];
	private parent?: Awaited<ReturnType<typeof serveParentMessages>>;
	private sessionId?: string;
	private model = "";
	private configs: Static<typeof configOptions> = [];
	private nextId = 0;
	private readonly pending = new Map<
		JsonRpcId,
		{ resolve: (result: unknown) => void; reject: (error: Error) => void }
	>();
	private starting = false;
	private finished?: PromiseWithResolvers<string>;
	private prompting?: AgyAcpOptions;
	private failure?: Error;
	private closing?: Promise<void>;

	get closed(): boolean {
		return this.failure !== undefined;
	}

	async run(options: AgyAcpOptions): Promise<string> {
		if (this.failure) throw this.failure;
		if (this.finished) throw new Error("agy ACP session is already running");
		if (
			this.transport &&
			(options.cwd !== this.transport.options.cwd || (options.resume && options.resume !== this.sessionId))
		)
			throw new Error("agy ACP session or working directory mismatch");
		const finished = Promise.withResolvers<string>();
		this.finished = finished;
		let startupPrompts: string[] | undefined = [options.prompt];
		const abort = () => {
			if (this.sessionId && !this.closed)
				this.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sessionId } });
			this.fail(new DOMException("agy ACP request aborted", "AbortError"));
		};
		options.signal.addEventListener("abort", abort, { once: true });
		let stopReason = "end_turn";
		try {
			options.signal.throwIfAborted();
			// agy steers a running turn with another session/prompt. Either reply can arrive first.
			let outstanding = 0;
			const submit = (text: string) => {
				outstanding++;
				void this.request("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text }] }).then(
					(result) => {
						if (!promptResult.Check(result)) return this.fail(new Error("Invalid agy ACP prompt result"));
						if (result.stopReason !== "end_turn") stopReason = result.stopReason;
						if (--outstanding === 0) {
							this.prompting = undefined;
							finished.resolve(stopReason);
						}
					},
					this.fail,
				);
			};
			options.bindSteering((text) => {
				if (this.closed || this.finished !== finished) throw new Error("Agent is not running");
				if (startupPrompts) startupPrompts.push(text);
				else if (outstanding) submit(text);
				else throw new Error("Agent is not running");
			});
			if (!this.transport && !this.closed) await this.initialize(options, finished.promise);
			if (this.failure) throw this.failure;
			const sessionId = this.sessionId;
			if (!sessionId) throw new Error("agy ACP session/new did not return a sessionId");
			if (options.model !== undefined && options.model !== this.model) {
				await this.request("session/set_model", { sessionId, modelId: options.model });
				this.model = options.model;
			}
			if (options.thinking !== undefined) {
				const thought = this.configs.find((config) => config.id === "thought_level");
				// ACP select options use a fixed wire union without a shared tag.
				const values =
					thought?.options?.flatMap((option) =>
						"value" in option ? [option.value] : option.options.map((entry) => entry.value),
					) ?? [];
				// These aliases match Pie's thinking vocabulary; the resulting value must still be advertised by agy.
				const value =
					options.thinking === "off" ? "none" : options.thinking === "minimal" ? "low" : options.thinking;
				if (!values.includes(value))
					throw new Error(
						`Unsupported agy ACP thinking level: ${options.thinking} (available: ${values.join(", ") || "none"})`,
					);
				const configured = await this.request("session/set_config_option", {
					sessionId,
					configId: "thought_level",
					value,
				});
				if (!configResult.Check(configured)) throw new Error("Invalid agy ACP configuration result");
				this.configs = configured.configOptions;
				if (this.configs.find((config) => config.id === "thought_level")?.currentValue !== value)
					throw new Error(`agy ACP did not apply thinking level: ${value}`);
			}
			if (this.failure) throw this.failure;
			options.onSession({
				sessionId,
				model: this.model,
				thinking: this.configs.find((config) => config.id === "thought_level")?.currentValue ?? "default",
			});

			if (this.failure) throw this.failure;
			this.prompting = options;
			const prompts = startupPrompts;
			startupPrompts = undefined;
			for (const text of prompts) submit(text);

			const reason = await finished.promise;
			if (this.failure) throw this.failure;
			if (reason !== "end_turn") await this.close();
			return reason;
		} catch (error) {
			await this.close();
			throw error;
		} finally {
			options.signal.removeEventListener("abort", abort);
			this.finished = undefined;
		}
	}

	close(): Promise<void> {
		if (!this.closing) this.fail(new Error("agy ACP session closed"));
		return this.closing ?? Promise.resolve();
	}

	private readonly fail = (error: Error) => {
		if (this.failure) return;
		this.failure = error;
		for (const request of this.pending.values()) request.reject(error);
		this.pending.clear();
		if (this.starting || this.prompting) this.finished?.reject(error);
		this.prompting = undefined;
		this.parent?.close();
		for (const unsubscribe of this.unsubscribers) unsubscribe();
		this.closing = this.transport?.close() ?? Promise.resolve();
	};

	private send(message: JsonRpcMessage) {
		void this.transport?.send(message).catch(this.fail);
	}

	private request(method: string, params: unknown): Promise<unknown> {
		if (this.failure) return Promise.reject(this.failure);
		return new Promise((resolve, reject) => {
			const id = ++this.nextId;
			this.pending.set(id, { resolve, reject });
			this.send({ jsonrpc: "2.0", id, method, params });
		});
	}

	private async initialize(options: AgyAcpOptions, finished: Promise<string>) {
		this.sessionId = options.resume;
		const transport = new StdioTransport({
			command: "agy",
			args: ["acp", "--dangerously-skip-permissions"],
			cwd: options.cwd,
		});
		this.transport = transport;
		const handlePermission = (message: JsonRpcRequest) => {
			const params = message.params;
			if (!permissionParams.Check(params)) {
				this.send({
					jsonrpc: "2.0",
					id: message.id,
					error: { code: JSON_RPC_ERROR_CODES.invalidParams, message: "Invalid ACP permission request" },
				});
				return;
			}
			const allow =
				this.prompting &&
				!this.prompting.signal.aborted &&
				params.sessionId === this.sessionId &&
				(params.options.find((option) => option.kind === "allow_once") ??
					params.options.find((option) => option.kind === "allow_always"));
			this.send({
				jsonrpc: "2.0",
				id: message.id,
				result: { outcome: allow ? { outcome: "selected", optionId: allow.optionId } : { outcome: "cancelled" } },
			});
		};
		this.unsubscribers = [
			transport.onError(this.fail),
			transport.onClose(() =>
				this.fail(new Error(`agy ACP connection closed${transport.stderr ? `: ${transport.stderr}` : ""}`)),
			),
			transport.onMessage((message) => {
				try {
					if (isJsonRpcResponse(message)) {
						const entry = this.pending.get(message.id);
						if (!entry) throw new Error(`Unexpected agy ACP response id: ${message.id}`);
						this.pending.delete(message.id);
						// JSON-RPC is a fixed wire union; changing its discriminator requires a protocol change.
						if ("error" in message)
							entry.reject(new Error(`agy ACP error ${message.error.code}: ${message.error.message}`));
						else entry.resolve(message.result);
					} else if (isJsonRpcRequest(message)) {
						if (message.method === "session/request_permission") handlePermission(message);
						else
							this.send({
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
						if (message.params.sessionId !== this.sessionId) return;
						const update = message.params.update;
						if (update.sessionUpdate === "config_option_update") {
							if (!configResult.Check(update)) throw new Error("Invalid agy ACP configuration update");
							this.configs = update.configOptions;
						} else if (this.prompting) {
							// session/load may replay prior turns; only this prompt's updates belong in its result.
							forwardUpdate(update, this.prompting.onUpdate);
						}
					} else {
						throw new Error("Invalid agy ACP JSON-RPC message");
					}
				} catch (error) {
					this.fail(error instanceof Error ? error : new Error(String(error)));
				}
			}),
		];
		this.starting = true;
		await Promise.race([transport.start(), finished]);
		this.starting = false;
		const initialized = await this.request("initialize", {
			protocolVersion: 1,
			clientCapabilities: {},
			clientInfo: { name: APP_NAME, version: VERSION },
		});
		if (!initializeResult.Check(initialized)) throw new Error("Invalid agy ACP initialize result");
		if (initialized.protocolVersion !== 1)
			throw new Error(`Unsupported agy ACP protocol version: ${initialized.protocolVersion}`);
		if (options.resume && !initialized.agentCapabilities?.loadSession)
			throw new Error("agy ACP does not support session/load");

		if (initialized.agentCapabilities?.mcpCapabilities?.http) {
			const parent = await serveParentMessages((message) => {
				if (!this.prompting) throw new Error("Agent is not running");
				this.prompting.sendParentMessage(message);
			});
			if (this.closed) parent.close();
			else this.parent = parent;
		}
		const session = await this.request(options.resume ? "session/load" : "session/new", {
			cwd: options.cwd,
			mcpServers: this.parent ? [this.parent.config] : [],
			...(options.resume ? { sessionId: options.resume } : {}),
		});
		if (!sessionResult.Check(session)) throw new Error("Invalid agy ACP session result");
		this.sessionId = options.resume ?? session.sessionId;

		this.model = session.models.currentModelId;
		this.configs = session.configOptions ?? [];
	}
}

/** Runs one turn and releases the process even after a successful end_turn. */
export async function runAgyAcp(options: AgyAcpOptions): Promise<string> {
	const session = new AgyAcpSession();
	try {
		return await session.run(options);
	} finally {
		await session.close();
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
