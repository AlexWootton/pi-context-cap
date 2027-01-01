import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, it, type TestContext } from "node:test";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@mariozechner/pi-coding-agent";
import install from "../index.ts";

const fixtureRoot = mkdtempSync(join(import.meta.dirname, ".context-cap-"));
process.env.PI_CODING_AGENT_DIR = join(fixtureRoot, "agent");
after(() => rmSync(fixtureRoot, { recursive: true, force: true }));

it("does not apply or persist invalid command syntax", async (t) => {
	const session = harness(t);
	await session.start();
	await session.command("128k");
	const before = session.entries();
	for (const invalid of ["0", "-1k", "NaN", "Infinity", "lots"]) {
		await session.command(invalid);
		assert.equal(session.notices.at(-1)?.level, "error", invalid);
		assert.deepEqual(session.entries(), before, invalid);
		assert.equal(session.model.contextWindow, 128_000, invalid);
	}
});

it("truncates low, fractional and oversized command caps without storing non-finite numbers", async (t) => {
	const session = harness(t, { models: [model(), model("small", 24_000)] });
	await session.start();
	for (const [input, windows] of [
		["0.0001k", [1, 1]],
		["101", [101, 101]],
		["50.0009k", [50_000, 24_000]],
		["2m", [1_000_000, 24_000]],
		["150%", [1_000_000, 24_000]],
		["9".repeat(400), [1_000_000, 24_000]],
	] as const) {
		await session.command(input);
		assert.equal(session.notices.at(-1)?.level, "info", input);
		assert.deepEqual(session.windows(), windows, input);
	}
	assert(session.notices.some((n) => /default compaction reserve/.test(n.message)));
	assert.deepEqual(session.entries().at(-1)?.data, { percent: 100 });
});

it("warns about a small session cap only for the active model's lowered window", async (t) => {
	const session = harness(t, { models: [model(), model("tiny", 4_096), model("small", 32_768)] });
	await session.start();
	await session.command("max");
	await session.command("50");
	assert.deepEqual(session.windows(), [500_000, 2_048, 16_384]);
	assert(!session.notices.some((n) => /compaction reserve/.test(n.message)));
	await session.command("1%");
	assert.match(session.notices.find((n) => n.level === "warning")?.message ?? "", /cap 10000 is at or below/);
});

it("truncates malformed and oversized persisted entries and does not rewrite them", async (t) => {
	const session = harness(t);
	await session.start();
	for (const [entry, effective] of [
		[null, 200_000],
		["128k", 200_000],
		[{}, 200_000],
		[{ tokens: 128_000, percent: 50 }, 200_000],
		[{ tokens: null }, 1_000_000],
		[{ percent: "50" }, 1_000_000],
		[{ tokens: NaN }, 1_000_000],
		[{ percent: Infinity }, 1_000_000],
		[{ tokens: 0 }, 1_000_000],
		[{ percent: -25 }, 1_000_000],
		[{ percent: 1.25 }, 12_500],
		[{ tokens: 50_000.9 }, 50_000],
		[{ tokens: 2_000_000 }, 1_000_000],
		[{ percent: 110 }, 1_000_000],
	] as const) {
		session.manager.appendCustomEntry("context-cap", entry);
		const before = session.entries();
		await session.emit("session_tree");
		assert.equal(session.model.contextWindow, effective, String(JSON.stringify(entry)));
		assert.deepEqual(session.entries(), before);
	}
});

it("lowers, raises and clears caps on a spread copy and tracks native windows per provider", async (t) => {
	const first = model();
	const second = { ...first, provider: "another", contextWindow: 400_000 };
	const session = harness(t, { models: [first, second] });
	await session.start();
	session.model = { ...first };
	for (const [input, active, other] of [
		["128k", 128_000, 128_000],
		["75%", 750_000, 300_000],
		["max", 1_000_000, 400_000],
		["off", 200_000, 200_000],
	] as const) {
		await session.command(input);
		assert.deepEqual([...session.windows(), session.model.contextWindow], [active, other, active]);
	}
});

it("preserves fresh and copied windows when the registry refreshes before the active model", async (t) => {
	const original = model();
	const models = [original];
	const session = harness(t, { models });
	await session.start();
	assert.equal(original.contextWindow, 200_000);

	const refreshed = { ...original, contextWindow: 400_000 };
	models[0] = refreshed;
	await session.command("max");
	assert.deepEqual([refreshed.contextWindow, original.contextWindow], [400_000, 1_000_000]);

	await session.command("50%");
	assert.deepEqual([refreshed.contextWindow, original.contextWindow], [200_000, 500_000]);
	session.model = { ...refreshed };
	await session.command("max");
	assert.deepEqual([refreshed.contextWindow, session.model.contextWindow], [400_000, 400_000]);
});

