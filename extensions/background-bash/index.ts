import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { Type, type Static } from "@sinclair/typebox";
import { StringEnum } from "@mariozechner/pi-ai";
import { randomUUID, createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

type JobState = "running" | "completed" | "failed" | "killed" | "unknown";
type KillSignal = "SIGTERM" | "SIGINT" | "SIGKILL";

interface JobStatusFile {
	pid: number;
	startedAt: number;
	finishedAt?: number;
	state: Exclude<JobState, "unknown">;
	exitCode?: number | null;
	signal?: string | null;
	error?: string;
	name?: string;
	command?: string;
	cwd?: string;
}

interface JobRecord {
	id: string;
	name: string;
	command: string;
	cwd: string;
	pid: number;
	createdAt: number;
	finishedAt?: number;
	state: JobState;
	exitCode?: number | null;
	signal?: string | null;
	logPath: string;
	statusPath: string;
	notifyOnCompletion: boolean;
	notifiedAt?: number;
}

const BackgroundBashParamsSchema = Type.Object({
	action: StringEnum(["start", "list", "status", "logs", "kill"] as const),
	command: Type.Optional(Type.String({ description: "Shell command to run when action=start" })),
	jobId: Type.Optional(Type.String({ description: "Background job id for status/logs/kill" })),
	name: Type.Optional(Type.String({ description: "Optional human-friendly name when action=start" })),
	cwd: Type.Optional(Type.String({ description: "Optional working directory for action=start, relative to current cwd unless absolute" })),
	lines: Type.Optional(Type.Number({ minimum: 1, maximum: 500, description: "Number of log lines to show for action=logs (default 50)" })),
	signal: Type.Optional(StringEnum(["SIGTERM", "SIGINT", "SIGKILL"] as const)),
	notifyOnCompletion: Type.Optional(Type.Boolean({ description: "Whether to show a notification when the background job completes" })),
});

type BackgroundBashParams = Static<typeof BackgroundBashParamsSchema>;

const RUNNER_SOURCE = String.raw`
const { spawn } = require("node:child_process");
const { mkdirSync, openSync, writeFileSync } = require("node:fs");
const { dirname } = require("node:path");

const payload = JSON.parse(Buffer.from(process.argv[1], "base64").toString("utf8"));
mkdirSync(dirname(payload.logPath), { recursive: true });

const writeStatus = (patch) => {
  const next = {
    pid: process.pid,
    startedAt: payload.startedAt,
    name: payload.name,
    command: payload.command,
    cwd: payload.cwd,
    ...patch,
  };
  writeFileSync(payload.statusPath, JSON.stringify(next, null, 2));
};

const logFd = openSync(payload.logPath, "a");
const shell = process.env.SHELL || "/bin/bash";
let child;
let finished = false;

const finish = (state, exitCode, signal, error) => {
  if (finished) return;
  finished = true;
  writeStatus({
    state,
    exitCode: exitCode ?? null,
    signal: signal ?? null,
    error,
    finishedAt: Date.now(),
  });
  process.exit(typeof exitCode === "number" ? exitCode : 0);
};

const terminate = (signal) => {
  if (finished) return;
  writeStatus({ state: "killed", signal, finishedAt: Date.now(), exitCode: null });
  try {
    if (child && child.pid) {
      child.kill(signal);
    }
  } catch {}
  setTimeout(() => process.exit(0), 150).unref();
};

process.on("SIGTERM", () => terminate("SIGTERM"));
process.on("SIGINT", () => terminate("SIGINT"));
process.on("SIGHUP", () => terminate("SIGHUP"));
process.on("uncaughtException", (error) => {
  finish("failed", 1, null, error instanceof Error ? error.message : String(error));
});

writeStatus({ state: "running" });
child = spawn(shell, ["-lc", payload.command], {
  cwd: payload.cwd,
  stdio: ["ignore", logFd, logFd],
  env: process.env,
});

child.on("error", (error) => {
  finish("failed", 1, null, error instanceof Error ? error.message : String(error));
});

child.on("close", (code, signal) => {
  if (signal) {
    finish("killed", code ?? null, signal, undefined);
    return;
  }
  finish((code ?? 0) === 0 ? "completed" : "failed", code ?? 0, null, undefined);
});
`;

function slugify(value: string): string {
	const slug = value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32);
	return slug || "job";
}

