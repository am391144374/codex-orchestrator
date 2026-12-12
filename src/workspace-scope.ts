import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { canonicalWorkspace, isRecord } from "./config.js";
import { isPathWithinRoot } from "./filesystem-path.js";

export interface WorkspaceSnapshot {
  canonicalCwd: string;
  isGit: boolean;
  head: string | null;
  /** Map of workspace-relative POSIX path -> SHA-256 content hash (or "DELETED" / "UNHASHABLE"). */
  files: Record<string, string>;
  fingerprint: string;
  capturedAt: string;
  complete?: boolean;
}

export interface WorkspaceDiffCheck {
  canonicalCwd: string;
  isGit: boolean;
  complete: boolean;
  baselineHead: string | null;
  currentHead: string | null;
  baselineFingerprint: string;
  currentFingerprint: string;
  /** Files modified or created after the baseline snapshot (excludes untouched pre-existing dirty user files). */
  taskChangedFiles: string[];
  /** Files that were already dirty in baseline AND modified again during the task. */
  overlappingDirtyFiles: string[];
  /** Task-changed files that fall outside the contract's expected_scope. */
  unexpectedFiles: string[];
  /** Dependency manifest/lock files changed since baseline. */
  dependencyFilesChanged: string[];
  /** True when current workspace fingerprint differs from the last verified fingerprint. */
  evidenceStale: boolean;
  lastVerifiedFingerprint: string | null;
}

const DEPENDENCY_BASENAMES = new Set([
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  "Cargo.toml",
  "Cargo.lock",
  "go.mod",
  "go.sum",
  "pyproject.toml",
  "requirements.txt",
  "poetry.lock",
]);

const IGNORED_DIRS = new Set([".git", "node_modules", "dist", ".next", "target"]);
const MAX_NON_GIT_FILES = 2000;
const MAX_HASH_BYTES = 5 * 1024 * 1024;

function toPosixRelative(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join("/");
}

function normalizeScopePattern(pattern: string): string {
  return pattern.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

export function matchesExpectedScope(relPath: string, expectedScope: readonly string[]): boolean {
  if (expectedScope.length === 0) return true;
  const normalized = normalizeScopePattern(relPath);
  for (const raw of expectedScope) {
    const scope = normalizeScopePattern(raw);
    if (!scope) continue;
    if (normalized === scope) return true;
    if (normalized.startsWith(scope + "/")) return true;
    if (scope.endsWith("/*") && normalized.startsWith(scope.slice(0, -1))) return true;
    if (scope.endsWith("/**") && normalized.startsWith(scope.slice(0, -2))) return true;
  }
  return false;
}

function hashFileWithinRoot(canonicalRoot: string, relPosix: string): string {
  const fullPath = path.resolve(canonicalRoot, relPosix);
  if (!isPathWithinRoot(fullPath, canonicalRoot)) return "OUT_OF_ROOT";
  try {
    const lst = lstatSync(fullPath);
    if (lst.isSymbolicLink()) {
      try {
        const real = realpathSync(fullPath);
        if (!isPathWithinRoot(real, canonicalRoot)) return "SYMLINK_ESCAPE";
      } catch {
        return "SYMLINK_DANGLING";
      }
    }
    const real = realpathSync(fullPath);
    if (!isPathWithinRoot(real, canonicalRoot)) return "SYMLINK_ESCAPE";
    const target = lstatSync(real);
    if (!target.isFile()) return "NON_FILE";
    if (target.size > MAX_HASH_BYTES) return "HASH_LIMIT";
    return createHash("sha256").update(readFileSync(fullPath)).digest("hex");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return "DELETED";
    return "UNREADABLE";
  }
}

function computeFingerprint(isGit: boolean, head: string | null, files: Record<string, string>): string {
  const sortedEntries = Object.keys(files)
    .sort()
    .map((key) => [key, files[key]]);
  return createHash("sha256")
    .update(JSON.stringify({ isGit, head, files: sortedEntries }))
    .digest("hex");
}

function tryGit(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, {
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch {
    return undefined;
  }
}

function walkNonGitFiles(canonicalRoot: string): { files: Record<string, string>; complete: boolean } {
  const files: Record<string, string> = Object.create(null);
  let complete = true;
  const stack: string[] = [canonicalRoot];
  let count = 0;
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      complete = false;
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) stack.push(full);
        continue;
      }
      if (entry.isFile() || entry.isSymbolicLink()) {
        if (count >= MAX_NON_GIT_FILES) return { files, complete: false };
        const rel = toPosixRelative(canonicalRoot, full);
        files[rel] = hashFileWithinRoot(canonicalRoot, rel);
        count++;
      }
    }
  }
  return { files, complete };
}

