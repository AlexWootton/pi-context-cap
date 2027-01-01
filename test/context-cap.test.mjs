import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { posix } from "node:path";
import { test } from "node:test";
import * as caps from "../caps.ts";

// Test the actual extension body with only the Pi import and filesystem
// dependencies substituted. No third-party package is installed or loaded.
const source = readFileSync(process.env.CONTEXT_CAP_SOURCE ?? new URL("../index.ts", import.meta.url), "utf-8");
const globalPath = "/fixture/agent/extensions/context-cap.json";
const projectPath = "/fixture/project/.pi/extensions/context-cap.json";
const imports = [
	/^import \{ existsSync, readFileSync \} from "node:fs";$/m,
	/^import \{ join \} from "node:path";$/m,
	/^import \{ getAgentDir,[^\n]+ from "@mariozechner\/pi-coding-agent";$/m,
	/^import \* as caps from "\.\/caps\.ts";$/m,
];
function makeExtension(files) {
	let body = source;
	for (const pattern of imports) {
		assert.match(body, pattern, "test adapter must match the actual import");
		body = body.replace(pattern, "");
	}
	assert.match(body, /export default function \(pi: ExtensionAPI\)/);
	body = body.replace("export default function (pi: ExtensionAPI)", "function extension(pi: ExtensionAPI)");
	const js = stripTypeScriptTypes(body);
	return new Function("existsSync", "readFileSync", "join", "getAgentDir", "caps", '"use strict";\n' + js + "\nreturn extension;")(
		(path) => files.has(path),
		(path) => { const value = files.get(path); if (value instanceof Error) throw value; return value; },
		posix.join,
		() => "/fixture/agent",
		caps,
	);
}
function model(id = "claude-opus", contextWindow = 1_000_000, provider = "anthropic") {
	return { id, contextWindow, provider };
}
function setup(models, { global, project, active = models[0], idle = true } = {}) {
	const files = new Map();
	const set = (path, value) => {
		if (value !== undefined) files.set(path, typeof value === "string" || value instanceof Error ? value : JSON.stringify(value));
	};
	set(globalPath, global); set(projectPath, project);
	const handlers = new Map(), notices = [];
	const ctx = {
		cwd: "/fixture/project",
		model: active,
		modelRegistry: {
			getAll: () => models,
			find: (provider, id) => models.find((m) => m.provider === provider && m.id === id),
		},
		hasUI: true,
		ui: { notify: (message, severity) => notices.push({ message, severity }) },
		isIdle: () => idle,
		sessionManager: { getBranch: () => [] },
	};
	makeExtension(files)({ on: (name, handler) => handlers.set(name, handler), registerCommand: () => {} });
	return {
		ctx, notices, files, setIdle: (value) => { idle = value; },
		emit: async (name) => handlers.get(name)?.({ type: name }, ctx),
		warnings: () => notices.filter((n) => n.severity === "warning").map((n) => n.message),
	};
}
test("default matching, strict threshold and nonmatching models", async () => {
	const models = [model(), model("CLAUDE-UPPER"), model("claude-small", 200_000), model("gpt", 1_000_000, "openai")];
	const s = setup(models); await s.emit("session_start");
	assert.deepEqual(models.map((m) => m.contextWindow), [200_000, 200_000, 200_000, 1_000_000]);
});
test("config layers, own per-model override and no increase", async () => {
	const models = [model(), model("gpt", 1_000_000), model("gemini", 1_000_000), model("small", 80_000)];
	const s = setup(models, {
		global: { cap: 150_000, appliesOver: 0, matchPatterns: ["*"], models: { gpt: 400_000, gemini: 300_000 } },
		project: { cap: 175_000, models: { gpt: 125_000 } },
	});
	await s.emit("session_start");
	assert.deepEqual(models.map((m) => m.contextWindow), [175_000, 125_000, 300_000, 80_000]);
	assert.equal(s.warnings().length, 0);
});
test("empty patterns disable global matching without disabling explicit model IDs", async () => {
	const models = [model(), model("gpt", 400_000)];
	await setup(models, { project: { matchPatterns: [], models: { gpt: 300_000 } } }).emit("session_start");
	assert.deepEqual(models.map((m) => m.contextWindow), [1_000_000, 300_000]);
});
test("invalid higher-priority fields retain lower-priority values; valid siblings apply", async () => {
	const models = [model(), model("gpt", 400_000), model("gemini", 400_000)];
	const s = setup(models, {
		global: { cap: 180_000, matchPatterns: ["claude"], models: { gpt: 90_000 } },
		project: { cap: -1, appliesOver: 0, matchPatterns: [5], models: { gpt: null, gemini: 123_000 } },
	});
	await s.emit("session_start");
	assert.deepEqual(models.map((m) => m.contextWindow), [180_000, 90_000, 123_000]);
	assert.equal(s.warnings().length, 3);
	assert(s.warnings().every((w) => w.includes(projectPath)));
});
test("malformed JSON and invalid root values fall back safely", async () => {
	for (const value of ["{", "null", "[]", "false", "42", '"string"', new Error("read denied")]) {
		const m = model();
		const s = setup([m], { global: { cap: 150_000 }, project: value });
		await s.emit("session_start");
		assert.equal(m.contextWindow, 150_000);
		assert.equal(s.warnings().length, 1, String(value));
	}
});
test("bad token counts never become reported windows", async () => {
	for (const literal of ["0", "-1", "1.5", '"100000"', "true", "null", "[]", "{}", "9007199254740992", "1e309"]) {
		const m = model();
		const s = setup([m], { project: `{"cap":${literal},"models":{"claude-opus":${literal}}}` });
		await s.emit("session_start");
		assert.equal(m.contextWindow, 200_000, literal);
		assert.equal(s.warnings().length, 2, literal);
	}
});
test("prototype names are ordinary model IDs, including explicit overrides", async () => {
	const models = ["constructor", "toString", "__proto__"].map((id) => model(id, 400_000));
	await setup(models).emit("session_start");
	assert.deepEqual(models.map((m) => m.contextWindow), [400_000, 400_000, 400_000]);
	const s = setup(models, { project: '{"matchPatterns":[],"models":{"__proto__":100000,"constructor":125000}}' });
	await s.emit("session_start");
	assert.deepEqual(models.map((m) => m.contextWindow), [125_000, 400_000, 100_000]);
	assert.equal(Object.getPrototypeOf({}), Object.prototype);
});
test("invalid threshold and malformed model-map container cannot disrupt valid fallback", async () => {
	const m = model();
	const s = setup([m], { global: { cap: 175_000, appliesOver: 0 }, project: { appliesOver: -1, models: ["x"] } });
	await s.emit("session_start");
	assert.equal(m.contextWindow, 175_000);
	assert.equal(s.warnings().length, 2);
});
test("unknown and invalid model metadata is left unchanged; unrelated models do not warn", async () => {
	const values = [null, 0, -2, NaN, "1000000"];
	const models = values.map((value, i) => model("claude-" + i, value));
	const absent = { id: "claude-absent", provider: "anthropic" }; models.push(absent);
	const unrelated = model("other-model", NaN, "fixture"); models.push(unrelated);
	const s = setup(models);
	await s.emit("session_start");
	assert.deepEqual(models.map((m) => m.contextWindow), [...values, undefined, NaN]);
	assert.equal(s.warnings().length, 3);
	assert(s.warnings().every((w) => !w.includes("other-model")));
});
test("positive provider windows retain the original downward behavior", async () => {
	const windows = [Infinity, 400_000.5, 9_007_199_254_740_992, 1.5];
	const models = windows.map((window, i) => model("claude-" + i, window));
	const s = setup(models, { project: { cap: 1, appliesOver: 0 } });
	await s.emit("session_start");
	assert.deepEqual(models.map((m) => m.contextWindow), [1, 1, 1, 1]);
	assert.equal(s.warnings().length, 1, "only the deduplicated default-reserve warning");
});
test("prototype-named models match wildcard policy unless explicitly overridden", async () => {
	const models = ["constructor", "toString", "__proto__"].map((id) => model(id, 400_000));
	await setup(models, { project: { matchPatterns: ["*"] } }).emit("session_start");
	assert.deepEqual(models.map((m) => m.contextWindow), [200_000, 200_000, 200_000]);
});
test("empty string pattern historically matches every model and remains meaningful", async () => {
	const m = model("other", 400_000);
	await setup([m], { project: { matchPatterns: [""] } }).emit("session_start");
	assert.equal(m.contextWindow, 200_000);
});
test("invalid configuration diagnostics are visible on stderr without UI", async (t) => {
	const logged = [];
	t.mock.method(console, "warn", (message) => logged.push(message));
	const m = model();
	const s = setup([m], { project: { cap: -5 } });
	s.ctx.hasUI = false;
	await s.emit("session_start");
	assert.equal(m.contextWindow, 200_000);
	assert.equal(s.warnings().length, 0);
	assert.equal(logged.length, 1);
	assert(logged[0].includes('[context-cap]') && logged[0].includes('context-cap.json') && logged[0].includes('invalid cap'));
});
test("read-only matching models cannot abort application to other models", async () => {
	const frozen = Object.freeze(model("claude-frozen"));
	const other = model("claude-mutable");
	const s = setup([frozen, other]);
	await s.emit("session_start");
	assert.equal(frozen.contextWindow, 1_000_000);
	assert.equal(other.contextWindow, 200_000);
	assert.equal(s.warnings().length, 1);
});
test("active model copy is capped, and freshly selected metadata is rechecked", async () => {
	const registry = model(), active = { ...registry };
	const s = setup([registry], { active });
	await s.emit("session_start");
	assert.equal(active.contextWindow, 200_000);
	assert.equal(registry.contextWindow, 200_000);
	registry.contextWindow = 800_000;
	s.ctx.model = { ...registry };
	await s.emit("model_select");
	assert.equal(registry.contextWindow, 200_000);
	assert.equal(s.ctx.model.contextWindow, 200_000);
});
test("session_start retains the original registry sweep even when isIdle is false", async () => {
	const first = model("claude-1"), second = model("claude-2");
	const s = setup([first, second], { idle: false });
	await s.emit("session_start");
	assert.deepEqual([first.contextWindow, second.contextWindow], [200_000, 200_000]);
});
test("only selected refreshed metadata is rechecked at idle input, not during streaming", async () => {
	const first = model("claude-1"), second = model("claude-2");
	const s = setup([first, second], { idle: true });
	await s.emit("session_start");
	// A later provider refresh may replace both values. This distinguishes
	// the late event handlers from the session_start sweep.
	first.contextWindow = second.contextWindow = 1_000_000;
	s.setIdle(false);
	await s.emit("model_select");
	await s.emit("input");
	assert.deepEqual([first.contextWindow, second.contextWindow], [1_000_000, 1_000_000]);
	s.setIdle(true);
	await s.emit("input");
	assert.deepEqual([first.contextWindow, second.contextWindow], [200_000, 1_000_000]);
});
test("small valid caps warn once per value, without silently overriding user settings", async () => {
	const models = [model("claude-1"), model("claude-2")];
	const s = setup(models, { project: { cap: 100 } });
	await s.emit("session_start");
	assert.deepEqual(models.map((m) => m.contextWindow), [100, 100]);
	assert.equal(s.warnings().length, 1);
	assert.match(s.warnings()[0], /default compaction reserve/);
	await s.emit("input");
	assert.equal(s.warnings().length, 1);
});
test("application is idempotent and never restores/raises an already lowered window", async () => {
	const m = model();
	const s = setup([m]); await s.emit("session_start"); await s.emit("session_start");
	assert.equal(m.contextWindow, 200_000);
	assert.equal(s.notices.filter((n) => n.severity === "info").length, 1);
	s.files.set(projectPath, '{"cap":500000}');
	await s.emit("session_start");
	assert.equal(m.contextWindow, 200_000);
});
test("shared model object limitation is explicit: no attempt to raise another session's metadata", async () => {
	const m = model();
	await setup([m], { project: { cap: 128_000, appliesOver: 0 } }).emit("session_start");
	await setup([m], { project: { cap: 500_000, appliesOver: 0 } }).emit("session_start");
	assert.equal(m.contextWindow, 128_000);
});
