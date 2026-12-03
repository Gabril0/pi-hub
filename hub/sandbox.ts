import { type ChildProcess, type SpawnSyncReturns, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { constants as osConstants, setPriority, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";

const DEPENDENCY_DIRS = ["node_modules", ".venv", "venv", "target"];
const MAX_COPIED = 2000;
const MAX_FILE = 5 * 1024 * 1024;
const locks = new Map<string, Promise<void>>();

export interface SandboxFile {
	absPath: string;
	content: string | null;
}

export interface SandboxRun {
	exitCode: number | null;
	output: string;
	timedOut: boolean;
	cancelled?: boolean;
	error?: undefined;
}

export type SandboxResult = SandboxRun | { error: string };

export interface SandboxRequest {
	repoRoot: string;
	cwd?: string;
	files?: SandboxFile[];
	command: string;
	timeoutMs?: number;
	signal?: AbortSignal;
}

function git(args: string[], cwd: string): SpawnSyncReturns<string> {
	return spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
}

function inside(root: string, path: string): string | undefined {
	const rel = relative(root, path);
	return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : undefined;
}

function dirtyFiles(repoRoot: string): { path: string; deleted: boolean }[] {
	const out = git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], repoRoot).stdout ?? "";
	const parts = out.split("\0").filter(Boolean);
	const files: { path: string; deleted: boolean }[] = [];
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i] ?? "";
		const code = part.slice(0, 2);
		const path = part.slice(3);
		if (code.includes("R") || code.includes("C")) i++;
		files.push({ path, deleted: code.includes("D") });
	}
	return files;
}

function stopTree(child: ChildProcess): void {
	if (!child.pid) return;
	if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
	else {
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch {
			child.kill("SIGKILL");
		}
	}
}

export function cleanEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: "0", CARGO_TERM_COLOR: "never", NO_COLOR: "1", CI: "1" };
	delete env.NODE_TEST_CONTEXT;
	return env;
}

function lowerPriority(pid: number | undefined): void {
	if (!pid) return;
	try {
		setPriority(pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
	} catch {}
}

function run(command: string, cwd: string, timeoutMs: number, signal: AbortSignal | undefined): Promise<SandboxRun> {
	return new Promise((resolve) => {
		const child = spawn(command, { cwd, shell: true, windowsHide: true, detached: process.platform !== "win32", env: cleanEnv() });
		lowerPriority(child.pid);
		let output = "";
		const take = (chunk: Buffer | string): void => {
			output += chunk.toString();
			if (output.length > 4_000_000) output = output.slice(-2_000_000);
		};
		child.stdout?.on("data", take);
		child.stderr?.on("data", take);
		let timedOut = false;
		let cancelled = false;
		const timer = setTimeout(() => {
			timedOut = true;
			stopTree(child);
		}, timeoutMs);
		const abort = () => {
			cancelled = true;
			stopTree(child);
		};
		signal?.addEventListener("abort", abort, { once: true });
		child.on("error", (error) => take(`\n${error.message}\n`));
		child.on("close", (code) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
			if (cancelled) return resolve({ exitCode: null, output, timedOut: false, cancelled: true });
			resolve({ exitCode: timedOut ? null : code, output: timedOut ? `${output}\n[pi hub] stopped after ${Math.round(timeoutMs / 1000)}s` : output, timedOut });
		});
	});
}

export function sandboxPath(repoRoot: string): string {
	const key = createHash("sha1").update(String(repoRoot).toLowerCase()).digest("hex").slice(0, 12);
	return join(tmpdir(), "pi-hub-sandboxes", key);
}

function unlinkDependencies(tree: string): void {
	for (const name of DEPENDENCY_DIRS) {
		const target = join(tree, name);
		try {
			if (lstatSync(target).isSymbolicLink()) unlinkSync(target);
		} catch {}
	}
}

