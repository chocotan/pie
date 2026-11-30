import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OutputAccumulator } from "../src/core/tools/output-accumulator.ts";

describe("OutputAccumulator temp file failures", () => {
	let testDir: string;

	beforeEach(() => {
		testDir = mkdtempSync(join(tmpdir(), "pie-output-accumulator-"));
		for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, join(testDir, "missing"));
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(testDir, { recursive: true, force: true });
	});

	it("keeps the bounded tail when the temp file cannot be written", async () => {
		const output = new OutputAccumulator({ maxBytes: 16, tempFilePrefix: "pie-test" });
		output.append(Buffer.from("a".repeat(64)));
		output.finish();
		await output.closeTempFile();

		const snapshot = output.snapshot();
		expect(snapshot.content).toBe("a".repeat(16));
		expect(snapshot.fullOutputFile).toEqual({ kind: "failed", error: expect.stringContaining("ENOENT") });
		expect(await output.readFullOutput(16)).toEqual({
			content: `[... 48 bytes omitted ...]\n\n${"a".repeat(16)}`,
			truncated: true,
		});
	});
});
