import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CONFIG } from "../dist/config.js";
import { assertManagedSubmission, observeBudgetAndScope, validateDevReport } from "../dist/convergence.js";
import { captureWorkspaceSnapshot, checkWorkspaceDiff } from "../dist/workspace-scope.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mockAppServerPath = path.join(__dirname, "mock-app-server.mjs");

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
}

export async function runStageBTests(McpClient) {
  // 1. Default read-only research role exists
  assert.ok(DEFAULT_CONFIG.roles.research, "DEFAULT_CONFIG.roles.research must exist");
  assert.equal(DEFAULT_CONFIG.roles.research.sandbox, "read-only");
  assert.equal(DEFAULT_CONFIG.roles.research.approvalPolicy, "never");

  const fixture = mkdtempSync(path.join(os.tmpdir(), "codex-orch-stage-b-"));
  const dataDir = path.join(fixture, "data");
  const gitWorkspace = path.join(fixture, "git-repo");
  const nonGitWorkspace = path.join(fixture, "plain-dir");
  const otherWorkspace = path.join(fixture, "other-repo");
  for (const dir of [dataDir, gitWorkspace, nonGitWorkspace, otherWorkspace]) mkdirSync(dir, { recursive: true });

  // Initialize git workspace with a committed file AND a pre-existing dirty user file
  git(gitWorkspace, "init", "--quiet");
  mkdirSync(path.join(gitWorkspace, "src"), { recursive: true });
  writeFileSync(path.join(gitWorkspace, "src", "feature.ts"), "export const v = 1;\n");
  writeFileSync(path.join(gitWorkspace, "package.json"), '{"name":"demo","version":"1.0.0"}\n');
  git(gitWorkspace, "add", ".");
  git(
    gitWorkspace,
    "-c", "user.name=Test",
    "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false",
    "commit", "--quiet", "-m", "init"
  );
  // Pre-existing user uncommitted edit (dirty workspace)
  writeFileSync(path.join(gitWorkspace, "user-wip.txt"), "user draft v1\n");

  const env = {
    CODEX_ORCHESTRATOR_DATA_DIR: dataDir,
    PLUGIN_DATA: dataDir,
    CODEX_APP_SERVER_CMD: process.execPath,
    CODEX_APP_SERVER_ARGS: JSON.stringify([mockAppServerPath]),
    CODEX_ORCH_MOCK_OPTIONS: JSON.stringify({ cwd: gitWorkspace, commandEvidence: "npm test", reviewText: "## Verdict\nNO_VERIFIED_BLOCKERS" }),
  };

  const mcp = new McpClient(env);
  try {
    await mcp.rpc("initialize", {
      protocolVersion: "2025-06-18",
      clientInfo: { name: "stage-b-test", version: "1" },
      capabilities: {},
    });
    mcp.notify("notifications/initialized");

    // Verify no new MCP tool names were added (still the exact 8 tools)
    const { tools } = await mcp.rpc("tools/list");
    assert.equal(tools.length, 8, "Stage B must keep the 8 existing MCP tool names");

    const conv = "conv-stage-b";

    // 2. Legacy unmanaged call works seamlessly before managed mode is enabled
    const legacy = await mcp.callTool("codex_turn", {
      conversation_id: conv,
      role: "dev",
      cwd: gitWorkspace,
      request_id: "legacy-unmanaged",
      prompt: "LEGACY_UNMANAGED_OK",
    });
    assert.equal(legacy.status, "completed");
    assert.equal(legacy.reportValidation, undefined);
    const legacyReview = await mcp.callTool("codex_review", { conversation_id: conv, target_type: "custom", instructions: "Review inline contract diff" });
    assert.match(legacyReview.reviewText, /NO_VERIFIED_BLOCKERS/);
    assert.equal(legacyReview.reviewEvidenceGap, undefined);
    const unmanaged = await mcp.callTool("codex_session", { conversation_id: conv, action: "status" });
    assert.equal(unmanaged.managed, undefined);

    // 3. Register contract v1 via codex_session(action="set_contract") -> enables managed mode + captures dirty baseline
    const setV1 = await mcp.callTool("codex_session", {
      conversation_id: conv,
      action: "set_contract",
      cwd: gitWorkspace,
      task_id: "TASK-B1",
      version: 1,
      goal: "Implement bounded feature",
      acceptance: ["npm test passes"],
      acceptance_commands: { "npm test passes": "npm test" },
      expected_scope: ["src/feature.ts"],
      non_goals: ["Do not touch unrelated files"],
    });
    assert.equal(setV1.managedEnabled, true);
    assert.equal(setV1.contract_ref.task_id, "TASK-B1");
    assert.equal(setV1.contract_ref.version, 1);
    assert.match(setV1.contract_ref.content_hash, /^[a-f0-9]{64}$/);
    assert.deepEqual(setV1.baseline.preExistingDirtyFiles, ["user-wip.txt"]);

    // Idempotent re-register with identical content succeeds; different content with same version fails
    const setV1Again = await mcp.callTool("codex_session", {
      conversation_id: conv,
      action: "set_contract",
      cwd: gitWorkspace,
      task_id: "TASK-B1",
      version: 1,
      goal: "Implement bounded feature",
      acceptance: ["npm test passes"],
      acceptance_commands: { "npm test passes": "npm test" },
      expected_scope: ["src/feature.ts"],
      non_goals: ["Do not touch unrelated files"],
    });
    assert.equal(setV1Again.contract_ref.content_hash, setV1.contract_ref.content_hash);

    const overwriteAttempt = await mcp.toolResponse("codex_session", {
      conversation_id: conv,
      action: "set_contract",
      cwd: gitWorkspace,
      task_id: "TASK-B1",
      version: 1,
      goal: "Silently altered goal",
      acceptance: ["npm test passes"],
    });
    assert.equal(overwriteAttempt.isError, true);
    assert.equal(overwriteAttempt.body.code, "CONTRACT_VERSION_CONFLICT");

    // 4. Managed mode no-escape-hatch: omitting contract_ref is rejected on both codex_turn and codex_review
    const escapeTurn = await mcp.toolResponse("codex_turn", {
      conversation_id: conv,
      role: "dev",
      prompt: "TRY_BYPASS",
    });
    assert.equal(escapeTurn.isError, true);
    assert.equal(escapeTurn.body.code, "CONTRACT_REQUIRED");

    const escapeReview = await mcp.toolResponse("codex_review", {
      conversation_id: conv,
      target_type: "custom",
      instructions: "Review without contract",
    });
    assert.equal(escapeReview.isError, true);
    assert.equal(escapeReview.body.code, "CONTRACT_REQUIRED");

    // Tampered hash is rejected
    const badHash = await mcp.toolResponse("codex_turn", {
      conversation_id: conv,
      role: "dev",
      prompt: "BAD_HASH",
      contract_ref: { ...setV1.contract_ref, content_hash: "0".repeat(64) },
    });
    assert.equal(badHash.isError, true);
    assert.equal(badHash.body.code, "CONTRACT_HASH_MISMATCH");

    // Cross-workspace is rejected
    const wrongWs = await mcp.toolResponse("codex_turn", {
      conversation_id: conv,
      role: "dev",
      cwd: otherWorkspace,
      prompt: "WRONG_WS",
      contract_ref: setV1.contract_ref,
    });
    assert.equal(wrongWs.isError, true);
    assert.equal(wrongWs.body.code, "WORKSPACE_MISMATCH");

    // 5. Read-only research role works on its own thread; purpose="research" on write-capable dev is rejected
    const badResearchRole = await mcp.toolResponse("codex_turn", {
      conversation_id: conv,
      role: "dev",
      purpose: "research",
      prompt: "SHOULD_REJECT",
      contract_ref: setV1.contract_ref,
    });
    assert.equal(badResearchRole.isError, true);
    assert.equal(badResearchRole.body.code, "INVALID_ARGUMENT");

    const researchTurn = await mcp.callTool("codex_turn", {
      conversation_id: conv,
      role: "research",
      purpose: "research",
      prompt: JSON.stringify({
        task_version: "TASK-B1 v1",
        outcome: "COMPLETED",
        verification: ["read-only check"],
      }),
      contract_ref: setV1.contract_ref,
    });
    assert.equal(researchTurn.status, "completed");
    assert.notEqual(researchTurn.threadId, legacy.threadId);
    assert.equal(researchTurn.reportValidation.status, "valid");

    await mcp.callTool("codex_config", { action: "set_role", role: "dev", sandbox: "read-only" });
    const writableBinding = await mcp.toolResponse("codex_turn", {
      conversation_id: conv, role: "dev", purpose: "research", prompt: "Must not dispatch", contract_ref: setV1.contract_ref,
    });
    assert.match(writableBinding.body.error, /effective thread sandbox/);
    await mcp.callTool("codex_config", { action: "set_role", role: "dev", sandbox: "danger-full-access" });
    await mcp.callTool("codex_config", { action: "set_role", role: "research", sandbox: "workspace-write" });
    const oldReadOnly = await mcp.callTool("codex_turn", {
      conversation_id: conv, role: "research", purpose: "research", prompt: "Reuse the bound read-only thread", contract_ref: setV1.contract_ref,
    });
    assert.equal(oldReadOnly.threadId, researchTurn.threadId);
    await mcp.callTool("codex_config", { action: "set_role", role: "research", sandbox: "read-only" });

    // 6. Managed Dev turn: valid report vs needs_verification report + idempotency conflict check
    const validReportPrompt = JSON.stringify({
      task_version: "TASK-B1 v1",
      outcome: "COMPLETED",
      summary: "Done",
      verification: [{ criterion: "npm test passes", status: "passed", command: "npm test" }],
    });
    const managedDev = await mcp.callTool("codex_turn", {
      conversation_id: conv,
      role: "dev",
      purpose: "implement",
      request_id: "req-b1-impl",
      risk_tier: "simple",
      prompt: validReportPrompt,
      contract_ref: setV1.contract_ref,
    });
    assert.equal(managedDev.status, "completed");
    assert.equal(managedDev.contractRef.task_id, "TASK-B1");
    assert.equal(managedDev.reportValidation.status, "valid");
    assert.equal(managedDev.reportValidation.outcome, "COMPLETED");

    for (const tier of ["simple", "complex"]) {
      const response = await mcp.toolResponse("codex_turn", {
        conversation_id: conv, purpose: "implement", risk_tier: tier, request_id: "req-b1-impl",
        prompt: validReportPrompt, contract_ref: setV1.contract_ref,
      });
      if (tier === "simple") assert.equal(response.body.job_id, managedDev.job_id);
      else assert.equal(response.body.code, "IDEMPOTENCY_CONFLICT");
    }

    // Same request_id with changed purpose triggers IDEMPOTENCY_CONFLICT
    const idemConflict = await mcp.toolResponse("codex_turn", {
      conversation_id: conv,
      role: "dev",
      purpose: "fix",
      accepted_finding_ids: ["F01"],
      request_id: "req-b1-impl",
      prompt: validReportPrompt,
      contract_ref: setV1.contract_ref,
    });
    assert.equal(idemConflict.isError, true);
    assert.equal(idemConflict.body.code, "IDEMPOTENCY_CONFLICT");

    // Unstructured Dev output enters needs_verification (never silently valid)
    const badReport = await mcp.callTool("codex_turn", {
      conversation_id: conv,
      role: "dev",
      purpose: "implement",
      prompt: "I think I finished everything!",
      contract_ref: setV1.contract_ref,
    });
    assert.equal(badReport.reportValidation.status, "needs_verification");
    assert.ok(badReport.reportValidation.issues.length >= 2);

    // 7. Managed custom review works and keeps native review handling separate
    const managedReview = await mcp.callTool("codex_review", {
      conversation_id: conv,
      target_type: "custom",
      instructions: "Check TASK-B1 v1 diff",
      contract_ref: setV1.contract_ref,
    });
    assert.equal(managedReview.status, "completed");
    assert.equal(managedReview.contractRef.version, 1);
    assert.equal(managedReview.reportValidation.status, "not_applicable");

    // 8. Adjudication: No Blind Reject gate + Fix-only-accepted-findings enforcement
    const blindReject = await mcp.toolResponse("codex_session", {
      conversation_id: conv,
      action: "adjudicate",
      findings: [
        { finding_id: "F01", severity: "P1", decision: "REJECT", rationale: "Looks fine to me" },
      ],
    });
    assert.equal(blindReject.isError, true);
    assert.equal(blindReject.body.code, "EVIDENCE_REQUIRED");

    const adjudicated = await mcp.callTool("codex_session", {
      conversation_id: conv,
      action: "adjudicate",
      contract_version: 1,
      findings: [
        { finding_id: "F01", severity: "P1", decision: "ACCEPT", rationale: "Confirmed bug in feature.ts", evidence_ref: "src/feature.ts:1" },
        { finding_id: "F02", severity: "P1", decision: "REJECT", rationale: "Unreachable branch", evidence_ref: "src/feature.ts:1 verified" },
        { finding_id: "F03", severity: "P2", decision: "DEFER", rationale: "Future optimization" },
      ].map((finding) => ({ ...finding, source_job_id: managedReview.job_id })),
    });
    assert.deepEqual(adjudicated.accepted, ["F01"]);
    assert.equal(adjudicated.rejected.length, 1);
    assert.equal(adjudicated.deferred.length, 1);

    const verifiedV1 = await mcp.callTool("codex_session", { conversation_id: conv, action: "verify_scope", mark_verified: true });
    const completion = {
      conversation_id: conv, action: "update_task", phase: "completed",
      implementation_job_id: managedDev.job_id, target_fingerprint: verifiedV1.currentFingerprint,
    };
    const stillOpen = await mcp.toolResponse("codex_session", { ...completion, review_job_id: managedReview.job_id });
    assert.match(stillOpen.body.error, /Unresolved findings/);

    // Attempting fix for a REJECTed finding fails
    const fixRejected = await mcp.toolResponse("codex_turn", {
      conversation_id: conv,
      role: "dev",
      purpose: "fix",
      accepted_finding_ids: ["F02"],
      prompt: "Fix F02",
      contract_ref: setV1.contract_ref,
    });
    assert.equal(fixRejected.isError, true);
    assert.equal(fixRejected.body.code, "INVALID_FINDING_ADJUDICATION");

    // Fixing an ACCEPTed finding succeeds
    const fixAccepted = await mcp.callTool("codex_turn", {
      conversation_id: conv,
      role: "dev",
      purpose: "fix",
      accepted_finding_ids: ["F01"],
      prompt: validReportPrompt,
      contract_ref: setV1.contract_ref,
    });
    assert.equal(fixAccepted.status, "completed");
    assert.equal(fixAccepted.purpose, "fix");
    assert.equal(fixAccepted.reportValidation.status, "valid");

    // 9. Deterministic scope & dirty-workspace isolation + evidence staleness (CONV-12)
    writeFileSync(path.join(gitWorkspace, "src", "feature.ts"), "export const v = 2;\n");
    mkdirSync(path.join(gitWorkspace, "other"), { recursive: true });
    writeFileSync(path.join(gitWorkspace, "other", "extra.ts"), "export const x = 1;\n");
    writeFileSync(path.join(gitWorkspace, "package.json"), '{"name":"demo","version":"1.0.1"}\n');

    const scopeCheck1 = await mcp.callTool("codex_session", {
      conversation_id: conv,
      action: "verify_scope",
    });
    // Untouched pre-existing user-wip.txt MUST NOT be flagged
    assert.ok(!scopeCheck1.taskChangedFiles.includes("user-wip.txt"), "Pre-existing dirty file must not be counted as task change");
    assert.deepEqual(scopeCheck1.taskChangedFiles, ["other/extra.ts", "package.json", "src/feature.ts"]);
    assert.deepEqual(scopeCheck1.unexpectedFiles, ["other/extra.ts", "package.json"]);
    assert.deepEqual(scopeCheck1.dependencyFilesChanged, ["package.json"]);
    assert.deepEqual(scopeCheck1.overlappingDirtyFiles, []);
    assert.equal(scopeCheck1.evidenceStale, true);

    // Mark current fingerprint verified -> evidenceStale becomes false
    const scopeVerified = await mcp.callTool("codex_session", {
      conversation_id: conv,
      action: "verify_scope",
      mark_verified: true,
    });
    assert.equal(scopeVerified.evidenceStale, false);

    // Modifying pre-existing dirty file flags overlappingDirtyFiles AND invalidates verified evidence
    writeFileSync(path.join(gitWorkspace, "user-wip.txt"), "user draft v1 + task edit\n");
    const scopeCheck2 = await mcp.callTool("codex_session", {
      conversation_id: conv,
      action: "verify_scope",
    });
    assert.deepEqual(scopeCheck2.overlappingDirtyFiles, ["user-wip.txt"]);
    assert.equal(scopeCheck2.evidenceStale, true);

    const staleTarget = await mcp.toolResponse("codex_turn", {
      conversation_id: conv, purpose: "fix", accepted_finding_ids: ["F01"], prompt: validReportPrompt,
      contract_ref: setV1.contract_ref,
    });
    assert.equal(staleTarget.body.code, "STALE_FINDING_ADJUDICATION");
    for (const sourceId of [managedReview.job_id, managedDev.job_id]) {
      const lateFinding = await mcp.toolResponse("codex_session", {
        conversation_id: conv, action: "adjudicate", contract_version: 1,
        findings: [{ finding_id: "F01", decision: "ACCEPT", rationale: "Old or incorrect source", source_job_id: sourceId }],
      });
      assert.equal(lateFinding.body.code, "STALE_FINDING_ADJUDICATION");
    }
    const missingSupersedes = await mcp.toolResponse("codex_session", {
      conversation_id: conv, action: "set_contract", version: 2, task_id: "TASK-B1", goal: "Replan", acceptance: ["test"],
    });
    assert.equal(missingSupersedes.body.code, "INVALID_ARGUMENT");

    const staleCompletion = await mcp.toolResponse("codex_session", { ...completion, review_job_id: managedReview.job_id });
    assert.match(staleCompletion.body.error, /verified, current/);

    // 10. Version bump (v2 supersedes v1) -> v1 rejected as STALE_CONTRACT
    const setV2 = await mcp.callTool("codex_session", {
      conversation_id: conv,
      action: "set_contract",
      cwd: gitWorkspace,
      task_id: "TASK-B1",
      version: 2,
      supersedes_version: 1,
      supersedes_note: "Allow package.json version bump",
      goal: "Implement bounded feature",
      acceptance: ["npm test passes"],
      expected_scope: ["src/feature.ts", "package.json"],
      non_goals: ["Do not touch unrelated files"],
    });
    assert.equal(setV2.contract_ref.version, 2);

    const staleV1 = await mcp.toolResponse("codex_turn", {
      conversation_id: conv,
      role: "dev",
      prompt: "STALE_V1",
      contract_ref: setV1.contract_ref,
    });
    assert.equal(staleV1.isError, true);
    assert.equal(staleV1.body.code, "STALE_CONTRACT");

    // P1-1 regression: re-registering original v1 after v2 MUST NOT roll back active version
    const rollbackV1 = await mcp.toolResponse("codex_session", {
      conversation_id: conv,
      action: "set_contract",
      cwd: gitWorkspace,
      task_id: "TASK-B1",
      version: 1,
      goal: "Implement bounded feature",
      acceptance: ["npm test passes"],
      acceptance_commands: { "npm test passes": "npm test" },
      expected_scope: ["src/feature.ts"],
      non_goals: ["Do not touch unrelated files"],
    });
    assert.equal(rollbackV1.isError, true);
    assert.equal(rollbackV1.body.code, "STALE_CONTRACT");

    // P1-4 regression: v1-accepted finding F01 cannot authorize a fix on v2, and stale contract_version adjudication is rejected
    const staleFixAuth = await mcp.toolResponse("codex_turn", {
      conversation_id: conv,
      role: "dev",
      purpose: "fix",
      accepted_finding_ids: ["F01"],
      prompt: "Fix F01 on v2 using v1 adjudication",
      contract_ref: setV2.contract_ref,
    });
    assert.equal(staleFixAuth.isError, true);
    assert.equal(staleFixAuth.body.code, "STALE_FINDING_ADJUDICATION");

    const staleAdjVersion = await mcp.toolResponse("codex_session", {
      conversation_id: conv,
      action: "adjudicate",
      contract_version: 1,
      findings: [{ finding_id: "F99", severity: "P2", decision: "DEFER", rationale: "late v1 finding" }],
    });
    assert.equal(staleAdjVersion.isError, true);
    assert.equal(staleAdjVersion.body.code, "STALE_CONTRACT");

    // Status exposes managed summary
    const status = await mcp.callTool("codex_session", { conversation_id: conv, action: "status" });
    assert.equal(status.managed.enabled, true);
    assert.equal(status.managed.activeContractRef.version, 2);
    assert.equal(status.managed.contractCount, 2);
    assert.equal(status.managed.adjudicationCount, 3);

    // 11. close_managed requires confirm_close: true, preserves audit records, and re-allows unmanaged calls
    const closeNoConfirm = await mcp.toolResponse("codex_session", {
      conversation_id: conv,
      action: "close_managed",
    });
    assert.equal(closeNoConfirm.isError, true);
    assert.equal(closeNoConfirm.body.code, "USER_CONFIRMATION_REQUIRED");

    const closed = await mcp.callTool("codex_session", {
      conversation_id: conv,
      action: "close_managed",
      confirm_close: true,
    });
    assert.equal(closed.managedEnabled, false);
    assert.equal(closed.preservedContracts, 2);
    assert.equal(closed.preservedAdjudications, 3);

    const afterClose = await mcp.callTool("codex_turn", {
      conversation_id: conv,
      role: "dev",
      prompt: "UNMANAGED_AGAIN_OK",
    });
    assert.equal(afterClose.status, "completed");

    // 12. Direct unit checks: non-Git workspace diff + action budget telemetry + report validation edge cases
    writeFileSync(path.join(nonGitWorkspace, "a.txt"), "one\n");
    const nonGitBaseline = captureWorkspaceSnapshot(nonGitWorkspace);
    assert.equal(nonGitBaseline.isGit, false);
    writeFileSync(path.join(nonGitWorkspace, "b.txt"), "two\n");
    const nonGitDiff = checkWorkspaceDiff(nonGitWorkspace, nonGitBaseline, ["a.txt"], nonGitBaseline.fingerprint);
    assert.deepEqual(nonGitDiff.taskChangedFiles, ["b.txt"]);
    assert.deepEqual(nonGitDiff.unexpectedFiles, ["b.txt"]);
    assert.equal(nonGitDiff.evidenceStale, true);

    const fakeJob = {
      jobId: "job_1",
      conversationId: conv,
      role: "dev",
      canonicalCwd: gitWorkspace,
      writeCapable: true,
      kind: "turn",
      owner: { pid: process.pid, instanceId: "i", startTime: new Date().toISOString() },
      payloadHash: "a".repeat(64),
      createdAt: new Date().toISOString(),
      phase: "terminal",
      contractRef: setV2.contract_ref,
    };
    const budget1 = observeBudgetAndScope(
      {
        job_id: "job_1",
        status: "completed",
        conversationId: conv,
        role: "dev",
        threadId: "t",
        turnId: "u",
        model: "m",
        reasoningEffort: null,
        finalMessage: "",
        fileChanges: [
          { path: path.join(gitWorkspace, "x1.ts"), kind: "update" },
          { path: path.join(gitWorkspace, "x2.ts"), kind: "update" },
          { path: path.join(gitWorkspace, "x3.ts"), kind: "update" },
          { path: path.join(gitWorkspace, "x4.ts"), kind: "update" },
        ],
        fileChangesTotal: 4,
        commandsRun: [{ command: "npm test", exitCode: 1, status: "failed" }],
        commandsRunTotal: 1,
        autoApprovedCount: 0,
        compacted: false,
        usage: null,
      },
      fakeJob,
      { expectedScope: ["src/feature.ts"] },
      { sameFailureStreak: 1, lastFailureSignature: "npm test|1" }
    );
    assert.equal(budget1.observation.sameFailureStreak, 2);
    assert.equal(budget1.observation.unexpectedFileCount, 4);
    assert.ok(budget1.observation.budgetSignals.some((s) => s.startsWith("SAME_FAILURE_SOFT_LIMIT_REACHED")));
    assert.ok(budget1.observation.budgetSignals.some((s) => s.startsWith("UNEXPECTED_FILES_SOFT_LIMIT_REACHED")));

    const nonCompletedNoHandoff = validateDevReport(
      {
        job_id: "job_1",
        status: "completed",
        conversationId: conv,
        role: "dev",
        threadId: "t",
        turnId: "u",
        model: "m",
        reasoningEffort: null,
        finalMessage: JSON.stringify({ task_version: "TASK-B1 v2", outcome: "REPLAN_REQUIRED" }),
        fileChanges: [],
        fileChangesTotal: 0,
        commandsRun: [],
        commandsRunTotal: 0,
        autoApprovedCount: 0,
        compacted: false,
        usage: null,
      },
      fakeJob
    );
    assert.equal(nonCompletedNoHandoff.status, "needs_verification");

    // P1-2 regression: COMPLETED with NOT_RUN verification or missing verification (even with commandsRunTotal > 0) MUST be needs_verification
    const notRunReport = validateDevReport(
      {
        job_id: "job_1",
        status: "completed",
        conversationId: conv,
        role: "dev",
        threadId: "t",
        turnId: "u",
        model: "m",
        reasoningEffort: null,
        finalMessage: JSON.stringify({ task_version: "TASK-B1 v2", outcome: "COMPLETED", verification: ["NOT_RUN"] }),
        fileChanges: [],
        fileChangesTotal: 0,
        commandsRun: [],
        commandsRunTotal: 0,
        autoApprovedCount: 0,
        compacted: false,
        usage: null,
      },
      fakeJob
    );
    assert.equal(notRunReport.status, "needs_verification");
    assert.ok(notRunReport.issues.some((msg) => msg.includes("NOT_RUN")));

    const missingVerWithCmd = validateDevReport(
      {
        job_id: "job_1",
        status: "completed",
        conversationId: conv,
        role: "dev",
        threadId: "t",
        turnId: "u",
        model: "m",
        reasoningEffort: null,
        finalMessage: JSON.stringify({ task_version: "TASK-B1 v2", outcome: "COMPLETED", verification: [] }),
        fileChanges: [],
        fileChangesTotal: 0,
        commandsRun: [{ command: "ls", exitCode: 0, status: "completed" }],
        commandsRunTotal: 1,
        autoApprovedCount: 0,
        compacted: false,
        usage: null,
      },
      fakeJob
    );
    assert.equal(missingVerWithCmd.status, "needs_verification");

    // P1-3 regression: Git subdirectory workspace must hash files relative to subdirectory (never DELETED) and detect edits
    const subDir = path.join(gitWorkspace, "sub");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(path.join(subDir, "work.txt"), "initial sub content\n");
    const subBaseline = captureWorkspaceSnapshot(subDir);
    assert.equal(subBaseline.isGit, true);
    assert.notEqual(subBaseline.files["work.txt"], "DELETED");
    assert.match(subBaseline.files["work.txt"], /^[a-f0-9]{64}$/);
    writeFileSync(path.join(subDir, "work.txt"), "modified sub content\n");
    const subDiff = checkWorkspaceDiff(subDir, subBaseline, ["work.txt"], subBaseline.fingerprint);
    assert.deepEqual(subDiff.taskChangedFiles, ["work.txt"]);
    assert.equal(subDiff.evidenceStale, true);

    // P1-5 regression: read-only research check must inspect effective bound thread sandbox, not only current role config
    assert.throws(
      () =>
        assertManagedSubmission(
          { conversations: {} },
          {
            conversationId: conv,
            role: "research",
            roleConfig: { model: "gpt-6.2-sol", sandbox: "read-only", approvalPolicy: "never" },
            effectiveSandbox: "danger-full-access",
            kind: "turn",
            canonicalCwd: gitWorkspace,
            purpose: "research",
          }
        ),
      /read-only effective thread sandbox/
    );

    // A separate contract isolates successful acceptance and its negative cases from the dirty-workspace suite.
    const acceptanceConv = "conv-acceptance";
    const registered = await mcp.callTool("codex_session", {
      conversation_id: acceptanceConv, action: "set_contract", task_id: "ACCEPTANCE", version: 1, cwd: otherWorkspace,
      goal: "Validate the current target", expected_scope: ["test.txt"],
      acceptance: ["Tests", "Diff", "Optional check"], acceptance_commands: { Tests: "npm test" },
    });
    const reportEntries = [
      { criterion: "Tests", status: "passed", command: "npm test" },
      { criterion: "Diff", status: "passed", evidence_ref: "AGY inspected test.txt" },
      { criterion: "Optional check", status: "not_required", reason: "Fixture does not use the optional dependency" },
    ];
    const makeReport = (verification) => JSON.stringify({ task_version: "ACCEPTANCE v1", outcome: "COMPLETED", verification });
    const badEntries = [
      { status: "not_run" }, { status: "failed" }, { status: "blocked" },
      { status: "passed", command: "npm run unrelated" }, { status: "not_required", reason: "Mandatory tests were skipped" },
    ];
    const passingTurn = await mcp.callTool("codex_turn", {
      conversation_id: acceptanceConv, purpose: "implement", contract_ref: registered.contract_ref,
      prompt: makeReport(reportEntries),
    });
    assert.equal(passingTurn.reportValidation.status, "valid");
    const finishedJob = { kind: "turn", contractRef: registered.contract_ref };
    const contractForValidation = { acceptance: ["Tests", "Diff", "Optional check"], acceptanceCommands: { Tests: "npm test" } };
    for (const entry of badEntries) {
      const validation = validateDevReport({ ...passingTurn, finalMessage: makeReport([{ ...reportEntries[0], ...entry }, ...reportEntries.slice(1)]) },
        finishedJob, contractForValidation);
      assert.equal(validation.status, "needs_verification");
    }
    for (const evidence of [{ exitCode: 1 }, { evidenceFingerprint: "stale" }]) {
      const validation = validateDevReport({ ...passingTurn, commandsRun: [{ ...passingTurn.commandsRun[0], ...evidence }] }, finishedJob, contractForValidation);
      assert.equal(validation.status, "needs_verification");
    }
    const verified = await mcp.callTool("codex_session", { conversation_id: acceptanceConv, action: "verify_scope", mark_verified: true });
    const completionRequest = {
      conversation_id: acceptanceConv, action: "update_task", phase: "completed", implementation_job_id: passingTurn.job_id,
      target_fingerprint: verified.currentFingerprint,
    };
    const missingReview = await mcp.toolResponse("codex_session", completionRequest);
    assert.match(missingReview.body.error, /current custom Review Job/);
    const review = await mcp.callTool("codex_review", {
      conversation_id: acceptanceConv, target_type: "custom", instructions: "Review current target", contract_ref: registered.contract_ref,
    });
    const acceptFinding = (closed) => mcp.callTool("codex_session", {
      conversation_id: acceptanceConv, action: "adjudicate", contract_version: 1,
      findings: [{ finding_id: "TRACE", decision: "ACCEPT", closed, rationale: closed ? "AGY verified repair" : "AGY verified defect",
        evidence_ref: "test.txt inspection", target_fingerprint: verified.currentFingerprint }],
    });
    await acceptFinding(false);
    await acceptFinding(true);
    const done = await mcp.callTool("codex_session", { ...completionRequest, review_job_id: review.job_id });
    assert.equal(done.phase, "completed");
    assert.equal(done.completion_evidence.reviewJobId, review.job_id);

    const incompleteWs = path.join(fixture, "incomplete-workspace");
    mkdirSync(incompleteWs);
    for (let i = 0; i < 2001; i++) writeFileSync(path.join(incompleteWs, String(i)), "");
    assert.equal(captureWorkspaceSnapshot(incompleteWs).complete, false);
    await mcp.callTool("codex_session", { conversation_id: "incomplete", action: "set_contract", task_id: "LIMIT", version: 1,
      goal: "Check bounded scanner", cwd: incompleteWs, acceptance: ["Inspect all"] });
    const incomplete = await mcp.toolResponse("codex_session", { conversation_id: "incomplete", action: "verify_scope", mark_verified: true });
    assert.equal(incomplete.body.code, "EVIDENCE_REQUIRED");
    const unreadable = path.join(fixture, "unreadable-workspace");
    mkdirSync(unreadable);
    git(unreadable, "init", "--quiet");
    // A damaged index lets rev-parse succeed while the workspace status command fails.
    writeFileSync(path.join(unreadable, ".git", "index"), "unreadable index");
    assert.equal(captureWorkspaceSnapshot(unreadable).complete, false);

    // Exercise the historical snapshot shape alongside the new completion receipt.
    await mcp.close();
    const statePath = path.join(dataDir, "state.json");
    const historical = JSON.parse(readFileSync(statePath, "utf8"));
    const adjudications = historical.managed[conv].adjudications;
    const currentKey = JSON.stringify(["TASK-B1", "F01"]);
    adjudications["TASK-B1:F01"] = adjudications[currentKey];
    delete adjudications[currentKey];
    delete adjudications["TASK-B1:F01"].targetFingerprint;
    delete historical.managed[conv].baseline.complete;
    writeFileSync(statePath, JSON.stringify(historical));
    const restart = new McpClient(env);
    try {
      await restart.rpc("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "t", version: "1" }, capabilities: {} });
      restart.notify("notifications/initialized");
      const legacyReplay = await restart.callTool("codex_turn", { conversation_id: conv, role: "dev", cwd: gitWorkspace,
        request_id: "legacy-unmanaged", prompt: "LEGACY_UNMANAGED_OK" });
      assert.equal(legacyReplay.job_id, legacy.job_id);
      assert.equal(legacyReplay.threadId, legacy.threadId);
      const legacyStatus = await restart.callTool("codex_session", { conversation_id: conv, action: "status", include_adjudications: true });
      const legacyFinding = legacyStatus.managed.adjudications.find((entry) => entry.findingId === "F01");
      assert.equal(legacyFinding.decision, "ACCEPT");
      assert.equal(legacyFinding.targetFingerprint, undefined);
      const savedResult = await restart.callTool("codex_result", { conversation_id: acceptanceConv, job_id: passingTurn.job_id });
      assert.equal(savedResult.evidenceFingerprint, verified.currentFingerprint);
      const tasks = await restart.callTool("codex_session", { conversation_id: acceptanceConv, action: "list_tasks" });
      assert.equal(tasks.tasks[0].phase, "completed");
      const history = await restart.callTool("codex_session", { conversation_id: acceptanceConv, action: "status", include_adjudications: true });
      assert.equal(history.managed.adjudicationHistory[0].findingId, "TRACE");
      assert.equal(history.managed.adjudicationHistory[0].closed, undefined);
      assert.equal(history.managed.adjudications[0].closed, true);
    } finally {
      await restart.close();
    }

    // Corrupted managed state fails closed with STORAGE_UNAVAILABLE
    const saved = JSON.parse(readFileSync(statePath, "utf8"));
    saved.managed = { broken: { enabled: "not-a-boolean" } };
    writeFileSync(statePath, JSON.stringify(saved));
    const mcp2 = new McpClient(env);
    try {
      await mcp2.rpc("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "t", version: "1" }, capabilities: {} });
      mcp2.notify("notifications/initialized");
      const corrupted = await mcp2.toolResponse("codex_session", { conversation_id: conv, action: "status" });
      assert.equal(corrupted.isError, true);
      assert.equal(corrupted.body.code, "STORAGE_UNAVAILABLE");
    } finally {
      await mcp2.close();
    }

    console.log("SUITE 5 (Stage B Managed Gates, Contracts, Adjudications & Scope Checks): PASS");
  } finally {
    await mcp.close().catch(() => {});
    rmSync(fixture, { recursive: true, force: true });
  }
}

if (path.resolve(process.argv[1] || "") === path.resolve(fileURLToPath(import.meta.url))) {
  const { McpClient } = await import("./test-e2e.mjs");
  await runStageBTests(McpClient);
}
