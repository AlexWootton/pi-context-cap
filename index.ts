/**
 * pi-context-cap
 *
 * Caps the reported `contextWindow` on selected models so pi's built-in
 * auto-compaction fires earlier than the model's native limit. Default
 * behavior targets long-context Claude models (1M window → 200k cap), but
 * the mechanism is fully general.
 *
 * No custom compaction logic: we tell pi the window is smaller and let
 * its existing `contextTokens > contextWindow - reserveTokens` trigger do
 * the work. All existing compaction behavior (hooks, summarization, error
 * handling) is preserved.
 *
 * What this is NOT:
 *   - A pricing-tier change. Current 1M Claude models bill at standard
 *     rates across the full window.
 *   - A serving-mode switch. There is no wire-level toggle that routes a
 *     capped request to a different serving path; the model identifier
 *     determines the mode.
 *
 * Config (optional; default is 200k cap on anthropic/claude models):
 *
 *   ~/.pi/agent/extensions/context-cap.json         (global)
 *   <cwd>/.pi/extensions/context-cap.json           (project override)
 *
 *   {
 *     "cap": 200000,                              // target contextWindow
 *     "appliesOver": 200000,                      // only touch models with native window > this
 *     "matchPatterns": ["anthropic", "claude"],   // id-substring match (case-insensitive); "*" matches all
 *     "models": {                                 // per-id overrides; always wins over pattern matching
 *       "claude-opus-4-7": 180000
 *     }
 *   }
 *
 * Caveat: pi's compaction trigger uses the *previous* assistant's reported
 * input-token count, so a single turn that injects more than `reserveTokens`
 * worth of new content (large tool output, pasted doc) can still cross the
 * cap. Leave a conservative buffer; this is not a hard request limit.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@mariozechner/pi-coding-agent";
import * as caps from "./caps.ts";

interface CapConfig {
	/** Target contextWindow value to cap affected models at. */
	cap: number;
	/** Only cap models whose native contextWindow exceeds this value. */
	appliesOver: number;
	/**
	 * Substrings matched against model.id (case-insensitive); "*" matches all.
	 * Per-model entries in models are applied regardless of this filter.
	 */
	matchPatterns: string[];
	/** Per-model-id overrides. Always win over pattern matching. */
	models: Record<string, number>;
}

const DEFAULT_CONFIG: CapConfig = {
	cap: 200_000,
	appliesOver: 200_000,
	matchPatterns: ["anthropic", "claude"],
	models: {},
};

// Pi's default reserve, not a claim about the user's live compaction settings.
const DEFAULT_RESERVE_TOKENS = 16_384;
type Warn = (message: string) => void;
type Model = NonNullable<ExtensionContext["model"]>;

const ENTRY_TYPE = "context-cap";
const COMPLETIONS = ["status", "off", "max", "50", "75", "128k", "200k", "272k", "400k", "500k", "1m"];
const ISOLATION_NOTICE = "session caps require one live Pi session per process; use a separate process";
// Sessions in this process, and those with an active session cap. Pi shares model objects between them.
const PROCESS_SESSIONS = Symbol.for("pi-context-cap.sessions");
const { live: liveSessions, capped: cappedSessions } = ((globalThis as {
	[PROCESS_SESSIONS]?: { live: Set<symbol>; capped: Set<symbol> };
})[PROCESS_SESSIONS] ??= { live: new Set(), capped: new Set() });

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Provider metadata is not our configuration: preserve the original comparison
// semantics for positive numbers, including Infinity and fractional reports.
// Every value we write is still a validated positive safe integer.
function isReportedWindow(value: unknown): value is number {
	return typeof value === "number" && value > 0;
}

function hasOwn(value: object, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(value, key);
}

function isTokenCount(value: unknown, min = 1): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}

