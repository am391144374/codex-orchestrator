# Codex Orchestrator v0.1.1 Windows 原生验证

在真实 Windows 的本地 NTFS 卷上执行。命令适用于 PowerShell 7（`pwsh`）和 Windows PowerShell 5.1。除非特别说明，在同一个 PowerShell 窗口内，从仓库根目录依次执行。

## 验证目标与覆盖边界

| 已有证据 | Windows 需要补齐的证据 |
| --- | --- |
| macOS 完成构建、175 个编译文件和 23 个基线协议文件的字节核对、AGY 严格校验、四套离线测试和两个固定版本的真实 CLI 测试 | 原生 Windows 的构建、AGY 校验、离线测试和真实 CLI 端到端结果 |
| macOS 模拟 `process.platform = "win32"`，158 个存储恢复用例通过 | NTFS 盘符与目录大小写别名、Junction 和目录符号链接、Hook 路径匹配及豁免 |
| 离线测试复现锁、进程退出、存储故障和协议错误 | 真正的 Windows `mkdir` 锁、死进程 PID 回收、句柄占用或防病毒软件干扰下的 `renameSync` 和临时文件清理 |
| macOS 实测 App Server 和 stdio | 原生 `codex.exe` 子进程、`codex.cmd` 包装器的兼容边界，以及 CRLF/LF JSONL 帧 |

Windows 分支跳过目录 `fsync`，仍同步临时文件后再重命名。这里核验完整快照、可恢复的写入错误和残留清理。断电后的目录项持久性单独记录为未验证。

## 前置环境与隔离

使用已包含 v0.1.1 合并和本指南的 `main`。如果远端尚无本地提交，可用本地副本或 Git bundle 传到 Windows，再检出传入的 `main`。例如，在来源仓库运行 `git bundle create codex-orchestrator.bundle main`，将 bundle 复制到 Windows 后运行 `git clone --config core.autocrlf=false --branch main <bundle 路径> <目标目录>`。推荐短路径，例如 `C:\src\codex-orchestrator`。首次检出可用 `git clone --config core.autocrlf=false <来源> <目标目录>` 保留发布文件的 LF 字节。

~~~powershell
git switch main
if ($LASTEXITCODE -ne 0) { throw 'git switch failed' }
git status --short --branch
git log -1 --oneline
node -p "process.platform + ' ' + process.arch + ' ' + process.version"
pnpm --version
git --version
where.exe codex
codex --version
agy --version
~~~

确认 Node.js 输出 `win32`，记录各工具的实际版本。可用 Node.js 22.19.0 和 pnpm 12.9.1 作为已有 macOS 验证的参考。AGY 校验针对仓库清单执行。

~~~powershell
$Repo = (Get-Location).Path
$NodeVersionPath = node -p "process.execPath"
if ($LASTEXITCODE -ne 0 -or -not $NodeVersionPath) { throw 'cannot resolve the Node executable' }
$NodeExe = $NodeVersionPath.Trim()
if (-not (Test-Path -LiteralPath $NodeExe -PathType Leaf)) { throw 'Node executable is missing' }
$TempBase = (Resolve-Path -LiteralPath $env:TEMP).Path
$Volume = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($TempBase))
if ($Volume.DriveFormat -ne 'NTFS') { throw 'Use a local NTFS TEMP directory' }
$env:TMP = $TempBase
$env:TEMP = $TempBase
$BeforeTemp = @(Get-ChildItem -LiteralPath $TempBase -Directory -Filter 'codex-orch-*' | Select-Object -ExpandProperty FullName)
$ProcessFilter = "Name = 'codex.exe' OR Name = 'node.exe' OR Name LIKE 'codex-%.exe'"
$BeforeProcesses = @(Get-CimInstance Win32_Process -Filter $ProcessFilter | ForEach-Object { "$($_.ProcessId):$($_.CreationDate)" })
$Fixture = Join-Path $TempBase ('codex-orch-win-' + [Guid]::NewGuid().ToString('N'))
$env:CODEX_ORCH_WINDOWS_ROOT = $Fixture
$env:CODEX_ORCHESTRATOR_DATA_DIR = Join-Path $Fixture 'plugin-data'
$env:PLUGIN_DATA = $env:CODEX_ORCHESTRATOR_DATA_DIR
$env:CODEX_HOME = Join-Path $Fixture 'auth-source'
$null = New-Item -ItemType Directory -Path $Fixture, $env:CODEX_ORCHESTRATOR_DATA_DIR, $env:CODEX_HOME
~~~

若 `TEMP` 在网络卷或其他文件系统，先在这个窗口把它指向已有的本地 NTFS 临时目录。上面的 `CODEX_ORCHESTRATOR_DATA_DIR` 和 `PLUGIN_DATA` 指向测试数据，`CODEX_HOME` 指向独立登录来源。凭据不进入终端记录、截图或提交。验证结束后关闭这个 PowerShell 窗口即可丢弃临时环境变量。

