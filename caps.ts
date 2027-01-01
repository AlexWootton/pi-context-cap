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

/** Smallest session window: twice Pi's default compaction reserve, so compaction keeps a usable threshold. */
export const MIN_SESSION_WINDOW = 2 * 16_384;

interface Window {
	native: number;
	applied: number;
}

// Shared across extension copies in one process: Pi shares model objects between sessions.
const WINDOW_STATE = Symbol.for("pi-context-cap.windows.v3");
interface WindowState {
	/** Windows this extension wrote, per model object. */
	written: Map<CappableModel, Window>;
	/** The same windows by provider/id@applied, to recognize spread copies of written models. */
	copies: Map<string, Window>;
}
const { written, copies } =
	((globalThis as { [WINDOW_STATE]?: WindowState })[WINDOW_STATE] ??= { written: new Map(), copies: new Map() });

/** Writes a window, remembering the native one; returns false if the model did not retain it. May throw on read-only models. */
export function writeWindow(model: CappableModel, applied: number): boolean {
	const native = nativeWindow(model);
	model.contextWindow = applied;
	if (model.contextWindow !== applied) return false;
	if (native !== undefined) {
		written.set(model, { native, applied });
		copies.set(copyKey(model, applied), { native, applied });
	}
	return true;
}

/** Restores native windows this extension wrote, on tracked models and on copies of them. */
export function restoreWindows(models: Iterable<CappableModel> = []): void {
	for (const model of new Set([...written.keys(), ...models])) {
		const window = lastWritten(model);
		if (window) model.contextWindow = window.native;
	}
	written.clear();
	copies.clear();
}

/** The window the provider reported before this extension wrote one, or undefined if unknown. */
export function nativeWindow(model: CappableModel): number | undefined {
	const current = model.contextWindow;
	return lastWritten(model)?.native ?? (typeof current === "number" && current > 0 ? current : undefined);
}

/** Rounds a session cap down to whole tokens within [MIN_SESSION_WINDOW, native]; smaller natives stay native. */
export function sessionWindow(cap: SessionCap, native: number): number {
	const requested = "tokens" in cap ? cap.tokens : (cap.percent / MAX_PERCENT) * native;
	return Number.isFinite(requested) ? Math.min(native, Math.max(MIN_SESSION_WINDOW, Math.floor(requested))) : native;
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

/** Reads a persisted session cap; an empty entry clears it and an unusable number means native. */
export function readSessionCap(entry: unknown): SessionCap | undefined {
	if (typeof entry !== "object" || entry === null) return undefined;
	const tokens = Object.hasOwn(entry, "tokens") && "tokens" in entry;
	const percent = Object.hasOwn(entry, "percent") && "percent" in entry;
	if (tokens === percent) return undefined;
	if (tokens && isPositive(entry.tokens)) return { tokens: entry.tokens };
	if (percent && isPositive(entry.percent)) return { percent: entry.percent };
	return { percent: MAX_PERCENT };
}

export function formatSessionCap(cap: SessionCap): string {
	if ("tokens" in cap) return `${formatTokens(cap.tokens)} tokens`;
	return cap.percent === MAX_PERCENT ? "max (native windows)" : `${cap.percent}% of native`;
}

export function formatTokens(tokens: number): string {
	return tokens.toLocaleString("en-US");
}

function lastWritten(model: CappableModel): Window | undefined {
	// Without an object record, only a matching written window is evidence of a copy.
	const window = written.get(model) ?? copies.get(copyKey(model, model.contextWindow));
	return window?.applied === model.contextWindow ? window : undefined;
}

function copyKey(model: CappableModel, applied: CappableModel["contextWindow"]): string {
	return `${model.provider}/${model.id}@${applied}`;
}

function isPositive(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}