function freshTree(repoRoot: string, tree: string): string | undefined {
	unlinkDependencies(tree);
	git(["worktree", "remove", "--force", tree], repoRoot);
	rmSync(tree, { recursive: true, force: true });
	git(["worktree", "prune"], repoRoot);
	mkdirSync(dirname(tree), { recursive: true });
	const added = git(["worktree", "add", "--detach", tree, "HEAD"], repoRoot);
	return added.status === 0 ? undefined : (added.stderr || "git worktree add failed").trim();
}

function prepareTree(repoRoot: string, tree: string): string | undefined {
	if (!existsSync(join(tree, ".git"))) return freshTree(repoRoot, tree);
	unlinkDependencies(tree);
	const head = git(["rev-parse", "HEAD"], repoRoot).stdout?.trim();
	const reset = head ? git(["checkout", "--detach", "--force", head], tree) : undefined;
	if (!reset) return freshTree(repoRoot, tree);
	const cleaned = reset.status === 0 ? git(["clean", "-fdq"], tree) : reset;
	return cleaned.status === 0 ? undefined : freshTree(repoRoot, tree);
}

async function exclusive<T>(repoRoot: string, work: () => Promise<T>): Promise<T> {
	const key = String(repoRoot).toLowerCase();
	const previous = locks.get(key) ?? Promise.resolve();
	let release: () => void = () => {};
	const current = new Promise<void>((resolve) => (release = resolve));
	locks.set(key, previous.then(() => current));
	await previous;
	try {
		return await work();
	} finally {
		release();
		if (locks.get(key) === current) locks.delete(key);
	}
}

export function runInSandbox({ repoRoot, cwd = repoRoot, files = [], command, timeoutMs = 300_000, signal }: SandboxRequest): Promise<SandboxResult> {
	return exclusive(repoRoot, async (): Promise<SandboxResult> => {
		if (signal?.aborted) return { exitCode: null, output: "", timedOut: false, cancelled: true };
		const tree = sandboxPath(repoRoot);
		const failure = prepareTree(repoRoot, tree);
		if (failure) return { error: failure };
		const links: string[] = [];
		try {
			for (const file of dirtyFiles(repoRoot).slice(0, MAX_COPIED)) {
				const target = join(tree, file.path);
				if (file.deleted) {
					rmSync(target, { force: true });
					continue;
				}
				const source = join(repoRoot, file.path);
				try {
					const info = lstatSync(source);
					if (!info.isFile() || info.size > MAX_FILE) continue;
					mkdirSync(dirname(target), { recursive: true });
					copyFileSync(source, target);
				} catch {}
			}
			for (const file of files) {
				const rel = inside(repoRoot, file.absPath);
				if (!rel) continue;
				const target = join(tree, rel);
				if (file.content === null) rmSync(target, { force: true });
				else {
					mkdirSync(dirname(target), { recursive: true });
					writeFileSync(target, file.content);
				}
			}
			for (const name of DEPENDENCY_DIRS) {
				const source = join(repoRoot, name);
				const target = join(tree, name);
				if (!existsSync(source) || existsSync(target) || !statSync(source).isDirectory()) continue;
				symlinkSync(source, target, "junction");
				links.push(target);
			}
			const workdir = join(tree, inside(repoRoot, cwd) ?? "");
			return await run(command, existsSync(workdir) ? workdir : tree, timeoutMs, signal);
		} finally {
			for (const link of links) {
				try {
					unlinkSync(link);
				} catch {}
			}
		}
	});
}

export function disposeSandbox(repoRoot: string): Promise<void> {
	return exclusive(repoRoot, async () => {
		const tree = sandboxPath(repoRoot);
		unlinkDependencies(tree);
		if (DEPENDENCY_DIRS.some((name) => {
			try {
				return lstatSync(join(tree, name)).isSymbolicLink();
			} catch {
				return false;
			}
		}))
			return;
		git(["worktree", "remove", "--force", tree], repoRoot);
		rmSync(tree, { recursive: true, force: true });
		git(["worktree", "prune"], repoRoot);
	});
}
