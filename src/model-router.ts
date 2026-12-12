import type { RoleConfig } from "./config.js";
import type { TaskRiskTier } from "./task-manager.js";

export type ServiceTier = "default" | "priority" | "ultrafast";

export function isServiceTier(value: unknown): value is ServiceTier {
  return value === "default" || value === "priority" || value === "ultrafast";
}

export interface RoutingTierOverride {
  serviceTier?: ServiceTier;
  model?: string;
  reasoningEffort?: string | null;
}

export interface ExperimentalConfig {
  dynamicToolsHandoff: boolean;
  adaptiveModelRouting: boolean;
  routingTiers?: Partial<Record<TaskRiskTier, RoutingTierOverride>>;
}

export const DEFAULT_EXPERIMENTAL_CONFIG: ExperimentalConfig = {
  dynamicToolsHandoff: false,
  adaptiveModelRouting: false,
  routingTiers: {
    simple: { reasoningEffort: "low" },
    normal: { reasoningEffort: "high" },
    complex: { reasoningEffort: "xhigh" },
  },
};

export interface ResolvedTurnRouting {
  /** Role config to use when starting a brand-new thread (unchanged when adaptive routing is off). */
  roleConfig: RoleConfig;
  /** Per-turn effort override (only set when adaptive routing is enabled and a tier override specifies effort). */
  effortOverride?: string | null;
  routed: boolean;
  appliedTier?: TaskRiskTier;
}

export function resolveTurnRouting(
  baseRole: RoleConfig,
  riskTier: TaskRiskTier | undefined,
  experimental: ExperimentalConfig | undefined
): ResolvedTurnRouting {
  if (!experimental?.adaptiveModelRouting || !riskTier) {
    return { roleConfig: baseRole, routed: false };
  }
  const tierOverride = experimental.routingTiers?.[riskTier];
  if (!tierOverride) {
    return { roleConfig: baseRole, routed: false };
  }
  const nextEffort =
    tierOverride.reasoningEffort !== undefined ? tierOverride.reasoningEffort : baseRole.reasoningEffort;
  const nextModel =
    typeof tierOverride.model === "string" && tierOverride.model.trim() ? tierOverride.model.trim() : baseRole.model;

  return {
    roleConfig: {
      ...baseRole,
      model: nextModel,
      ...(tierOverride.serviceTier && { serviceTier: tierOverride.serviceTier }),
      reasoningEffort: nextEffort,
    },
    effortOverride: nextEffort,
    routed: true,
    appliedTier: riskTier,
  };
}
