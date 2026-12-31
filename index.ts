import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	CONFIG_DIR_NAME,
	getAgentDir,
	SettingsManager,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	applyCaps,
	type CapConfig,
	clampCap,
	DEFAULT_CONFIG,
	formatSessionCap,
	formatTokens,
	MAX_PERCENT,
	nativeWindow,
	parseCapCommand,
	resolveConfiguredCap,
	restoreWindows,
	type SessionCap,
} from "./caps.ts";

const ENTRY_TYPE = "context-cap";
const COMPLETIONS = ["status", "off", "max", "50", "75", "128k", "200k", "272k", "400k", "500k", "1m"];

const LIVE_SESSIONS = Symbol.for("pi-context-cap.live-sessions");
const liveSessions = ((globalThis as { [LIVE_SESSIONS]?: Set<symbol> })[LIVE_SESSIONS] ??= new Set());
const ISOLATION_NOTICE = "context caps require one live Pi session per process; use a separate process";

export default function (pi: ExtensionAPI) {
	const session = Symbol();
	let cfg: CapConfig = DEFAULT_CONFIG;
	let settings: SettingsManager;
	let sessionCap: SessionCap | undefined;

	pi.on("session_start", (_event, ctx) => startSession(ctx));
	pi.on("session_shutdown", () => {
		if (liveSessions.delete(session) && liveSessions.size === 0) restoreWindows();
	});
	pi.on("session_tree", (_event, ctx) => {
		sessionCap = restoreSessionCap(ctx);
		apply(ctx);
	});

	// Providers can refresh model metadata after session_start, so reapply before compaction checks.
	pi.on("model_select", async (_event, ctx) => void apply(ctx));
	pi.on("input", async (_event, ctx) => void apply(ctx));
	pi.on("before_agent_start", async (_event, ctx) => void apply(ctx));
	pi.on("message_end", async (_event, ctx) => void apply(ctx));

	pi.registerCommand("context-cap", {
		description: "Show or set a session-local context-window cap: /context-cap [50|200k|max|off]",
		getArgumentCompletions: (prefix) =>
			COMPLETIONS.filter((value) => value.startsWith(prefix.trim().toLowerCase())).map((value) => ({
				value,
				label: value,
			})),
		handler: async (args, ctx) => {
			try {
				runCommand(args, ctx);
			} catch (error) {
				ctx.ui.notify(`context-cap: ${(error as Error).message}`, "error");
			}
		},
	});

	function startSession(ctx: ExtensionContext): void {
		cfg = loadConfig(ctx.cwd);
		settings = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() });
		sessionCap = restoreSessionCap(ctx);
		liveSessions.add(session);
		if (!isOnlySession()) {
			const models = ctx.modelRegistry.getAll();
			restoreWindows(ctx.model ? [...models, ctx.model] : models);
			ctx.ui.notify(`context-cap: ${ISOLATION_NOTICE}`, "warning");
			return;
		}
		const cappedCount = apply(ctx);
		if (cappedCount > 0) ctx.ui.notify(`context-cap: ${describeActiveCap()} (${cappedCount} model(s))`, "info");
	}

	function runCommand(args: string, ctx: ExtensionContext): void {
		if (!isOnlySession()) throw new Error(ISOLATION_NOTICE);
		const command = parseCapCommand(args);
		if (command.kind !== "status") {
			const nextCap = command.kind === "set" ? command.cap : undefined;
			pi.appendEntry(ENTRY_TYPE, nextCap ?? {});
			sessionCap = nextCap;
		}
		apply(ctx);
		ctx.ui.notify(`context-cap: ${describeStatus(ctx)}`, "info");
	}

	function apply(ctx: ExtensionContext): number {
		if (!isOnlySession()) return 0;
		const options = { sessionCap, reserveTokens };
		const cappedCount = applyCaps(ctx.modelRegistry.getAll(), cfg, options);
		// The active session model can be a copy of its registry entry.
		if (ctx.model) applyCaps([ctx.model], cfg, options);
		return cappedCount;
	}

	function isOnlySession(): boolean {
		return liveSessions.size === 1 && liveSessions.has(session);
	}

	function describeStatus(ctx: ExtensionContext): string {
		const model = ctx.model;
		const native = model ? nativeWindow(model) : undefined;
		if (!model || native === undefined) return describeActiveCap();
		const window = `${model.id}: ${formatTokens(model.contextWindow)} / native ${formatTokens(native)}`;
		const requested = resolveConfiguredCap(model.id, native, cfg);
		const configured = sessionCap && requested !== undefined
			? `; config ${formatTokens(clampCap(requested, native, reserveTokens(model)))}`
			: "";
		return `${describeActiveCap()}; ${window}${configured}`;
	}

	function describeActiveCap(): string {
		return sessionCap ? `session cap ${formatSessionCap(sessionCap)}` : "configured caps";
	}

	function reserveTokens(model: { provider: string; id: string }): number {
		return settings.getCompactionSettings(model).reserveTokens;
	}
}

function restoreSessionCap(ctx: ExtensionContext): SessionCap | undefined {
	const entry = ctx.sessionManager.getBranch().findLast((e) => e.type === "custom" && e.customType === ENTRY_TYPE);
	return entry?.type === "custom" ? readSessionCap(entry.data) : undefined;
}

function readSessionCap(entry: unknown): SessionCap | undefined {
	if (typeof entry !== "object" || entry === null) return undefined;
	const tokens = Object.hasOwn(entry, "tokens") && "tokens" in entry;
	const percent = Object.hasOwn(entry, "percent") && "percent" in entry;
	if (tokens === percent) return undefined;
	if (tokens && typeof entry.tokens === "number" && Number.isFinite(entry.tokens)) return { tokens: entry.tokens };
	if (percent && typeof entry.percent === "number" && Number.isFinite(entry.percent)) return { percent: entry.percent };
	return { percent: MAX_PERCENT };
}

function loadConfig(cwd: string): CapConfig {
	const paths = [
		join(getAgentDir(), "extensions", "context-cap.json"),
		join(cwd, CONFIG_DIR_NAME, "extensions", "context-cap.json"),
	];

	let cfg: CapConfig = {
		...DEFAULT_CONFIG,
		matchPatterns: [...DEFAULT_CONFIG.matchPatterns],
		models: { ...DEFAULT_CONFIG.models },
	};

	for (const path of paths) {
		if (!existsSync(path)) continue;
		try {
			const raw = JSON.parse(readFileSync(path, "utf-8")) as Partial<CapConfig>;
			cfg = {
				cap: raw.cap ?? cfg.cap,
				appliesOver: raw.appliesOver ?? cfg.appliesOver,
				matchPatterns: raw.matchPatterns ?? cfg.matchPatterns,
				models: { ...cfg.models, ...(raw.models ?? {}) },
			};
		} catch (e) {
			console.error(`[context-cap] could not parse ${path}: ${e}`);
		}
	}

	return cfg;
}
