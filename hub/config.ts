import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HubConfig } from "./types.ts";

export const HUB_DIR = process.env.PI_HUB_DIR || join(homedir(), ".pi", "agent", "hub");
export const PORT = Number(process.env.PI_HUB_PORT || 4747);
export const HOST = "127.0.0.1";
export const STATE_FILE = join(HUB_DIR, "state.json");
export const CONFIG_FILE = join(HUB_DIR, "config.json");
export const TOKEN_FILE = join(HUB_DIR, "token");
export const LOG_FILE = join(HUB_DIR, "hub.log");

export const DEFAULT_CONFIG: HubConfig = {
	notifications: {
		enabled: true,
		sound: true,
		digest: false,
		kinds: {
			review: true,
			question: true,
			done: true,
			error: true,
			message: true,
			test_fail: true,
			pr: true,
			conflict: true,
			changeset: true,
		},
	},
	review: {
		autoApprove: [],
		contextLines: 3,
		explainDiagrams: true,
		lookahead: true,
		adaptiveBuffer: true,
		testEvidence: true,
		testTimeoutSeconds: 300,
		testConcurrency: 1,
		focusedTests: false,
		earnedTrust: { enabled: false, maxLines: 20, minDecisions: 8, minRate: 0.9 },
	},
	budget: { perRun: 0, stop: false },
	stallMinutes: 10,
	summaries: {
		onAgentEnd: true,
		minTurns: 3,
	},
	prPollSeconds: 90,
	prStaleDays: 7,
	piCommand: "pi",
	models: { default: "" },
	openBrowserOnReview: true,
};

export function ensureHubDir(): void {
	mkdirSync(HUB_DIR, { recursive: true });
}

export function readToken(): string {
	ensureHubDir();
	if (existsSync(TOKEN_FILE)) {
		const token = readFileSync(TOKEN_FILE, "utf8").trim();
		if (token) return token;
	}
	const token = randomBytes(24).toString("hex");
	try {
		writeFileSync(TOKEN_FILE, token, { mode: 0o600, flag: "wx" });
		return token;
	} catch {
		return readFileSync(TOKEN_FILE, "utf8").trim() || token;
	}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function mergeDeep<T>(base: T, override: unknown): T {
	if (!isPlainObject(base)) return (override ?? base) as T;
	const out: Record<string, unknown> = { ...base };
	if (!isPlainObject(override)) return out as T;
	for (const [key, value] of Object.entries(override)) {
		out[key] = key in base ? mergeDeep(base[key], value) : value;
	}
	return out as T;
}

export function loadConfig(): HubConfig {
	ensureHubDir();
	if (!existsSync(CONFIG_FILE)) return structuredClone(DEFAULT_CONFIG);
	try {
		return mergeDeep(DEFAULT_CONFIG, JSON.parse(readFileSync(CONFIG_FILE, "utf8")));
	} catch {
		return structuredClone(DEFAULT_CONFIG);
	}
}

export function saveConfig(config: HubConfig): void {
	ensureHubDir();
	writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}
