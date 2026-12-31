export interface CapConfig {
	/** Target contextWindow value to cap affected models at. */
	cap: number;
	/** Only cap models whose native contextWindow exceeds this value. */
	appliesOver: number;
	/** Case-insensitive `model.id` substrings; `"*"` matches every model. */
	matchPatterns: string[];
	/** Per-model-id overrides. Always win over pattern matching. */
	models: Record<string, number>;
}

export interface CappableModel {
	provider: string;
	id: string;
	contextWindow?: number | null;
}

/** A session cap in absolute tokens or as a percentage of each model's native window. */
export type SessionCap = { tokens: number } | { percent: number };

export type CapCommand =
	| { kind: "status" }
	| { kind: "clear" }
	| { kind: "set"; cap: SessionCap };

/** Bare numbers up to this value are percentages; larger numbers are tokens. */
export const MAX_PERCENT = 100;

export const DEFAULT_CONFIG: CapConfig = {
	cap: 200_000,
	appliesOver: 200_000,
	matchPatterns: ["anthropic", "claude"],
	models: {},
};

interface CapOptions {
	sessionCap?: SessionCap;
	reserveTokens?: (model: CappableModel) => number;
}

const DEFAULT_RESERVE_TOKENS = 16_384;
const WINDOW_STATE = Symbol.for("pi-context-cap.windows");
interface WindowState {
	native: Map<string, number>;
	capped: Map<CappableModel, number>;
}
const { native: nativeWindows, capped: cappedWindows } =
	((globalThis as { [WINDOW_STATE]?: WindowState })[WINDOW_STATE] ??= { native: new Map(), capped: new Map() });

/** Applies caps in place and returns how many models are below their native window. */
export function applyCaps(models: Iterable<CappableModel>, cfg: CapConfig, options: CapOptions = {}): number {
	let cappedCount = 0;
	for (const model of models) {
		const native = nativeWindow(model);
		if (native === undefined) continue;
		nativeWindows.set(modelKey(model), native);
		const requested = options.sessionCap
			? sessionCapTokens(options.sessionCap, native)
			: resolveConfiguredCap(model.id, native, cfg);
		const applied = clampCap(requested, native, options.reserveTokens?.(model));
		model.contextWindow = applied;
		if (applied < native) {
			cappedWindows.set(model, applied);
			cappedCount++;
		} else {
			cappedWindows.delete(model);
		}
	}
	return cappedCount;
}

export function restoreWindows(models: Iterable<CappableModel> = []): void {
	for (const [model, applied] of cappedWindows) {
		const native = nativeWindow(model);
		if (native === undefined) continue;
		nativeWindows.set(modelKey(model), native);
		if (model.contextWindow === applied) model.contextWindow = native;
	}
	cappedWindows.clear();
	for (const model of models) {
		const native = nativeWindows.get(modelKey(model));
		if (native !== undefined) model.contextWindow = native;
	}
}

export function nativeWindow(model: CappableModel): number | undefined {
	const current = Math.floor(model.contextWindow ?? 0);
	const applied = cappedWindows.get(model);
	// Only a known object can tell us another writer changed its window.
	if (applied !== undefined && applied !== model.contextWindow && isValidWindow(current)) return current;
	return nativeWindows.get(modelKey(model)) ?? (isValidWindow(current) ? current : undefined);
}

export function resolveConfiguredCap(modelId: string, native: number, cfg: CapConfig): number | undefined {
	if (Object.hasOwn(cfg.models, modelId)) return cfg.models[modelId];
	return native > cfg.appliesOver && matchesPatterns(modelId, cfg.matchPatterns) ? cfg.cap : undefined;
}

export function clampCap(requested: number | undefined, native: number, reserveTokens = DEFAULT_RESERVE_TOKENS): number {
	if (typeof requested !== "number" || !Number.isFinite(requested)) return native;
	return Math.min(native, Math.max(1, 2 * reserveTokens, Math.floor(requested)));
}

export function parseCapCommand(args: string): CapCommand {
	const input = args.trim().toLowerCase();
	if (input === "" || input === "status") return { kind: "status" };
	if (["off", "reset", "clear", "default"].includes(input)) return { kind: "clear" };
	if (input === "max") return { kind: "set", cap: { percent: MAX_PERCENT } };
	return { kind: "set", cap: parseSessionCap(input) };
}

/** Parses `50`/`50%` as percent of native, `200000`/`200k`/`1m` as tokens. */
export function parseSessionCap(input: string): SessionCap {
	const match = /^(\d+(?:\.\d+)?)([km%]?)$/.exec(input.trim().toLowerCase().replace(/[,_]/g, ""));
	if (!match) throw new Error(`invalid cap "${input}"; use e.g. 50, 50%, 200k, 1m, or max`);
	const value = Number(match[1]);
	const unit = match[2];
	if (value <= 0) throw new Error("cap must be greater than zero");
	if (unit === "%" || (unit === "" && value <= MAX_PERCENT)) return { percent: Math.min(value, MAX_PERCENT) };
	const multiplier = unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1;
	const tokens = value * multiplier;
	return tokens <= Number.MAX_SAFE_INTEGER ? { tokens } : { percent: MAX_PERCENT };
}

export function formatSessionCap(cap: SessionCap): string {
	if ("tokens" in cap) return `${formatTokens(cap.tokens)} tokens`;
	return cap.percent === MAX_PERCENT ? "max (native windows)" : `${cap.percent}% of native`;
}

export function formatTokens(tokens: number): string {
	return tokens.toLocaleString("en-US");
}

function modelKey(model: CappableModel): string {
	return `${model.provider}/${model.id}`;
}

function isValidWindow(window: number): boolean {
	return Number.isSafeInteger(window) && window > 0;
}

function sessionCapTokens(cap: SessionCap, native: number): number {
	return "tokens" in cap ? cap.tokens : (cap.percent / MAX_PERCENT) * native;
}

function matchesPatterns(modelId: string, patterns: string[]): boolean {
	const id = modelId.toLowerCase();
	return patterns.some((p) => p === "*" || id.includes(p.toLowerCase()));
}
