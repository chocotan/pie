import { Container, type Terminal } from "@earendil-works/pi-tui";

/** Hide the combined floating widget region when it exceeds the terminal size thresholds. */
export class FloatingWidgetContainer extends Container {
	private readonly terminal: Terminal;
	private readonly hiddenLines: readonly string[] = [];

	constructor(terminal: Terminal) {
		super();
		this.terminal = terminal;
	}

	override render(width: number): readonly string[] {
		if (width > this.terminal.columns * 0.6) return this.hiddenLines;
		const lines = super.render(width);
		return lines.length > this.terminal.rows * 0.5 ? this.hiddenLines : lines;
	}
}
