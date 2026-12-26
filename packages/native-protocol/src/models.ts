/** Model catalog DTOs (GET /api/native/v1/models). */

export type NativeModelCapabilities = {
  vision: boolean;
  tools: boolean;
  jsonMode: boolean;
  reasoning: boolean;
  reasoningEffort: boolean;
  streaming: boolean;
  parallelTools: boolean;
};

export type NativeModelInfo = {
  id: string;
  displayName: string;
  provider?: string;
  source?: string;
  contextLength?: number;
  maxOutputTokens?: number;
  maxImages?: number;
  wireFormat?: "openai" | "anthropic";
  capabilities: NativeModelCapabilities;
  inputPricePerMillion?: number;
  outputPricePerMillion?: number;
  cachedInputPricePerMillion?: number | null;
  pricingTbd?: boolean;
  deprecated?: boolean;
  description?: string | null;
};

export type NativeProviderMeta = {
  id: string;
  displayName: string;
  isDefault: boolean;
};

export type NativeModelsResponse = {
  models: NativeModelInfo[];
  providers: NativeProviderMeta[];
  defaultModel: string;
  cachedAt: number | null;
};