function hashesComplete(files: Record<string, string>): boolean {
  return Object.values(files).every((hash) => hash === "DELETED" || /^[a-f0-9]{64}$/.test(hash));
}

function resolveGitTopLevel(canonicalCwd: string): string | undefined {
  const raw = tryGit(canonicalCwd, ["rev-parse", "--show-toplevel"])?.trim();
  if (!raw) return undefined;
  try {
    return canonicalWorkspace(raw);
  } catch {
    return undefined;
  }
}

function gitPathToWorkspaceRel(gitTopLevel: string, canonicalCwd: string, gitRelPath: string): string | undefined {
  const abs = path.resolve(gitTopLevel, gitRelPath);
  if (!isPathWithinRoot(abs, canonicalCwd)) return undefined;
  const rel = toPosixRelative(canonicalCwd, abs);
  return rel && rel !== "." && !rel.startsWith("../") ? rel : undefined;
}

export function captureWorkspaceSnapshot(cwd: string): WorkspaceSnapshot {
  const canonicalCwd = canonicalWorkspace(cwd);
  const gitStatus = tryGit(canonicalCwd, ["rev-parse", "--is-inside-work-tree"]);
  const insideGit = gitStatus?.trim() === "true";
  let gitUnverified = false;
  if (gitStatus === undefined) {
    for (let dir = canonicalCwd;; dir = path.dirname(dir)) {
      try {
        lstatSync(path.join(dir, ".git"));
        gitUnverified = true;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          gitUnverified = true;
          break;
        }
      }
      if (path.dirname(dir) === dir) break;
    }
  }
  const gitTopLevel = insideGit ? resolveGitTopLevel(canonicalCwd) : undefined;
  if (insideGit && gitTopLevel) {
    const head = tryGit(canonicalCwd, ["rev-parse", "HEAD"])?.trim() || null;
    const statusRaw = tryGit(canonicalCwd, ["-c", "status.renames=false", "status", "--porcelain", "-z", "-uall", "--", "."]);
    const files: Record<string, string> = Object.create(null);
    const tokens = (statusRaw ?? "").split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) continue;
      const statusCode = entry.slice(0, 2);
      const gitRelPath = entry.slice(3);
      // For renames/copies (`R ` or `C `), porcelain -z emits an extra NUL-separated source path.
      if (statusCode[0] === "R" || statusCode[0] === "C" || statusCode[1] === "R" || statusCode[1] === "C") {
        i++;
      }
      if (!gitRelPath) continue;
      const relPath = gitPathToWorkspaceRel(gitTopLevel, canonicalCwd, gitRelPath);
      if (!relPath) continue;
      files[relPath] = hashFileWithinRoot(canonicalCwd, relPath);
    }
    return {
      canonicalCwd,
      isGit: true,
      head,
      files,
      fingerprint: computeFingerprint(true, head, files),
      capturedAt: new Date().toISOString(),
      complete: statusRaw !== undefined && hashesComplete(files),
    };
  }

  const { files, complete } = walkNonGitFiles(canonicalCwd);
  return {
    canonicalCwd,
    isGit: false,
    head: null,
    files,
    fingerprint: computeFingerprint(false, null, files),
    capturedAt: new Date().toISOString(),
    complete: complete && !insideGit && !gitUnverified && hashesComplete(files),
  };
}

