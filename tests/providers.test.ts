import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildResolvedProviders,
  defaultNamespaceProviderFor,
  describeCompletionError,
  fetchProviderModels,
  getOpenAIClientForModel,
  getProviderBehaviors,
  hasModelBehaviorWith,
  isAuthError,
  isZdrNoProvidersError,
  listProviders,
  normalizeDefaultModel,
  normalizeModelIdFor,
  resolveApiModelIdFor,
  resolveProviderWith,
  setProvidersForTests,
  validateProviderEntries,
} from "@/lib/providers";
import type { ProviderConfig, ResolvedProvider } from "@/lib/providers";

function makeProvider(
  overrides: Partial<ProviderConfig> & { id: string },
): ResolvedProvider {
  const config: ProviderConfig = {
    displayName: overrides.id,
    baseUrl: "https://example.test/v1",
    apiKey: "test-key",
    ...overrides,
  };
  return {
    config,
    active: Boolean(config.apiKey),
    behaviors: getProviderBehaviors(config.type),
  };
}

const nanogptSeed = (): ProviderConfig => ({
  id: "nanogpt",
  displayName: "NanoGPT",
  baseUrl: "https://nano-gpt.test/v1",
  apiKey: "ng-key",
  type: "nanogpt",
});

const neuralwattSeed = (): ProviderConfig => ({
  id: "neuralwatt",
  displayName: "Neuralwatt",
  baseUrl: "https://neuralwatt.test/v1",
  apiKey: "nw-key",
  prefix: "neuralwatt:",
  type: "neuralwatt",
});

const commandcodeSeed = (): ProviderConfig => ({
  id: "commandcode",
  displayName: "CommandCode",
  baseUrl: "https://commandcode.test/provider/v1",
  apiKey: "cmd-key",
  prefix: "cmd:",
});

const commandcodeViaEnvSeed = (): ProviderConfig => ({
  id: "commandcode",
  displayName: "CommandCode",
  baseUrl: "https://commandcode.test/provider/v1",
  apiKey: "",
  apiKeyEnv: "PROVIDERS_TEST_KEY",
  prefix: "cmd:",
});

describe("buildResolvedProviders", () => {
  it("resolves extra seed entries passed alongside file entries", () => {
    const resolved = buildResolvedProviders([], [nanogptSeed()]);
    expect(resolved.map((p) => p.config.id)).toEqual(["nanogpt"]);
    expect(resolved[0].active).toBe(true);
    expect(resolved[0].behaviors.detailedCatalog).toBe(true);
  });

  it("lets a file entry override the seed with the same id", () => {
    const override = { ...nanogptSeed(), baseUrl: "https://proxy.test/v1", type: undefined };
    const resolved = buildResolvedProviders([override], [nanogptSeed(), neuralwattSeed()]);
    expect(resolved.map((p) => p.config.id)).toEqual(["nanogpt", "neuralwatt"]);
    expect(resolved[0].config.baseUrl).toBe("https://proxy.test/v1");
    expect(resolved[0].behaviors.detailedCatalog).toBeFalsy();
  });

  it("skips entries with a duplicate prefix", () => {
    const a = commandcodeSeed();
    const b = { ...commandcodeSeed(), id: "other" };
    const resolved = buildResolvedProviders([a, b], []);
    expect(resolved.map((p) => p.config.id)).toEqual(["commandcode"]);
  });

  it("allows only one prefix-less provider", () => {
    const a = nanogptSeed();
    const b = { ...nanogptSeed(), id: "second" };
    const resolved = buildResolvedProviders([a, b], []);
    expect(resolved.map((p) => p.config.id)).toEqual(["nanogpt"]);
  });

  it("skips anthropic-format entries until the adapter exists", () => {
    const anthropic = { ...commandcodeSeed(), format: "anthropic" as const };
    const resolved = buildResolvedProviders([anthropic], [nanogptSeed()]);
    expect(resolved.map((p) => p.config.id)).toEqual(["nanogpt"]);
  });

  it("resolves apiKeyEnv and marks providers without a key inactive", () => {
    const old = process.env.PROVIDERS_TEST_KEY;
    try {
      process.env.PROVIDERS_TEST_KEY = "from-env";
      const viaEnv = commandcodeViaEnvSeed();
      const resolved = buildResolvedProviders([viaEnv], [nanogptSeed()]);
      expect(resolved[0].config.apiKey).toBe("from-env");
      expect(resolved[0].active).toBe(true);
    } finally {
      if (old === undefined) delete process.env.PROVIDERS_TEST_KEY;
      else process.env.PROVIDERS_TEST_KEY = old;
    }
    const missing = buildResolvedProviders(
      [commandcodeViaEnvSeed()],
      [],
    );
    expect(missing[0].active).toBe(false);
  });
});