/** Merge valid fields from a single layer; invalid overrides retain lower-priority values. */
function mergeConfig(cfg: CapConfig, raw: unknown, path: string, warn: Warn): void {
	const invalid = (field: string, expected: string) =>
		warn(`${path}: ignoring invalid ${field} (expected ${expected}); retaining inherited value`);
	if (!isRecord(raw)) {
		invalid("config", "a JSON object");
		return;
	}

	if (hasOwn(raw, "cap")) {
		if (isTokenCount(raw.cap)) cfg.cap = raw.cap;
		else invalid("cap", "a positive safe integer");
	}
	if (hasOwn(raw, "appliesOver")) {
		if (isTokenCount(raw.appliesOver, 0)) cfg.appliesOver = raw.appliesOver;
		else invalid("appliesOver", "a non-negative safe integer");
	}
	if (hasOwn(raw, "matchPatterns")) {
		if (Array.isArray(raw.matchPatterns) && raw.matchPatterns.every((p) => typeof p === "string")) {
			cfg.matchPatterns = [...raw.matchPatterns];
		} else {
			invalid("matchPatterns", "an array of strings");
		}
	}
	if (hasOwn(raw, "models")) {
		if (!isRecord(raw.models)) {
			invalid("models", "an object mapping model IDs to positive safe integers");
		} else {
			for (const [id, cap] of Object.entries(raw.models)) {
				if (isTokenCount(cap)) cfg.models[id] = cap;
				else invalid(`models[${JSON.stringify(id)}]`, "a positive safe integer");
			}
		}
	}
}

function loadConfig(cwd: string, warn: Warn): CapConfig {
	const paths = [
		join(getAgentDir(), "extensions", "context-cap.json"),
		join(cwd, ".pi", "extensions", "context-cap.json"),
	];
	const cfg: CapConfig = {
		...DEFAULT_CONFIG,
		matchPatterns: [...DEFAULT_CONFIG.matchPatterns],
		// Model IDs are data, including names such as "constructor" and "__proto__".
		models: Object.assign(Object.create(null), DEFAULT_CONFIG.models),
	};
	for (const path of paths) {
		if (!existsSync(path)) continue;
		try {
			const raw: unknown = JSON.parse(readFileSync(path, "utf-8"));
			mergeConfig(cfg, raw, path, warn);
		} catch {
			warn(`${path}: unable to read or parse JSON; retaining inherited config`);
		}
	}
	return cfg;
}

function matchesPatterns(modelId: string, patterns: string[]): boolean {
	const id = modelId.toLowerCase();
	return patterns.some((p) => p === "*" || id.includes(p.toLowerCase()));
}

/**
 * Pure selection point for future cap policies. "window" is the reported current
 * model window, not necessarily a true native value (another writer may have capped it).
 * Returning undefined leaves the model untouched.
 */
function getConfiguredCap(modelId: string, window: number, cfg: CapConfig): number | undefined {
	if (!isReportedWindow(window)) return undefined;
	if (hasOwn(cfg.models, modelId)) {
		const cap = cfg.models[modelId];
		return isTokenCount(cap) && cap < window ? cap : undefined;
	}
	if (window > cfg.appliesOver && window > cfg.cap && matchesPatterns(modelId, cfg.matchPatterns)) {
		return isTokenCount(cfg.cap) ? cfg.cap : undefined;
	}
	return undefined;
}

/**
 * Never increase the reported window or infer a native window from a mutated object.
 * This intentionally retains the original extension's downward-only behavior.
 */
function applyConfiguredCap(model: Model, cfg: CapConfig, warn: Warn): boolean {
	const window = model.contextWindow;
	// Some providers use zero or no window to indicate unknown limits.
	if (window == null || window === 0) return false;
	// The original extension leaves unrelated models untouched, so don't
	// produce warnings about unrelated provider metadata either.
	if (!hasOwn(cfg.models, model.id) && !matchesPatterns(model.id, cfg.matchPatterns)) return false;
	const label = `${model.provider}/${model.id}`;
	if (!isReportedWindow(window)) {
		warn(`${label}: invalid reported contextWindow; leaving model unchanged`);
		return false;
	}
	const cap = getConfiguredCap(model.id, window, cfg);
	if (cap === undefined) return false;
	warnIfBelowReserve(cap, warn);
	return writeCap(model, cap, warn);
}

