import { Spacer, Text } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { FloatingWidgetContainer } from "../src/modes/interactive/components/floating-widget-container.ts";

const lines = (count: number) => new Text(Array.from({ length: count }, (_, index) => `Row ${index}`).join("\n"), 0, 0);

describe("floating widget size limits", () => {
	it("allows exactly 60% width and 50% height, hiding only when either limit is exceeded", () => {
		const terminal = new VirtualTerminal(100, 20);
		const container = new FloatingWidgetContainer(terminal);
		const content = lines(10);
		container.addChild(content);
		expect(container.render(60)).toHaveLength(10);
		expect(container.render(61)).toEqual([]);
		expect(container.render(60)).toHaveLength(10);
		content.setText(Array.from({ length: 11 }, () => "Too tall").join("\n"));
		expect(container.render(60)).toEqual([]);
	});

	it("measures the complete stack including panel spacing before hiding", () => {
		const terminal = new VirtualTerminal(100, 20);
		const container = new FloatingWidgetContainer(terminal);
		const second = lines(5);
		container.addChild(lines(4));
		container.addChild(new Spacer(1));
		container.addChild(second);
		expect(container.render(45)).toHaveLength(10);
		second.setText(Array.from({ length: 6 }, () => "Second panel").join("\n"));
		expect(container.render(45)).toEqual([]);
		second.setText("Shorter panel");
		expect(container.render(45)).toHaveLength(6);
	});

	it("automatically restores content when terminal width or height is sufficient again", () => {
		const terminal = new VirtualTerminal(50, 20);
		const container = new FloatingWidgetContainer(terminal);
		container.addChild(lines(10));
		expect(container.render(30)).toHaveLength(10);
		terminal.resize(49, 20);
		expect(container.render(30)).toEqual([]);
		terminal.resize(50, 19);
		expect(container.render(30)).toEqual([]);
		terminal.resize(50, 20);
		expect(container.render(30)).toHaveLength(10);
	});

	it("skips rendering children while the overlay is too wide and does not restore removed content", () => {
		const terminal = new VirtualTerminal(40, 24);
		const child = { render: vi.fn(() => ["Owned widget"]), invalidate: vi.fn() };
		const container = new FloatingWidgetContainer(terminal);
		container.addChild(child);
		expect(container.render(28)).toEqual([]);
		expect(child.render).not.toHaveBeenCalled();
		terminal.resize(100, 24);
		expect(container.render(45)).toEqual(["Owned widget"]);
		container.clear();
		terminal.resize(40, 24);
		expect(container.render(28)).toEqual([]);
		terminal.resize(100, 24);
		expect(container.render(45)).toEqual([]);
	});
});