describe("normalizeModelIdFor (legacy normalizeDefaultModel contract)", () => {
  it("leaves already-prefixed ids untouched", () => {
    const providers = [
      makeProvider(nanogptSeed()),
      makeProvider(neuralwattSeed()),
      makeProvider(commandcodeSeed()),
    ];
    expect(normalizeModelIdFor(providers, "neuralwatt:kimi")).toBe("neuralwatt:kimi");
    expect(normalizeModelIdFor(providers, "cmd:deepseek/deepseek-v4-flash")).toBe(
      "cmd:deepseek/deepseek-v4-flash",
    );
  });

  it("auto-prefixes bare ids when a single prefixed provider is active", () => {
    const providers = [makeProvider(neuralwattSeed())];
    expect(normalizeModelIdFor(providers, "kimi-k2.7-code-flex")).toBe(
      "neuralwatt:kimi-k2.7-code-flex",
    );
  });

  it("leaves bare ids untouched with a prefix-less provider present", () => {
    const providers = [
      makeProvider(nanogptSeed()),
      makeProvider(neuralwattSeed()),
    ];
    expect(normalizeModelIdFor(providers, "moonshotai/kimi-k2.6:thinking")).toBe(
      "moonshotai/kimi-k2.6:thinking",
    );
  });

  it("leaves bare ids untouched when nothing is active", () => {
    const providers = [{ ...makeProvider(neuralwattSeed()), active: false }];
    expect(normalizeModelIdFor(providers, "kimi")).toBe("kimi");
  });
});

describe("resolveProviderWith / resolveApiModelIdFor", () => {
  const providers = [
    makeProvider(nanogptSeed()),
    makeProvider(neuralwattSeed()),
    makeProvider(commandcodeSeed()),
  ];

  it("routes prefixed ids to their provider and strips the prefix", () => {
    const route = resolveProviderWith(providers, "cmd:deepseek/deepseek-v4-flash");
    expect(route?.provider.config.id).toBe("commandcode");
    expect(route?.apiModelId).toBe("deepseek/deepseek-v4-flash");
  });

  it("routes bare ids to the default-namespace provider", () => {
    const route = resolveProviderWith(providers, "moonshotai/kimi-k2.6:thinking");
    expect(route?.provider.config.id).toBe("nanogpt");
    expect(route?.apiModelId).toBe("moonshotai/kimi-k2.6:thinking");
  });

  it("matches the longest prefix", () => {
    const nested = [
      makeProvider({ ...commandcodeSeed(), prefix: "cmd:" }),
      makeProvider({ ...commandcodeSeed(), id: "cmdv2", prefix: "cmd:v2:" }),
    ];
    expect(resolveProviderWith(nested, "cmd:v2:model")?.provider.config.id).toBe("cmdv2");
    expect(resolveProviderWith(nested, "cmd:model")?.provider.config.id).toBe("commandcode");
  });

  it("returns an inactive prefixed provider so callers can fail clearly", () => {
    const inactive = [{ ...makeProvider(commandcodeSeed()), active: false }];
    const route = resolveProviderWith(inactive, "cmd:model");
    expect(route?.provider.active).toBe(false);
  });

  it("returns null with no active providers", () => {
    expect(resolveProviderWith([], "anything")).toBeNull();
  });

  it("strips any configured prefix, even for inactive providers", () => {
    const inactive = [{ ...makeProvider(commandcodeSeed()), active: false }];
    expect(resolveApiModelIdFor(inactive, "cmd:model")).toBe("model");
    expect(resolveApiModelIdFor(providers, "moonshotai/kimi")).toBe("moonshotai/kimi");
  });

  it("prefers the prefix-less provider as default namespace among several", () => {
    expect(defaultNamespaceProviderFor(providers)?.config.id).toBe("nanogpt");
  });
});

