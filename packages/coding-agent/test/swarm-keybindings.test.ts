import { getKeybindings, setKeybindings } from "@earendil-works/pi-tui";
import { expect, it, onTestFinished } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";

it("matches Swarm defaults and allows each action to be rebound independently", () => {
	const previous = getKeybindings();
	onTestFinished(() => setKeybindings(previous));
	const keys = new KeybindingsManager();
	setKeybindings(keys);
	for (const [action, data] of [
		["app.swarm.follow", "f"],
		["app.swarm.filter", "p"],
		["app.swarm.zoom", "z"],
		["app.swarm.expand", " "],
		["app.swarm.previous", "\x1b[Z"],
		["app.swarm.next", "\t"],
	] as const) {
		expect(getKeybindings().matches(data, action)).toBe(true);
		keys.setUserBindings({ [action]: "x" });
		expect(getKeybindings().matches(data, action)).toBe(false);
		expect(getKeybindings().matches("x", action)).toBe(true);
	}
});
