// The native child tool and its single-tool MCP endpoint for agy use the same input and delivery contract.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
	isJsonRpcNotification,
	isJsonRpcRequest,
	JSON_RPC_ERROR_CODES,
	type JsonRpcRequest,
	LATEST_PROTOCOL_VERSION,
	SUPPORTED_PROTOCOL_VERSIONS,
} from "@earendil-works/pi-mcp";
import { Type } from "typebox";
import { Compile } from "typebox/compile";
import { APP_NAME, VERSION } from "../../config.ts";

export const parentMessageTool = {
	name: "send_parent_message",
	description: "Send an update or question to the main Pie session before completing. This does not wait for a reply.",
	parameters: Type.Object({ message: Type.String({ minLength: 1, maxLength: 8192 }) }),
};

const call = Compile(
	Type.Object({ name: Type.Literal(parentMessageTool.name), arguments: parentMessageTool.parameters }),
);
const initialize = Compile(Type.Object({ protocolVersion: Type.String() }));

/** Give one agy process a temporary, authenticated route to its own parent. */
export async function serveParentMessages(deliver: (message: string) => void) {
	const token = randomUUID();
	const server = createServer((request, response) => {
		if (request.method !== "POST" || request.url !== "/mcp") {
			response.writeHead(405).end();
			return;
		}
		if (request.headers.origin !== undefined || request.headers["x-pie-run"] !== token) {
			response.writeHead(403).end();
			return;
		}
		void handleRequest(request, response, deliver).catch(() => response.writeHead(400).end());
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Pie parent MCP server did not bind to TCP");
	return {
		config: {
			type: "http",
			name: "pie_parent",
			url: `http://127.0.0.1:${address.port}/mcp`,
			headers: [{ name: "X-Pie-Run", value: token }],
		},
		close() {
			server.close();
			server.closeAllConnections();
		},
	};
}

async function handleRequest(request: IncomingMessage, response: ServerResponse, deliver: (message: string) => void) {
	// Allow JSON escapes for the 8 KiB message and bound the rest of the envelope.
	const chunks: Buffer[] = [];
	let bytes = 0;
	for await (const chunk of request) {
		bytes += chunk.length;
		if (bytes > 64 * 1024) {
			response.writeHead(413).end();
			return;
		}
		chunks.push(chunk);
	}
	const rpc: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	if (isJsonRpcNotification(rpc)) {
		response.writeHead(202).end();
		return;
	}
	if (!isJsonRpcRequest(rpc)) {
		response.writeHead(400).end();
		return;
	}
	const body = dispatch(rpc, deliver);
	response
		.writeHead(200, { "content-type": "application/json" })
		.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, ...body }));
}

function dispatch({ method, params }: JsonRpcRequest, deliver: (message: string) => void) {
	switch (method) {
		case "initialize": {
			if (!initialize.Check(params)) break;
			const protocolVersion =
				SUPPORTED_PROTOCOL_VERSIONS.find((v) => v === params.protocolVersion) ?? LATEST_PROTOCOL_VERSION;
			return {
				result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: APP_NAME, version: VERSION } },
			};
		}
		case "ping":
			return { result: {} };
		case "tools/list": {
			const { name, description, parameters } = parentMessageTool;
			return {
				result: {
					tools: [{ name, description, inputSchema: parameters, _meta: { "antigravity/alwaysLoad": true } }],
				},
			};
		}
		case "tools/call":
			if (!call.Check(params) || !params.arguments.message.trim()) break;
			try {
				deliver(params.arguments.message);
				return { result: { content: [{ type: "text", text: "Message submitted to the parent session." }] } };
			} catch {
				return {
					error: { code: JSON_RPC_ERROR_CODES.internalError, message: "Could not deliver the parent message" },
				};
			}
		default:
			return { error: { code: JSON_RPC_ERROR_CODES.methodNotFound, message: "Unsupported parent MCP method" } };
	}
	return { error: { code: JSON_RPC_ERROR_CODES.invalidParams, message: "Invalid parent MCP parameters" } };
}
