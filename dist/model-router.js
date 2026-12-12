export function isServiceTier(value) {
    return value === "default" || value === "priority" || value === "ultrafast";
}
export const DEFAULT_EXPERIMENTAL_CONFIG = {
    dynamicToolsHandoff: false,
    adaptiveModelRouting: false,
    routingTiers: {
        simple: { reasoningEffort: "low" },
        normal: { reasoningEffort: "high" },
        complex: { reasoningEffort: "xhigh" },
    },
};
export function resolveTurnRouting(baseRole, riskTier, experimental) {
    if (!experimental?.adaptiveModelRouting || !riskTier) {
        return { roleConfig: baseRole, routed: false };
    }
    const tierOverride = experimental.routingTiers?.[riskTier];
    if (!tierOverride) {
        return { roleConfig: baseRole, routed: false };
    }
    const nextEffort = tierOverride.reasoningEffort !== undefined ? tierOverride.reasoningEffort : baseRole.reasoningEffort;
    const nextModel = typeof tierOverride.model === "string" && tierOverride.model.trim() ? tierOverride.model.trim() : baseRole.model;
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
