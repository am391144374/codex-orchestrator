import { randomUUID } from "node:crypto";
import {
  closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TurnExecutionResult } from "./app-server-client.js";

export type JobEventState = "running" | "cancelling" | "awaiting_interaction" | "terminal" | "error";

export const COMPACT_MESSAGE_CHARS = 3_000;
export const COMPACT_MAX_FILES = 20;
export const COMPACT_MAX_COMMANDS = 5;
export const COMPACT_COMMAND_CHARS = 240;

export interface JobEventError {
  code: string;
  message: string;
  retryable: boolean;
  requires_reconcile: boolean;
  job_id?: string;
}

export interface JobEventRecord {
  version: 1;
  seq: number;
  jobId: string;
  conversationId: string;
  role: string;
  ownerPid: number;
  ownerInstanceId: string;
  updatedAt: string;
  state: JobEventState;
  result?: TurnExecutionResult;
  error?: JobEventError;
}

export function resolveEventDir(): string {
  const override = process.env.CODEX_ORCHESTRATOR_EVENT_DIR?.trim();
  if (override) return override;
  if (process.platform === "win32") return path.join(os.tmpdir(), "codex-orchestrator-events");
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return `/tmp/codex-orchestrator-events-${uid}`;
}

function assertSafeEventDir(dir: string): void {
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("Unsafe event directory: " + dir);
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error("Event directory is not owned by the current user: " + dir);
  }
}

export function ensureEventDir(dir = resolveEventDir()): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertSafeEventDir(dir);
  return dir;
}

export function eventFilePath(jobId: string, dir = resolveEventDir()): string {
  if (!/^[\w.-]+$/.test(jobId)) {
    throw new Error("Invalid jobId for event file: " + jobId);
  }
  return path.join(dir, `${jobId}.json`);
}

export function publishJobEvent(record: JobEventRecord, dir = resolveEventDir()): string {
  ensureEventDir(dir);
  const file = eventFilePath(record.jobId, dir);
  const tmp = `${file}.tmp.${randomUUID()}`;
  let created = false;
  let renamed = false;
  try {
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    created = true;
    try {
      writeFileSync(fd, JSON.stringify(record) + "\n", "utf8");
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
    renamed = true;
    return file;
  } finally {
    if (created && !renamed) {
      try { unlinkSync(tmp); } catch { /* ignore cleanup error */ }
    }
  }
}

export function readJobEvent(filePath: string): JobEventRecord | undefined {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const record = parsed as Partial<JobEventRecord>;
    if (record.version !== 1 || typeof record.jobId !== "string" || typeof record.seq !== "number") return undefined;
    return record as JobEventRecord;
  } catch {
    return undefined;
  }
}

export function pruneOldJobEvents(maxAgeMs = 24 * 60 * 60 * 1000, dir = resolveEventDir()): void {
  try {
    assertSafeEventDir(dir);
    const cutoff = Date.now() - maxAgeMs;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json") && !name.endsWith(".output.md") && !name.includes(".tmp.")) continue;
      const target = path.join(dir, name);
      try {
        const stat = lstatSync(target);
        if (!stat.isSymbolicLink() && stat.isFile() && stat.mtimeMs < cutoff) unlinkSync(target);
      } catch { /* ignore per-entry failure */ }
    }
  } catch {
    // Best-effort cleanup; ignore missing or inaccessible event dirs.
  }
}

export function outputFilePath(jobId: string, dir = resolveEventDir()): string {
  if (!/^[\w.-]+$/.test(jobId)) {
    throw new Error("Invalid jobId for output file: " + jobId);
  }
  return path.join(dir, `${jobId}.output.md`);
}

