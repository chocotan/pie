import type { JsonRpcMessage, JsonRpcRequest, StdioTransportOptions } from "@earendil-works/pi-mcp";
import * as Mcp from "@earendil-works/pi-mcp";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type AgyAcpOptions, runAgyAcp } from "../src/extensions/subagents/agy-acp.ts";

const mock = vi.hoisted(() => {
	class Transport {
		readonly options: StdioTransportOptions;
		stderr = "";
		messages: JsonRpcMessage[] = [];
		messageListeners = new Set<(message: JsonRpcMessage) => void>();
		errorListeners = new Set<(error: Error) => void>();
		closeListeners = new Set<() => void>();
		closed = false;

		constructor(options: StdioTransportOptions) {
			this.options = options;
			state.transport = this;
		}

		async start() {
			if (state.startError) throw state.startError;
		}

		async send(message: JsonRpcMessage) {
			this.messages.push(message);
			state.onSend(message, this);
		}

		async close() {
			this.closed = true;
			for (const listener of this.closeListeners) listener();
		}

		onMessage(listener: (message: JsonRpcMessage) => void) {
			this.messageListeners.add(listener);
			return () => this.messageListeners.delete(listener);
		}

		onError(listener: (error: Error) => void) {
			this.errorListeners.add(listener);
			return () => this.errorListeners.delete(listener);
		}

		onClose(listener: () => void) {
			this.closeListeners.add(listener);
			return () => this.closeListeners.delete(listener);
		}

		emit(message: JsonRpcMessage) {
			for (const listener of this.messageListeners) listener(message);
		}

		respond(request: JsonRpcRequest, result: unknown) {
			this.emit({ jsonrpc: "2.0", id: request.id, result });
		}
	}
	const state = {
		Transport,
		transport: undefined as Transport | undefined,
		startError: undefined as Error | undefined,
		onSend: (_message: JsonRpcMessage, _transport: Transport): void => {},
	};
	return state;
});

vi.mock("@earendil-works/pi-mcp", async (importOriginal) => ({
	...(await importOriginal<typeof Mcp>()),
	StdioTransport: mock.Transport,
}));

const configs = (currentValue = "medium", values = ["low", "medium", "high", "xhigh"]) => [
	{
		id: "thought_level",
		type: "select",
		currentValue,
		options: values.map((value) => ({ value, name: value })),
	},
];

function respond(request: JsonRpcRequest, transport: InstanceType<typeof mock.Transport>): void {
	switch (request.method) {
		case "initialize":
			transport.respond(request, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
			break;
		case "session/new":
		case "session/load":
			transport.respond(request, {
				sessionId: "session-1",
				models: { currentModelId: "agy-default" },
				configOptions: configs(),
			});
			break;
		case "session/set_model":
			transport.respond(request, {});
			break;
		case "session/set_config_option":
			transport.respond(request, { configOptions: configs("low") });
			break;
		case "session/prompt":
			transport.respond(request, { stopReason: "end_turn" });
			break;
		default:
			throw new Error(`Unexpected test request: ${request.method}`);
	}
}

function options(overrides: Partial<AgyAcpOptions> = {}): AgyAcpOptions {
	return {
		cwd: "/project",
		prompt: "Implement the task",
		signal: new AbortController().signal,
		onSession: vi.fn(),
		onUpdate: vi.fn(),
		requestPermission: vi.fn(async () => undefined),
		...overrides,
	};
}

function transport(): InstanceType<typeof mock.Transport> {
	if (!mock.transport) throw new Error("Transport has not started");
	return mock.transport;
}

function update(sessionUpdate: string, fields: Record<string, unknown>, sessionId = "session-1"): JsonRpcMessage {
	return { jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate, ...fields } } };
}

function permission(id = "permission-1", sessionId = "session-1", rawInput?: unknown): JsonRpcMessage {
	return {
		jsonrpc: "2.0",
		id,
		method: "session/request_permission",
		params: {
			sessionId,
			toolCall: { toolCallId: "tool-1", title: "Write a file", rawInput },
			options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
		},
	};
}