describe("hasModelBehaviorWith", () => {
  const providers = [
    makeProvider(nanogptSeed()),
    makeProvider(neuralwattSeed()),
    makeProvider(commandcodeSeed()),
  ];

  it("maps type behaviors", () => {
    expect(hasModelBehaviorWith(providers, "gpt-4o", "detailedCatalog")).toBe(true);
    expect(hasModelBehaviorWith(providers, "neuralwatt:kimi", "sentinelReasoningSplitter")).toBe(true);
    expect(hasModelBehaviorWith(providers, "neuralwatt:kimi", "energyMetrics")).toBe(true);
    expect(hasModelBehaviorWith(providers, "cmd:deepseek/deepseek-v4-flash", "energyMetrics")).toBe(false);
    expect(hasModelBehaviorWith(providers, "cmd:deepseek/deepseek-v4-flash", "detailedCatalog")).toBe(false);
  });

  it("applies the default-namespace provider's behaviors to bare ids", () => {
    expect(hasModelBehaviorWith(providers, "some-bare-model", "detailedCatalog")).toBe(true);
  });
});

describe("listProviders", () => {
  afterEach(() => {
    setProvidersForTests([]);
  });

  it("returns active providers in config order with the default flagged", () => {
    setProvidersForTests([
      makeProvider(nanogptSeed()),
      makeProvider(neuralwattSeed()),
      makeProvider({ ...commandcodeSeed(), apiKey: "" }),
    ]);
    expect(listProviders()).toEqual([
      { id: "nanogpt", displayName: "NanoGPT", isDefault: true },
      { id: "neuralwatt", displayName: "Neuralwatt", isDefault: false },
    ]);
  });

  it("flags a lone prefixed provider as default", () => {
    setProvidersForTests([makeProvider(neuralwattSeed())]);
    expect(listProviders()).toEqual([
      { id: "neuralwatt", displayName: "Neuralwatt", isDefault: true },
    ]);
  });
});

describe("getOpenAIClientForModel", () => {
  afterEach(() => {
    setProvidersForTests([]);
  });

  it("throws a descriptive error for an inactive provider", () => {
    setProvidersForTests([{ ...makeProvider(commandcodeSeed()), active: false }]);
    expect(() => getOpenAIClientForModel("cmd:model")).toThrow(/no API key configured/i);
  });

  it("throws for an unknown model with no providers", () => {
    setProvidersForTests([]);
    expect(() => getOpenAIClientForModel("gpt-4o")).toThrow(/no provider is configured/i);
  });

  it("returns a client for an active provider", () => {
    setProvidersForTests([makeProvider(commandcodeSeed())]);
    const client = getOpenAIClientForModel("cmd:deepseek/deepseek-v4-flash");
    expect(typeof client.chat.completions.create).toBe("function");
  });
});

describe("fetchProviderModels", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("namespaces generic catalog rows with the provider prefix", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ data: [
        { id: "deepseek/deepseek-v4-flash", name: "DeepSeek V4 Flash" },
        { id: "claude-sonnet-4-6" },
      ] }), { status: 200 }),
    ));
    const models = await fetchProviderModels(makeProvider(commandcodeSeed()));
    // Regression: without the prefix these bare ids routed to the
    // default-namespace provider (NanoGPT) and failed with "Model not found".
    expect(models.map((m) => m.id)).toEqual([
      "cmd:deepseek/deepseek-v4-flash",
      "cmd:claude-sonnet-4-6",
    ]);
    expect(models[0].source).toBe("commandcode");
    expect(models[0].displayName).toBe("DeepSeek V4 Flash");
  });

  it("leaves rows of a prefix-less provider unprefixed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ data: [{ id: "gpt-4o" }] }), { status: 200 }),
    ));
    const models = await fetchProviderModels(makeProvider(nanogptSeed()));
    expect(models.map((m) => m.id)).toEqual(["gpt-4o"]);
  });
});

