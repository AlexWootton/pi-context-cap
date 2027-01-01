import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
	formatSessionCap,
	nativeWindow,
	parseCapCommand,
	parseSessionCap,
	readSessionCap,
	restoreWindows,
	sessionWindow,
	writeWindow,
} from "../caps.ts";

function claude(contextWindow = 1_000_000) {
	return { provider: "anthropic", id: "claude-opus", contextWindow };
}

describe("writeWindow and nativeWindow", () => {
	afterEach(() => restoreWindows());

	it("remembers the native window of a written model", () => {
		const model = claude();
		assert.equal(writeWindow(model, 200_000), true);
		assert.deepEqual([model.contextWindow, nativeWindow(model)], [200_000, 1_000_000]);
	});

	it("recognizes a spread copy of a written model", () => {
		const model = claude();
		writeWindow(model, 200_000);
		assert.equal(nativeWindow({ ...model }), 1_000_000);
	});

	it("treats an externally replaced window as the new native window", () => {
		const model = claude();
		writeWindow(model, 200_000);
		model.contextWindow = 400_000;
		assert.equal(nativeWindow(model), 400_000);
	});

	it("restores written models and copies, leaving other objects alone", () => {
		const model = claude(), copy = { ...claude(), contextWindow: 200_000 }, fresh = claude(400_000);
		writeWindow(model, 200_000);
		restoreWindows([copy, fresh]);
		assert.deepEqual([model, copy, fresh].map((m) => m.contextWindow), [1_000_000, 1_000_000, 400_000]);
	});

	it("has no native window for unknown limits", () => {
		assert.deepEqual([claude(0), { ...claude(), contextWindow: undefined }].map(nativeWindow), [undefined, undefined]);
	});
});

describe("sessionWindow", () => {
	it("rounds tokens down within [the minimum window, native]", () => {
		assert.deepEqual([0.1, 50_000.9, 2_000_000, Infinity].map((tokens) => sessionWindow({ tokens }, 1_000_000)), [32_768, 50_000, 1_000_000, 1_000_000]);
	});

	it("scales percent by the native window, keeping small natives native", () => {
		assert.deepEqual([50, 100, 0.0001].map((percent) => sessionWindow({ percent }, 400_000)), [200_000, 400_000, 32_768]);
		assert.equal(sessionWindow({ percent: 50 }, 4_096), 4_096);
	});
});

describe("readSessionCap", () => {
	it("reads valid entries and treats empty or ambiguous entries as cleared", () => {
		assert.deepEqual([{ tokens: 128_000 }, { percent: 50 }, {}, null, "128k", { tokens: 1, percent: 1 }].map(readSessionCap),
			[{ tokens: 128_000 }, { percent: 50 }, undefined, undefined, undefined, undefined]);
	});

	it("treats unusable numbers as the native window", () => {
		for (const entry of [{ tokens: null }, { tokens: 0 }, { percent: -25 }, { percent: "50" }, { tokens: NaN }]) {
			assert.deepEqual(readSessionCap(entry), { percent: 100 }, JSON.stringify(entry));
		}
	});
});

describe("parseCapCommand", () => {
	it("returns status for empty input", () => assert.deepEqual(parseCapCommand("  "), { kind: "status" }));
	it("returns clear for off", () => assert.deepEqual(parseCapCommand("OFF"), { kind: "clear" }));
	it("returns 100 percent for max", () => {
		assert.deepEqual(parseCapCommand("Max"), { kind: "set", cap: { percent: 100 } });
	});
	it("returns set for a token count", () => {
		assert.deepEqual(parseCapCommand("200k"), { kind: "set", cap: { tokens: 200_000 } });
	});
});

describe("parseSessionCap", () => {
	it("parses bare numbers up to 100 as percent", () => {
		assert.deepEqual(["50", "100", "12.5"].map(parseSessionCap), [{ percent: 50 }, { percent: 100 }, { percent: 12.5 }]);
	});

	it("parses a percent suffix", () => assert.deepEqual(parseSessionCap("75%"), { percent: 75 }));

	it("parses larger numbers and suffixes as tokens", () => {
		assert.deepEqual(
			["101", "1m", "1.5M", "200,000", "128_000"].map(parseSessionCap),
			[{ tokens: 101 }, { tokens: 1_000_000 }, { tokens: 1_500_000 }, { tokens: 200_000 }, { tokens: 128_000 }],
		);
	});

	it("clamps percent above 100", () => assert.deepEqual(parseSessionCap("150%"), { percent: 100 }));
	it("rejects invalid input", () => assert.throws(() => parseSessionCap("lots"), /invalid cap/));
	it("rejects zero", () => assert.throws(() => parseSessionCap("0"), /greater than zero/));
});

describe("formatSessionCap", () => {
	it("formats tokens", () => assert.equal(formatSessionCap({ tokens: 200_000 }), "200,000 tokens"));
	it("formats percent", () => assert.equal(formatSessionCap({ percent: 50 }), "50% of native"));
	it("formats 100 percent as max", () => assert.equal(formatSessionCap({ percent: 100 }), "max (native windows)"));
});