## 阶段一：构建与静态校验

~~~powershell
pnpm install --frozen-lockfile
if ($LASTEXITCODE -ne 0) { throw 'dependency install failed' }
pnpm build
if ($LASTEXITCODE -ne 0) { throw 'build failed' }
git diff --check
if ($LASTEXITCODE -ne 0) { throw 'git diff check failed' }
agy plugin validate . --strict
if ($LASTEXITCODE -ne 0) { throw 'AGY validation failed' }
~~~

AGY 应显示 `Validation passed`。通用图标提示可记录为提示。保留原有 `dist/`，其中有 23 个本次 TypeScript 构建不会重新生成的基线协议文件。

再编译到空目录，比较 Git 中的原始字节和工作树文件。只有工作树出现行尾差异时，用 `git ls-files --eol dist` 检查，改用 LF 检出的副本重试。若编译器生成 CRLF，运行 `pnpm build --newLine lf` 后重新核对。

~~~powershell
$env:CODEX_ORCH_CLEAN_DIST = Join-Path $Fixture 'clean-dist'
pnpm exec tsc --newLine lf --outDir $env:CODEX_ORCH_CLEAN_DIST
if ($LASTEXITCODE -ne 0) { throw 'clean compile failed' }
@'
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const clean = process.env.CODEX_ORCH_CLEAN_DIST;
const files = (dir) => fs.readdirSync(dir, { recursive: true })
  .filter((name) => fs.statSync(path.join(dir, name)).isFile())
  .map((name) => name.split(path.sep).join("/"));
const blob = (rev, name) => execFileSync("git", ["show", rev + ":dist/" + name]);
const compiled = new Set(files(clean));
for (const name of compiled) {
  const published = fs.readFileSync(path.join("dist", name));
  assert.ok(fs.readFileSync(path.join(clean, name)).equals(published), "clean build differs: " + name);
}
const extra = files("dist").filter((name) => !compiled.has(name));
for (const name of extra) {
  assert.ok(name.startsWith("protocol/"), "unexpected output: " + name);
  const published = blob("HEAD", name);
  assert.ok(published.equals(blob("f3d1e99", name)), "baseline differs: " + name);
  assert.ok(fs.readFileSync(path.join("dist", name)).equals(published), "worktree differs: " + name);
}
assert.equal(compiled.size, 175);
assert.equal(extra.length, 23);
console.log("PASS clean compile 175/175 and baseline protocol 23/23");
'@ | node --input-type=module
if ($LASTEXITCODE -ne 0) { throw 'dist byte parity failed' }
~~~

## 阶段二：全量离线回归

~~~powershell
$OfflineLog = Join-Path $Fixture 'offline.log'
$Watch = [Diagnostics.Stopwatch]::StartNew()
npm test | Tee-Object -FilePath $OfflineLog
$OfflineExit = $LASTEXITCODE
$Watch.Stop()
$Watch.Elapsed
if ($OfflineExit -ne 0) { throw 'offline suite failed' }
Select-String -LiteralPath $OfflineLog -Pattern 'SUITE [1-4].*PASS|F(0[1-9]|1[0-2]) PASS|12/12 cases passed|^  SKIP '
$SuiteEnd = (Select-String -LiteralPath $OfflineLog -Pattern 'SUITE 4 .*PASS' | Select-Object -Last 1).LineNumber
(Select-String -LiteralPath $OfflineLog -Pattern '^  PASS ' | Where-Object { $_.LineNumber -gt $SuiteEnd } | Measure-Object).Count
~~~

`npm test` 只运行离线子进程。预期四套输出包含 `SUITE 1 (Hooks): PASS`、`SUITE 2 (Mock Approvals, Plan Choice, Sliced Wait, Attach & PID Cleanup): PASS`、`SUITE 3 (Offline Live Fixture Helpers): PASS` 和 `SUITE 4 (Storage and Transport Fault Recovery): PASS (158/158)`。可靠性部分应有 `F01 PASS` 至 `F12 PASS`，末尾为 `12/12 cases passed`，macOS 基线有 93 条子用例通过。如果出现平台条件下的 `SKIP`，记录条目及原因，用原生专项补充证据。通常预留约 1 分钟，I/O 较慢或有实时扫描时可能更久。

默认大小写不敏感的 NTFS 上应出现 `PASS Hook case-insensitive workspace and missing artifact paths` 和 `PASS cross-process-case-insensitive-workspace`。如果跳过，在默认大小写不敏感的 NTFS 目录重测。