describe("isZdrNoProvidersError", () => {
  it("detects the CommandCode 422 zdr error in all body shapes", () => {
    expect(isZdrNoProvidersError({ status: 422, error: { code: "cmd_zdr_no_providers" } })).toBe(true);
    expect(isZdrNoProvidersError({ status: 422, code: "cmd_zdr_no_providers" })).toBe(true);
    expect(isZdrNoProvidersError({ status: 422, message: "422 cmd_zdr_no_providers" })).toBe(true);
  });

  it("ignores unrelated errors", () => {
    expect(isZdrNoProvidersError({ status: 400, error: { code: "unsupported_model" } })).toBe(false);
    expect(isZdrNoProvidersError({ status: 422, error: { code: "something_else" } })).toBe(false);
    expect(isZdrNoProvidersError(new Error("boom"))).toBe(false);
  });
});

describe("validateProviderEntries (admin save path)", () => {
  const base = {
    id: "cmd",
    displayName: " CommandCode ",
    baseUrl: "https://api.commandcode.test/v1/",
    prefix: "cmd",
    apiKey: "k",
  };

  it("normalizes a valid list", () => {
    const result = validateProviderEntries([base]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entries[0].displayName).toBe("CommandCode");
    expect(result.entries[0].baseUrl).toBe("https://api.commandcode.test/v1");
    expect(result.entries[0].prefix).toBe("cmd:");
  });

  it("rejects duplicate ids", () => {
    const result = validateProviderEntries([base, { ...base, prefix: "other:" }]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/duplicate provider id/i);
  });

  it("rejects duplicate prefixes", () => {
    const result = validateProviderEntries([base, { ...base, id: "other" }]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/duplicate model prefix/i);
  });

  it("rejects a second prefix-less provider", () => {
    const first = { ...base, prefix: undefined };
    const second = { ...base, id: "second", prefix: undefined };
    const result = validateProviderEntries([first, second]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/only one provider may omit a prefix/i);
  });

  it("rejects the unsupported anthropic format and bad ids", () => {
    expect(validateProviderEntries([{ ...base, format: "anthropic" }]).ok).toBe(false);
    expect(validateProviderEntries([{ ...base, id: "bad id!" }]).ok).toBe(false);
    expect(validateProviderEntries("nope").ok).toBe(false);
  });
});

describe("normalizeDefaultModel (snapshot-backed wrapper)", () => {
  afterEach(() => {
    setProvidersForTests([]);
  });

  it("auto-prefixes with the single active provider's prefix", () => {
    setProvidersForTests([makeProvider(neuralwattSeed())]);
    expect(normalizeDefaultModel("kimi-k2.7-code-flex")).toBe("neuralwatt:kimi-k2.7-code-flex");
  });
});

describe("isAuthError", () => {
  it("treats 401 and invalid-key codes as auth failures", () => {
    expect(isAuthError({ status: 401 })).toBe(true);
    expect(isAuthError({ status: 403, code: "invalid_api_key" })).toBe(true);
    expect(isAuthError({ status: 400, message: "Incorrect API key provided" })).toBe(true);
  });

  it("does not treat entitlement 403s as auth failures", () => {
    expect(
      isAuthError({ status: 403, code: "feature_disabled", message: "this add-on is disabled on your plan" }),
    ).toBe(false);
  });
});

describe("describeCompletionError", () => {
  it("surfaces the provider's message for entitlement 403s", () => {
    const message = describeCompletionError({
      status: 403,
      code: "feature_disabled",
      message: "This add-on is disabled for your subscription.",
    });
    expect(message).toMatch(/disabled for your subscription/i);
  });

  it("still reports genuine auth failures as such", () => {
    expect(describeCompletionError({ status: 401 })).toMatch(/authentication failed/i);
    expect(describeCompletionError({ status: 403, message: "Forbidden" })).toMatch(/authentication failed/i);
  });

  it("maps 404 and 429 to their fixed messages", () => {
    expect(describeCompletionError({ status: 404 })).toMatch(/model not found/i);
    expect(describeCompletionError({ status: 429 })).toMatch(/rate limit/i);
  });
});
