#!/usr/bin/env node
// Report the real process identity and turn count over the same stdio protocol as agy.
import { createInterface } from "node:readline";

let turns = 0;
const sessionId = `test-${process.pid}`;
function send(message) {
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}
for await (const line of createInterface({ input: process.stdin })) {
	const { method, id, params } = JSON.parse(line);
	if (method === "initialize") send({ id, result: { protocolVersion: 1 } });
	else if (method === "session/new") send({ id, result: { sessionId, models: { currentModelId: "local" } } });
	else if (method === "session/prompt" && params.sessionId === sessionId) {
		send({
			method: "session/update",
			params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${process.pid}/${++turns}` } } },
		});
		send({ id, result: { stopReason: "end_turn" } });
	} else send({ id, error: { code: -32601, message: `Unexpected ${method}` } });
}
