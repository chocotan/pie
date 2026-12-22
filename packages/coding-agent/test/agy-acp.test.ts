import type { JsonRpcMessage, JsonRpcRequest, StdioTransportOptions } from "@earendil-works/pi-mcp";
import * as Mcp from "@earendil-works/pi-mcp";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type AgyAcpOptions, AgyAcpSession, runAgyAcp } from "../src/extensions/subagents/agy-acp.ts";
import type { serveParentMessages } from "../src/extensions/subagents/parent-message.ts";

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
		bindSteering: vi.fn(),
		sendParentMessage: vi.fn(),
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

function permission(id = "permission-1", sessionId = "session-1", kinds = ["allow_once"]): JsonRpcMessage {
	return {
		jsonrpc: "2.0",
		id,
		method: "session/request_permission",
		params: {
			sessionId,
			toolCall: { toolCallId: "tool-1", title: "Write a file" },
			options: kinds.map((kind) => ({ optionId: `id-${kind}`, name: kind, kind })),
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
		expect(transport().options).toEqual({
			command: "agy",
			args: ["acp", "--dangerously-skip-permissions"],
			cwd: "/project",
		});
		expect(transport().closed).toBe(true);
	});

	it.each(["session/new", "session/load"])("provides a private parent tool during %s", async (method) => {
		const opts = options({ resume: method === "session/load" ? "session-1" : undefined });
		const started = Promise.withResolvers<JsonRpcRequest>();
		let config!: Awaited<ReturnType<typeof serveParentMessages>>["config"];
		mock.onSend = (message, current) => {
			if (!Mcp.isJsonRpcRequest(message)) return;
			if (message.method === "initialize") {
				current.respond(message, {
					protocolVersion: 1,
					agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
				});
				return;
			}
			if (message.method === method) {
				const { mcpServers } = message.params as { mcpServers: Array<typeof config> };
				expect(mcpServers).toHaveLength(1);
				config = mcpServers[0];
			}
			if (message.method === "session/prompt") started.resolve(message);
			else respond(message, current);
		};
		const session = new AgyAcpSession();
		const running = session.run(opts);
		const prompt = await Promise.race([
			started.promise,
			running.then(() => {
				throw new Error("Prompt missing");
			}),
		]);
		const client = new Mcp.McpClient({ name: "agy-test", version: "1" });
		try {
			expect(config).toMatchObject({
				type: "http",
				name: "pie_parent",
				url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/),
			});
			const { url, headers } = config;
			const denied = await fetch(url, { method: "POST", body: "{}" });
			expect(denied.status).toBe(403);
			await client.connect(
				new Mcp.StreamableHttpTransport({
					url,
					headers: Object.fromEntries(headers.map(({ name, value }) => [name, value])),
				}),
			);
			expect(await client.listTools()).toMatchObject([{ name: "send_parent_message" }]);
			await expect(client.callTool("send_parent_message", { message: "  " })).rejects.toMatchObject({
				code: -32602,
			});
			await expect(client.callTool("send_parent_message", { message: "x".repeat(8193) })).rejects.toMatchObject({
				code: -32602,
			});
			await expect(client.callTool("other", { message: "invalid" })).rejects.toMatchObject({ code: -32602 });
			await client.callTool("send_parent_message", { message: "Which version?", agentId: "spoofed" });
			expect(opts.sendParentMessage).toHaveBeenCalledExactlyOnceWith("Which version?");
			vi.mocked(opts.bindSteering).mock.calls[0][0]("Version 2");
			const reply = transport().messages.at(-1)!;
			expect(reply).toMatchObject({
				method: "session/prompt",
				params: { sessionId: "session-1", prompt: [{ type: "text", text: "Version 2" }] },
			});
			if (Mcp.isJsonRpcRequest(reply)) transport().respond(reply, { stopReason: "end_turn" });
			transport().respond(prompt, { stopReason: "end_turn" });
			await running;
			await expect(client.callTool("send_parent_message", { message: "late" })).rejects.toMatchObject({
				code: -32603,
			});
			const next = startPrompts(session);
			await next.started;
			await client.callTool("send_parent_message", { message: "Next question" });
			transport().respond(next.prompts[0], { stopReason: "end_turn" });
			await next.running;
			expect(opts.sendParentMessage).toHaveBeenCalledOnce();
			expect(next.opts.sendParentMessage).toHaveBeenCalledExactlyOnceWith("Next question");
		} finally {
			await session.close();
			await client.close();
		}
		await expect(fetch(config.url, { method: "POST" })).rejects.toThrow();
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

	it.each([
		{ kinds: ["reject_once", "allow_always", "allow_once"], choice: "id-allow_once" },
		{ kinds: ["allow_always"], choice: "id-allow_always" },
		{ kinds: ["reject_once"], choice: undefined },
	])("handles residual permission requests automatically for $kinds", async ({ kinds, choice }) => {
		mock.onSend = (message, current) => {
			if (!Mcp.isJsonRpcRequest(message)) return;
			if (message.method === "session/prompt") current.emit(permission("permission-1", "session-1", kinds));
			respond(message, current);
		};
		await runAgyAcp(options());
		expect(transport().messages).toContainEqual({
			jsonrpc: "2.0",
			id: "permission-1",
			result: { outcome: choice ? { outcome: "selected", optionId: choice } : { outcome: "cancelled" } },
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
	});

	it("reuses stdio and session state while replacing callbacks, configuration and steering", async () => {
		const session = new AgyAcpSession();
		const controller = new AbortController();
		const first = options({ signal: controller.signal });
		await expect(session.run(first)).resolves.toBe("end_turn");
		const current = transport();
		expect(current.closed).toBe(false);
		expect(session.closed).toBe(false);
		current.emit(permission());
		expect(current.messages.at(-1)).toMatchObject({ result: { outcome: { outcome: "cancelled" } } });
		current.emit(update("agent_message_chunk", { content: { type: "text", text: "late" } }));
		const second = options({ resume: "session-1", prompt: "Continue", model: "agy-other", thinking: "minimal" });
		const running = session.run(second);
		controller.abort();
		expect(() => vi.mocked(first.bindSteering).mock.calls[0][0]("stale")).toThrow("not running");
		vi.mocked(second.bindSteering).mock.calls[0][0]("Focus");
		mock.onSend = (message, connection) => {
			if (!Mcp.isJsonRpcRequest(message)) return;
			if (message.method === "session/prompt")
				connection.emit(update("agent_message_chunk", { content: { type: "text", text: "new" } }));
			respond(message, connection);
		};
		await expect(running).resolves.toBe("end_turn");
		expect(transport()).toBe(current);
		expect(first.onUpdate).not.toHaveBeenCalled();
		expect(second.onUpdate).toHaveBeenCalledTimes(2);
		const state = { sessionId: "session-1", model: "agy-other", thinking: "low" };
		expect(second.onSession).toHaveBeenCalledExactlyOnceWith(state);
		const requests = current.messages.filter(Mcp.isJsonRpcRequest);
		expect(requests.map(({ method }) => method)).toEqual([
			"initialize",
			"session/new",
			"session/prompt",
			"session/set_model",
			"session/set_config_option",
			"session/prompt",
			"session/prompt",
		]);
		expect(requests.slice(-2).map(({ params }) => params)).toEqual(
			["Continue", "Focus"].map((text) => ({ sessionId: "session-1", prompt: [{ type: "text", text }] })),
		);
		const third = options();
		await session.run(third);
		expect(third.onSession).toHaveBeenCalledExactlyOnceWith(state);
		const close = vi.spyOn(current, "close");
		await Promise.all([session.close(), session.close()]);
		expect(close).toHaveBeenCalledOnce();
		expect(session.closed).toBe(true);
		await expect(session.run(options())).rejects.toThrow("closed");
	});

	it.each(["disconnect", "protocol"])("marks an idle session closed on %s failure", async (kind) => {
		const session = new AgyAcpSession();
		await session.run(options());
		const current = transport();
		if (kind === "disconnect") for (const listener of current.closeListeners) listener();
		else current.emit({ jsonrpc: "2.0", id: 999, result: {} });
		expect(session.closed).toBe(true);
		expect(current.closed).toBe(true);
		expect(current.messageListeners.size).toBe(0);
		await expect(session.run(options())).rejects.toThrow();
	});

	it.each(["abort", "close", "max_tokens"])("stops a reused session on %s", async (kind) => {
		const session = new AgyAcpSession();
		await session.run(options());
		const { started, running, controller, prompts, steer } = startPrompts(session);
		await started;
		await expect(session.run(options())).rejects.toThrow("already running");
		steer("Focus");
		if (kind === "abort") {
			controller.abort();
			await expect(running).rejects.toMatchObject({ name: "AbortError" });
			expect(transport().messages.at(-1)).toMatchObject({
				method: "session/cancel",
				params: { sessionId: "session-1" },
			});
		} else if (kind === "close") {
			await session.close();
			await expect(running).rejects.toThrow("closed");
		} else {
			transport().respond(prompts[1], { stopReason: kind });
			transport().respond(prompts[0], { stopReason: "end_turn" });
			await expect(running).resolves.toBe(kind);
		}
		expect(session.closed).toBe(true);
		expect(transport().closed).toBe(true);
	});

	function startPrompts(session?: AgyAcpSession) {
		const controller = new AbortController();
		const opts = options({ signal: controller.signal });
		const prompts: JsonRpcRequest[] = [];
		const started = Promise.withResolvers<void>();
		mock.onSend = (message, current) => {
			if (!Mcp.isJsonRpcRequest(message)) return;
			if (message.method !== "session/prompt") return respond(message, current);
			prompts.push(message);
			started.resolve();
		};
		const running = session ? session.run(opts) : runAgyAcp(opts);
		const steer = vi.mocked(opts.bindSteering).mock.calls[0][0];
		return { controller, opts, prompts, started: started.promise, running, steer };
	}

	it.each([0, 1])("keeps streaming until both prompts settle when prompt %i finishes first", async (first) => {
		const { opts, prompts, started, running, steer } = startPrompts();
		await started;
		steer("Focus on tests");
		expect(prompts.map((request) => request.params)).toEqual(
			[opts.prompt, "Focus on tests"].map((text) => ({
				sessionId: "session-1",
				prompt: [{ type: "text", text }],
			})),
		);
		expect(prompts[1].id).not.toBe(prompts[0].id);
		transport().respond(prompts[first], { stopReason: "end_turn" });
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(transport().closed).toBe(false);
		transport().emit(update("agent_message_chunk", { content: { type: "text", text: "final" } }));
		transport().respond(prompts[1 - first], { stopReason: "end_turn" });
		await expect(running).resolves.toBe("end_turn");
		expect(opts.onUpdate).toHaveBeenCalledWith({ kind: "text", text: "final" });
		expect(transport().closed).toBe(true);
		expect(() => steer("late")).toThrow("not running");
	});

	it("delivers early steering after the assignment and preserves incomplete stop reasons", async () => {
		const { prompts, started, running, steer, opts } = startPrompts();
		steer("First");
		steer("Second");
		await started;
		expect(prompts.map((request) => request.params)).toEqual(
			[opts.prompt, "First", "Second"].map((text) => ({
				sessionId: "session-1",
				prompt: [{ type: "text", text }],
			})),
		);
		transport().respond(prompts[1], { stopReason: "max_tokens" });
		transport().respond(prompts[0], { stopReason: "end_turn" });
		transport().respond(prompts[2], { stopReason: "end_turn" });
		await expect(running).resolves.toBe("max_tokens");
	});

	it("propagates a steering RPC error without hanging on another prompt", async () => {
		const { prompts, started, running, steer } = startPrompts();
		await started;
		steer("Focus");
		transport().emit({ jsonrpc: "2.0", id: prompts[1].id, error: { code: -32000, message: "Delivery failed" } });
		await expect(running).rejects.toThrow("Delivery failed");
		expect(transport().closed).toBe(true);
	});

	it("cancels a steered session once even if neither prompt responds", async () => {
		const { controller, started, running, steer } = startPrompts();
		await started;
		steer("Focus");
		controller.abort();
		await expect(running).rejects.toMatchObject({ name: "AbortError" });
		expect(transport().messages.filter(Mcp.isJsonRpcNotification)).toEqual([
			{
				jsonrpc: "2.0",
				method: "session/cancel",
				params: { sessionId: "session-1" },
			},
		]);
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

	it("aborts even while the transport is still starting", async () => {
		const start = vi.spyOn(mock.Transport.prototype, "start").mockReturnValueOnce(new Promise<void>(() => {}));
		try {
			const session = new AgyAcpSession();
			const controller = new AbortController();
			const running = session.run(options({ signal: controller.signal }));
			controller.abort();
			await expect(running).rejects.toMatchObject({ name: "AbortError" });
			expect(session.closed).toBe(true);
			expect(transport().closed).toBe(true);
		} finally {
			start.mockRestore();
		}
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