describe("agy ACP client", () => {
	beforeEach(() => {
		mock.transport = undefined;
		mock.startError = undefined;
		mock.onSend = (message, current) => {
			if (Mcp.isJsonRpcRequest(message)) respond(message, current);
		};
	});

	it("uses server defaults, isolates capabilities, and announces the session before prompting", async () => {
		const opts = options();
		mock.onSend = (message, current) => {
			if (!Mcp.isJsonRpcRequest(message)) return;
			if (message.method === "initialize")
				expect(message.params).toMatchObject({ protocolVersion: 1, clientCapabilities: {} });
			if (message.method === "session/new") expect(message.params).toEqual({ cwd: "/project", mcpServers: [] });
			if (message.method === "session/prompt") {
				expect(opts.onSession).toHaveBeenCalledWith({
					sessionId: "session-1",
					model: "agy-default",
					thinking: "medium",
				});
				expect(message.params).toEqual({ sessionId: "session-1", prompt: [{ type: "text", text: opts.prompt }] });
			}
			respond(message, current);
		};
		await expect(runAgyAcp(opts)).resolves.toBe("end_turn");
		expect(transport().options).toEqual({ command: "agy", args: ["acp"], cwd: "/project" });
		expect(transport().closed).toBe(true);
	});

	it("loads sessions and passes raw model IDs and validated thinking aliases", async () => {
		const opts = options({ resume: "session-1", model: "agy/provider/model", thinking: "minimal" });
		await runAgyAcp(opts);
		expect(transport().messages).toContainEqual({
			jsonrpc: "2.0",
			id: 2,
			method: "session/load",
			params: { cwd: "/project", mcpServers: [], sessionId: "session-1" },
		});
		expect(transport().messages).toContainEqual({
			jsonrpc: "2.0",
			id: 3,
			method: "session/set_model",
			params: { sessionId: "session-1", modelId: "agy/provider/model" },
		});
		expect(transport().messages).toContainEqual({
			jsonrpc: "2.0",
			id: 4,
			method: "session/set_config_option",
			params: { sessionId: "session-1", configId: "thought_level", value: "low" },
		});
		expect(opts.onSession).toHaveBeenCalledWith({
			sessionId: "session-1",
			model: "agy/provider/model",
			thinking: "low",
		});
	});

	it.each([
		{ thinking: undefined, expected: "none" },
		{ thinking: "off", expected: "none" },
		{ thinking: "low", expected: "low" },
	])("uses model-switch configuration updates for thinking $thinking", async ({ thinking, expected }) => {
		const opts = options({ resume: "session-1", model: "agy-other", thinking });
		mock.onSend = (message, current) => {
			if (!Mcp.isJsonRpcRequest(message)) return;
			if (message.method === "session/set_model") {
				current.emit(update("config_option_update", { configOptions: configs("none", ["none", "low"]) }));
				current.emit(update("config_option_update", { configOptions: configs("high") }, "other-session"));
				current.emit(update("agent_message_chunk", { content: { type: "text", text: "old answer" } }));
			} else if (message.method === "session/set_config_option") {
				expect(message.params).toEqual({ sessionId: "session-1", configId: "thought_level", value: expected });
				current.respond(message, { configOptions: configs(expected, ["none", "low"]) });
				return;
			}
			respond(message, current);
		};
		await runAgyAcp(opts);
		expect(opts.onSession).toHaveBeenCalledExactlyOnceWith({
			sessionId: "session-1",
			model: "agy-other",
			thinking: expected,
		});
		expect(opts.onUpdate).not.toHaveBeenCalled();
		const setters = transport().messages.filter(
			(message) => Mcp.isJsonRpcRequest(message) && message.method === "session/set_config_option",
		);
		expect(setters).toHaveLength(thinking === undefined ? 0 : 1);
	});

	it("rejects thinking values removed by a model switch", async () => {
		const opts = options({ model: "agy-other", thinking: "high" });
		mock.onSend = (message, current) => {
			if (!Mcp.isJsonRpcRequest(message)) return;
			if (message.method === "session/set_model")
				current.emit(update("config_option_update", { configOptions: configs("none", ["none", "low"]) }));
			respond(message, current);
		};
		await expect(runAgyAcp(opts)).rejects.toThrow("Unsupported agy ACP thinking level: high (available: none, low)");
		expect(opts.onSession).not.toHaveBeenCalled();
		expect(
			transport().messages.some((message) => Mcp.isJsonRpcRequest(message) && message.method === "session/prompt"),
		).toBe(false);
	});

	it("rejects malformed configuration updates before prompting", async () => {
		mock.onSend = (message, current) => {
			if (!Mcp.isJsonRpcRequest(message)) return;
			if (message.method === "session/set_model")
				current.emit(
					update("config_option_update", { configOptions: [{ id: "thought_level", currentValue: 42 }] }),
				);
			else respond(message, current);
		};
		await expect(runAgyAcp(options({ model: "agy-other" }))).rejects.toThrow("Invalid agy ACP configuration update");
		expect(transport().closed).toBe(true);
	});

	it("refuses unsupported load, protocol versions, and thinking levels", async () => {
		mock.onSend = (message, current) => {
			if (Mcp.isJsonRpcRequest(message)) current.respond(message, { protocolVersion: 1 });
		};
		await expect(runAgyAcp(options({ resume: "old-session" }))).rejects.toThrow("does not support session/load");
		mock.onSend = (message, current) => {
			if (Mcp.isJsonRpcRequest(message)) current.respond(message, { protocolVersion: 2 });
		};
		await expect(runAgyAcp(options())).rejects.toThrow("Unsupported agy ACP protocol version: 2");
		mock.onSend = (message, current) => {
			if (Mcp.isJsonRpcRequest(message)) respond(message, current);
		};
		await expect(runAgyAcp(options({ thinking: "off" }))).rejects.toThrow("Unsupported agy ACP thinking level: off");
		expect(
			transport().messages.some((message) => Mcp.isJsonRpcRequest(message) && message.method === "session/prompt"),
		).toBe(false);
	});

	it("forwards text, thinking, and tools only for its session", async () => {
		const opts = options();
		mock.onSend = (message, current) => {
			if (!Mcp.isJsonRpcRequest(message)) return;
			if (message.method === "session/prompt") {
				current.emit(update("agent_message_chunk", { content: { type: "text", text: "other" } }, "other-session"));
				current.emit(update("agent_message_chunk", { content: { type: "text", text: "answer" } }));
				current.emit(update("agent_thought_chunk", { content: { type: "text", text: "reason" } }));
				current.emit(update("tool_call", { toolCallId: "tool-1", title: "Read", status: "in_progress" }));
				current.emit(update("tool_call_update", { toolCallId: "tool-1", status: "completed" }));
				current.emit(update("plan", { entries: [] }));
				current.emit(
					update("agent_message_chunk", { content: { type: "image", data: "data", mimeType: "image/png" } }),
				);
			}
			respond(message, current);
		};
		await runAgyAcp(opts);
		expect(vi.mocked(opts.onUpdate).mock.calls.map(([entry]) => entry)).toEqual([
			{ kind: "text", text: "answer" },
			{ kind: "thinking", text: "reason" },
			{ kind: "tool", id: "tool-1", title: "Read", status: "in_progress" },
			{ kind: "tool", id: "tool-1", title: undefined, status: "completed" },
		]);
	});

	it.each(["allow-once", undefined, "not-an-option"])("answers permission requests with %s", async (choice) => {
		const opts = options({ requestPermission: vi.fn(async () => choice) });
		let prompt: JsonRpcRequest | undefined;
		mock.onSend = (message, current) => {
			if (Mcp.isJsonRpcRequest(message)) {
				if (message.method === "session/prompt") {
					prompt = message;
					current.emit(permission());
				} else respond(message, current);
			} else if (Mcp.isJsonRpcResponse(message) && message.id === "permission-1") {
				expect(message).toEqual({
					jsonrpc: "2.0",
					id: "permission-1",
					result: {
						outcome:
							choice === "allow-once" ? { outcome: "selected", optionId: choice } : { outcome: "cancelled" },
					},
				});
				if (prompt) current.respond(prompt, { stopReason: "end_turn" });
			}
		};
		await runAgyAcp(opts);
		expect(opts.requestPermission).toHaveBeenCalledWith({
			title: "Write a file",
			options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
		});
	});

	it("includes raw tool input in permission details", async () => {
		const opts = options();
		let prompt: JsonRpcRequest | undefined;
		mock.onSend = (message, current) => {
			if (Mcp.isJsonRpcRequest(message)) {
				if (message.method === "session/prompt") {
					prompt = message;
					current.emit(permission("permission-1", "session-1", { command: "rm old-file.txt" }));
				} else respond(message, current);
			} else if (Mcp.isJsonRpcResponse(message) && message.id === "permission-1" && prompt) {
				current.respond(prompt, { stopReason: "end_turn" });
			}
		};
		await runAgyAcp(opts);
		expect(opts.requestPermission).toHaveBeenCalledWith({
			title: "Write a file",
			detail: '{\n  "command": "rm old-file.txt"\n}',
			options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
		});
		expect(transport().messages).toContainEqual({
			jsonrpc: "2.0",
			id: "permission-1",
			result: { outcome: { outcome: "cancelled" } },
		});
	});

	it("ignores history replayed while loading and before the current prompt", async () => {
		const opts = options({ resume: "session-1", model: "agy-other" });
		mock.onSend = (message, current) => {
			if (!Mcp.isJsonRpcRequest(message)) return;
			if (message.method === "session/load" || message.method === "session/set_model") {
				current.emit(update("agent_message_chunk", { content: { type: "text", text: "old answer" } }));
				current.emit(update("agent_thought_chunk", { content: { type: "text", text: "old thoughts" } }));
				current.emit(update("tool_call", { toolCallId: "old-tool" }));
			}
			if (message.method === "session/prompt")
				current.emit(update("agent_message_chunk", { content: { type: "text", text: "new answer" } }));
			respond(message, current);
		};
		await runAgyAcp(opts);
		expect(opts.onUpdate).toHaveBeenCalledExactlyOnceWith({ kind: "text", text: "new answer" });
	});

	it("rejects unknown client methods and malformed permissions without opening UI", async () => {
		const opts = options();
		mock.onSend = (message, current) => {
			if (!Mcp.isJsonRpcRequest(message)) return;
			if (message.method === "session/prompt") {
				current.emit({ jsonrpc: "2.0", id: "unknown", method: "fs/read_text_file" });
				current.emit({
					jsonrpc: "2.0",
					id: "bad",
					method: "session/request_permission",
					params: { options: "invalid" },
				});
				current.emit(permission("foreign", "other-session"));
			}
			respond(message, current);
		};
		await runAgyAcp(opts);
		expect(transport().messages).toContainEqual({
			jsonrpc: "2.0",
			id: "unknown",
			error: { code: -32601, message: "Unsupported ACP client method: fs/read_text_file" },
		});
		expect(transport().messages).toContainEqual({
			jsonrpc: "2.0",
			id: "bad",
			error: { code: -32602, message: "Invalid ACP permission request" },
		});
		expect(transport().messages).toContainEqual({
			jsonrpc: "2.0",
			id: "foreign",
			result: { outcome: { outcome: "cancelled" } },
		});
		expect(opts.requestPermission).not.toHaveBeenCalled();
	});

	it("cancels permissions and the remote session even when neither UI nor prompt responds", async () => {
		const controller = new AbortController();
		let started = () => {};
		const permissionStarted = new Promise<void>((resolve) => {
			started = resolve;
		});
		const opts = options({
			signal: controller.signal,
			requestPermission: () => {
				started();
				return new Promise(() => {});
			},
		});
		mock.onSend = (message, current) => {
			if (!Mcp.isJsonRpcRequest(message)) return;
			if (message.method === "session/prompt") current.emit(permission());
			else respond(message, current);
		};
		const running = runAgyAcp(opts);
		const rejected = expect(running).rejects.toMatchObject({ name: "AbortError" });
		await permissionStarted;
		controller.abort();
		await rejected;
		expect(transport().messages).toContainEqual({
			jsonrpc: "2.0",
			method: "session/cancel",
			params: { sessionId: "session-1" },
		});
		expect(transport().messages).toContainEqual({
			jsonrpc: "2.0",
			id: "permission-1",
			result: { outcome: { outcome: "cancelled" } },
		});
		expect(transport().closed).toBe(true);
	});

	it.each(["rpc", "disconnect", "stdout", "update", "unknown-update", "notification"])(
		"settles on %s errors",
		async (kind) => {
			mock.onSend = (message, current) => {
				if (!Mcp.isJsonRpcRequest(message)) return;
				if (message.method !== "session/prompt") return respond(message, current);
				switch (kind) {
					case "rpc":
						current.emit({ jsonrpc: "2.0", id: message.id, error: { code: -1, message: "denied" } });
						break;
					case "disconnect":
						for (const listener of current.closeListeners) listener();
						break;
					case "stdout":
						for (const listener of current.errorListeners) listener(new Error("Invalid JSON-RPC message"));
						break;
					case "update":
						current.emit(update("agent_message_chunk", { content: { type: "text", text: 42 } }));
						break;
					case "unknown-update":
						current.emit(update("unexpected", {}));
						break;
					case "notification":
						current.emit({ jsonrpc: "2.0", method: "unexpected" });
						break;
				}
			};
			await expect(runAgyAcp(options())).rejects.toThrow();
			expect(transport().closed).toBe(true);
		},
	);

	it.each(["initialize", "session/new", "session/prompt"])("rejects malformed %s results", async (method) => {
		mock.onSend = (message, current) => {
			if (!Mcp.isJsonRpcRequest(message)) return;
			if (message.method === method) current.respond(message, {});
			else respond(message, current);
		};
		await expect(runAgyAcp(options())).rejects.toThrow("Invalid agy ACP");
		expect(transport().closed).toBe(true);
	});

	it("cancels during initialization without waiting for a response", async () => {
		const controller = new AbortController();
		mock.onSend = (message) => {
			if (Mcp.isJsonRpcRequest(message) && message.method === "initialize") controller.abort();
		};
		await expect(runAgyAcp(options({ signal: controller.signal }))).rejects.toMatchObject({ name: "AbortError" });
		expect(transport().closed).toBe(true);
	});

	it("settles spawn failures and does not spawn when already aborted", async () => {
		mock.startError = new Error("spawn agy ENOENT");
		await expect(runAgyAcp(options())).rejects.toThrow("spawn agy ENOENT");
		expect(transport().closed).toBe(true);
		mock.transport = undefined;
		await expect(runAgyAcp(options({ signal: AbortSignal.abort() }))).rejects.toMatchObject({ name: "AbortError" });
		expect(mock.transport).toBeUndefined();
	});
});