export function workspaceEvidenceFingerprint(cwd: string): string | undefined {
  try {
    const snapshot = captureWorkspaceSnapshot(cwd);
    return snapshot.complete ? snapshot.fingerprint : undefined;
  } catch {
    return undefined;
  }
}

export function checkWorkspaceDiff(
  cwd: string,
  baseline: WorkspaceSnapshot,
  expectedScope: readonly string[],
  lastVerifiedFingerprint?: string | null
): WorkspaceDiffCheck {
  const current = captureWorkspaceSnapshot(cwd);
  const taskChanged = new Set<string>();
  const overlapping = new Set<string>();
  let complete = current.complete === true && baseline.complete === true &&
    current.isGit === baseline.isGit && current.canonicalCwd === baseline.canonicalCwd;

  if (baseline.isGit && current.isGit && baseline.head !== current.head && (!baseline.head || !current.head)) complete = false;
  if (baseline.isGit && current.isGit && baseline.head && current.head && baseline.head !== current.head) {
    const gitTopLevel = resolveGitTopLevel(current.canonicalCwd);
    const committedDiff = tryGit(current.canonicalCwd, ["diff", "--no-renames", "--name-only", "-z", baseline.head, current.head, "--", "."]);
    if (!gitTopLevel || committedDiff === undefined) complete = false;
    for (const entry of (committedDiff ?? "").split("\0")) {
      if (!gitTopLevel || !entry) continue;
      const rel = gitPathToWorkspaceRel(gitTopLevel, current.canonicalCwd, entry);
      if (rel) taskChanged.add(rel);
    }
  }

  const allPaths = new Set([...Object.keys(baseline.files), ...Object.keys(current.files)]);
  for (const rel of allPaths) {
    const inBaseline = Object.hasOwn(baseline.files, rel);
    const inCurrent = Object.hasOwn(current.files, rel);
    if (!inBaseline && inCurrent) {
      taskChanged.add(rel);
    } else if (inBaseline && !inCurrent) {
      // A previously dirty file became clean/deleted after baseline.
      taskChanged.add(rel);
      overlapping.add(rel);
    } else if (inBaseline && inCurrent && baseline.files[rel] !== current.files[rel]) {
      taskChanged.add(rel);
      overlapping.add(rel);
    }
  }

  const taskChangedFiles = [...taskChanged].sort();
  const overlappingDirtyFiles = [...overlapping].sort();
  const unexpectedFiles = taskChangedFiles.filter((file) => !matchesExpectedScope(file, expectedScope));
  const dependencyFilesChanged = taskChangedFiles.filter((file) =>
    DEPENDENCY_BASENAMES.has(path.posix.basename(file))
  );
  const evidenceStale =
    complete && typeof lastVerifiedFingerprint === "string" && lastVerifiedFingerprint.length > 0
      ? current.fingerprint !== lastVerifiedFingerprint
      : true;

  return {
    canonicalCwd: current.canonicalCwd,
    isGit: current.isGit,
    complete,
    baselineHead: baseline.head,
    currentHead: current.head,
    baselineFingerprint: baseline.fingerprint,
    currentFingerprint: current.fingerprint,
    taskChangedFiles,
    overlappingDirtyFiles,
    unexpectedFiles,
    dependencyFilesChanged,
    evidenceStale,
    lastVerifiedFingerprint: lastVerifiedFingerprint ?? null,
  };
}

export function validWorkspaceSnapshot(value: unknown): value is WorkspaceSnapshot {
  if (!isRecord(value)) return false;
  if (typeof value.canonicalCwd !== "string" || !value.canonicalCwd.trim()) return false;
  if (typeof value.isGit !== "boolean") return false;
  if (value.head !== null && (typeof value.head !== "string" || !value.head.trim())) return false;
  if (typeof value.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(value.fingerprint)) return false;
  if (typeof value.capturedAt !== "string") return false;
  if (value.complete !== undefined && typeof value.complete !== "boolean") return false;
  if (!isRecord(value.files)) return false;
  return Object.values(value.files).every((entry) => typeof entry === "string");
}
