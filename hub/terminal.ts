import { type SpawnOptions, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { platform } from "node:os";
import { hasCommand } from "./notify.ts";
import type { Session } from "./types.ts";

export interface SpawnRequest {
	cwd: string;
	prompt?: string;
	name?: string;
	piCommand?: string;
	tmuxSocket?: string;
	termProgram?: string;
	extraArgs?: string[];
}

export interface SpawnPlan {
	command: string;
	args: string[];
	via: string;
	verbatim?: boolean;
	cwd?: string;
}

const MAC_APPS: Record<string, string> = {
	ghostty: "Ghostty",
	"iTerm.app": "iTerm",
	Apple_Terminal: "Terminal",
	WezTerm: "WezTerm",
	vscode: "Visual Studio Code",
	kitty: "kitty",
	alacritty: "Alacritty",
};

function fire(command: string, args: string[], options: SpawnOptions = {}): Promise<boolean> {
	return new Promise((resolve) => {
		try {
			const child = spawn(command, args, { stdio: "ignore", windowsHide: true, ...options });
			child.on("error", () => resolve(false));
			child.on("exit", (code) => resolve(code === 0));
			if (options.detached) {
				child.unref();
				resolve(true);
			}
		} catch {
			resolve(false);
		}
	});
}

function tmuxArgs(session: Pick<Session, "tmuxSocket"> | undefined, ...rest: string[]): string[] {
	const socket = session?.tmuxSocket;
	return socket ? ["-S", socket, ...rest] : rest;
}

export function openBrowser(url: string): Promise<boolean> {
	const os = platform();
	if (os === "darwin") return fire("open", [url]);
	if (os === "win32") return fire("rundll32", ["url.dll,FileProtocolHandler", url]);
	return fire("xdg-open", [url]);
}

export async function focusSession(session: Session): Promise<string[]> {
	const steps: string[] = [];
	if (session.tmuxPane && hasCommand("tmux")) {
		await fire("tmux", tmuxArgs(session, "switch-client", "-t", session.tmuxPane));
		await fire("tmux", tmuxArgs(session, "select-window", "-t", session.tmuxPane));
		const ok = await fire("tmux", tmuxArgs(session, "select-pane", "-t", session.tmuxPane));
		steps.push(ok ? "tmux pane selected" : "tmux select failed");
	}
	const os = platform();
	if (os === "darwin") {
		const app = (session.termProgram ? MAC_APPS[session.termProgram] : undefined) ?? session.termProgram ?? "Ghostty";
		const ok = await fire("osascript", ["-e", `tell application "${app.replace(/"/g, "")}" to activate`]);
		steps.push(ok ? `${app} focused` : `${app} focus failed`);
	} else if (os === "win32" && session.pid) {
		const script = [
			"$shell = New-Object -ComObject WScript.Shell",
			`$id = ${Number(session.pid)}`,
			"for ($i = 0; $i -lt 8 -and $id; $i++) {",
			"  if ($shell.AppActivate([int]$id)) { exit 0 }",
			"  $id = (Get-CimInstance Win32_Process -Filter \"ProcessId=$id\").ParentProcessId",
			"}",
			"exit 1",
		].join("\n");
		const encoded = Buffer.from(script, "utf16le").toString("base64");
		const ok = await fire("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded]);
		steps.push(ok ? "window focused" : "window focus failed");
	} else if (os === "linux" && hasCommand("wmctrl") && session.termProgram) {
		const ok = await fire("wmctrl", ["-x", "-a", session.termProgram]);
		steps.push(ok ? "window focused" : "window focus failed");
	}
	return steps;
}

export function tmuxServerRunning(socket?: string): boolean {
	if (!hasCommand("tmux")) return false;
	const result = spawnSync("tmux", socket ? ["-S", socket, "list-sessions"] : ["list-sessions"], { stdio: "ignore" });
	return result.status === 0;
}

export function spawnPlan({ cwd, prompt, name, piCommand = "pi", tmuxSocket, termProgram, extraArgs = [] }: SpawnRequest, os: string = platform(), tmuxAvailable: boolean = tmuxServerRunning(tmuxSocket)): SpawnPlan {
	const piArgs = [...extraArgs, ...(prompt ? [prompt] : [])];
	if (os !== "win32" && tmuxAvailable) {
		const base = tmuxSocket ? ["-S", tmuxSocket] : [];
		return { command: "tmux", args: [...base, "new-window", "-c", cwd, "-n", name || "pi", piCommand, ...piArgs], via: "tmux" };
	}
	if (os === "darwin") {
		if (termProgram === "ghostty" || !termProgram) {
			return { command: "open", args: ["-na", "Ghostty", "--args", `--working-directory=${cwd}`, "-e", piCommand, ...piArgs], via: "ghostty" };
		}
		const line = `cd ${shellQuote(cwd)} && ${[piCommand, ...piArgs].map(shellQuote).join(" ")}`;
		return { command: "osascript", args: ["-e", "on run argv", "-e", 'tell application "Terminal" to do script (item 1 of argv)', "-e", "end run", line], via: "terminal" };
	}
	if (os === "win32") {
		if (hasCommand("wt")) {
			const escaped = piArgs.map((arg) => arg.replace(/;/g, "\\;"));
			return { command: "wt", args: ["-w", "0", "nt", "-d", cwd, "--title", name || "pi", "cmd", "/k", piCommand, ...escaped], via: "windows-terminal" };
		}
		const quoted = [piCommand, ...piArgs].map((arg) => `"${arg.replace(/"/g, '""')}"`).join(" ");
		return { command: "cmd", args: ["/c", `start "${(name || "pi").replace(/"/g, "")}" /D "${cwd}" cmd /k ${quoted}`], via: "cmd", verbatim: true };
	}
	if (hasCommand("gnome-terminal")) return { command: "gnome-terminal", args: [`--working-directory=${cwd}`, "--", piCommand, ...piArgs], via: "gnome-terminal" };
	if (hasCommand("konsole")) return { command: "konsole", args: ["--workdir", cwd, "-e", piCommand, ...piArgs], via: "konsole" };
	return { command: "x-terminal-emulator", args: ["-e", piCommand, ...piArgs], via: "x-terminal-emulator", cwd };
}

export function slugify(value: string | undefined): string {
	return (
		String(value ?? "")
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40) || "agent"
	);
}

export function createWorktree(cwd: string, name: string): { path: string; branch: string; repoRoot: string } | { error: string } {
	const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", windowsHide: true });
	if (top.status !== 0) return { error: "not a git repository" };
	const repoRoot = top.stdout.trim();
	const slug = slugify(name);
	const base = `${repoRoot.replace(/[\\/]+$/, "")}-${slug}`;
	let target = base;
	for (let i = 2; spawnSync("git", ["-C", repoRoot, "worktree", "list", "--porcelain"], { encoding: "utf8", windowsHide: true }).stdout.includes(target) || existsSync(target); i++) target = `${base}-${i}`;
	const branch = `agent/${slug}-${Date.now().toString(36)}`;
	const added = spawnSync("git", ["-C", repoRoot, "worktree", "add", "-b", branch, target], { encoding: "utf8", windowsHide: true });
	if (added.status !== 0) return { error: (added.stderr || added.stdout || "git worktree add failed").trim() };
	return { path: target, branch, repoRoot };
}

export async function spawnAgent(options: SpawnRequest): Promise<{ ok: boolean; via: string }> {
	const plan = spawnPlan(options);
	const ok = await fire(plan.command, plan.args, { cwd: plan.cwd ?? options.cwd, detached: true, windowsVerbatimArguments: Boolean(plan.verbatim) });
	return { ok, via: plan.via };
}

function shellQuote(value: string): string {
	return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}
