import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { OrchestratorError } from "./app-server-transport.js";
import { isProcessAlive, loadConfig, loadState, resolveDataDir, saveState, syncDirectory } from "./config.js";
export function jobs(state) {
    return state.jobs?.entries ?? {};
}
export function reserved(job) {
    return job.phase !== "terminal" && job.phase !== "rejected";
}
export function payloadHash(payload) {
    return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}
export function storedError(failure) {
    return new OrchestratorError(failure.code, failure.message, failure.retryable, failure.requires_reconcile, failure.job_id);
}
export function storageError(error, jobId) {
    const message = error instanceof Error ? error.message : String(error);
    return new OrchestratorError("STORAGE_UNAVAILABLE", message, true, !!jobId, jobId);
}
export class JobStore {
    owner = { pid: process.pid, instanceId: randomUUID(), startTime: new Date().toISOString() };
    pendingLockReleases = new Map();
    flushPendingLockReleases() {
        for (const [lock, release] of this.pendingLockReleases) {
            try {
                release();
                this.pendingLockReleases.delete(lock);
            }
            catch (error) {
                throw storageError(error);
            }
        }
    }
    syncDir() {
        this.flushPendingLockReleases();
        syncDirectory(resolveDataDir());
    }
    read() {
        try {
            this.flushPendingLockReleases();
            return loadState();
        }
        catch (error) {
            throw storageError(error);
        }
    }
    async mutate(change, shouldSave = () => true) {
        return this.locked(() => {
            loadConfig();
            const state = this.read();
            const result = change(state);
            if (shouldSave(result))
                saveState(state);
            return result;
        });
    }
    // No external RPC or awaited callback may hold this lock.
    async locked(change, { deferReleaseError = false } = {}) {
        try {
            const lock = path.join(realpathSync(resolveDataDir(true)), "state.lock");
            const marker = path.join(lock, this.owner.pid + "-" + randomUUID());
            const release = await this.acquire(lock, marker);
            try {
                return change();
            }
            finally {
                try {
                    this.releaseLock(lock, release);
                }
                catch (error) {
                    // Wire delivery must survive a lock cleanup fault that is already queued for retry.
                    if (!deferReleaseError)
                        throw error;
                }
            }
        }
        catch (error) {
            if (error instanceof OrchestratorError)
                throw error;
            throw storageError(error);
        }
    }
    releaseLock(lock, release) {
        try {
            release();
        }
        catch (error) {
            this.pendingLockReleases.set(lock, release);
            throw error;
        }
    }
    async acquire(lock, marker) {
        const deadline = performance.now() + 1000;
        let backoff = 5;
        while (true) {
            this.flushPendingLockReleases();
            try {
                mkdirSync(lock, { mode: 0o700 });
            }
            catch (error) {
                if (error.code !== "EEXIST")
                    throw error;
                this.reapDeadOwner(lock);
                if (performance.now() >= deadline)
                    throw new Error("Timed out acquiring snapshot lock " + lock);
                await delay(backoff);
                backoff = Math.min(backoff * 2, 50);
                continue;
            }
            let identity;
            const release = () => {
                if (identity) {
                    const current = lstatSync(lock, { bigint: true, throwIfNoEntry: false });
                    if (!current || current.dev !== identity.dev || current.ino !== identity.ino)
                        return;
                }
                else {
                    // An aborted initializer owns its unique marker, or the empty directory it just made.
                    let entries;
                    try {
                        entries = readdirSync(lock);
                    }
                    catch (error) {
                        if (error.code === "ENOENT")
                            return;
                        throw error;
                    }
                    if (entries.some((entry) => entry !== path.basename(marker)))
                        return;
                    identity = statSync(lock, { bigint: true });
                }
                try {
                    unlinkSync(marker);
                }
                catch (error) {
                    if (error.code !== "ENOENT")
                        throw error;
                }
                rmdirSync(lock);
            };
            try {
                writeFileSync(marker, JSON.stringify(this.owner), { flag: "wx", mode: 0o600 });
                identity = lstatSync(lock, { bigint: true });
                return release;
            }
            catch (error) {
                this.releaseLock(lock, release);
                throw error;
            }
        }
    }
    reapDeadOwner(lock) {
        try {
            const markers = readdirSync(lock);
            const match = markers.length === 1 && /^(\d+)-[\da-f-]{36}$/.exec(markers[0]);
            // An empty lock could still be initializing. A lost initializer requires manual recovery.
            if (!match || isProcessAlive(Number(match[1])))
                return;
            // Only the contender that unlinks this unique ownership marker can remove the lock.
            const identity = lstatSync(lock, { bigint: true });
            unlinkSync(path.join(lock, markers[0]));
            this.releaseLock(lock, () => {
                const current = lstatSync(lock, { bigint: true, throwIfNoEntry: false });
                if (current?.dev === identity.dev && current.ino === identity.ino)
                    rmdirSync(lock);
            });
        }
        catch (error) {
            if (error.code !== "ENOENT")
                throw error;
        }
    }
}
