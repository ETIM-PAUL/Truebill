import { describe, expect, it } from "vitest";
import { chooseExplainer } from "../src/explainerChoice.js";
import { ClaudeExplainer, OpenAIExplainer, templateExplainer } from "../src/explain.js";
import { loadConfig } from "../src/config.js";

describe("chooseExplainer", () => {
  it("uses the template with no keys", () => {
    const c = chooseExplainer({});
    expect(c.kind).toBe("template");
    expect(c.explainer).toBe(templateExplainer);
  });
  it("prefers OpenAI when only its key is set, and Claude when only that is set", () => {
    expect(chooseExplainer({ openaiApiKey: "o" })).toMatchObject({ kind: "openai" });
    expect(chooseExplainer({ openaiApiKey: "o" }).explainer).toBeInstanceOf(OpenAIExplainer);
    expect(chooseExplainer({ anthropicApiKey: "a" })).toMatchObject({ kind: "claude" });
    expect(chooseExplainer({ anthropicApiKey: "a" }).explainer).toBeInstanceOf(ClaudeExplainer);
  });
  it("with both keys, OpenAI wins unless told otherwise", () => {
    expect(chooseExplainer({ openaiApiKey: "o", anthropicApiKey: "a" }).kind).toBe("openai");
    expect(chooseExplainer({ openaiApiKey: "o", anthropicApiKey: "a", explainerProvider: "anthropic" }).kind).toBe("claude");
    expect(chooseExplainer({ openaiApiKey: "o", anthropicApiKey: "a", explainerProvider: "template" }).kind).toBe("template");
  });
  it("an explicit provider with no key falls back to the template, never to the other provider", () => {
    expect(chooseExplainer({ anthropicApiKey: "a", explainerProvider: "openai" }).kind).toBe("template");
    expect(chooseExplainer({ openaiApiKey: "o", explainerProvider: "anthropic" }).kind).toBe("template");
  });
});

describe("explainer config", () => {
  const base = { AGENT_PRIVATE_KEY: "0x" + "1".repeat(64), BUSINESS_REGISTRY: "0x" + "2".repeat(40), INVOICE_ANCHOR: "0x" + "3".repeat(40), AGENT_MNEMONIC: "m", STORE_ORIGINS: "https://s.example" };
  it("reads the OpenAI settings", () => {
    expect(loadConfig({ ...base, OPENAI_API_KEY: "k", OPENAI_MODEL: "gpt-x", EXPLAINER_PROVIDER: " OpenAI " })).toMatchObject({ openaiApiKey: "k", openaiModel: "gpt-x", explainerProvider: "openai" });
  });
  it("leaves them unset by default", () => {
    expect(loadConfig(base)).toMatchObject({ openaiApiKey: undefined, explainerProvider: undefined });
  });
  it("refuses an unknown provider instead of guessing", () => {
    expect(() => loadConfig({ ...base, EXPLAINER_PROVIDER: "gemini" })).toThrow(/EXPLAINER_PROVIDER/);
  });
});
