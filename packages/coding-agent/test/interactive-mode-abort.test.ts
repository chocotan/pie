import { setKeybindings, TuiMainScreen } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultEditorTheme } from "../../tui/test/test-themes.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

type Deferred = { promise: Promise<void>; resolve: () => void };

function deferred(): Deferred {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

async function flushSubmissions(): Promise<void> {
	await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function createAbortHarness() {
	initTheme("dark");
	const keybindings = new KeybindingsManager({ "app.message.followUp": "alt+enter" });
	setKeybindings(keybindings);
	const tui = new TuiMainScreen(new VirtualTerminal());
	const defaultEditor = new CustomEditor(tui, defaultEditorTheme, keybindings);
	const editor = new CustomEditor(tui, defaultEditorTheme, keybindings);
	const aborts: Deferred[] = [];
	const steering: string[] = [];
	const followUp: string[] = [];
	const sent: string[] = [];
	const session = {
		isStreaming: true,
		isCompacting: false,
		isBashRunning: false,
		abort: vi.fn(() => {
			const abort = deferred();
			aborts.push(abort);
			return abort.promise;
		}),
		prompt: vi.fn(async (text: string, options?: { streamingBehavior?: "steer" | "followUp" }) => {
			if (options?.streamingBehavior === "steer") steering.push(text);
			if (options?.streamingBehavior === "followUp") followUp.push(text);
		}),
	};
	const restore = Reflect.get(InteractiveMode.prototype, "restoreQueuedMessagesToEditor") as (
		this: unknown,
		options?: { abort?: boolean },
	) => number;
	const waitForAbort = Reflect.get(InteractiveMode.prototype, "waitForPendingAbort") as (
		this: unknown,
	) => Promise<boolean>;
	const trackPendingAbort = Reflect.get(InteractiveMode.prototype, "trackPendingAbort") as (
		this: unknown,
		session: unknown,
		abort: Promise<void>,
	) => void;
	const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
		this: unknown,
		event: { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number },
	) => Promise<void>;
	const followUpSubmission = Reflect.get(InteractiveMode.prototype, "handleFollowUp") as (
		this: unknown,
	) => Promise<void>;
	const context = {
		defaultEditor,
		editor,
		session,
		pendingUserInputs: [] as string[],
		onInputCallback: (text: string) => sent.push(text),
		isBashMode: false,
		lastEscapeTime: 0,
		isShuttingDown: false,
		shutdownRequested: false,
		settingsManager: { getDoubleEscapeAction: () => "none" },
		ui: { requestRender: vi.fn(), onDebug: undefined },
		flushPendingBashComponents: vi.fn(),
		updatePendingMessagesDisplay: vi.fn(),
		isExtensionCommand: vi.fn(() => false),
		isInitialized: true,
		footer: { invalidate: vi.fn() },
		programStatus: { handleEvent: vi.fn() },
		showStatusIndicator: vi.fn(),
		retryEscapeHandler: undefined,
		queueCompactionMessage: vi.fn(),
		restoreQueuedMessagesToEditor(options?: { abort?: boolean }) {
			return restore.call(this, options);
		},
		waitForPendingAbort() {
			return waitForAbort.call(this);
		},
		trackPendingAbort(session: unknown, abort: Promise<void>) {
			return trackPendingAbort.call(this, session, abort);
		},
		handleEvent(event: { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number }) {
			return handleEvent.call(this, event);
		},
		handleFollowUp() {
			return followUpSubmission.call(this);
		},
		clearAllQueues() {
			const queued = { steering: [...steering], followUp: [...followUp] };
			steering.length = 0;
			followUp.length = 0;
			return queued;
		},
	};

	const setupKeyHandlers = Reflect.get(InteractiveMode.prototype, "setupKeyHandlers") as (this: unknown) => void;
	const setupSubmit = Reflect.get(InteractiveMode.prototype, "setupEditorSubmitHandler") as (this: unknown) => void;
	setupKeyHandlers.call(context);
	setupSubmit.call(context);

	// Mirror setCustomEditorComponent: callbacks act on InteractiveMode, not on the default editor instance.
	editor.onSubmit = defaultEditor.onSubmit;
	editor.onChange = defaultEditor.onChange;
	editor.onEscape = () => defaultEditor.onEscape?.();
	for (const [action, handler] of defaultEditor.actionHandlers) editor.actionHandlers.set(action, handler);

	return { context, defaultEditor, editor, session, aborts, steering, followUp, sent };
}

afterEach(() => {
	setKeybindings(new KeybindingsManager());
});

describe("InteractiveMode submission during abort", () => {
	it.each([
		{ label: "Enter", key: "\r" },
		{ label: "Alt+Enter", key: "\x1b\r" },
	])("holds $label on an active custom editor until the latest abort settles", async ({ key }) => {
		const harness = createAbortHarness();
		const submit = (text: string) => {
			harness.editor.setText(text);
			harness.editor.handleInput(key);
		};

		harness.editor.handleInput("\x1b");
		submit("first");
		harness.editor.handleInput("\x1b");
		submit("second");
		await flushSubmissions();

		expect(harness.session.abort).toHaveBeenCalledTimes(2);
		expect(harness.sent).toEqual([]);
		expect(harness.steering).toEqual([]);
		expect(harness.followUp).toEqual([]);

		harness.aborts[0]!.resolve();
		await flushSubmissions();
		expect(harness.sent).toEqual([]);

		harness.session.isStreaming = false;
		harness.aborts[1]!.resolve();
		await vi.waitFor(() => expect(harness.sent).toEqual(["first", "second"]));

		expect(harness.session.prompt).not.toHaveBeenCalled();
		expect(harness.steering).toEqual([]);
		expect(harness.followUp).toEqual([]);
	});

	it("holds a submission when Esc cancels a retry backoff", async () => {
		const harness = createAbortHarness();
		await harness.context.handleEvent({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1000 });
		harness.editor.handleInput("\x1b");
		harness.editor.setText("after retry");
		harness.editor.handleInput("\r");
		await flushSubmissions();

		expect(harness.session.abort).toHaveBeenCalledOnce();
		expect(harness.sent).toEqual([]);
		expect(harness.steering).toEqual([]);

		harness.session.isStreaming = false;
		harness.aborts[0]!.resolve();
		await vi.waitFor(() => expect(harness.sent).toEqual(["after retry"]));
		expect(harness.followUp).toEqual([]);
	});

	it("does not deliver an aborting session's submission after a session switch", async () => {
		const harness = createAbortHarness();
		harness.editor.handleInput("\x1b");
		harness.editor.setText("old session");
		harness.editor.handleInput("\r");
		harness.context.session = { ...harness.session, isStreaming: false };
		harness.aborts[0]!.resolve();
		await flushSubmissions();

		expect(harness.sent).toEqual([]);
		expect(harness.steering).toEqual([]);
		expect(harness.followUp).toEqual([]);
	});

	it("does not deliver a pending submission during shutdown", async () => {
		const harness = createAbortHarness();
		harness.editor.handleInput("\x1b");
		harness.editor.setText("do not send");
		harness.editor.handleInput("\r");
		harness.context.isShuttingDown = true;
		harness.session.isStreaming = false;
		harness.aborts[0]!.resolve();
		await flushSubmissions();

		expect(harness.sent).toEqual([]);
		expect(harness.steering).toEqual([]);
		expect(harness.followUp).toEqual([]);
	});
});
