import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { TUI } from "@earendil-works/pi-tui";
import { type Component, Container, Text } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { createReadToolDefinition } from "../src/core/tools/read.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { FloatingWidgetContainer } from "../src/modes/interactive/components/floating-widget-container.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { createInteractiveTui, InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme, type Theme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const thinkingMessage: AssistantMessage = {
	role: "assistant",
	content: [{ type: "thinking", thinking: "hidden content\nlatest thought" }],
	api: "openai-responses",
	provider: "test",
	model: "test",
	timestamp: 0,
	stopReason: "stop",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
};

describe("native UI regressions", () => {
	beforeAll(() => initTheme("dark"));
	it.each(["read", "fallback", "self", "thought"])("keeps the %s header clickable after expansion", async (kind) => {
		const terminal = new VirtualTerminal(80, 24);
		const ui = createInteractiveTui({
			tuiMode: "fullscreen",
			terminal,
			showHardwareCursor: false,
			logDirectory: "/tmp",
		});
		const component =
			kind === "thought"
				? new AssistantMessageComponent(thinkingMessage)
				: new ToolExecutionComponent(
						kind,
						"call",
						{ path: "notes.txt" },
						{},
						kind === "read"
							? createReadToolDefinition("/tmp")
							: kind === "self"
								? {
										renderShell: "self",
										renderCall: () => new Text("self call", 0, 0),
										renderResult: () => new Text("hidden content", 0, 0),
									}
								: undefined,
						ui,
						"/tmp",
					);
		if (component instanceof ToolExecutionComponent)
			component.updateResult({
				content: [{ type: "text", text: "hidden content" }],
				isError: false,
				durationMs: 4200,
			});
		ui.setLayoutRoot(component);
		ui.start();
		try {
			await terminal.waitForRender();
			for (const expanded of [true, false, true, false]) {
				const row = terminal
					.getViewport()
					.findIndex((line) => (kind === "thought" ? line.includes(expanded ? "▸" : "▾") : line.includes("●")));
				expect(row).toBeGreaterThanOrEqual(0);
				terminal.sendInput(`\x1b[<0;3;${row + 1}M`);
				terminal.sendInput(`\x1b[<0;3;${row + 1}m`);
				await terminal.waitForRender();
				const screen = terminal.getViewport().join("\n");
				if (kind === "thought") expect(screen).toContain(expanded ? "▾" : "▸");
				else {
					expect(screen).toContain("●");
					expect(screen).not.toMatch(/[▸▾]/);
				}
				expect(screen.includes("hidden content")).toBe(expanded);
				// The collapsed thought keeps a one-line preview of its latest content.
				if (kind === "thought") expect(screen).toContain("latest thought");
			}
		} finally {
			ui.stop();
		}
	});

	it("renders one shared expansion hint for multiple tool calls", () => {
		const ui = createInteractiveTui({
			tuiMode: "fullscreen",
			terminal: new VirtualTerminal(),
			showHardwareCursor: false,
			logDirectory: "/tmp",
		});
		const chatContainer = new Container();
		for (const id of ["one", "two"]) {
			chatContainer.addChild(
				new ToolExecutionComponent(
					"read",
					id,
					{ path: "AGENTS.md" },
					{},
					createReadToolDefinition("/tmp"),
					ui,
					"/tmp",
				),
			);
		}
		const context = { chatContainer, toolOutputExpanded: false, outputPad: 1 };
		const prototype = InteractiveMode.prototype as unknown as {
			renderToolExpansionHint(this: typeof context, width: number): string[];
		};
		const text = stripAnsi(
			[...chatContainer.render(80), ...prototype.renderToolExpansionHint.call(context, 80)].join("\n"),
		);
		expect(text.match(/to expand/g)).toHaveLength(1);
		expect(text.trimEnd().endsWith("to expand")).toBe(true);
		context.toolOutputExpanded = true;
		expect(prototype.renderToolExpansionHint.call(context, 80)).toEqual([]);
		context.toolOutputExpanded = false;
		chatContainer.clear();
		expect(prototype.renderToolExpansionHint.call(context, 80)).toEqual([]);
	});

	it.each(["regular", "fullscreen"] as const)(
		"stacks and auto-hides floating widgets without losing focus (%s)",
		async (tuiMode) => {
			const terminal = new VirtualTerminal(100, 24);
			const ui = createInteractiveTui({
				tuiMode,
				terminal,
				showHardwareCursor: false,
				logDirectory: "/tmp",
			});
			const editor = { focused: false, render: () => ["Composer"], invalidate: () => {}, handleInput: vi.fn() };
			const context = {
				ui,
				widgetContainerAbove: new Container(),
				widgetContainerBelow: new Container(),
				floatingWidgetContainer: new FloatingWidgetContainer(ui.terminal),
				extensionWidgetsAbove: new Map<string, Component>(),
				extensionWidgetsBelow: new Map<string, Component>(),
				extensionWidgetsFloating: new Map<string, Component>(),
				floatingWidgetOrders: new Map<string, number>(),
				floatingWidgetOverlay: undefined as ReturnType<TUI["showOverlay"]> | undefined,
				renderWidgets() {
					prototype.renderWidgets.call(context);
				},
				renderFloatingWidgets() {
					prototype.renderFloatingWidgets.call(context);
				},
				renderWidgetContainer() {},
			};
			const prototype = InteractiveMode.prototype as unknown as {
				renderWidgets(this: typeof context): void;
				renderFloatingWidgets(this: typeof context): void;
				setExtensionWidget(
					this: typeof context,
					key: string,
					content: string[] | undefined,
					options?: { placement: "floating"; order: number },
				): void;
			};
			ui.addChild(editor);
			ui.setFocus(editor);
			ui.start();
			try {
				for (const [key, order] of [
					["Subagents", 20],
					["Todo", 10],
					["Subagents", 20],
				] as const)
					prototype.setExtensionWidget.call(context, key, [key], { placement: "floating", order });
				await terminal.waitForRender();
				let screen = terminal.getViewport();
				const todoRow = screen.findIndex((line) => line.includes("Todo"));
				const subagentRow = screen.findIndex((line) => line.includes("Subagents"));
				expect(todoRow).toBeGreaterThanOrEqual(0);
				expect(subagentRow).toBeGreaterThan(todoRow);
				expect(ui.getFocusedComponent()).toBe(editor);
				terminal.sendInput("draft");
				expect(editor.handleInput).toHaveBeenCalledWith("draft");
				const overlay = context.floatingWidgetOverlay;
				terminal.resize(46, 24);
				await terminal.waitForRender();
				expect(terminal.getViewport().join("\n")).not.toMatch(/Todo|Subagents/);
				expect(ui.hasOverlay()).toBe(false);
				expect(ui.getFocusedComponent()).toBe(editor);
				const detail = ui.showOverlay(new Text("Detail remains visible", 0, 0), { width: 30, row: 5, col: 0 });
				await terminal.waitForRender();
				expect(terminal.getViewport().join("\n")).toContain("Detail remains visible");
				expect(ui.hasOverlay()).toBe(true);
				detail.hide();
				terminal.resize(47, 24);
				await terminal.waitForRender();
				expect(terminal.getViewport().join("\n")).toContain("Todo");
				expect(terminal.getViewport().join("\n")).toContain("Subagents");
				expect(context.floatingWidgetOverlay).toBe(overlay);

				terminal.resize(100, 24);
				prototype.setExtensionWidget.call(context, "Todo", ["Todo", "one", "two", "three"], {
					placement: "floating",
					order: 10,
				});
				prototype.setExtensionWidget.call(context, "Subagents", ["Subagents", "four", "five", "six"], {
					placement: "floating",
					order: 20,
				});
				terminal.resize(100, 17);
				await terminal.waitForRender();
				expect(terminal.getViewport().join("\n")).not.toMatch(/Todo|Subagents/);
				expect(ui.hasOverlay()).toBe(false);
				terminal.resize(100, 18);
				await terminal.waitForRender();
				expect(terminal.getViewport().join("\n")).toContain("Todo");
				expect(terminal.getViewport().join("\n")).toContain("Subagents");
				expect(ui.hasOverlay()).toBe(true);
				expect(context.floatingWidgetOverlay).toBe(overlay);
				expect(ui.getFocusedComponent()).toBe(editor);
				terminal.resize(100, 24);
				prototype.setExtensionWidget.call(context, "Todo", undefined);
				await terminal.waitForRender();
				screen = terminal.getViewport();
				expect(screen.findIndex((line) => line.includes("Subagents"))).toBe(todoRow);
				expect(screen.join("\n")).not.toContain("Todo");
				prototype.setExtensionWidget.call(context, "Subagents", undefined);
				expect(context.floatingWidgetOverlay).toBeUndefined();
				terminal.resize(46, 18);
				terminal.resize(100, 24);
				await terminal.waitForRender();
				expect(terminal.getViewport().join("\n")).not.toMatch(/Todo|Subagents/);
			} finally {
				ui.stop();
			}
		},
	);
	it("closing a lower non-capturing overlay does not close the detail above it", async () => {
		const hideTodo = vi.fn();
		const hideDetail = vi.fn();
		const ui = {
			showOverlay: vi.fn().mockReturnValueOnce({ hide: hideTodo }).mockReturnValueOnce({ hide: hideDetail }),
			requestRender: vi.fn(),
			hideOverlay: vi.fn(),
		};
		const context = {
			editor: { getText: () => "draft", setText: vi.fn() },
			editorContainer: new Container(),
			ui: ui as unknown as TUI,
			extensionOverlays: new Map<ReturnType<TUI["showOverlay"]>, () => void>(),
			keybindings: new KeybindingsManager(),
		};
		const prototype = InteractiveMode.prototype as unknown as {
			showExtensionCustom(
				this: typeof context,
				factory: (ui: TUI, theme: Theme, keys: KeybindingsManager, done: () => void) => Component,
				options: { overlay: true },
			): Promise<void>;
		};
		let doneTodo!: () => void;
		let doneDetail!: () => void;
		const todo = prototype.showExtensionCustom.call(
			context,
			(_ui, _theme, _keys, done) => {
				doneTodo = done;
				return new Text("Todo", 0, 0);
			},
			{ overlay: true },
		);
		await Promise.resolve();
		const detail = prototype.showExtensionCustom.call(
			context,
			(_ui, _theme, _keys, done) => {
				doneDetail = done;
				return new Text("Detail", 0, 0);
			},
			{ overlay: true },
		);
		await Promise.resolve();
		doneTodo();
		await todo;
		expect(hideTodo).toHaveBeenCalledOnce();
		expect(hideDetail).not.toHaveBeenCalled();
		doneDetail();
		await detail;
		expect(hideDetail).toHaveBeenCalledOnce();
		expect(ui.hideOverlay).not.toHaveBeenCalled();
		expect(context.editor.setText).not.toHaveBeenCalled();
	});
});
