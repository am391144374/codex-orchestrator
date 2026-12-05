import { OrchestratorError } from "./app-server-transport.js";
import { isRecord } from "./config.js";
import type { ExperimentalConfig } from "./model-router.js";
import type { DynamicToolCallOutputContentItem } from "./protocol/v2/DynamicToolCallOutputContentItem.js";
import type { DynamicToolCallResponse } from "./protocol/v2/DynamicToolCallResponse.js";
import type { DynamicToolSpec } from "./protocol/v2/DynamicToolSpec.js";

export const HANDOFF_TOOL_NAME = "orchestrator_handoff";

export const ORCHESTRATOR_HANDOFF_TOOL_SPEC: DynamicToolSpec = {
  type: "function",
  name: HANDOFF_TOOL_NAME,
  description:
    "Pause mid-turn and request a bounded decision from the Antigravity coordinator when a core assumption is invalid, scope/interface changes are needed, or an action-budget stop gate triggers.",
  inputSchema: {
    type: "object",
    properties: {
      reason_code: {
        type: "string",
        enum: ["ASSUMPTION_INVALID", "SCOPE_CHANGE_REQUIRED", "BUDGET_REACHED", "EVIDENCE_GAP"],
      },
      blocked_step: { type: "string" },
      evidence_refs: { type: "array", items: { type: "string" } },
      decision_required: { type: "string" },
      minimal_options: { type: "array", items: { type: "string" } },
      recommendation: { type: "string" },
    },
    required: ["reason_code", "decision_required"],
  },
};

export function buildDynamicToolsForRole(
  roleName: string,
  experimental: ExperimentalConfig | undefined
): DynamicToolSpec[] | undefined {
  if (!experimental?.dynamicToolsHandoff) return undefined;
  if (roleName === "review") return undefined;
  return [ORCHESTRATOR_HANDOFF_TOOL_SPEC];
}

export function normalizeDynamicToolResponse(raw: unknown): DynamicToolCallResponse {
  const hint =
    'kind=dynamic_handoff; expected="decision text" or { success: boolean, text: string } or { success: boolean, contentItems: [{ type: "inputText", text }] }';
  if (typeof raw === "string") {
    if (!raw.trim()) throw new OrchestratorError("INVALID_ARGUMENT", `Empty dynamic tool reply (${hint})`);
    return { success: true, contentItems: [{ type: "inputText", text: raw }] };
  }
  if (!isRecord(raw)) {
    throw new OrchestratorError("INVALID_ARGUMENT", `Invalid dynamic tool reply (${hint})`);
  }
  const success = raw.success === undefined ? true : raw.success;
  if (typeof success !== "boolean") {
    throw new OrchestratorError("INVALID_ARGUMENT", `success must be boolean (${hint})`);
  }
  if (Array.isArray(raw.contentItems)) {
    const items: DynamicToolCallOutputContentItem[] = [];
    for (const item of raw.contentItems) {
      if (!isRecord(item) || typeof item.type !== "string") {
        throw new OrchestratorError("INVALID_ARGUMENT", `Invalid contentItem (${hint})`);
      }
      if (item.type === "inputText" && typeof item.text === "string") {
        items.push({ type: "inputText", text: item.text });
      } else if (item.type === "inputImage" && typeof item.imageUrl === "string") {
        items.push({ type: "inputImage", imageUrl: item.imageUrl });
      } else if (item.type === "inputAudio" && typeof item.audioUrl === "string") {
        items.push({ type: "inputAudio", audioUrl: item.audioUrl });
      } else {
        throw new OrchestratorError("INVALID_ARGUMENT", `Unsupported contentItem (${hint})`);
      }
    }
    return { success, contentItems: items };
  }
  if (typeof raw.text === "string" && raw.text.trim()) {
    return { success, contentItems: [{ type: "inputText", text: raw.text }] };
  }
  throw new OrchestratorError("INVALID_ARGUMENT", `Missing text or contentItems (${hint})`);
}