Windows 上，目录别名使用 Junction。SUITE 1 与 F07、F08、F09 的 Junction 覆盖仍须通过。只有 SUITE 1 检测到文件符号链接创建失败且错误为 `EPERM` 时，才会打印 `SKIP Hook file symlinks (dangling, chain, loop)`。在有文件符号链接权限的测试窗口重跑 `node scripts/test-e2e.mjs unit`，可补齐这三项。遇到 F11 失败时，可在同一个隔离窗口单独执行 `node scripts/test-reliability.mjs F11`。预期包含 `PASS app-server-stdout-eof-retires-generation`、`PASS retired-generation-frame` 和 `1/1 cases passed`。

## 阶段三：Windows 原生专项

本版导出 `dist/config.js` 的 `canonicalWorkspace`、`dist/filesystem-path.js` 的 `samePath`、`isPathWithinRoot` 和 `resolvePathWithMissingTail`，另有 `dist/hook-guard.js` 的 `evaluateHook` 和 `dist/job-store.js` 的 `JobStore`。下面直接调用这些入口。

### 3A．盘符和目录名大小写别名

等价于 `C:\...\WorkSpace` 和 `c:\...\workspace`。脚本从实际盘符构造别名，并用独立作业快照模拟一个占用工作区的写任务。

~~~powershell
$StageData = $env:CODEX_ORCHESTRATOR_DATA_DIR
$env:CODEX_ORCHESTRATOR_DATA_DIR = Join-Path $Fixture 'case-data'
try {
@'
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { canonicalWorkspace } from "./dist/config.js";
import { samePath } from "./dist/filesystem-path.js";
import { evaluateHook } from "./dist/hook-guard.js";
import { JobStore } from "./dist/job-store.js";
import { CodexAppServerClient } from "./dist/app-server-client.js";

assert.equal(process.platform, "win32");
const workspace = path.join(process.env.CODEX_ORCH_WINDOWS_ROOT, "WorkSpace");
fs.mkdirSync(workspace, { recursive: true });
const alias = path.join(path.dirname(workspace), "workspace").replace(/^[a-z]:/i, (v) => v.toLowerCase());
assert.ok(samePath(workspace, alias), "Run on a case-insensitive NTFS directory");
const store = new JobStore();
await store.mutate((state) => {
  state.jobs = { version: 1, entries: {
    "case-owner-job": {
      jobId: "case-owner-job", conversationId: "case-owner", role: "dev", kind: "turn",
      owner: store.owner, canonicalCwd: canonicalWorkspace(workspace), writeCapable: true,
      payloadHash: "case-fixture", createdAt: new Date().toISOString(), phase: "starting",
    },
  } };
});
const client = new CodexAppServerClient();
try {
  await assert.rejects(client.runTurn({
    conversationId: "case-peer", cwd: alias, role: "dev", prompt: "Offline fixture",
  }), { code: "WORKSPACE_BUSY", job_id: "case-owner-job" });
} finally { await client.shutdown(); }
const hook = evaluateHook("pre-tool-use", {
  conversationId: "case-peer", workspacePaths: [workspace],
  toolCall: { name: "write_file", args: { Path: path.join(alias, "not-yet-created.ts") } },
});
assert.equal(hook.decision, "deny");
assert.match(hook.reason, /delegation is enabled/);
console.log("PASS NTFS aliases, workspace exclusion and Hook");
'@ | node --input-type=module
  if ($LASTEXITCODE -ne 0) { throw 'NTFS case probe failed' }
} finally { $env:CODEX_ORCHESTRATOR_DATA_DIR = $StageData }
~~~

### 3B．Junction 与 Hook 豁免边界

普通工件新文件得到空决策 `{}`。工件目录内的 Junction 或目录符号链接指向源码目录时，预期 Hook 拒绝通过链接写入，即使目标文件尚未存在。