/** Applies a session cap from the model's native window, so it can raise as well as lower. */
function applySessionCap(model: Model, cap: caps.SessionCap, warn: Warn): boolean {
	const native = caps.nativeWindow(model);
	return native !== undefined && writeCap(model, caps.sessionWindow(cap, native), warn);
}

function warnIfBelowReserve(cap: number, warn: Warn): void {
	if (cap > DEFAULT_RESERVE_TOKENS) return;
	// A custom reserve may be smaller; do not silently override valid user config.
	warn(`cap ${cap} is at or below Pi's default compaction reserve (${DEFAULT_RESERVE_TOKENS}); check your configured reserveTokens and keepRecentTokens`);
}

function writeCap(model: Model, cap: number, warn: Warn): boolean {
	const label = `${model.provider}/${model.id}`;
	try {
		if (!caps.writeWindow(model, cap)) {
			warn(`${label}: contextWindow update was not retained`);
			return false;
		}
		return true;
	} catch {
		warn(`${label}: could not update contextWindow; model metadata may be read-only`);
		return false;
	}
}

export default function (pi: ExtensionAPI) {
	let cfg: CapConfig | undefined;
	let configCwd: string | undefined;
	let sessionCap: caps.SessionCap | undefined;
	const session = Symbol("pi-context-cap session");
	const warned = new Set<string>();

	function warning(ctx: ExtensionContext): Warn {
		return (message) => {
			if (warned.has(message)) return;
			warned.add(message);
			if (ctx.hasUI) ctx.ui.notify(`context-cap: ${message}`, "warning");
			else console.warn(`[context-cap] ${message}`);
		};
	}

	function configFor(ctx: ExtensionContext, warn: Warn): CapConfig {
		if (!cfg || configCwd !== ctx.cwd) {
			cfg = loadConfig(ctx.cwd, warn);
			configCwd = ctx.cwd;
		}
		return cfg;
	}

	function isOnlySession(): boolean {
		return liveSessions.size === 1 && liveSessions.has(session);
	}

	/** The session cap wins over config, but only while this is the process's only live session. */
	function capModel(model: Model, settings: CapConfig, warn: Warn): boolean {
		if (!sessionCap || !isOnlySession()) return applyConfiguredCap(model, settings, warn);
		cappedSessions.add(session);
		return applySessionCap(model, sessionCap, warn);
	}

	/** Caps the whole registry and the active model; returns how many provider/model IDs were capped. */
	function sweep(ctx: ExtensionContext, warn: Warn): number {
		const settings = configFor(ctx, warn);
		const models = new Set(ctx.modelRegistry.getAll());
		if (ctx.model) models.add(ctx.model);
		const cappedIds = new Set<string>();
		for (const model of models) {
			if (capModel(model, settings, warn)) {
				cappedIds.add(JSON.stringify([model.provider, model.id]));
			}
		}
		return cappedIds.size;
	}

	/** Replaces this session's cap: restore native windows, then reapply from them. */
	function setSessionCap(next: caps.SessionCap | undefined, ctx: ExtensionContext, warn: Warn): void {
		if (sessionCap || next) caps.restoreWindows(ctx.model ? [ctx.model] : []);
		sessionCap = next;
		if (!next) cappedSessions.delete(session);
		sweep(ctx, warn);
	}

	pi.on("session_start", async (_event, ctx) => {
		warned.clear();
		const warn = warning(ctx);
		cfg = loadConfig(ctx.cwd, warn);
		configCwd = ctx.cwd;
		liveSessions.add(session);
		sessionCap = readBranchCap(ctx);
		if (!isOnlySession()) {
			// Another live session shares these model objects, so no session may keep a session cap.
			if (cappedSessions.size > 0) caps.restoreWindows(ctx.model ? [ctx.model] : []);
			if (sessionCap || cappedSessions.size > 0) warn(ISOLATION_NOTICE);
			cappedSessions.clear();
		}
		// Preserve the original session_start registry sweep. Subsequent input
		// and selection events are separately guarded against streaming.
		const cappedCount = sweep(ctx, warn);
		if (cappedCount > 0) {
			ctx.ui.notify(`context-cap: capped ${cappedCount} model(s)`, "info");
		}
	});

	pi.on("session_tree", async (_event, ctx) => setSessionCap(readBranchCap(ctx), ctx, warning(ctx)));

	pi.on("session_shutdown", async () => {
		liveSessions.delete(session);
		// Leave native windows for the next session, which reapplies its own caps.
		if (cappedSessions.delete(session)) caps.restoreWindows();
	});

	pi.registerCommand("context-cap", {
		description: "Show or set a session-local context-window cap: /context-cap [50|200k|max|off]",
		getArgumentCompletions: (prefix) =>
			COMPLETIONS.filter((value) => value.startsWith(prefix.trim().toLowerCase())).map((value) => ({ value, label: value })),
		handler: async (args, ctx) => {
			try {
				runCommand(args, ctx);
			} catch (error) {
				ctx.ui.notify(`context-cap: ${(error as Error).message}`, "error");
			}
		},
	});

	// Applies immediately, even while streaming: a session close to its limit can lower
	// the threshold before Pi's next compaction check. This is the only streaming write.
	function runCommand(args: string, ctx: ExtensionContext): void {
		if (!isOnlySession()) throw new Error(ISOLATION_NOTICE);
		const command = caps.parseCapCommand(args);
		if (command.kind !== "status") {
			const next = command.kind === "set" ? command.cap : undefined;
			pi.appendEntry(ENTRY_TYPE, next ?? {});
			setSessionCap(next, ctx, warning(ctx));
			// Session caps reach every registry model; only a lowered active window is worth a warning.
			const window = ctx.model?.contextWindow;
			const native = ctx.model && caps.nativeWindow(ctx.model);
			if (next && window && native && window < native) warnIfBelowReserve(window, warning(ctx));
		}
		ctx.ui.notify(`context-cap: ${describeStatus(ctx)}`, "info");
	}

	function describeStatus(ctx: ExtensionContext): string {
		const active = sessionCap ? `session cap ${caps.formatSessionCap(sessionCap)}` : "configured caps";
		const model = ctx.model;
		const native = model && caps.nativeWindow(model);
		if (!model || native === undefined) return active;
		return `${active}; ${model.id}: ${caps.formatTokens(model.contextWindow)} / native ${caps.formatTokens(native)}`;
	}

	// Refresh only the selected model and its registry entry before an idle prompt.
	// Never mutate metadata during streaming. Avoid sweeping the shared registry
	// on every event, and avoid making unsupported claims of SDK session isolation.
	function capSelected(ctx: ExtensionContext): void {
		if (!ctx.isIdle() || !ctx.model) return;
		const warn = warning(ctx);
		const active = ctx.model;
		const settings = configFor(ctx, warn);
		const registryEntry = ctx.modelRegistry.find(active.provider, active.id);
		if (registryEntry && registryEntry !== active) capModel(registryEntry, settings, warn);
		capModel(active, settings, warn);
	}

	pi.on("model_select", async (_event, ctx) => capSelected(ctx));
	pi.on("input", async (_event, ctx) => capSelected(ctx));
}

function readBranchCap(ctx: ExtensionContext): caps.SessionCap | undefined {
	const entry = ctx.sessionManager.getBranch().findLast((e) => e.type === "custom" && e.customType === ENTRY_TYPE);
	return entry?.type === "custom" ? caps.readSessionCap(entry.data) : undefined;
}