export function writeFullOutputFile(jobId: string, content: string, dir = resolveEventDir()): string {
  ensureEventDir(dir);
  const file = outputFilePath(jobId, dir);
  const tmp = `${file}.tmp.${randomUUID()}`;
  let created = false;
  let renamed = false;
  try {
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    created = true;
    try {
      writeFileSync(fd, content, "utf8");
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
    renamed = true;
    return file;
  } finally {
    if (created && !renamed) {
      try { unlinkSync(tmp); } catch { /* ignore cleanup error */ }
    }
  }
}

export function compactTurnResult(
  result: TurnExecutionResult,
  options: { dir?: string; writeOutputFile?: boolean } = {},
): TurnExecutionResult {
  const longFinal = result.finalMessage.length > COMPACT_MESSAGE_CHARS;
  const longReview = typeof result.reviewText === "string" && result.reviewText.length > COMPACT_MESSAGE_CHARS;
  const manyFiles = result.fileChanges.length > COMPACT_MAX_FILES;
  const manyCommands = result.commandsRun.length > COMPACT_MAX_COMMANDS;
  const longCommand = result.commandsRun.some((cmd) => cmd.command.length > COMPACT_COMMAND_CHARS);
  if (!longFinal && !longReview && !manyFiles && !manyCommands && !longCommand) {
    return result;
  }

  let fullOutputPath = result.fullOutputPath;
  if ((longFinal || longReview) && options.writeOutputFile !== false) {
    const fullText = longReview && result.reviewText ? result.reviewText : result.finalMessage;
    try {
      fullOutputPath = writeFullOutputFile(result.job_id, fullText, options.dir);
    } catch {
      // Best-effort reference file write; compaction still succeeds.
    }
  }

  const truncateText = (text: string) =>
    text.slice(0, COMPACT_MESSAGE_CHARS) +
    `\n...[truncated: ${text.length} chars total; read fullOutputPath or call codex_result(full=true)]`;

  let selectedCommands = result.commandsRun;
  if (manyCommands) {
    const keepIndices = new Set<number>();
    for (let i = 0; i < result.commandsRun.length && keepIndices.size < COMPACT_MAX_COMMANDS; i++) {
      const cmd = result.commandsRun[i];
      if ((cmd.exitCode !== null && cmd.exitCode !== 0) || cmd.status !== "completed") keepIndices.add(i);
    }
    for (let i = result.commandsRun.length - 1; i >= 0 && keepIndices.size < COMPACT_MAX_COMMANDS; i--) {
      keepIndices.add(i);
    }
    selectedCommands = result.commandsRun.filter((_, idx) => keepIndices.has(idx));
  }
  const compactedCommands = selectedCommands.map((cmd) =>
    cmd.command.length > COMPACT_COMMAND_CHARS
      ? { ...cmd, command: cmd.command.slice(0, COMPACT_COMMAND_CHARS) + "..." }
      : cmd,
  );

  return {
    ...result,
    finalMessage: longFinal ? truncateText(result.finalMessage) : result.finalMessage,
    ...(result.reviewText !== undefined && {
      reviewText: longReview ? truncateText(result.reviewText) : result.reviewText,
    }),
    fileChanges: manyFiles ? result.fileChanges.slice(-COMPACT_MAX_FILES) : result.fileChanges,
    commandsRun: compactedCommands,
    outputTruncated: true,
    ...(fullOutputPath ? { fullOutputPath } : {}),
  };
}

export function shellQuoteArg(arg: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(arg)) return arg;
  if (process.platform === "win32") {
    return `"${arg.replace(/"/g, '\\"')}"`;
  }
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

export function buildWaitCommand(input: {
  scriptPath: string;
  jobId: string;
  conversationId: string;
  afterSeq: number;
  eventDir?: string;
}): string {
  const parts = [
    "node",
    shellQuoteArg(input.scriptPath),
    "--job", shellQuoteArg(input.jobId),
    "--conversation", shellQuoteArg(input.conversationId),
    "--after-seq", String(Math.max(0, Math.floor(input.afterSeq))),
  ];
  const defaultDir = (() => {
    const prev = process.env.CODEX_ORCHESTRATOR_EVENT_DIR;
    delete process.env.CODEX_ORCHESTRATOR_EVENT_DIR;
    try { return resolveEventDir(); } finally {
      if (prev !== undefined) process.env.CODEX_ORCHESTRATOR_EVENT_DIR = prev;
    }
  })();
  if (process.env.CODEX_ORCHESTRATOR_EVENT_DIR?.trim() || (input.eventDir && input.eventDir !== defaultDir)) {
    parts.push("--event-dir", shellQuoteArg(input.eventDir ?? resolveEventDir()));
  }
  return parts.join(" ");
}
