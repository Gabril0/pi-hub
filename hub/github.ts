import { execFile } from "node:child_process";
import { hasCommand } from "./notify.ts";
import type { PrCheck, PullRequest } from "./types.ts";

export interface PrRef {
	repo: string;
	number: number;
}

interface GhCheck {
	name?: string;
	context?: string;
	conclusion?: string;
	state?: string;
	status?: string;
	detailsUrl?: string;
	targetUrl?: string;
}

interface GhPr {
	number: number;
	title: string;
	url: string;
	state: string;
	isDraft?: boolean;
	reviewDecision?: string;
	mergeable?: string;
	headRefName?: string;
	baseRefName?: string;
	statusCheckRollup?: GhCheck[];
	mergedAt?: string;
	updatedAt?: string;
	createdAt?: string;
	closedAt?: string;
	additions?: number;
	deletions?: number;
	changedFiles?: number;
	author?: { login?: string };
	labels?: { name: string; color?: string }[];
}

const FIELDS = "number,title,url,state,isDraft,reviewDecision,mergeable,headRefName,baseRefName,statusCheckRollup,mergedAt,updatedAt,createdAt,closedAt,additions,deletions,changedFiles,author,labels";

function gh<T>(args: string[], cwd?: string): Promise<T | undefined> {
	return new Promise((resolve) => {
		execFile("gh", args, { cwd, timeout: 20000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
			if (error) return resolve(undefined);
			try {
				resolve(JSON.parse(stdout) as T);
			} catch {
				resolve(undefined);
			}
		});
	});
}

export function summarizeChecks(rollup: GhCheck[] = []): { checks: PrCheck[]; overall: PullRequest["checksState"] & string } {
	const checks = rollup.map((check): PrCheck => {
		const conclusion = String(check.conclusion ?? check.state ?? "").toUpperCase();
		const status = String(check.status ?? "").toUpperCase();
		let state: PrCheck["state"] = "pending";
		if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(conclusion)) state = "passed";
		else if (["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(conclusion)) state = "failed";
		else if (status === "COMPLETED" && !conclusion) state = "passed";
		return { name: check.name ?? check.context ?? "check", state, url: check.detailsUrl ?? check.targetUrl };
	});
	const failed = checks.filter((c) => c.state === "failed").length;
	const pending = checks.filter((c) => c.state === "pending").length;
	const overall = !checks.length ? "none" : failed ? "failed" : pending ? "pending" : "passed";
	return { checks, overall };
}

const PR_URL = /https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g;
const PR_SHORT = /(?<![\w./-])([\w.-]+\/[\w.-]+)#(\d+)\b/g;

export function isPrRef(ref: unknown): ref is PrRef {
	if (typeof ref !== "object" || ref === null) return false;
	const value = ref as Partial<PrRef>;
	return typeof value.repo === "string" && /^[\w.-]+\/[\w.-]+$/.test(value.repo) && Number.isInteger(value.number) && (value.number ?? 0) > 0;
}

export function prKey(ref: PrRef): string {
	return `${ref.repo.toLowerCase()}#${ref.number}`;
}

export function parsePrRefs(text: string | undefined, { short = false }: { short?: boolean } = {}): PrRef[] {
	const found = new Map<string, PrRef>();
	const value = String(text ?? "");
	const patterns = short ? [PR_URL, PR_SHORT] : [PR_URL];
	for (const pattern of patterns) {
		for (const match of value.matchAll(pattern)) {
			const ref = { repo: match[1] ?? "", number: Number(match[2]) };
			if (isPrRef(ref) && !found.has(prKey(ref))) found.set(prKey(ref), ref);
		}
	}
	return [...found.values()];
}

export function toPr(pr: GhPr, repo: string): PullRequest {
	const { checks, overall } = summarizeChecks(pr.statusCheckRollup);
	return {
		id: `pr_${repo}#${pr.number}`.replace(/[^\w#/.-]/g, "_"),
		repo,
		number: pr.number,
		title: pr.title,
		url: pr.url,
		state: pr.state,
		isDraft: pr.isDraft,
		reviewDecision: pr.reviewDecision || "NONE",
		mergeable: pr.mergeable,
		head: pr.headRefName,
		base: pr.baseRefName,
		mergedAt: pr.mergedAt,
		openedAt: pr.createdAt,
		closedAt: pr.closedAt,
		additions: pr.additions,
		deletions: pr.deletions,
		changedFiles: pr.changedFiles,
		author: pr.author?.login,
		labels: (pr.labels ?? []).map((label) => ({ name: label.name, color: label.color })),
		ghUpdatedAt: pr.updatedAt,
		checks,
		checksState: overall,
	};
}

export async function fetchPrForCwd(cwd: string): Promise<PullRequest | undefined> {
	const pr = await gh<GhPr>(["pr", "view", "--json", FIELDS], cwd);
	if (!pr?.number) return undefined;
	const repo = await gh<{ nameWithOwner?: string }>(["repo", "view", "--json", "nameWithOwner"], cwd);
	return toPr(pr, repo?.nameWithOwner ?? cwd);
}

export async function fetchPr(ref: unknown): Promise<PullRequest | undefined> {
	if (!isPrRef(ref)) return undefined;
	const pr = await gh<GhPr>(["pr", "view", String(ref.number), "--repo", ref.repo, "--json", FIELDS]);
	if (!pr?.number) return undefined;
	return toPr(pr, ref.repo);
}

export function prTransitions(previous: PullRequest | undefined, next: PullRequest): string[] {
	if (!previous) return [];
	const out: string[] = [];
	if (previous.checksState !== next.checksState && (next.checksState === "failed" || next.checksState === "passed")) out.push(`checks ${next.checksState}`);
	if (previous.reviewDecision !== next.reviewDecision && next.reviewDecision && next.reviewDecision !== "NONE") out.push(`review ${next.reviewDecision.toLowerCase().replace(/_/g, " ")}`);
	if (previous.state !== next.state) out.push(next.state.toLowerCase());
	return out;
}

export function ghAvailable(): boolean {
	return hasCommand("gh");
}
