import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let threadSeq = 1;
let turnSeq = 1;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  // Response from client to server-initiated request
  if ("id" in msg && !("method" in msg)) {
    if (msg.id === 9001) {
      // Auto-approved safe command completed, now trigger high-risk command approval
      send({
        jsonrpc: "2.0",
        id: 9002,
        method: "item/commandExecution/requestApproval",
        params: {
          kind: "command",
          threadId: "thr_mock_1",
          turnId: "turn_mock_1",
          itemId: "item_cmd_2",
          startedAtMs: Date.now(),
          environmentId: null,
          command: "git push origin main --force",
          cwd: "/Volumes/extend/code/lzfun",
          reason: "Force push test",
          availableDecisions: ["accept", "acceptForSession", "decline", "cancel"],
        },
      });
      return;
    }

    if (msg.id === 9002) {
      // High-risk command answered! Finish turn 1.
      const decision = msg.result?.decision;
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          completedAtMs: Date.now(),
          threadId: "thr_mock_1",
          turnId: "turn_mock_1",
          item: {
            type: "agentMessage",
            id: "msg_1",
            text: `HIGH_RISK_DECISION:${decision}`,
            moderation: null,
            phase: "final_answer",
            memoryCitation: null,
            delivery: null,
            questions: null,
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "thread/tokenUsage/updated",
        params: {
          threadId: "thr_mock_1",
          turnId: "turn_mock_1",
          tokenUsage: {
            last: {
              inputTokens: 1000,
              cachedInputTokens: 0,
              cacheWriteInputTokens: 0,
              outputTokens: 50,
              reasoningOutputTokens: 0,
              totalTokens: 1050,
            },
            total: {
              inputTokens: 1000,
              cachedInputTokens: 0,
              cacheWriteInputTokens: 0,
              outputTokens: 50,
              reasoningOutputTokens: 0,
              totalTokens: 1050,
            },
            modelContextWindow: 475000,
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: {
          threadId: "thr_mock_1",
          turn: {
            id: "turn_mock_1",
            rootTurnId: null,
            items: [],
            itemsView: "full",
            status: "completed",
            error: null,
            startedAt: null,
            completedAt: null,
            durationMs: 10,
          },
        },
      });
      return;
    }

    if (msg.id === 9003) {
      const answers = msg.result?.answers || {};
      const selected = answers?.plan_choice?.answers?.[0] || "NONE";
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          completedAtMs: Date.now(),
          threadId: "thr_mock_1",
          turnId: "turn_mock_2",
          item: {
            type: "agentMessage",
            id: "msg_2",
            text: `USER_SELECTED:${selected}`,
            moderation: null,
            phase: "final_answer",
            memoryCitation: null,
            delivery: null,
            questions: null,
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "thread/tokenUsage/updated",
        params: {
          threadId: "thr_mock_1",
          turnId: "turn_mock_2",
          tokenUsage: {
            last: {
              inputTokens: 1200,
              cachedInputTokens: 960,
              cacheWriteInputTokens: 0,
              outputTokens: 40,
              reasoningOutputTokens: 0,
              totalTokens: 1240,
            },
            total: {
              inputTokens: 2200,
              cachedInputTokens: 960,
              cacheWriteInputTokens: 0,
              outputTokens: 90,
              reasoningOutputTokens: 0,
              totalTokens: 2290,
            },
            modelContextWindow: 475000,
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: {
          threadId: "thr_mock_1",
          turn: {
            id: "turn_mock_2",
            rootTurnId: null,
            items: [],
            itemsView: "full",
            status: "completed",
            error: null,
            startedAt: null,
            completedAt: null,
            durationMs: 10,
          },
        },
      });
      return;
    }
    return;
  }

  const { id, method, params } = msg;
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: { userAgent: "mock-app-server/0.1", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" },
    });
    return;
  }
  if (method === "initialized") return;

  if (method === "model/list") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        data: [
          {
            id: "gpt-6.2-sol",
            model: "gpt-6.2-sol",
            displayName: "GPT-6.2-Sol",
            description: "Dev",
            hidden: false,
            isDefault: true,
            defaultReasoningEffort: "low",
            supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
            upgrade: null,
            upgradeInfo: null,
          },
          {
            id: "gpt-6.2-astra",
            model: "gpt-6.2-astra",
            displayName: "GPT-6.2-Astra",
            description: "Review",
            hidden: false,
            isDefault: false,
            defaultReasoningEffort: "low",
            supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
            upgrade: null,
            upgradeInfo: null,
          },
        ],
        nextCursor: null,
      },
    });
    return;
  }

  if (method === "thread/resume") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        thread: { id: params.threadId },
        model: "gpt-6.2-sol",
        modelProvider: "openai",
        serviceTier: null,
        disabledPluginIds: [],
        cwd: "/Volumes/extend/code/lzfun/remdev",
        runtimeWorkspaceRoots: [],
        instructionSources: [],
        approvalPolicy: "untrusted",
        approvalsReviewer: "user",
        sandbox: { type: "dangerFullAccess" },
        activePermissionProfile: null,
        reasoningEffort: "xhigh",
        collaborationMode: null,
        multiAgentMode: "explicitRequestOnly",
        initialTurnsPage: null,
        turnsBackwardsCursor: null,
        itemsBackwardsCursor: null,
      },
    });
    return;
  }

  if (method === "thread/start") {
    const threadId = `thr_mock_${threadSeq++}`;
    send({
      jsonrpc: "2.0",
      id,
      result: {
        thread: { id: threadId },
        model: params.model || "gpt-6.2-sol",
        modelProvider: "openai",
        serviceTier: null,
        disabledPluginIds: [],
        cwd: params.cwd || "/tmp",
        runtimeWorkspaceRoots: [],
        instructionSources: [],
        approvalPolicy: params.approvalPolicy || "untrusted",
        approvalsReviewer: "user",
        sandbox: { type: "dangerFullAccess" },
        activePermissionProfile: null,
        reasoningEffort: "high",
        multiAgentMode: "explicitRequestOnly",
      },
    });
    return;
  }

  if (method === "turn/start") {
    const turnId = `turn_mock_${turnSeq++}`;
    const text = params.input?.[0]?.text || "";
    send({
      jsonrpc: "2.0",
      id,
      result: {
        turn: {
          id: turnId,
          rootTurnId: null,
          items: [],
          itemsView: "full",
          status: "inProgress",
          error: null,
          startedAt: null,
          completedAt: null,
          durationMs: null,
        },
      },
    });

    setImmediate(() => {
      if (text.includes("TRIGGER_APPROVAL_FLOW")) {
        // First emit safe command (should auto-approve), then on response 9001 emit high-risk command
        send({
          jsonrpc: "2.0",
          id: 9001,
          method: "item/commandExecution/requestApproval",
          params: {
            kind: "command",
            threadId: params.threadId,
            turnId,
            itemId: "item_cmd_1",
            startedAtMs: Date.now(),
            environmentId: null,
            command: "npm test",
            cwd: "/Volumes/extend/code/lzfun",
            reason: "Run unit tests",
            availableDecisions: ["accept", "decline"],
          },
        });
      } else if (text.includes("TRIGGER_SLOW_TURN")) {
        setTimeout(() => {
          send({
            jsonrpc: "2.0",
            method: "item/completed",
            params: {
              completedAtMs: Date.now(),
              threadId: params.threadId,
              turnId,
              item: {
                type: "agentMessage",
                id: "msg_slow",
                text: "SLOW_TURN_DONE",
                moderation: null,
                phase: "final_answer",
                memoryCitation: null,
                delivery: null,
                questions: null,
              },
            },
          });
          send({
            jsonrpc: "2.0",
            method: "thread/tokenUsage/updated",
            params: {
              threadId: params.threadId,
              turnId,
              tokenUsage: {
                last: {
                  inputTokens: 1500,
                  cachedInputTokens: 1200,
                  cacheWriteInputTokens: 0,
                  outputTokens: 60,
                  reasoningOutputTokens: 0,
                  totalTokens: 1560,
                },
                total: {
                  inputTokens: 3700,
                  cachedInputTokens: 2160,
                  cacheWriteInputTokens: 0,
                  outputTokens: 150,
                  reasoningOutputTokens: 0,
                  totalTokens: 3850,
                },
                modelContextWindow: 475000,
              },
            },
          });
          send({
            jsonrpc: "2.0",
            method: "turn/completed",
            params: {
              threadId: params.threadId,
              turn: {
                id: turnId,
                rootTurnId: null,
                items: [],
                itemsView: "full",
                status: "completed",
                error: null,
                startedAt: null,
                completedAt: null,
                durationMs: 1500,
              },
            },
          });
        }, 1500);
      } else if (text.includes("TRIGGER_USER_INPUT")) {
        send({
          jsonrpc: "2.0",
          id: 9003,
          method: "item/tool/requestUserInput",
          params: {
            threadId: params.threadId,
            turnId,
            itemId: "item_q_1",
            isBlocking: true,
            autoResolutionMs: null,
            questions: [
              {
                id: "plan_choice",
                header: "方案选择",
                question: "请选择实施方案",
                isOther: true,
                isSecret: false,
                options: [
                  { label: "方案 A", description: "兼容层" },
                  { label: "方案 B", description: "彻底重构" },
                ],
              },
            ],
          },
        });
      }
    });
    return;
  }
});