function summarizeCommand(command: string): string {
	const trimmed = command.trim().replace(/\s+/g, " ");
	return trimmed.length > 48 ? `${trimmed.slice(0, 45)}...` : trimmed;
}

const projectScopeCache = new Map<string, string>();

function getProjectScopePath(cwd: string): string {
	const resolved = resolve(cwd);
	const cached = projectScopeCache.get(resolved);
	if (cached) return cached;

	try {
		const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
			cwd: resolved,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
		if (result.status === 0) {
			const root = result.stdout.trim();
			if (root) {
				projectScopeCache.set(resolved, root);
				return root;
			}
		}
	} catch {
		// Fall back to the current working directory outside git repos.
	}

	projectScopeCache.set(resolved, resolved);
	return resolved;
}

function getProjectKey(cwd: string): string {
	return createHash("sha1").update(getProjectScopePath(cwd)).digest("hex").slice(0, 12);
}

function getJobsDir(cwd: string): string {
	return join(homedir(), ".pi", "agent", "background-bash", getProjectKey(cwd));
}

function ensureDir(path: string): void {
	mkdirSync(path, { recursive: true });
}

function writeJsonSync(path: string, value: unknown): void {
	ensureDir(dirname(path));
	writeFileSync(path, JSON.stringify(value, null, 2));
}

function readStatusFile(path: string): JobStatusFile | undefined {
	if (!existsSync(path)) return undefined;
	try {
		return JSON.parse(readFileSync(path, "utf8")) as JobStatusFile;
	} catch {
		return undefined;
	}
}