it("restores shared windows and refuses commands when a second session starts", async (t) => {
	const shared = model();
	const first = harness(t, { models: [shared] });
	await first.start();
	first.model = { ...shared };
	await first.command("128k");

	// A Pi reload can evaluate the entry point again in the same process.
	const { default: secondInstall } = await import(new URL("../index.ts?second-runtime", import.meta.url).href);
	const distinct = { ...shared, contextWindow: 400_000 };
	const second = harness(t, { models: [distinct], factory: secondInstall });
	second.model = { ...shared };
	second.manager.appendCustomEntry("context-cap", { tokens: 64_000 });
	await second.start("resume");
	assert.deepEqual(
		[shared.contextWindow, distinct.contextWindow, first.model.contextWindow, second.model.contextWindow],
		[1_000_000, 200_000, 1_000_000, 200_000],
	);
	// Without a session cap, idle input keeps upstream's shared configured cap.
	await first.emit("input");
	assert.deepEqual([shared.contextWindow, first.model.contextWindow], [200_000, 200_000]);

	for (const session of [first, second]) {
		const before = session.entries();
		await session.command("500k");
		assert.match(session.notices.at(-1)?.message ?? "", /one live Pi session per process/);
		assert.equal(session.notices.at(-1)?.level, "error");
		assert.deepEqual(session.entries(), before);
		assert.equal(shared.contextWindow, 200_000);
	}

	await first.emit("session_shutdown", "quit");
	await second.emit("input");
	assert.equal(distinct.contextWindow, 64_000);
	await second.command("max");
	assert.deepEqual([distinct.contextWindow, second.model.contextWindow], [400_000, 1_000_000]);
});

it("follows branch history across tree navigation, fork, reload, new and resume", async (t) => {
	const session = harness(t);
	await session.start();
	await session.command("128k");
	const forkPoint = session.manager.getLeafId()!;
	await session.command("500k");
	const originalLeaf = session.manager.getLeafId()!;
	session.manager.branch(forkPoint);
	await session.emit("session_tree");
	assert.equal(session.model.contextWindow, 128_000);
	session.manager.branch(originalLeaf);
	await session.emit("session_tree");
	assert.equal(session.model.contextWindow, 500_000);

	// A fork from forkPoint carries that branch's cap entry.
	const fork = SessionManager.inMemory(session.cwd);
	fork.appendCustomEntry("context-cap", { tokens: 128_000 });
	let active = session;
	// afterShutdown: a session cap restores native windows on shutdown; configured caps stay.
	for (const [reason, manager, effective, afterShutdown] of [
		["fork", fork, 128_000, 1_000_000],
		["reload", fork, 128_000, 1_000_000],
		["new", SessionManager.inMemory(), 200_000, 1_000_000],
		["resume", session.manager, 500_000, 200_000],
	] as const) {
		await active.emit("session_shutdown", reason);
		assert.equal(session.model.contextWindow, afterShutdown, reason);
		active = harness(t, { manager, models: [session.model] });
		await active.start(reason);
		assert.equal(active.model.contextWindow, effective, reason);
	}
});

it("applies a command while the agent is in flight", async (t) => {
	const session = harness(t, { isIdle: () => false });
	await session.start();
	await session.command("128k");
	assert.equal(session.model.contextWindow, 128_000);
	assert.deepEqual(session.entries().at(-1)?.data, { tokens: 128_000 });
});

it("uses only own per-model overrides and warns, without overriding, on caps below the reserve", async (t) => {
	const session = harness(t, { models: [model(), model("constructor", 400_000), model("short")] });
	mkdirSync(join(session.cwd, ".pi", "extensions"), { recursive: true });
	writeFileSync(join(session.cwd, ".pi", "extensions", "context-cap.json"), JSON.stringify({
		cap: 150_000,
		appliesOver: 0,
		models: { "claude-test": 100, short: "invalid" },
	}));
	await session.start();
	assert.deepEqual(session.windows(), [100, 400_000, 1_000_000]);
	assert(session.notices.some((n) => n.level === "warning" && /default compaction reserve/.test(n.message)));
	await session.command("101");
	assert.deepEqual(session.windows(), [101, 101, 101]);
	await session.command("off");
	assert.deepEqual(session.windows(), [100, 400_000, 1_000_000]);
});

function harness(t: TestContext, options: {
	models?: ReturnType<typeof model>[];
	manager?: SessionManager;
	isIdle?: () => boolean;
	factory?: typeof install;
} = {}) {
	const cwd = mkdtempSync(join(fixtureRoot, "project-"));
	const models = options.models ?? [model()];
	const manager = options.manager ?? SessionManager.inMemory(cwd);
	const notices: Array<{ message: string; level: string }> = [];
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	let command: (args: string, ctx: ExtensionContext) => Promise<void>;
	(options.factory ?? install)({
		on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => handlers.set(name, handler),
		registerCommand: (_name: string, options: { handler: typeof command }) => { command = options.handler; },
		appendEntry: (type: string, data: unknown) => manager.appendCustomEntry(type, data),
	} as unknown as ExtensionAPI);
	const ctx = {
		cwd,
		model: models[0],
		modelRegistry: {
			getAll: () => models,
			find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
		},
		hasUI: true,
		sessionManager: manager,
		isIdle: options.isIdle ?? (() => true),
		ui: { notify: (message: string, level: string) => notices.push({ message, level }) },
	};
	const context = ctx as unknown as ExtensionContext;
	const emit = async (type: string, reason?: string) => handlers.get(type)?.({ type, reason }, context);
	t.after(() => emit("session_shutdown", "quit"));
	return {
		cwd, manager, notices, emit,
		get model() { return ctx.model; },
		set model(value) { ctx.model = value; },
		start: (reason = "startup") => emit("session_start", reason),
		command: (args: string) => command(args, context),
		windows: () => models.map((m) => m.contextWindow),
		entries: () => manager.getBranch().filter((entry) => entry.type === "custom"),
	};
}

function model(id = "claude-test", contextWindow = 1_000_000) {
	return { provider: "test", id, contextWindow };
}