~~~powershell
$StageData = $env:CODEX_ORCHESTRATOR_DATA_DIR
$env:CODEX_ORCHESTRATOR_DATA_DIR = Join-Path $Fixture 'junction-data'
$Root = Join-Path $Fixture ('JunctionWorkspace-' + [Guid]::NewGuid().ToString('N'))
$Artifact = Join-Path $Root 'artifacts'
$Source = Join-Path $Root 'src'
$Link = Join-Path $Artifact 'junction'
$Sym = Join-Path $Artifact 'directory-symlink'
$null = New-Item -ItemType Directory -Path $Artifact, $Source
$env:CODEX_ORCH_JUNCTION_WORKSPACE = $Root
try {
  cmd.exe /d /c ('mklink /J "{0}" "{1}"' -f $Link, $Source)
  if ($LASTEXITCODE -ne 0) { throw 'mklink /J failed' }
  # Uncomment to verify directory symlinks when permissions permit:
  # New-Item -ItemType SymbolicLink -Path $Sym -Target $Source -ErrorAction Stop
@'
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { canonicalWorkspace } from "./dist/config.js";
import { isPathWithinRoot, resolvePathWithMissingTail, samePath } from "./dist/filesystem-path.js";
import { evaluateHook } from "./dist/hook-guard.js";

assert.equal(process.platform, "win32");
const workspace = process.env.CODEX_ORCH_JUNCTION_WORKSPACE;
const source = canonicalWorkspace(path.join(workspace, "src"));
const artifact = canonicalWorkspace(path.join(workspace, "artifacts"));
const hook = (file) => evaluateHook("pre-tool-use", {
  conversationId: "junction-fixture", workspacePaths: [workspace], artifactDirectoryPath: artifact,
  toolCall: { name: "write_file", args: { Path: file } },
});
assert.deepEqual(hook(path.join(artifact, "draft.md")), {});
for (const name of ["junction", "directory-symlink"]) {
  const link = path.join(artifact, name);
  if (name === "directory-symlink" && !fs.existsSync(link)) {
    console.log("NOT RUN directory symlink subcheck");
    continue;
  }
  assert.ok(fs.lstatSync(link).isSymbolicLink(), "expected a reparse point");
  assert.ok(samePath(canonicalWorkspace(link), source));
  const missingFile = path.join(link, "not-yet-created.ts");
  assert.ok(isPathWithinRoot(resolvePathWithMissingTail(missingFile), source));
  assert.equal(hook(missingFile).decision, "deny");
  console.log("PASS NTFS " + name + " resolution and Hook escape guard");
}
'@ | node --input-type=module
  if ($LASTEXITCODE -ne 0) { throw 'NTFS junction probe failed' }
} finally {
  foreach ($ReparsePoint in @($Link, $Sym)) {
    if (Test-Path -LiteralPath $ReparsePoint) {
      cmd.exe /d /c ('rmdir "{0}"' -f $ReparsePoint)
      if ($LASTEXITCODE -ne 0) { Write-Warning "Remove this test link before recursive cleanup: $ReparsePoint" }
    }
  }
  $env:CODEX_ORCHESTRATOR_DATA_DIR = $StageData
}
~~~

支持目录符号链接的机器可取消 `New-Item -ItemType SymbolicLink` 一行的注释并重跑。记录目录符号链接的实际结果或 `NOT RUN`。命令参考见 [Microsoft Learn：mklink](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/mklink)。

### 3C．跨进程锁争用与死 PID 回收

两个 Node 进程写入同一快照后应保留全部记录。随后一个进程停在临界区，竞争者应收到 `STORAGE_UNAVAILABLE`。只强杀这个持锁测试 PID，下一次写入应自动回收死 PID 的锁。

