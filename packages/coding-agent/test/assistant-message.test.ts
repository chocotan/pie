import type { AssistantMessage } from "@earendil-works/pi-ai";
import { type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, test, vi } from "vitest";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { formatMessageTime } from "../src/modes/interactive/components/message-time.ts";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import * as syntaxHighlight from "../src/utils/syntax-highlight.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

function createAssistantMessage(
	content: AssistantMessage["content"],
	overrides: Partial<Pick<AssistantMessage, "stopReason">> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "gpt-4o-mini",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: overrides.stopReason ?? "stop",
		timestamp: Date.now(),
	};
}

function mouseEvent(
	component: AssistantMessageComponent,
	type: TuiMouseEvent["type"],
	y: number,
	width = 80,
): TuiMouseEvent {
	return {
		type,
		button: "left",
		x: 1,
		y,
		screenX: 1,
		screenY: y,
		width,
		height: component.render(width).length,
		shift: false,
		alt: false,
		ctrl: false,
		clickCount: 1,
	};
}

describe("AssistantMessageComponent", () => {
	afterEach(() => vi.restoreAllMocks());

	test("reuses its Markdown across streaming and its end, and renders like a new component after a theme change", () => {
		initTheme("dark");
		vi.spyOn(Date, "now").mockReturnValue(Date.now());
		const highlight = vi.spyOn(syntaxHighlight, "highlight");
		const streaming: boolean[] = [];
		const code = "```ts\nconst a = 1;\n```";
		const content = (text: string): AssistantMessage["content"] => [
			{ type: "thinking", thinking: "Thinking with **bold** text" },
			{ type: "text", text },
		];
		const component = new AssistantMessageComponent(undefined, false, undefined, "Thinking...", 1, [
			(markdown, { isStreaming }) => {
				streaming.push(isStreaming);
				return markdown;
			},
		]);
		const partial = createAssistantMessage(content(code));
		component.updateContent(partial, true);
		component.render(80);
		const message = createAssistantMessage(content(`${code}\n\nThe end.`));
		component.updateContent(message, false);
		component.render(80);
		expect(highlight).toHaveBeenCalledTimes(1);
		expect(streaming.at(-1)).toBe(false);

		initTheme("light");
		component.invalidate();
		// Match the thinking state and timing without priming a Markdown render cache.
		const fresh = new AssistantMessageComponent(undefined, false);
		fresh.updateContent(partial, true);
		fresh.updateContent(message, false);
		expect(component.render(80)).toEqual(fresh.render(80));
		initTheme("dark");
	});

	test("hides thinking by default in one line while preserving click-to-expand", () => {
		initTheme("dark");
		const component = new AssistantMessageComponent(
			createAssistantMessage([{ type: "thinking", thinking: "private reasoning\nsecond line" }]),
		);
		const lines = component.render(48).map(stripAnsi);
		expect(lines.filter((line) => line.trim())).toHaveLength(1);
		expect(lines.join("\n")).toContain("Thought");
		expect(lines.join("\n")).not.toContain("private reasoning");
		// The collapsed header previews the latest line of the hidden thought.
		expect(lines.join("\n")).toContain("second line");
	});
	test("truncates a long collapsed preview and stays inside the width", () => {
		initTheme("dark");
		const component = new AssistantMessageComponent(
			createAssistantMessage([{ type: "thinking", thinking: `short\n${"x".repeat(200)}` }]),
		);
		const line = component.render(40).find((candidate) => stripAnsi(candidate).trim());
		expect(line).toBeDefined();
		expect(stripAnsi(line!)).toContain("…");
		expect(stripAnsi(line!).length).toBeLessThanOrEqual(40);
		// A narrow header drops the preview and time instead of overflowing.
		for (const candidate of component.render(10)) expect(stripAnsi(candidate).length).toBeLessThanOrEqual(10);
	});
	test("reuses rendered lines across frames until the message changes", () => {
		initTheme("dark");
		const component = new AssistantMessageComponent(createAssistantMessage([{ type: "text", text: "first answer" }]));
		const first = component.render(80);
		expect(component.render(80)).toBe(first);

		component.updateContent(createAssistantMessage([{ type: "text", text: "second answer" }]));
		const updated = component.render(80);
		expect(updated).not.toBe(first);
		expect(stripAnsi(updated.join("\n"))).toContain("second answer");
	});

	test("keeps the Thought header through repeated mouse expansion and collapse", () => {
		initTheme("dark");
		const component = new AssistantMessageComponent(
			createAssistantMessage([{ type: "thinking", thinking: "reasoning body\nbody detail" }]),
		);
		for (const expanded of [true, false, true, false]) {
			const lines = component.render(80);
			const y = lines.findIndex((line) => stripAnsi(line).includes("Thought"));
			expect(y).toBeGreaterThanOrEqual(0);
			expect(
				component.handleMouse({
					type: "click",
					button: "left",
					x: 1,
					y,
					screenX: 1,
					screenY: y,
					width: 80,
					height: lines.length,
					shift: false,
					alt: false,
					ctrl: false,
					clickCount: 1,
				})?.handled,
			).toBe(true);
			const rendered = stripAnsi(component.render(80).join("\n"));
			expect(rendered).toContain(`${expanded ? "▾" : "▸"} Thought`);
			expect(rendered.includes("reasoning body")).toBe(expanded);
			// The last line stays readable as the collapsed preview.
			expect(rendered).toContain("body detail");
		}
	});
	test.each(["tool", "answer", "end"])("auto-expands live thinking and collapses on %s", (phase) => {
		initTheme("dark");
		const thinking = { type: "thinking" as const, thinking: "live reasoning\nlatest detail" };
		const component = new AssistantMessageComponent();
		component.updateContent(createAssistantMessage([thinking]), true);
		let rendered = stripAnsi(component.render(80).join("\n"));
		expect(rendered).toContain("▾ Thinking...");
		expect(rendered).toContain("live reasoning");
		const next =
			phase === "tool"
				? [thinking, { type: "toolCall" as const, id: "tool", name: "read", arguments: {} }]
				: phase === "answer"
					? [thinking, { type: "text" as const, text: "answer" }]
					: [thinking];
		component.updateContent(createAssistantMessage(next), phase !== "end");
		rendered = stripAnsi(component.render(80).join("\n"));
		expect(rendered).toContain("▸ Thought");
		expect(rendered).not.toContain("live reasoning");
		// Collapsing keeps one preview line instead of dropping the thought entirely.
		expect(rendered).toContain("latest detail");
	});
	test("adds OSC 133 zone markers to assistant messages without tool calls", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(createAssistantMessage([{ type: "text", text: "hello" }]));
		const lines = component.render(40);

		expect(lines).not.toHaveLength(0);
		expect(lines[0]).toContain(OSC133_ZONE_START);
		expect(lines[lines.length - 1].startsWith(OSC133_ZONE_END + OSC133_ZONE_FINAL)).toBe(true);
	});

	// #9549: container output is reused across frames, so markers must not be added to it in place.
	test("adds OSC 133 zone markers once across repeated renders", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(createAssistantMessage([{ type: "text", text: "hello" }]));
		const first = component.render(40);
		const second = component.render(40);

		expect(second).toBe(first);
		expect(second[0]!.split(OSC133_ZONE_START)).toHaveLength(2);
		expect(second[second.length - 1]!.split(OSC133_ZONE_END)).toHaveLength(2);

		component.invalidate();
		const invalidated = component.render(40);
		expect(invalidated[0]!.split(OSC133_ZONE_START)).toHaveLength(2);
		expect(invalidated[invalidated.length - 1]!.split(OSC133_ZONE_END)).toHaveLength(2);
		expect(invalidated).toEqual(first);
	});

	test("does not add OSC 133 zone markers when assistant message contains tool calls", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "text", text: "calling tool" },
				{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "file.txt" } },
			]),
		);
		const rendered = component.render(60).join("\n");

		expect(rendered.includes(OSC133_ZONE_START)).toBe(false);
		expect(rendered.includes(OSC133_ZONE_END)).toBe(false);
		expect(rendered.includes(OSC133_ZONE_FINAL)).toBe(false);
	});

	test("renders length stops with neutral truncation wording", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([{ type: "thinking", thinking: "private reasoning" }], { stopReason: "length" }),
			true,
		);
		const rendered = component.render(80).join("\n");

		expect(rendered).toContain("Thought");
		expect(rendered).toContain("Response was truncated before completion.");
	});

	test("coalesces adjacent thinking blocks into one hidden thinking label", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "thinking", thinking: "first thought" },
				{ type: "thinking", thinking: "" },
				{ type: "thinking", thinking: "second thought" },
				{ type: "text", text: "answer" },
			]),
			true,
		);
		const rendered = stripAnsi(component.render(80).join("\n"));

		expect(rendered.match(/Thought/g)).toHaveLength(1);
		expect(rendered).toContain("answer");
	});

	test("renders nothing for hidden thinking with an empty label", () => {
		initTheme("dark");

		const thinkingOnly = new AssistantMessageComponent(
			createAssistantMessage(
				[
					{ type: "thinking", thinking: "reasoning" },
					{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "file.txt" } },
				],
				{ stopReason: "toolUse" },
			),
			true,
			undefined,
			"",
		);
		expect(thinkingOnly.render(80)).toEqual([]);

		const withText = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "thinking", thinking: "reasoning" },
				{ type: "text", text: "answer" },
			]),
			true,
			undefined,
			"",
		);
		expect(withText.render(80).map((line) => stripAnsi(line).trim())).toEqual(["", "answer"]);
	});

	test("keeps label row and spacing for hidden thinking with a label", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "thinking", thinking: "reasoning" },
				{ type: "text", text: "answer" },
			]),
			true,
		);
		expect(component.render(80).map((line) => stripAnsi(line).trim())).toEqual([
			"",
			expect.stringContaining("▸ Thought"),
			"",
			"answer",
		]);
	});

	test("collapses individual thinking runs when clicked", () => {
		initTheme("dark");
		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "thinking", thinking: "first reasoning\nfirst detail" },
				{ type: "text", text: "answer" },
				{ type: "thinking", thinking: "second reasoning" },
			]),
			false,
		);
		const width = 80;
		const lines = component.render(width);
		const firstThinkingRow = lines.findIndex((line) => stripAnsi(line).includes("first reasoning"));
		expect(firstThinkingRow).toBeGreaterThanOrEqual(0);
		const event: TuiMouseEvent = {
			type: "click",
			button: "left",
			x: 1,
			y: firstThinkingRow,
			screenX: 1,
			screenY: firstThinkingRow,
			width,
			height: lines.length,
			shift: false,
			alt: false,
			ctrl: false,
			clickCount: 1,
		};
		expect(component.handleMouse(event)?.handled).toBe(true);

		const collapsed = stripAnsi(component.render(width).join("\n"));
		expect(collapsed).not.toContain("first reasoning");
		expect(collapsed).toContain("first detail");
		expect(collapsed).toContain("Thought");
		expect(collapsed).toContain("second reasoning");
	});

	test("keeps the transcript thought collapsed while streaming and expands it on click", () => {
		initTheme("dark");
		// The transcript opts out of live expansion: ninth argument false, after messageId and the
		// transformer timestamp that the restored path uses.
		const component = new AssistantMessageComponent(
			undefined,
			true,
			undefined,
			"Thinking...",
			1,
			[],
			undefined,
			undefined,
			false,
		);
		component.updateContent(
			createAssistantMessage([{ type: "thinking", thinking: "live reasoning\nlatest detail" }]),
			true,
		);
		let rendered = stripAnsi(component.render(80).join("\n"));
		expect(rendered).toContain("▸ Thinking...");
		expect(rendered).not.toContain("live reasoning");
		expect(rendered).toContain("latest detail");

		const row = component.render(80).findIndex((line) => stripAnsi(line).includes("Thinking..."));
		expect(component.handleMouse(mouseEvent(component, "click", row))?.handled).toBe(true);
		rendered = stripAnsi(component.render(80).join("\n"));
		expect(rendered).toContain("▾ Thinking...");
		expect(rendered).toContain("live reasoning");
	});

	test("leaves a drag to text selection instead of toggling the thought", () => {
		initTheme("dark");
		const component = new AssistantMessageComponent(
			createAssistantMessage([{ type: "thinking", thinking: "reasoning body" }]),
			false,
		);
		const row = component.render(80).findIndex((line) => stripAnsi(line).includes("reasoning body"));
		expect(row).toBeGreaterThanOrEqual(0);
		for (const type of ["press", "drag", "release"] as const) {
			expect(component.handleMouse(mouseEvent(component, type, row + 1))?.handled).not.toBe(true);
		}
		expect(stripAnsi(component.render(80).join("\n"))).toContain("reasoning body");
	});

	test("shows the message time on the thinking header", () => {
		initTheme("dark");
		const message = createAssistantMessage([{ type: "thinking", thinking: "reasoning" }]);
		const component = new AssistantMessageComponent(message);
		const header = stripAnsi(component.render(80)[1] ?? "");
		// The clock ends one column short of the edge so the transcript's auto scrollbar cannot
		// cover its last digit; thinking and tool rows still line up.
		expect(header.trimEnd().endsWith(formatMessageTime(message.timestamp))).toBe(true);
		expect(header.endsWith(" ")).toBe(true);
		expect(visibleWidth(header)).toBe(80);
	});

	test("uses configured output padding for text and thinking", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "text", text: "hello" },
				{ type: "thinking", thinking: "reasoning" },
			]),
			false,
			undefined,
			"Thinking...",
			1,
		);
		const lines = component.render(80).map((line) => stripAnsi(line));

		expect(lines.some((line) => line.includes(" hello"))).toBe(true);
		expect(lines.some((line) => line.includes(" reasoning"))).toBe(true);

		component.setOutputPad(0);
		const updatedLines = component.render(80).map((line) => stripAnsi(line));
		expect(updatedLines.some((line) => line.startsWith("hello"))).toBe(true);
		expect(updatedLines.some((line) => line.startsWith("reasoning"))).toBe(true);
	});

	test("chains Markdown transformers in registration order", () => {
		initTheme("dark");
		const calls: string[] = [];
		const message = createAssistantMessage([{ type: "text", text: "The result is $x^2$." }]);
		const component = new AssistantMessageComponent(message, false, undefined, "Thinking...", 1, [
			(markdown, context) => {
				calls.push("formula");
				expect(context).toEqual({ messageType: "assistant", isStreaming: false, availableWidth: 78 });
				return markdown.replace("$x^2$", "x²");
			},
			(markdown) => {
				calls.push("suffix");
				return `${markdown} Done.`;
			},
		]);

		expect(stripAnsi(component.render(80).join("\n"))).toContain("The result is x². Done.");
		expect(calls).toEqual(["formula", "suffix"]);
	});

	test("identifies partial assistant Markdown as streaming", () => {
		initTheme("dark");
		const streamingStates: boolean[] = [];
		const message = createAssistantMessage([{ type: "text", text: "partial" }]);
		const component = new AssistantMessageComponent(undefined, false, undefined, "Thinking...", 1, [
			(markdown, context) => {
				streamingStates.push(context.isStreaming);
				return context.isStreaming ? markdown : `${markdown} transformed`;
			},
		]);

		component.updateContent(message, true);
		expect(stripAnsi(component.render(80).join("\n"))).not.toContain("transformed");

		component.updateContent(message, false);
		expect(stripAnsi(component.render(80).join("\n"))).toContain("partial transformed");
		expect(streamingStates).toEqual([true, false]);
	});

	test("reapplies Markdown transformers when available width changes", () => {
		initTheme("dark");
		const availableWidths: number[] = [];
		const component = new AssistantMessageComponent(
			createAssistantMessage([{ type: "text", text: "answer" }]),
			false,
			undefined,
			"Thinking...",
			1,
			[
				(markdown, context) => {
					availableWidths.push(context.availableWidth);
					return `${markdown} (${context.availableWidth})`;
				},
			],
		);

		expect(stripAnsi(component.render(80).join("\n"))).toContain("answer (78)");
		component.render(80);
		expect(stripAnsi(component.render(60).join("\n"))).toContain("answer (58)");
		expect(availableWidths).toEqual([78, 58]);
	});

	test("continues the Markdown transformer chain when a transformer throws", () => {
		initTheme("dark");
		const calls: string[] = [];
		const component = new AssistantMessageComponent(
			createAssistantMessage([{ type: "text", text: "still visible" }]),
			false,
			undefined,
			"Thinking...",
			1,
			[
				(markdown) => {
					calls.push("first");
					return markdown.replace("still", "remains");
				},
				() => {
					calls.push("throw");
					throw new Error("broken transformer");
				},
				(markdown) => {
					calls.push("last");
					return `${markdown} after error`;
				},
			],
		);

		expect(stripAnsi(component.render(80).join("\n"))).toContain("remains visible after error");
		expect(calls).toEqual(["first", "throw", "last"]);
	});

	test("transforms text and thinking Markdown without mutating the original message", () => {
		initTheme("dark");
		const message = createAssistantMessage([
			{ type: "text", text: "answer" },
			{ type: "thinking", thinking: "reasoning" },
		]);
		const component = new AssistantMessageComponent(message, false, undefined, "Thinking...", 1, [
			(markdown, { messageType }) => {
				return `${messageType}:${markdown}`;
			},
		]);

		const rendered = stripAnsi(component.render(80).join("\n"));
		expect(rendered).toContain("assistant:answer");
		expect(rendered).toContain("assistant-thinking:reasoning");
		expect(message.content).toEqual([
			{ type: "text", text: "answer" },
			{ type: "thinking", thinking: "reasoning" },
		]);
	});

	test("uses configured output padding for user messages", () => {
		initTheme("dark");

		const paddedComponent = new UserMessageComponent("hello", undefined, 1);
		const paddedLines = paddedComponent.render(40).map((line) => stripAnsi(line));
		expect(paddedLines.some((line) => line.startsWith(" hello"))).toBe(true);

		const unpaddedComponent = new UserMessageComponent("hello", undefined, 0);
		const unpaddedLines = unpaddedComponent.render(40).map((line) => stripAnsi(line));
		expect(unpaddedLines.some((line) => line.startsWith("hello"))).toBe(true);
	});
});
