import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { env } from "@/lib/env";

import {
  buildResolvedProviders,
  createAnthropicCompatClient,
  defaultNamespaceProviderFor,
  describeCompletionError,
  fetchAllModels,
  fetchProviderModels,
  getOpenAIClientForModel,
  getProviderBehaviors,
  hasModelBehaviorWith,
  isAuthError,
  isModelAllowedForViewerWith,
  isProviderAllowedForViewer,
  isZdrNoProvidersError,
  listProviders,
  matchModelFormatOverride,
  normalizeDefaultModel,
  normalizeModelIdFor,
  requireProviderForModel,
  resolveApiModelIdFor,
  resolveProviderWireFormat,
  resolveProviderWith,
  setProvidersForTests,
  toAnthropicMessages,
  toAnthropicRequest,
  toAnthropicTools,
  validateProviderEntries,
  wireFormatFromEndpoints,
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
    enabled: config.enabled !== false,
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

  it("keeps anthropic-format entries and their per-model overrides", () => {
    const anthropic = {
      ...commandcodeSeed(),
      format: "anthropic" as const,
      modelFormats: { "deepseek/*": "openai" as const },
    };
    const resolved = buildResolvedProviders([anthropic], [nanogptSeed()]);
    expect(resolved.map((p) => p.config.id)).toEqual(["commandcode", "nanogpt"]);
    expect(resolved[0].config.format).toBe("anthropic");
    expect(resolved[0].config.modelFormats).toEqual({ "deepseek/*": "openai" });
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

  it("defaults enabled to true and keeps active as key presence when disabled", () => {
    const resolved = buildResolvedProviders(
      [
        { ...nanogptSeed(), enabled: false },
        neuralwattSeed(),
      ],
      [],
    );
    expect(resolved[0].enabled).toBe(false);
    expect(resolved[0].active).toBe(true);
    expect(resolved[1].enabled).toBe(true);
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

  it("excludes globally disabled providers from single-provider auto-prefixing", () => {
    const disabledOnly = [
      makeProvider({ ...neuralwattSeed(), enabled: false }),
    ];
    expect(normalizeModelIdFor(disabledOnly, "kimi")).toBe("kimi");

    const oneEnabled = [
      makeProvider({ ...neuralwattSeed(), enabled: false }),
      makeProvider(commandcodeSeed()),
    ];
    expect(normalizeModelIdFor(oneEnabled, "deepseek")).toBe("cmd:deepseek");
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

  it("ignores globally disabled providers as default namespace", () => {
    const disabledDefault = [
      makeProvider({ ...nanogptSeed(), enabled: false }),
      makeProvider(neuralwattSeed()),
    ];
    expect(defaultNamespaceProviderFor(disabledDefault)?.config.id).toBe("neuralwatt");
    expect(
      defaultNamespaceProviderFor([
        makeProvider({ ...nanogptSeed(), enabled: false }),
      ]),
    ).toBeNull();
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

  it("hides admin-only providers from non-admin viewers", () => {
    setProvidersForTests([
      makeProvider({ ...nanogptSeed(), adminOnly: true }),
      makeProvider(neuralwattSeed()),
    ]);
    expect(listProviders(true).map((p) => p.id)).toEqual(["nanogpt", "neuralwatt"]);
    expect(listProviders(false).map((p) => p.id)).toEqual(["neuralwatt"]);
  });

  it("hides globally disabled providers from admins and non-admins", () => {
    setProvidersForTests([
      makeProvider({ ...nanogptSeed(), enabled: false }),
      makeProvider(neuralwattSeed()),
    ]);
    expect(listProviders(true).map((p) => p.id)).toEqual(["neuralwatt"]);
    expect(listProviders(false).map((p) => p.id)).toEqual(["neuralwatt"]);
  });
});

describe("admin-only provider visibility", () => {
  const providers = [
    makeProvider(nanogptSeed()),
    makeProvider({ ...commandcodeSeed(), adminOnly: true }),
  ];

  it("blocks prefixed models of admin-only providers for non-admins", () => {
    expect(isModelAllowedForViewerWith(providers, "cmd:deepseek/deepseek-v4-flash", false)).toBe(false);
    expect(isModelAllowedForViewerWith(providers, "cmd:deepseek/deepseek-v4-flash", true)).toBe(true);
  });

  it("blocks bare models when the default namespace is admin-only", () => {
    const adminBare = [
      makeProvider({ ...nanogptSeed(), adminOnly: true }),
      makeProvider(neuralwattSeed()),
    ];
    expect(isModelAllowedForViewerWith(adminBare, "gpt-4o", false)).toBe(false);
    expect(isModelAllowedForViewerWith(adminBare, "neuralwatt:kimi", false)).toBe(true);
  });

  it("allows models from shared providers", () => {
    expect(isModelAllowedForViewerWith(providers, "gpt-4o", false)).toBe(true);
  });
});

describe("global provider deactivation", () => {
  it("rejects disabled provider routes for admins and non-admins", () => {
    const providers = [
      makeProvider({ ...nanogptSeed(), enabled: false }),
      makeProvider(commandcodeSeed()),
    ];
    expect(
      isModelAllowedForViewerWith(providers, "cmd:deepseek/deepseek-v4-flash", true),
    ).toBe(true);
    const disabledCmd = [
      makeProvider(nanogptSeed()),
      makeProvider({ ...commandcodeSeed(), enabled: false }),
    ];
    expect(
      isModelAllowedForViewerWith(disabledCmd, "cmd:deepseek/deepseek-v4-flash", true),
    ).toBe(false);
    expect(
      isModelAllowedForViewerWith(disabledCmd, "cmd:deepseek/deepseek-v4-flash", false),
    ).toBe(false);
  });

  it("keeps unknown/unroutable model ids allowed for backwards compatibility", () => {
    const disabledOnly = [
      makeProvider({ ...nanogptSeed(), enabled: false }),
    ];
    expect(isModelAllowedForViewerWith(disabledOnly, "some-bare-model", true)).toBe(true);
    expect(isModelAllowedForViewerWith(disabledOnly, "some-bare-model", false)).toBe(true);
  });

  it("isProviderAllowedForViewer treats disabled as unusable for admins", () => {
    expect(
      isProviderAllowedForViewer(makeProvider({ ...nanogptSeed(), enabled: false }), true),
    ).toBe(false);
    expect(isProviderAllowedForViewer(makeProvider(nanogptSeed()), true)).toBe(true);
  });

  it("requires an enabled provider even when an API key exists", () => {
    setProvidersForTests([
      makeProvider({ ...commandcodeSeed(), enabled: false }),
    ]);
    expect(() => requireProviderForModel("cmd:model")).toThrow(/disabled/i);
    expect(() => getOpenAIClientForModel("cmd:model")).toThrow(/disabled/i);
    setProvidersForTests([]);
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

  it("returns an empty list for a globally disabled provider without fetching", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const models = await fetchProviderModels(
      makeProvider({ ...commandcodeSeed(), enabled: false }),
    );
    expect(models).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("fetchAllModels default fallback guard", () => {
  afterEach(() => {
    setProvidersForTests([]);
    vi.unstubAllGlobals();
  });

  it("does not leak a disabled provider's configured default as a placeholder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "providers-test-"));
    const file = join(dir, "providers.json");
    await writeFile(
      file,
      JSON.stringify({
        providers: [
          {
            id: "nanogpt",
            displayName: "NanoGPT",
            baseUrl: "https://nano-gpt.test/v1",
            apiKey: "ng-key",
            enabled: false,
          },
        ],
      }),
    );
    const previous = env.PROVIDERS_CONFIG_PATH;
    env.PROVIDERS_CONFIG_PATH = file;
    try {
      await expect(fetchAllModels(undefined, { isAdmin: true })).resolves.toEqual([]);
      await expect(fetchAllModels(undefined, { isAdmin: false })).resolves.toEqual([]);
    } finally {
      if (previous === undefined) delete env.PROVIDERS_CONFIG_PATH;
      else env.PROVIDERS_CONFIG_PATH = previous;
      await rm(dir, { recursive: true, force: true });
    }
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

  it("rejects invalid ids and model format values", () => {
    expect(validateProviderEntries([{ ...base, id: "bad id!" }]).ok).toBe(false);
    expect(
      validateProviderEntries([{ ...base, modelFormats: { "claude-*": "bogus" } }]).ok,
    ).toBe(false);
    expect(validateProviderEntries("nope").ok).toBe(false);
  });

  it("accepts the Anthropic wire format and normalizes model overrides", () => {
    const result = validateProviderEntries([
      {
        ...base,
        format: "anthropic",
        modelFormats: { " claude-* ": "anthropic", "deepseek/*": "openai" },
      },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entries[0].format).toBe("anthropic");
    expect(result.entries[0].modelFormats).toEqual({
      "claude-*": "anthropic",
      "deepseek/*": "openai",
    });
  });

  it("persists the admin-only flag and drops an explicit false", () => {
    const adminOnly = validateProviderEntries([{ ...base, adminOnly: true }]);
    expect(adminOnly.ok).toBe(true);
    if (!adminOnly.ok) return;
    expect(adminOnly.entries[0].adminOnly).toBe(true);

    const shared = validateProviderEntries([{ ...base, adminOnly: false }]);
    expect(shared.ok).toBe(true);
    if (!shared.ok) return;
    expect(shared.entries[0].adminOnly).toBeUndefined();
  });

  it("persists enabled:false compactly and omits the default/true value", () => {
    const disabled = validateProviderEntries([{ ...base, enabled: false }]);
    expect(disabled.ok).toBe(true);
    if (!disabled.ok) return;
    expect(disabled.entries[0].enabled).toBe(false);

    const enabled = validateProviderEntries([{ ...base, enabled: true }]);
    expect(enabled.ok).toBe(true);
    if (!enabled.ok) return;
    expect(enabled.entries[0].enabled).toBeUndefined();

    const omitted = validateProviderEntries([base]);
    expect(omitted.ok).toBe(true);
    if (!omitted.ok) return;
    expect(omitted.entries[0].enabled).toBeUndefined();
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

describe("wire format resolution", () => {
  it("reads CommandCode-style supported_endpoints metadata", () => {
    expect(wireFormatFromEndpoints(["/messages"])).toBe("anthropic");
    expect(wireFormatFromEndpoints(["/chat/completions", "/responses"])).toBe("openai");
    expect(wireFormatFromEndpoints(["/messages", "/chat/completions"])).toBeUndefined();
    expect(wireFormatFromEndpoints(undefined)).toBeUndefined();
  });

  it("matches exact ids before globs, and longer globs first", () => {
    const provider = makeProvider({
      ...commandcodeSeed(),
      modelFormats: {
        "claude-*": "anthropic",
        "claude-sonnet-*": "anthropic",
        "deepseek/*": "openai",
        "claude-sonnet-4-6": "openai",
      },
    });
    expect(matchModelFormatOverride(provider, "claude-sonnet-4-6")).toBe("openai");
    expect(matchModelFormatOverride(provider, "claude-opus-5")).toBe("anthropic");
    expect(matchModelFormatOverride(provider, "deepseek/deepseek-v4-flash")).toBe("openai");
    expect(matchModelFormatOverride(provider, "gpt-5.5")).toBeUndefined();
  });

  it("defaults to the provider format when no override matches", () => {
    const mixed = makeProvider(commandcodeSeed());
    expect(resolveProviderWireFormat(mixed, "claude-opus-5")).toBe("openai");
    const dedicated = makeProvider({ ...commandcodeSeed(), format: "anthropic" });
    expect(resolveProviderWireFormat(dedicated, "claude-opus-5")).toBe("anthropic");
    expect(resolveProviderWireFormat(dedicated, "gpt-5.5")).toBe("anthropic");
  });

  it("annotates catalog rows from supported_endpoints", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ data: [
        { id: "claude-sonnet-4-6", supported_endpoints: ["/messages"] },
        { id: "deepseek/deepseek-v4-flash", supported_endpoints: ["/chat/completions", "/responses"] },
        { id: "gpt-5.5" },
      ] }), { status: 200 }),
    ));
    const models = await fetchProviderModels(makeProvider(commandcodeSeed()));
    expect(models.map((m) => [m.id, m.wireFormat])).toEqual([
      ["cmd:claude-sonnet-4-6", "anthropic"],
      ["cmd:deepseek/deepseek-v4-flash", "openai"],
      ["cmd:gpt-5.5", undefined],
    ]);
    vi.unstubAllGlobals();
  });
});

describe("Anthropic Messages adapter", () => {
  const provider = () => makeProvider({ ...commandcodeSeed(), format: "anthropic" });

  it("converts system, tool round-trips, and unresolved tool calls", () => {
    const converted = toAnthropicMessages([
      { role: "system", content: "You are helpful." },
      { role: "user", content: "Read a file" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "t1", type: "function", function: { name: "file_read", arguments: '{"path":"a.txt"}' } },
          { id: "t2", type: "function", function: { name: "file_read", arguments: '{"path":"b.txt"}' } },
        ],
      },
      { role: "tool", tool_call_id: "t1", content: "A" },
    ]);
    expect(converted.system).toBe("You are helpful.");
    expect(converted.messages[0]).toEqual({ role: "user", content: [{ type: "text", text: "Read a file" }] });
    expect(converted.messages[1]).toEqual({
      role: "assistant",
      content: [
        { type: "tool_use", id: "t1", name: "file_read", input: { path: "a.txt" } },
        { type: "tool_use", id: "t2", name: "file_read", input: { path: "b.txt" } },
      ],
    });
    // t2 had no result: a synthetic error result is injected so the API accepts
    // the conversation instead of rejecting an unmatched tool_use.
    expect(converted.messages[2]).toEqual({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "t1", content: "A" },
        {
          type: "tool_result",
          tool_use_id: "t2",
          content: "Tool call was not executed (the run stopped before a result was produced).",
          is_error: true,
        },
      ],
    });
  });

  it("converts data-URL images and OpenAI tools/tool_choice", () => {
    const converted = toAnthropicMessages([
      {
        role: "user",
        content: [
          { type: "text", text: "describe" },
          { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
        ],
      },
    ]);
    expect(converted.messages[0].content).toEqual([
      { type: "text", text: "describe" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } },
    ]);

    const tools = toAnthropicTools([
      { type: "function", function: { name: "web_fetch", description: "fetch", parameters: { type: "object" } } },
    ]);
    expect(tools).toEqual([{ name: "web_fetch", description: "fetch", input_schema: { type: "object" } }]);

    const request = toAnthropicRequest(
      {
        model: "claude-x",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "t" } }],
        tool_choice: "required",
        max_tokens: 128,
      },
      "claude-x",
    );
    expect(request.max_tokens).toBe(128);
    expect(request.tools?.[0].input_schema).toEqual({ type: "object", properties: {} });
    expect(request.tool_choice).toEqual({ type: "any" });
  });

  it("translates non-streaming responses to the OpenAI shape", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({
        id: "msg_1",
        model: "claude-x",
        content: [
          { type: "text", text: "hello" },
          { type: "tool_use", id: "tu_1", name: "file_read", input: { path: "a" } },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3 },
      }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = createAnthropicCompatClient(provider());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const response = await (client.chat.completions.create as any)({
      model: "claude-x",
      messages: [{ role: "system", content: "sys" }, { role: "user", content: "hi" }],
      max_tokens: 64,
    });

    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("https://commandcode.test/provider/v1/messages");
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.system).toBe("sys");
    expect(body.max_tokens).toBe(64);
    expect(response.choices[0].message.content).toBe("hello");
    expect(response.choices[0].message.tool_calls[0].function).toEqual({
      name: "file_read",
      arguments: '{"path":"a"}',
    });
    expect(response.choices[0].finish_reason).toBe("tool_calls");
    expect(response.usage).toEqual({
      prompt_tokens: 13,
      completion_tokens: 5,
      total_tokens: 18,
      prompt_tokens_details: { cached_tokens: 3 },
    });
    vi.unstubAllGlobals();
  });

  it("translates the Messages SSE stream (text, thinking, tool calls, usage)", async () => {
    const events = [
      ["message_start", { type: "message_start", message: { model: "claude-x", usage: { input_tokens: 11, cache_read_input_tokens: 4 } } }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "plan" } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["content_block_start", { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hi" } }],
      ["content_block_stop", { type: "content_block_stop", index: 1 }],
      ["content_block_start", { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "tu_1", name: "file_read" } }],
      ["content_block_delta", { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"path":' } }],
      ["content_block_delta", { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '"a"}' } }],
      ["content_block_stop", { type: "content_block_stop", index: 2 }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } }],
      ["message_stop", { type: "message_stop" }],
    ] as const;
    const sse = events
      .map(([event, payload]) => `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)
      .join("");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(sse, { status: 200 })));

    const client = createAnthropicCompatClient(provider());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const stream = await (client.chat.completions.create as any)({
      model: "claude-x",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    });

    let content = "";
    let reasoning = "";
    let toolArgs = "";
    let toolName = "";
    let finishReason: string | undefined;
    let usage: { prompt_tokens?: number; completion_tokens?: number } | undefined;
    for await (const chunk of stream) {
      const choice = chunk.choices?.[0];
      if (choice?.delta?.content) content += choice.delta.content;
      if (choice?.delta?.reasoning) reasoning += choice.delta.reasoning;
      const call = choice?.delta?.tool_calls?.[0];
      if (call) {
        toolName = call.function?.name ?? toolName;
        toolArgs += call.function?.arguments ?? "";
      }
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      if (chunk.usage?.completion_tokens) usage = chunk.usage;
    }

    expect(content).toBe("Hi");
    expect(reasoning).toBe("plan");
    expect(toolName).toBe("file_read");
    expect(toolArgs).toBe('{"path":"a"}');
    expect(finishReason).toBe("tool_calls");
    expect(usage).toMatchObject({ prompt_tokens: 15, completion_tokens: 7 });
    vi.unstubAllGlobals();
  });
});