~~~powershell
$StageData = $env:CODEX_ORCHESTRATOR_DATA_DIR
$LockRun = Join-Path $Fixture ('lock-run-' + [Guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $LockRun
$env:CODEX_ORCHESTRATOR_DATA_DIR = Join-Path $LockRun 'lock-data'
$Worker = Join-Path $LockRun 'lock-worker.mjs'
$Ready = Join-Path $LockRun 'lock-ready'
$Lock = Join-Path $env:CODEX_ORCHESTRATOR_DATA_DIR 'state.lock'
$env:CODEX_ORCH_LOCK_READY = $Ready
@'
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
const fromRepo = (file) => import(pathToFileURL(path.join(process.cwd(), file)).href);
const { JobStore } = await fromRepo("dist/job-store.js");
const { getOrCreateConversation } = await fromRepo("dist/config.js");
const store = new JobStore();
const kind = process.argv[2];
if (kind === "hold") {
  await store.locked(() => {
    fs.writeFileSync(process.env.CODEX_ORCH_LOCK_READY, String(process.pid));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
  });
} else {
  for (let i = 0; i < 8; i++) {
    await store.mutate((state) => { getOrCreateConversation(state, kind + "-" + i); });
  }
}
'@ | Set-Content -LiteralPath $Worker -Encoding Ascii
$Workers = @()
try {
  foreach ($Kind in @('a', 'b')) {
    $Workers += Start-Process -FilePath $NodeExe -ArgumentList ('"{0}" {1}' -f $Worker, $Kind) -WorkingDirectory $Repo -NoNewWindow -PassThru
  }
  foreach ($Process in $Workers) {
    if (-not $Process.WaitForExit(15000) -or $Process.ExitCode -ne 0) { throw 'concurrent writer failed' }
  }
  $Owner = Start-Process -FilePath $NodeExe -ArgumentList ('"{0}" hold' -f $Worker) -WorkingDirectory $Repo -NoNewWindow -PassThru
  $Workers += $Owner
  $Until = (Get-Date).AddSeconds(5)
  while (-not (Test-Path -LiteralPath $Ready) -and (Get-Date) -lt $Until -and -not $Owner.HasExited) {
    Start-Sleep -Milliseconds 25
  }
  if (-not (Test-Path -LiteralPath $Ready) -or $Owner.HasExited) { throw 'lock owner not ready' }
  if ((Get-Content -LiteralPath $Ready -Raw).Trim() -ne [string]$Owner.Id) { throw 'lock owner PID differs' }
  if (-not (Get-ChildItem -LiteralPath $Lock -Filter "$($Owner.Id)-*" -Force)) { throw 'owner marker missing' }

@'
import assert from "node:assert/strict";
import { JobStore } from "./dist/job-store.js";
const peer = new JobStore();
const ids = Object.keys(peer.read().conversations).sort();
assert.deepEqual(ids, ["a", "b"].flatMap((kind) => Array.from({length: 8}, (_, i) => kind + "-" + i)));
await assert.rejects(peer.mutate(() => assert.fail("live owner lock was bypassed")),
  { code: "STORAGE_UNAVAILABLE", message: /Timed out acquiring snapshot lock/ });
console.log("PASS two writers preserved 16 records and a live owner blocked its contender");
'@ | node --input-type=module
  if ($LASTEXITCODE -ne 0) { throw 'contention probe failed' }

  Stop-Process -Id $Owner.Id -Force -ErrorAction Stop
  if (-not $Owner.WaitForExit(5000)) { throw 'lock owner did not exit' }
  if (-not (Test-Path -LiteralPath $Lock)) { throw 'expected stale lock after forced exit' }

@'
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { getOrCreateConversation } from "./dist/config.js";
import { JobStore } from "./dist/job-store.js";
const peer = new JobStore();
await peer.mutate((state) => { getOrCreateConversation(state, "after-reap"); });
assert.equal(Object.keys(peer.read().conversations).length, 17);
assert.ok(!fs.existsSync(path.join(process.env.CODEX_ORCHESTRATOR_DATA_DIR, "state.lock")));
console.log("PASS dead-PID lock reaped and next mutation persisted");
'@ | node --input-type=module
  if ($LASTEXITCODE -ne 0) { throw 'dead owner recovery failed' }
} finally {
  foreach ($Process in $Workers) {
    if (-not $Process.HasExited) {
      Stop-Process -Id $Process.Id -Force -ErrorAction SilentlyContinue
      $null = $Process.WaitForExit(5000)
    }
  }
  $env:CODEX_ORCHESTRATOR_DATA_DIR = $StageData
}
~~~

### 3D．原子重命名、句柄占用及临时文件

对独立 `state.json` 打开不带删除共享的真实 Windows 句柄。若写入被拒绝，旧快照哈希必须保持一致。若系统在持有句柄时仍允许提交，脚本核对新快照并把拒绝分支记为未观测。两种情况下都要核对关闭句柄后的写入和清理。

~~~powershell
$StageData = $env:CODEX_ORCHESTRATOR_DATA_DIR
$env:CODEX_ORCHESTRATOR_DATA_DIR = Join-Path $Fixture 'atomic-data'
$StateFile = Join-Path $env:CODEX_ORCHESTRATOR_DATA_DIR 'state.json'
$WriteProbe = @'
import { getOrCreateConversation } from "./dist/config.js";
import { JobStore } from "./dist/job-store.js";
try {
  await new JobStore().mutate((state) => { getOrCreateConversation(state, process.env.CODEX_ORCH_ATOMIC_ID); });
} catch (error) {
  if (error.code !== "STORAGE_UNAVAILABLE") throw error;
  console.log(error.code + " " + error.message);
  process.exitCode = 23;
}
'@
try {
  $env:CODEX_ORCH_ATOMIC_ID = 'initial'
  $WriteProbe | node --input-type=module
  if ($LASTEXITCODE -ne 0) { throw 'initial snapshot failed' }
  $BeforeHash = (Get-FileHash -LiteralPath $StateFile).Hash
  $Handle = [IO.File]::Open($StateFile, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
  try {
    $env:CODEX_ORCH_ATOMIC_ID = 'blocked-or-committed'
    $WriteProbe | node --input-type=module
    $WriteExit = $LASTEXITCODE
  } finally { $Handle.Dispose() }
  if ($WriteExit -eq 23) {
    if ((Get-FileHash -LiteralPath $StateFile).Hash -ne $BeforeHash) { throw 'rejected write changed snapshot bytes' }
    'PASS blocked rename preserved snapshot bytes'
  } elseif ($WriteExit -eq 0) {
    $Snapshot = Get-Content -LiteralPath $StateFile -Raw | ConvertFrom-Json
    if (-not $Snapshot.conversations.'blocked-or-committed') { throw 'committed entry missing' }
    'NOT OBSERVED rename rejection; committed snapshot is readable'
  } else { throw 'unexpected occupied-handle result' }
  if (Get-ChildItem -LiteralPath $env:CODEX_ORCHESTRATOR_DATA_DIR -Force -Filter '*.tmp.*') { throw 'temporary files remain after first write' }
  $env:CODEX_ORCH_ATOMIC_ID = 'after-release'
  $WriteProbe | node --input-type=module
  if ($LASTEXITCODE -ne 0) { throw 'retry after handle release failed' }
  $Snapshot = Get-Content -LiteralPath $StateFile -Raw | ConvertFrom-Json
  if (-not $Snapshot.conversations.initial -or -not $Snapshot.conversations.'after-release') { throw 'snapshot entries missing' }
  if (Get-ChildItem -LiteralPath $env:CODEX_ORCHESTRATOR_DATA_DIR -Force -Filter '*.tmp.*') { throw 'temporary files remain after retry' }
  if (Test-Path -LiteralPath (Join-Path $env:CODEX_ORCHESTRATOR_DATA_DIR 'state.lock')) { throw 'snapshot lock remains' }
  'PASS atomic write retry, valid data and no temporary files'
} finally { $env:CODEX_ORCHESTRATOR_DATA_DIR = $StageData }
~~~

### 3E．LF 和 CRLF JSONL 帧

以下探针分别用 LF 和 CRLF 调用同一个真实 Windows MCP 入口，只做握手和 ping，不启动模型进程。真实 App Server 的输出解析仍由阶段四确认。

~~~powershell
@'
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import readline from "node:readline";

for (const [label, eol] of [["LF", "\n"], ["CRLF", "\r\n"]]) {
  const child = spawn(process.execPath, ["dist/mcp-server.js"], { stdio: ["pipe", "pipe", "inherit"] });
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const timer = setTimeout(() => child.kill(), 10000);
  const rows = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    for (const [id, method] of [[1, "initialize"], [2, "ping"]]) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method }) + eol);
    }
    const replies = [];
    for await (const line of rows) {
      replies.push(JSON.parse(line));
      if (replies.length === 2) break;
    }
    assert.equal(replies.find((reply) => reply.id === 1)?.result?.serverInfo?.version, "0.1.1");
    assert.deepEqual(replies.find((reply) => reply.id === 2)?.result, {});
    child.stdin.end();
    assert.equal(await closed, 0);
    console.log("PASS MCP JSONL " + label);
  } finally {
    clearTimeout(timer);
    rows.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}
