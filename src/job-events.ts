import { randomUUID } from "node:crypto";
import {
  closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TurnExecutionResult } from "./app-server-client.js";

export type JobEventState = "running" | "cancelling" | "awaiting_interaction" | "terminal" | "error";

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
      if (!name.endsWith(".json") && !name.includes(".tmp.")) continue;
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
