import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";

const DEPENDENCY_DIRS = ["node_modules", ".venv", "venv", "target"];
const MAX_COPIED = 2000;
const MAX_FILE = 5 * 1024 * 1024;

function git(args, cwd) {
	return spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
}

function inside(root, path) {
	const rel = relative(root, path);
	return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : undefined;
}

function dirtyFiles(repoRoot) {
	const out = git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], repoRoot).stdout ?? "";
	const parts = out.split("\0").filter(Boolean);
	const files = [];
	for (let i = 0; i < parts.length; i++) {
		const code = parts[i].slice(0, 2);
		const path = parts[i].slice(3);
		if (code.includes("R") || code.includes("C")) i++;
		files.push({ path, deleted: code.includes("D") });
	}
	return files;
}

function stopTree(child) {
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

export function cleanEnv() {
	const env = { ...process.env, FORCE_COLOR: "0", CARGO_TERM_COLOR: "never", NO_COLOR: "1", CI: "1" };
	delete env.NODE_TEST_CONTEXT;
	return env;
}

function run(command, cwd, timeoutMs) {
	return new Promise((resolve) => {
		const child = spawn(command, { cwd, shell: true, windowsHide: true, detached: process.platform !== "win32", env: cleanEnv() });
		let output = "";
		const take = (chunk) => {
			output += chunk.toString();
			if (output.length > 4_000_000) output = output.slice(-2_000_000);
		};
		child.stdout.on("data", take);
		child.stderr.on("data", take);
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			stopTree(child);
		}, timeoutMs);
		child.on("error", (error) => take(`\n${error.message}\n`));
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ exitCode: timedOut ? null : code, output: timedOut ? `${output}\n[pi hub] stopped after ${Math.round(timeoutMs / 1000)}s` : output, timedOut });
		});
	});
}

export async function runInSandbox({ repoRoot, cwd = repoRoot, files = [], command, timeoutMs = 300_000 }) {
	const base = mkdtempSync(join(tmpdir(), "pi-hub-sandbox-"));
	const tree = join(base, "tree");
	const links = [];
	const added = git(["worktree", "add", "--detach", tree, "HEAD"], repoRoot);
	if (added.status !== 0) {
		rmSync(base, { recursive: true, force: true });
		return { error: (added.stderr || "git worktree add failed").trim() };
	}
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
		return await run(command, existsSync(workdir) ? workdir : tree, timeoutMs);
	} finally {
		for (const link of links) {
			try {
				unlinkSync(link);
			} catch {}
		}
		if (links.every((link) => !existsSync(link))) {
			git(["worktree", "remove", "--force", tree], repoRoot);
			rmSync(base, { recursive: true, force: true });
		}
		git(["worktree", "prune"], repoRoot);
	}
}