'@ | node --input-type=module
if ($LASTEXITCODE -ne 0) { throw 'JSONL probe failed' }
~~~

## 阶段四：真实 Windows Codex CLI 隔离端到端验证

日常回归只跑完全离线的 `npm test`（Mock App Server，零上游请求）。阶段四实测会触发真实上游 Codex 请求，属于低频手动验收，默认受护栏拦截，必须显式传入 `--allow-live`（或设置 `CODEX_ORCHESTRATOR_ALLOW_LIVE=1`）才能运行。

`npm run test:live:release` 写死了两个 macOS 路径（且需 `CODEX_ORCHESTRATOR_ALLOW_LIVE=1` 才能触发）。Windows 直接运行 `node scripts/test-e2e.mjs live --allow-live --codex-bin "<codex实际路径>" --expected-version "<精确版本号>"`。公开入口只有 `unit`（省略模式时默认选中，且不接受选项）和 `live`。`live` 接受 `--allow-live`、`--codex-bin`、`--expected-version` 和可选的 `--dev-sandbox workspace-write|danger-full-access`。传入后者会精确对比 `codex-cli X.Y.Z`，无需带 `codex-cli` 前缀。Windows 应显式传二进制路径，省略时脚本使用 `/usr/local/bin/codex`。`__live_app_server` 是夹具内部使用的入口。

先运行以下命令。把版本设成实际要验收的版本，路径必须是可直接执行的原生 `.exe`。若有两份已准备好的二进制，可分别对 `0.171.0` 和 `0.172.0` 重跑，按实际版本记录。

~~~powershell
where.exe codex
Get-Command codex.exe -All -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source
$CodexExe = 'C:\Tools\Codex\codex.exe'
$ExpectedVersion = '0.172.0'
if (-not (Test-Path -LiteralPath $CodexExe -PathType Leaf) -or [IO.Path]::GetExtension($CodexExe) -ne '.exe') {
  throw 'Select the absolute path to a native codex.exe'
}
& $CodexExe --version
if ($LASTEXITCODE -ne 0) { throw 'codex.exe version check failed' }
~~~

