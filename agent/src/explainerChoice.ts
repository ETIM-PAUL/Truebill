import { ClaudeExplainer, OpenAIExplainer, templateExplainer, type Explainer } from "./explain.js";
import type { AgentConfig } from "./config.js";

export type ExplainerKind = "openai" | "claude" | "template";

/**
 * Picks who writes the explanations. An explicit EXPLAINER_PROVIDER wins (and falls back to the template if its key is
 * missing, rather than silently using the other provider and sending invoice text somewhere unexpected). With no
 * preference: OpenAI if its key is set, else Claude, else the built-in template.
 */
export function chooseExplainer(cfg: Pick<AgentConfig, "openaiApiKey" | "openaiModel" | "anthropicApiKey" | "anthropicModel" | "explainerProvider">): { kind: ExplainerKind; explainer: Explainer } {
  const openai = () => ({ kind: "openai" as const, explainer: new OpenAIExplainer({ apiKey: cfg.openaiApiKey!, model: cfg.openaiModel }) });
  const claude = () => ({ kind: "claude" as const, explainer: new ClaudeExplainer({ apiKey: cfg.anthropicApiKey!, model: cfg.anthropicModel }) });
  const template = { kind: "template" as const, explainer: templateExplainer };
  switch (cfg.explainerProvider) {
    case "template": return template;
    case "openai": return cfg.openaiApiKey ? openai() : template;
    case "anthropic": return cfg.anthropicApiKey ? claude() : template;
    default: return cfg.openaiApiKey ? openai() : cfg.anthropicApiKey ? claude() : template;
  }
}