function isPidAlive(pid: number): boolean {
	if (!pid || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function formatJob(job: JobRecord): string {
	const status =
		job.state === "running"
			? "running"
			: job.exitCode === undefined || job.exitCode === null
				? job.state
				: `${job.state} (exit ${job.exitCode})`;
	const defaultName = summarizeCommand(job.command);
	const nameLine = job.name !== defaultName ? `\n  name: ${job.name}` : "";
	const finishedLine = job.finishedAt ? `\n  finished: ${new Date(job.finishedAt).toLocaleTimeString()}` : "";
	return `${job.id}  ${status}${nameLine}\n  command: ${job.command}\n  cwd: ${job.cwd}${finishedLine}`;
}

async function readLogTail(logPath: string, lines = 50): Promise<string> {
	if (!existsSync(logPath)) return "(no log file yet)";

	const raw = await readFile(logPath, "utf8");
	const split = raw.split(/\r?\n/);
	if (split.at(-1) === "") split.pop();
	const omitted = Math.max(0, split.length - lines);
	const selected = split.slice(-lines).join("\n") || "(log file is empty)";
	if (omitted === 0) return selected;
	return `[showing last ${lines} lines, omitted ${omitted}]\n${selected}`;
}

const CLEANUP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const CLEANUP_MAX_FILES = 200; // safety cap per project directory

function cleanupOldJobs(baseJobsDir: string): void {
	if (!existsSync(baseJobsDir)) return;

	let entries: string[];
	try {
		entries = readdirSync(baseJobsDir);
	} catch {
		return;
	}

	const candidates: Array<{ statusFile: string; finishedAt: number }> = [];
	for (const entry of entries) {
		if (!entry.endsWith(".json")) continue;
		const statusPath = join(baseJobsDir, entry);
		try {
			const status = JSON.parse(readFileSync(statusPath, "utf8")) as JobStatusFile;
			if (status.state !== "running") {
				candidates.push({ statusFile: entry, finishedAt: status.finishedAt ?? 0 });
			}
		} catch {
			candidates.push({ statusFile: entry, finishedAt: 0 });
		}
	}

	const cutoff = Date.now() - CLEANUP_MAX_AGE_MS;
	candidates.sort((a, b) => a.finishedAt - b.finishedAt);

	let remainingFiles = entries.length;
	for (const { statusFile, finishedAt } of candidates) {
		const tooOld = finishedAt === 0 || finishedAt <= cutoff;
		const overCap = remainingFiles > CLEANUP_MAX_FILES;
		if (!tooOld && !overCap) continue;

		const stem = statusFile.replace(/\.json$/, "");
		const logFile = `${stem}.log`;
		const statusPath = join(baseJobsDir, statusFile);
		const logPath = join(baseJobsDir, logFile);

		try {
			rmSync(statusPath, { force: true });
		} catch {}
		try {
			rmSync(logPath, { force: true });
		} catch {}
		remainingFiles -= entries.includes(logFile) ? 2 : 1;
	}
}

function fallbackNameFromStatusFile(fileName: string): string {
	const stem = fileName.replace(/\.json$/, "");
	const firstDash = stem.indexOf("-");
	if (firstDash === -1) return stem;
	return stem.slice(firstDash + 1) || stem;
}

function computeNextOrdinal(records: JobRecord[]): number {
	let maxOrdinal = 0;
	for (const job of records) {
		const match = /^bg_(\d+)_/.exec(job.id);
		if (!match) continue;
		maxOrdinal = Math.max(maxOrdinal, Number.parseInt(match[1] ?? "0", 10));
	}
	return maxOrdinal + 1;
}

function loadJobsFromDisk(projectCwd: string, previousJobs: JobRecord[] = []): JobRecord[] {
	const jobsDir = getJobsDir(projectCwd);
	if (!existsSync(jobsDir)) return [];

	let entries: string[];
	try {
		entries = readdirSync(jobsDir);
	} catch {
		return [];
	}

	const previousById = new Map(previousJobs.map((job) => [job.id, job]));
	const records: JobRecord[] = [];

	for (const entry of entries) {
		if (!entry.endsWith(".json")) continue;
		const statusPath = join(jobsDir, entry);
		const status = readStatusFile(statusPath);
		if (!status) continue;

		const stem = entry.replace(/\.json$/, "");
		const firstDash = stem.indexOf("-");
		const id = firstDash === -1 ? stem : stem.slice(0, firstDash);
		const previous = previousById.get(id);
		const logPath = join(jobsDir, `${stem}.log`);
		const command = status.command ?? previous?.command ?? "(unknown command)";
		const cwd = status.cwd ?? previous?.cwd ?? projectCwd;
		const name = status.name ?? previous?.name ?? fallbackNameFromStatusFile(entry);
		const state = status.state === "running" && !isPidAlive(status.pid) ? "unknown" : status.state;
		const finishedAt = state === "unknown" ? status.finishedAt ?? Date.now() : status.finishedAt;

		records.push({
			id,
			name,
			command,
			cwd,
			pid: status.pid,
			createdAt: status.startedAt,
			finishedAt,
			state,
			exitCode: status.exitCode,
			signal: status.signal,
			logPath,
			statusPath,
			notifyOnCompletion: previous?.notifyOnCompletion ?? true,
			notifiedAt: previous?.notifiedAt,
		});
	}

	return records.sort((a, b) => b.createdAt - a.createdAt);
}

export default function backgroundBashExtension(pi: ExtensionAPI) {
	let jobs: JobRecord[] = [];
	let nextOrdinal = 1;
	let activeCtx: ExtensionContext | undefined;
	let pollTimer: NodeJS.Timeout | undefined;

	function syncJobsFromDisk(projectCwd: string): void {
		jobs = loadJobsFromDisk(projectCwd, jobs);
		nextOrdinal = computeNextOrdinal(jobs);
	}

	function updateStatusUi(ctx?: ExtensionContext): void {
		if (!ctx?.hasUI) return;
		const running = jobs.filter((job) => job.state === "running");
		if (running.length === 0) {
			ctx.ui.setStatus("background-bash", undefined);
			ctx.ui.setWidget("background-bash", undefined);
			return;
		}

		ctx.ui.setStatus("background-bash", ctx.ui.theme.fg("accent", `⚙ ${running.length} bg`));
		const lines = running.slice(0, 4).map((job) => {
			const id = ctx.ui.theme.fg("accent", job.id);
			const name = ctx.ui.theme.fg("muted", job.name);
			return `${id} ${name}`;
		});
		if (running.length > 4) lines.push(ctx.ui.theme.fg("dim", `... ${running.length - 4} more`));
		ctx.ui.setWidget("background-bash", lines);
	}

	function findJob(ref?: string): JobRecord | undefined {
		if (!ref) return undefined;
		const exact = jobs.find((job) => job.id === ref || job.name === ref);
		if (exact) return exact;
		const prefixMatches = jobs.filter((job) => job.id.startsWith(ref));
		if (prefixMatches.length === 1) return prefixMatches[0];
		return undefined;
	}

	function restoreState(ctx: ExtensionContext): void {
		activeCtx = ctx;
		cleanupOldJobs(getJobsDir(ctx.cwd));
		syncJobsFromDisk(ctx.cwd);
		updateStatusUi(ctx);
	}

	function maybeNotifyCompletion(job: JobRecord): void {
		if (!job.notifyOnCompletion || job.notifiedAt || job.state === "running") return;
		if (!activeCtx?.hasUI) return;

		const level = job.state === "completed" ? "success" : job.state === "killed" ? "warning" : "error";
		const suffix = job.exitCode === undefined || job.exitCode === null ? job.state : `${job.state} (exit ${job.exitCode})`;
		activeCtx.ui.notify(`${job.name} (${job.id}) ${suffix}`, level);
		job.notifiedAt = Date.now();
	}

	function pollJobs(): void {
		if (!activeCtx) return;
		const previousById = new Map(jobs.map((job) => [job.id, job]));
		syncJobsFromDisk(activeCtx.cwd);
		for (const job of jobs) {
			const previous = previousById.get(job.id);
			if (previous?.state === "running" && job.state !== "running") {
				maybeNotifyCompletion(job);
			}
		}
		updateStatusUi(activeCtx);
	}

	function ensurePolling(): void {
		if (pollTimer) return;
		pollTimer = setInterval(() => {
			try {
				pollJobs();
			} catch {
				// Keep the poller alive even if one scan fails.
			}
		}, 2000);
		pollTimer.unref?.();
	}

	async function startJob(
		ctx: ExtensionContext,
		command: string,
		options?: { cwd?: string; name?: string; notifyOnCompletion?: boolean },
	): Promise<JobRecord> {
		const startedAt = Date.now();
		const resolvedCwd = options?.cwd ? resolve(ctx.cwd, options.cwd) : ctx.cwd;
		if (!existsSync(resolvedCwd)) {
			throw new Error(`Working directory does not exist: ${resolvedCwd}`);
		}

		const jobsDir = getJobsDir(ctx.cwd);
		await mkdir(jobsDir, { recursive: true });

		const id = `bg_${nextOrdinal}_${randomUUID().slice(0, 6)}`;
		nextOrdinal += 1;
		const safeName = slugify(options?.name?.trim() || summarizeCommand(command));
		const logPath = join(jobsDir, `${id}-${safeName}.log`);
		const statusPath = join(jobsDir, `${id}-${safeName}.json`);
		const name = options?.name?.trim() || summarizeCommand(command);
		const payload = {
			name,
			command,
			cwd: resolvedCwd,
			logPath,
			statusPath,
			startedAt,
		};

		const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
		const runner = spawn(process.execPath, ["-e", RUNNER_SOURCE, encoded], {
			cwd: resolvedCwd,
			detached: true,
			stdio: "ignore",
			env: process.env,
		});
		runner.unref();

		const pid = runner.pid ?? 0;
		writeJsonSync(statusPath, {
			pid,
			startedAt,
			state: "running",
			name,
			command,
			cwd: resolvedCwd,
		} satisfies JobStatusFile);

		syncJobsFromDisk(ctx.cwd);
		const job = jobs.find((candidate) => candidate.id === id);
		if (job) job.notifyOnCompletion = options?.notifyOnCompletion ?? true;
		updateStatusUi(ctx);
		return job ?? {
			id,
			name,
			command,
			cwd: resolvedCwd,
			pid,
			createdAt: startedAt,
			state: "running",
			logPath,
			statusPath,
			notifyOnCompletion: options?.notifyOnCompletion ?? true,
		};
	}

	function killJob(job: JobRecord, signal: KillSignal = "SIGTERM"): void {
		writeJsonSync(job.statusPath, {
			pid: job.pid,
			startedAt: job.createdAt,
			state: "killed",
			signal,
			finishedAt: Date.now(),
			exitCode: null,
			name: job.name,
			command: job.command,
			cwd: job.cwd,
		} satisfies JobStatusFile);

		try {
			process.kill(-job.pid, signal);
		} catch {
			try {
				process.kill(job.pid, signal);
			} catch {
				// Ignore if the process already exited.
			}
		}

		job.state = "killed";
		job.signal = signal;
		job.exitCode = null;
		job.finishedAt = Date.now();
		syncJobsFromDisk(activeCtx?.cwd ?? job.cwd);
		updateStatusUi(activeCtx);
	}

	function listJobsText(): string {
		if (jobs.length === 0) return "No background jobs yet.";
		return jobs
			.slice()
			.sort((a, b) => b.createdAt - a.createdAt)
			.map((job) => formatJob(job))
			.join("\n\n");
	}

	function getJobPickerOptions(): string[] {
		return jobs
			.slice()
			.sort((a, b) => {
				if (a.state === "running" && b.state !== "running") return -1;
				if (a.state !== "running" && b.state === "running") return 1;
				return b.createdAt - a.createdAt;
			})
			.map((job) => `${job.id} · ${job.state} · ${job.name}`);
	}

	async function openJobsPanel(ctx: ExtensionContext): Promise<void> {
		activeCtx = ctx;
		if (!ctx.hasUI) {
			ctx.ui.notify("/jobs requires interactive mode", "error");
			return;
		}

		while (true) {
			pollJobs();
			const options = getJobPickerOptions();
			if (options.length === 0) {
				ctx.ui.notify("No background jobs yet.", "info");
				return;
			}

			const picked = await ctx.ui.select("Background Jobs", [...options, "Refresh", "Close"]);
			if (!picked || picked === "Close") return;
			if (picked === "Refresh") continue;

			const jobId = picked.split(" · ")[0];
			const job = findJob(jobId);
			if (!job) continue;

			while (true) {
				const action = await ctx.ui.select(
					`${job.id} — ${job.name}`,
					job.state === "running"
						? ["Show status", "Show logs", "Kill job", "Back"]
						: ["Show status", "Show logs", "Back"],
				);

				if (!action || action === "Back") break;

				if (action === "Show status") {
					ctx.ui.notify(formatJob(job), "info");
					continue;
				}

				if (action === "Show logs") {
					const linesInput = await ctx.ui.input("Log lines", "50");
					const lines = Number.parseInt(linesInput || "50", 10);
					const output = await readLogTail(job.logPath, Number.isFinite(lines) ? lines : 50);
					ctx.ui.notify(`${job.id} ${job.name}\n${output}`, "info");
					continue;
				}

				if (action === "Kill job") {
					const confirmed = await ctx.ui.confirm("Kill background job?", `${job.id}\n${job.command}`);
					if (!confirmed) continue;
					killJob(job, "SIGTERM");
					ctx.ui.notify(`Killed ${job.id}`, "warning");
					break;
				}
			}
		}
	}

	async function handleBgCommand(input: string, ctx: ExtensionContext): Promise<string> {
		activeCtx = ctx;
		const trimmed = input.trim();
		if (!trimmed || trimmed === "list") {
			pollJobs();
			return listJobsText();
		}

		const [subcommand, ...restParts] = trimmed.split(/\s+/);
		const rest = trimmed.slice(subcommand.length).trim();

		switch (subcommand) {
			case "start": {
				if (!rest) {
					return "Usage: /bg start <command>";
				}
				const job = await startJob(ctx, rest);
				return `Started ${job.id} (${job.name})\nlog: ${job.logPath}`;
			}

			case "status": {
				pollJobs();
				const job = findJob(restParts[0]);
				if (!job) return `Job not found: ${restParts[0] ?? "(missing id)"}`;
				return formatJob(job);
			}

			case "logs": {
				pollJobs();
				const ref = restParts[0];
				const lines = Number.parseInt(restParts[1] ?? "50", 10);
				const job = findJob(ref);
				if (!job) return `Job not found: ${ref ?? "(missing id)"}`;
				const logText = await readLogTail(job.logPath, Number.isFinite(lines) ? lines : 50);
				return `${job.id} ${job.name}\n${logText}`;
			}

			case "kill": {
				pollJobs();
				const ref = restParts[0];
				const signal = (restParts[1] as KillSignal | undefined) ?? "SIGTERM";
				const job = findJob(ref);
				if (!job) return `Job not found: ${ref ?? "(missing id)"}`;
				killJob(job, signal);
				return `Killed ${job.id} with ${signal}`;
			}

			default:
				return `Unknown subcommand: ${subcommand}\n\nTry:\n/bg\n/bg start <command>\n/bg status <job-id>\n/bg logs <job-id> [lines]\n/bg kill <job-id> [SIGTERM|SIGINT|SIGKILL]`;
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		restoreState(ctx);
		ensurePolling();
	});

	pi.on("session_tree", async (_event, ctx) => {
		restoreState(ctx);
	});

	pi.on("session_shutdown", async () => {
		if (pollTimer) {
			clearInterval(pollTimer);
			pollTimer = undefined;
		}
	});

	pi.on("user_bash", async (event, ctx) => {
		const trimmed = event.command.trim();
		if (!/^bg(?:\s|$)/.test(trimmed)) return;

		const remainder = trimmed === "bg" ? "" : trimmed.slice(2).trim();
		const commandText = await handleBgCommand(
			remainder.startsWith("start ") || remainder === "" || remainder.startsWith("list") || remainder.startsWith("status") || remainder.startsWith("logs") || remainder.startsWith("kill")
				? remainder
				: `start ${remainder}`,
			ctx,
		);

		return {
			result: {
				output: commandText,
				exitCode: 0,
				cancelled: false,
				truncated: false,
			},
		};
	});

	pi.registerCommand("bg", {
		description: "Manage background bash jobs",
		handler: async (args, ctx) => {
			const output = await handleBgCommand(args ?? "", ctx);
			ctx.ui.notify(output, "info");
		},
	});

	pi.registerCommand("jobs", {
		description: "Open an interactive background jobs panel",
		handler: async (_args, ctx) => {
			await openJobsPanel(ctx);
		},
	});

	pi.registerTool({
		name: "background_bash",
		label: "Background Bash",
		description: "Manage detached background shell jobs. Actions: start, list, status, logs, kill.",
		promptSnippet: "Start and manage background bash jobs with actions start, list, status, logs, and kill.",
		promptGuidelines: [
			"Use this tool when the user explicitly asks to run a command in the background or keep a long-running process alive while continuing other work.",
			"After starting a job, use list/status/logs to check progress instead of waiting idly.",
			"Prefer background jobs for dev servers, log tailing, long builds, and watch tasks.",
		],
		parameters: BackgroundBashParamsSchema,
		async execute(_toolCallId, params: BackgroundBashParams, _signal, _onUpdate, ctx) {
			switch (params.action) {
				case "start": {
					if (!params.command?.trim()) {
						return {
							content: [{ type: "text", text: "Error: command is required for action=start" }],
							details: { error: "command is required" },
						};
					}
					const job = await startJob(ctx, params.command, {
						cwd: params.cwd,
						name: params.name,
						notifyOnCompletion: params.notifyOnCompletion,
					});
					return {
						content: [
							{
								type: "text",
								text: `Started ${job.id} (${job.name}) in ${job.cwd}\nlog: ${job.logPath}`,
							},
						],
						details: { job },
					};
				}

				case "list": {
					pollJobs();
					return {
						content: [{ type: "text", text: listJobsText() }],
						details: { jobs },
					};
				}

				case "status": {
					pollJobs();
					const job = findJob(params.jobId);
					if (!job) {
						return {
							content: [{ type: "text", text: `Job not found: ${params.jobId ?? "(missing id)"}` }],
							details: { error: "job not found" },
						};
					}
					return {
						content: [{ type: "text", text: formatJob(job) }],
						details: { job },
					};
				}

				case "logs": {
					pollJobs();
					const job = findJob(params.jobId);
					if (!job) {
						return {
							content: [{ type: "text", text: `Job not found: ${params.jobId ?? "(missing id)"}` }],
							details: { error: "job not found" },
						};
					}
					const lines = params.lines ?? 50;
					const output = await readLogTail(job.logPath, lines);
					return {
						content: [{ type: "text", text: `${job.id} ${job.name}\n${output}` }],
						details: { job, lines },
					};
				}

				case "kill": {
					pollJobs();
					const job = findJob(params.jobId);
					if (!job) {
						return {
							content: [{ type: "text", text: `Job not found: ${params.jobId ?? "(missing id)"}` }],
							details: { error: "job not found" },
						};
					}
					killJob(job, params.signal ?? "SIGTERM");
					return {
						content: [{ type: "text", text: `Killed ${job.id} with ${params.signal ?? "SIGTERM"}` }],
						details: { job },
					};
				}
			}
		},
	});
}