若只找到 `codex.cmd`，定位其安装对应的原生 `codex.exe`。PowerShell 能运行包装器仅说明当前 shell 能解析它。验证脚本会提前拒绝 `.cmd` 和 `.bat`，版本检查使用 `execFileSync`，App Server 使用无 shell 的 `spawn`。阶段四使用普通用户窗口即可，按仓库、二进制和临时目录的正常访问权限运行。参见 [Node.js：在 Windows 上创建批处理子进程](https://nodejs.org/api/child_process.html#spawning-bat-and-cmd-files-on-windows)。

夹具在隔离 `CODEX_HOME/config.toml` 中自动写入 `[windows]` 与 `sandbox = "unelevated"`。因此默认的 Dev `workspace-write` 可以在没有管理员权限的普通窗口中验证。若主机策略或 ACL 仍拒绝 `unelevated`，可显式使用 `--dev-sandbox danger-full-access` 作为回退，该回退会明确省略 `workspace-write` 覆盖，Review 仍固定为 `read-only`。

需要联网并在隔离的 `CODEX_HOME` 中准备有效文件凭据。若还没有，可执行下面的隔离登录命令。保持本窗口的 `CODEX_HOME` 指向 `auth-source`。

~~~powershell
if (-not (Test-Path -LiteralPath (Join-Path $env:CODEX_HOME 'auth.json'))) {
  & $CodexExe -c 'cli_auth_credentials_store="file"' login
  if ($LASTEXITCODE -ne 0) { throw 'isolated Codex login failed' }
}
$LiveLog = Join-Path $Fixture ("live-" + $ExpectedVersion + ".log")
node scripts/test-e2e.mjs live --allow-live --codex-bin $CodexExe --expected-version $ExpectedVersion --dev-sandbox workspace-write | Tee-Object -FilePath $LiveLog
$LiveExit = $LASTEXITCODE
if ($LiveExit -ne 0) { throw "live suite failed with exit $LiveExit" }
~~~

脚本从当前 `CODEX_HOME` 复制 `auth.json` 到本轮独立的 Codex home，并写入最小配置。它为 App Server、MCP 数据和含未提交差异的 Git 仓库创建独立夹具。Git 使用夹具内的空配置文件和空 hooks 目录，禁用系统配置，并过滤继承的 `GIT_*` 变量。Git 失败时会显示具体命令、退出码和 stderr。应以 exit 0 和 `LIVE SUITE 3 PASS` 为准。提交响应后，每轮最多再等待 16 个 15 秒切片。

| # | 记录的断言或观察 |
| --- | --- |
| 1 | 精确 CLI 版本、MCP initialize（协议 `2025-06-18`、服务 `0.1.1`、8 个工具）、App Server initialize ACK 和 `initialized`，隔离 home 一致 |
| 2 | `model/list` 返回非空目录，Dev 和 Review 均验证模型名大小写归一 |
| 3 | Dev 和 Review 分别创建线程。记录两条 `thread/start status=`，macOS 两边均观察到 `idle`，脚本也接受显式 `notLoaded`。同时核对 wire sandbox 为 Dev `workspaceWrite`（默认 `workspace-write`）和 Review `readOnly` |
| 4 | Dev 两轮复用线程并回忆标记，结果重复读取一致。缓存命中率仅作遥测 |
| 5 | MCP 重启后已持久化的结果不变，Dev 第三轮恢复同一线程 |
| 6 | 独立只读 Review 完成。线上出现原生文本时必须保存到 `reviewText`。若未出现，记录 `reviewEvidenceGap`，原生文本观测项留空 |
| 7 | 已确认的 Dev reset 保留历史结果，`thread/read(includeTurns=false)` 先于 `thread/resume`，随后完成 attach |
| 8 | 记录 `steer=accepted, wire turn/steer count=1, probe turns=1, duplicate starts=0` 是否实测。脚本最多尝试三轮，也认可线上明确的 unsupported 回复。如有差异，按实际填写 |
| 9 | 有且只有一条 `turn/interrupt`，同一轮得到可验证的 `interrupted` 或 `completed` 终态，读取结果一致 |
| 10 | Fork 请求父 ID 正确，返回独立 UUIDv7 和可启动状态。有 `forkedFromId` 时必须匹配。记录 `lineage=matched` 或 `unreported`。以相同请求 ID 重放时复用结果，新增 fork RPC 为 0 |

Windows 上的 steer 和 interrupt 探针显式使用 `powershell.exe -NoProfile -NonInteractive -Command "Start-Sleep -Seconds 12"`。若命令无法启动，或模型过快结束使线上 steer/interrupt 未观测，记录实际失败阶段和 shell，再检查隔离环境中的 `powershell.exe` 是否可用后重跑。若使用 `--dev-sandbox danger-full-access`，在记录中标明只完成了 danger-full-access 覆盖，没有声称完成 workspace-write 覆盖。

## 阶段五：清理与排查

先记录版本、各阶段退出码、断言结果和必要的脱敏日志。只保留验收需要的摘要。夹具内可能有登录凭据，关闭测试窗口前应完成删除。

~~~powershell
$AfterProcesses = @(Get-CimInstance Win32_Process -Filter $ProcessFilter)
$AfterProcesses | Where-Object { "$($_.ProcessId):$($_.CreationDate)" -notin $BeforeProcesses } |
  Select-Object Name, ProcessId, ParentProcessId, CreationDate

Get-ChildItem -LiteralPath $TempBase -Directory -Filter 'codex-orch-*' |
  Where-Object { $_.FullName -ne $Fixture -and $_.FullName -notin $BeforeTemp } |
  Select-Object -ExpandProperty FullName

$LeftoverLinks = @(Get-ChildItem -LiteralPath $Fixture -Directory -Filter 'JunctionWorkspace-*' |
  ForEach-Object { Get-ChildItem -LiteralPath (Join-Path $_.FullName 'artifacts') -Force -ErrorAction SilentlyContinue } |
  Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint })
