import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, statSync, unlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { TurnExecutionResult } from "./app-server-client.js";
import { OrchestratorError } from "./app-server-transport.js";
import { isProcessAlive, loadConfig, loadState, resolveDataDir, saveState, syncDirectory, type Host, type OrchestratorState, type RoleSlot } from "./config.js";
import type { ServiceTier } from "./model-router.js";
import type { checkStage } from "./workflow.js";
import type { ContractRef, JobPurpose } from "./convergence.js";

type StoredFailure = Omit<ReturnType<OrchestratorError["describe"]>, "job_id"> & { job_id?: string };
export interface SteerRequest {
  hash: string;
  state: "pending" | "accepted" | "rejected";
  attemptId?: string;
  reclaimable?: boolean;
  failure?: StoredFailure;
}

export interface StoredJob {
  jobId: string;
  host?: Host;
  conversationId: string;
  role: string;
  canonicalCwd: string;
  writableCwds?: string[];
  workspaceScopeUnresolved?: boolean;
  writeCapable: boolean;
  kind: "turn" | "review";
  owner: { pid: number; instanceId: string; startTime: string };
  requestId?: string;
  payloadHash: string;
  createdAt: string;
  acceptedSeq?: number;
  attemptId?: string;
  phase: "preparing" | "starting" | "running" | "cancelling" | "unknown" | "terminal" | "rejected";
  generation?: number;
  threadId?: string;
  turnId?: string;
  contractRef?: ContractRef;
  reviewFingerprint?: string;
  bindingRole?: string;
  serviceTier?: ServiceTier;
  workflow?: ReturnType<typeof checkStage>;
  purpose?: JobPurpose;
  acceptedFindingIds?: string[];
  result?: TurnExecutionResult;
  failure?: StoredFailure;
  steer?: Record<string, SteerRequest>;
}

export interface JobSnapshot {
  version: 1;
  entries: Record<string, StoredJob>;
  bindingChanges?: Record<string, BindingChange>;
  bindingOutcomes?: Record<string, BindingOutcome>;
}

export interface BindingChange {
  conversationId: string;
  role: string;
  threadIds: string[];
  owner: StoredJob["owner"];
  requestId?: string;
  payloadHash?: string;
  writableCwd?: string;
  writableCwds?: string[];
  workspaceScopeUnresolved?: boolean;
  reconciliation?: BindingReconciliation;
}

export interface BindingReconciliation {
  error: StoredFailure & { requires_reconcile: true };
  createdThreadId?: string;
  observedThreadId?: string;
}

export type BindingResolution =
  | { status?: "completed"; result: RoleSlot }
  | { status: "failed"; createdThreadId?: string; error: StoredFailure };

export type BindingOutcome = BindingResolution & {
  opId: string;
  action: "fork" | "attach";
  conversationId: string;
  role: string;
  requestId?: string;
  payloadHash: string;
  committedAt: string;
};

export function jobs(state: OrchestratorState): Record<string, StoredJob> {
  return state.jobs?.entries ?? {};
}

export function reserved(job: StoredJob): boolean {
  return job.phase !== "terminal" && job.phase !== "rejected";
}

export function payloadHash(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function storedError(failure: StoredFailure): OrchestratorError {
  return new OrchestratorError(failure.code, failure.message, failure.retryable, failure.requires_reconcile, failure.job_id);
}

export function storageError(error: unknown, jobId?: string): OrchestratorError {
  const message = error instanceof Error ? error.message : String(error);
  return new OrchestratorError("STORAGE_UNAVAILABLE", message, true, !!jobId, jobId);
}

export class JobStore {
  readonly owner = { pid: process.pid, instanceId: randomUUID(), startTime: new Date().toISOString() };
  private pendingLockReleases = new Map<string, () => void>();

  flushPendingLockReleases(): void {
    for (const [lock, release] of this.pendingLockReleases) {
      try {
        release();
        this.pendingLockReleases.delete(lock);
      } catch (error) {
        throw storageError(error);
      }
    }
  }

  syncDir(): void {
    this.flushPendingLockReleases();
    syncDirectory(resolveDataDir());
  }

  read(): OrchestratorState {
    try {
      this.flushPendingLockReleases();
      return loadState();
    } catch (error) {
      throw storageError(error);
    }
  }

  async mutate<T>(change: (state: OrchestratorState) => T, shouldSave: (result: T) => boolean = () => true): Promise<T> {
    return this.locked(() => {
      loadConfig();
      const state = this.read();
      const result = change(state);
      if (shouldSave(result)) saveState(state);
      return result;
    });
  }

  // No external RPC or awaited callback may hold this lock.
  async locked<T>(change: () => T, { deferReleaseError = false } = {}): Promise<T> {
    try {
      const lock = path.join(realpathSync(resolveDataDir(true)), "state.lock");
      const marker = path.join(lock, this.owner.pid + "-" + randomUUID());
      const release = await this.acquire(lock, marker);
      try {
        return change();
      } finally {
        try { this.releaseLock(lock, release); } catch (error) {
          // Wire delivery must survive a lock cleanup fault that is already queued for retry.
          if (!deferReleaseError) throw error;
        }
      }
    } catch (error) {
      if (error instanceof OrchestratorError) throw error;
      throw storageError(error);
    }
  }

  private releaseLock(lock: string, release: () => void): void {
    try { release(); } catch (error) {
      this.pendingLockReleases.set(lock, release);
      throw error;
    }
  }

  private async acquire(lock: string, marker: string): Promise<() => void> {
    const deadline = performance.now() + 1000;
    let backoff = 5;
    while (true) {
      this.flushPendingLockReleases();
      try {
        mkdirSync(lock, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        this.reapDeadOwner(lock);
        if (performance.now() >= deadline) throw new Error("Timed out acquiring snapshot lock " + lock);
        await delay(backoff);
        backoff = Math.min(backoff * 2, 50);
        continue;
      }
      let identity: BigIntStats | undefined;
      const release = () => {
        if (identity) {
          const current = lstatSync(lock, { bigint: true, throwIfNoEntry: false });
          if (!current || current.dev !== identity.dev || current.ino !== identity.ino) return;
        } else {
          // An aborted initializer owns its unique marker, or the empty directory it just made.
          let entries: string[];
          try { entries = readdirSync(lock); } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
            throw error;
          }
          if (entries.some((entry) => entry !== path.basename(marker))) return;
          identity = statSync(lock, { bigint: true });
        }
        try { unlinkSync(marker); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        rmdirSync(lock);
      };
      try {
        writeFileSync(marker, JSON.stringify(this.owner), { flag: "wx", mode: 0o600 });
        identity = lstatSync(lock, { bigint: true });
        return release;
      } catch (error) {
        this.releaseLock(lock, release);
        throw error;
      }
    }
  }

  private reapDeadOwner(lock: string): void {
    try {
      const markers = readdirSync(lock);
      const match = markers.length === 1 && /^(\d+)-[\da-f-]{36}$/.exec(markers[0]);
      // An empty lock could still be initializing. A lost initializer requires manual recovery.
      if (!match || isProcessAlive(Number(match[1]))) return;
      // Only the contender that unlinks this unique ownership marker can remove the lock.
      const identity = lstatSync(lock, { bigint: true });
      unlinkSync(path.join(lock, markers[0]));
      this.releaseLock(lock, () => {
        const current = lstatSync(lock, { bigint: true, throwIfNoEntry: false });
        if (current?.dev === identity.dev && current.ino === identity.ino) rmdirSync(lock);
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