if ($LeftoverLinks.Count) { throw 'Remove the test links from 3B before recursive cleanup' }
Remove-Item -LiteralPath $Fixture -Recurse -Force -ErrorAction Stop
$LeftoverTemp = @(Get-ChildItem -LiteralPath $TempBase -Directory -Filter 'codex-orch-*' |
  Where-Object { $_.FullName -notin $BeforeTemp })
if ($LeftoverTemp.Count) { $LeftoverTemp | Select-Object -ExpandProperty FullName; throw 'test fixtures remain' }
git status --short --branch
~~~

验收要求本轮新增的 `codex-orch-*` 目录为零，且无遗留的测试 `codex.exe` 或 `node.exe`。进程列表是候选清单，按 PID、启动时间及父进程核对归属。只停止确认属于本轮夹具的进程。其他会话继续保留。如果发现失控的夹具进程，先处理进程和文件句柄，再删除它的已核实临时目录。

| 现象 | 排查 |
| --- | --- |
| `ENOENT`、`EINVAL` 或版本检查失败 | 查看 `where.exe codex` 的全部结果。复核真实 `.exe`、架构和绝对路径，特别留意 PATH 上靠前的 `.cmd` |
| `EPERM`、`EBUSY`、`EACCES` | 核对失败发生于符号链接创建、临时文件写入、重命名还是锁清理。关闭占用夹具的编辑器、预览或测试进程，再复跑 3C/3D。有实时扫描事件时记录时间及文件路径，按本机安全策略处理 |
| 路径过长 | 查询 `Get-ItemPropertyValue 'HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem' -Name LongPathsEnabled`，再看 `git config --get core.longpaths`。优先缩短仓库和 TEMP 路径。长路径仍取决于各程序是否支持。见 [Microsoft Learn：Windows 路径长度限制](https://learn.microsoft.com/en-us/windows/win32/fileio/maximum-file-path-limitation) |
| 符号链接权限不足 | 分别记录 Junction 和目录符号链接结果。确认 Windows 开发者模式或账户的符号链接创建权限，必要时用具备该权限的测试窗口复测 |
| LF/CRLF 或 JSONL 解析异常 | 检查 Git 行尾、实际 stdout 及退出码。JSONL stdout 每行应是一条 JSON 对象，诊断走 stderr。可以运行 3E 的原生 Node 子进程探针来区分 MCP 入口的行尾问题和 App Server 问题 |

## 验收记录

- [ ] Windows 版本、架构、NTFS 路径和大小写配置
- [ ] 本地 `main` SHA、Node.js、pnpm、Git、AGY 版本
- [ ] `pnpm build`、`git diff --check`、`agy plugin validate . --strict` 退出码
- [ ] 干净编译 175/175、基线协议 23/23
- [ ] `npm test` 退出码、耗时、四套结果及存储恢复 158/158
- [ ] F01–F12 结果、子用例 PASS/SKIP 数及两个大小写专项结果
- [ ] NTFS 盘符和目录别名的租约互斥与 Hook 校验
- [ ] Junction、目录符号链接、普通工件豁免及逃逸拒绝
- [ ] Windows 跨进程锁、死 PID 回收、句柄占用、`.tmp.*` 清理
- [ ] MCP JSONL LF/CRLF 探针
- [ ] 原生 CLI 路径、精确版本、端到端退出码及上表 10 项观察
- [ ] 本轮临时目录和测试孤儿进程零残留，日常 AGY 插件目录和生产数据保持原样
- [ ] 未覆盖、失败或需重测的项目
