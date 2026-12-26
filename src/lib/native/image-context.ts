/**
 * Model-aware image handling for the native inference gateway.
 *
 * The desktop app sends user content arrays that may include base64
 * `image_url` parts (computer-use screenshots, attached photos). Providers
 * differ in vision support, per-request image limits and context windows, and
 * a raw request body can be tens of MiB. This module:
 *
 *  - resolves model capabilities from the shared provider catalog (unknown
 *    models are assumed vision-capable with a conservative default limit),
 *  - strips image parts to a text placeholder for non-vision models,
 *  - keeps the newest images up to the provider `maxImages`,
 *  - drops the OLDEST images first when the model context is too small,
 *  - validates the remaining image URLs/formats/sizes,
 *  - estimates the request size including an approximate image contribution.
 */
import {
  NATIVE_INFERENCE_MAX_IMAGE_BYTES,
  NativeApiError,
  type NativeInferenceChatRequest,
  type NativeInferenceContentPart,
  type NativeInferenceMessage,
  type NativeInferenceTool,
} from "@native-protocol";
import {
  fetchModelCatalog,
  lookupCachedModel,
  normalizeDefaultModel,
} from "@/lib/providers";

export const DEFAULT_NATIVE_MAX_IMAGES = 6;
/** Upper bound for the characters an image contributes to the text budget. */
const MAX_IMAGE_CHAR_CONTRIBUTION = 250_000;
const CHARS_PER_TOKEN = 4;

export const IMAGE_OMITTED_UNSUPPORTED = "[Image omitted: model does not support images]";
export const IMAGE_OMITTED_LIMIT = "[Earlier image omitted: provider limit]";

/** Maximum data-URL/http URL length accepted for one image part. */
export const NATIVE_INFERENCE_MAX_IMAGE_URL_CHARS =
  Math.ceil((NATIVE_INFERENCE_MAX_IMAGE_BYTES * 4) / 3) + 512;

const DATA_IMAGE_RE = /^data:image\/(png|jpe?g|webp|gif);base64,/i;
const HTTP_URL_RE = /^https?:\/\//i;

export type NativeModelImageCapabilities = {
  supportsVision: boolean;
  maxImages: number;
  contextLength?: number;
};

/** Resolve image capabilities for a model id from the provider catalog. */
export async function resolveNativeModelImageCapabilities(
  modelId: string,
): Promise<NativeModelImageCapabilities> {
  const normalized = normalizeDefaultModel(modelId);
  const cached = lookupCachedModel(normalized) ?? lookupCachedModel(modelId);
  const info =
    cached ??
    (await fetchModelCatalog().catch(() => [])).find(
      (m) => m.id === normalized || m.id === modelId,
    );
  if (!info) {
    // Unknown model/catalog: assume vision-capable with a default limit rather
    // than silently stripping user images.
    return { supportsVision: true, maxImages: DEFAULT_NATIVE_MAX_IMAGES };
  }
  const supportsVision = info.supportsVision !== false;
  const maxImages =
    typeof info.maxImages === "number" && info.maxImages > 0
      ? Math.floor(info.maxImages)
      : DEFAULT_NATIVE_MAX_IMAGES;
  return {
    supportsVision,
    maxImages: supportsVision ? maxImages : 0,
    ...(info.contextLength && info.contextLength > 0
      ? { contextLength: info.contextLength }
      : {}),
  };
}

/** Approximate character contribution of one image part to the input budget. */
export function estimateImageCharacters(url: string): number {
  if (!url) return 0;
  return Math.min(url.length, MAX_IMAGE_CHAR_CONTRIBUTION);
}

function estimateMessageCharacters(message: NativeInferenceMessage): number {
  let chars = 0;
  if (typeof message.content === "string") {
    chars += message.content.length;
  } else {
    for (const part of message.content) {
      if (part.type === "text") chars += part.text.length;
      else if (part.type === "image_url") {
        chars += estimateImageCharacters(part.image_url.url);
      }
    }
  }
  if (message.tool_calls) {
    for (const call of message.tool_calls) {
      chars += call.function.name.length + call.function.arguments.length;
    }
  }
  return chars;
}

/** Estimate request input characters, including an approximate image cost. */
export function estimateInputCharacters(
  request: Pick<NativeInferenceChatRequest, "messages"> & {
    tools?: NativeInferenceTool[];
  },
): number {
  let chars = 0;
  for (const message of request.messages) chars += estimateMessageCharacters(message);
  for (const tool of request.tools ?? []) {
    chars +=
      (tool.function.description?.length ?? 0) +
      JSON.stringify(tool.function.parameters ?? {}).length;
  }
  return chars;
}

function validateImageFormat(url: string): void {
  const isDataImage = DATA_IMAGE_RE.test(url);
  const isHttp = HTTP_URL_RE.test(url);
  if (!isDataImage && !isHttp) {
    throw new NativeApiError(
      "unsupported_media",
      "Unsupported image URL format. Use an http(s) URL or a base64 data URL (png/jpeg/webp/gif).",
      400,
    );
  }
}

function validateImageSize(url: string): void {
  if (url.length > NATIVE_INFERENCE_MAX_IMAGE_URL_CHARS) {
    throw new NativeApiError(
      "payload_too_large",
      `Image URL exceeds the ${Math.ceil(NATIVE_INFERENCE_MAX_IMAGE_BYTES / (1024 * 1024))} MiB per-image cap.`,
      413,
    );
  }
  if (DATA_IMAGE_RE.test(url)) {
    const comma = url.indexOf(",");
    const base64 = comma >= 0 ? url.slice(comma + 1) : "";
    // Base64 length → decoded byte estimate; tolerate missing padding.
    const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
    const bytes = Math.floor((base64.length * 3) / 4) - padding;
    if (bytes > NATIVE_INFERENCE_MAX_IMAGE_BYTES) {
      throw new NativeApiError(
        "payload_too_large",
        `Image exceeds the ${NATIVE_INFERENCE_MAX_IMAGE_BYTES}-byte per-image cap.`,
        413,
      );
    }
  }
}

type ImageRef = {
  messageIndex: number;
  partIndex: number;
  url: string;
};

export type NativeImagePolicyResult = {
  messages: NativeInferenceMessage[];
  changed: boolean;
  totalImages: number;
  keptImages: number;
  omittedUnsupported: number;
  omittedForLimit: number;
  omittedForContext: number;
};

/**
 * Apply model-aware image pruning + validation to a message list. Returns a
 * new array only when a part changed; text and all other fields are preserved.
 */
export function applyNativeImagePolicy(input: {
  messages: NativeInferenceMessage[];
  supportsVision?: boolean;
  maxImages?: number;
  contextLength?: number;
  tools?: NativeInferenceTool[];
}): NativeImagePolicyResult {
  const messages: NativeInferenceMessage[] = input.messages.map((message) =>
    typeof message.content === "string"
      ? message
      : {
          ...message,
          content: message.content.map((part) => ({ ...part })),
        },
  );

  const refs: ImageRef[] = [];
  messages.forEach((message, messageIndex) => {
    if (typeof message.content === "string") return;
    message.content.forEach((part, partIndex) => {
      if (part.type !== "image_url") return;
      if (message.role !== "user") {
        throw new NativeApiError(
          "payload_invalid",
          "Image parts are only allowed in user messages.",
          400,
        );
      }
      validateImageFormat(part.image_url.url);
      refs.push({ messageIndex, partIndex, url: part.image_url.url });
    });
  });

  if (refs.length === 0) {
    return {
      messages,
      changed: false,
      totalImages: 0,
      keptImages: 0,
      omittedUnsupported: 0,
      omittedForLimit: 0,
      omittedForContext: 0,
    };
  }

  const replacePart = (ref: ImageRef, placeholder: string) => {
    const message = messages[ref.messageIndex]!;
    if (typeof message.content === "string") return;
    const replacement: NativeInferenceContentPart = { type: "text", text: placeholder };
    message.content[ref.partIndex] = replacement;
  };

  if (input.supportsVision === false) {
    for (const ref of refs) replacePart(ref, IMAGE_OMITTED_UNSUPPORTED);
    return {
      messages,
      changed: true,
      totalImages: refs.length,
      keptImages: 0,
      omittedUnsupported: refs.length,
      omittedForLimit: 0,
      omittedForContext: 0,
    };
  }

  const maxImages =
    typeof input.maxImages === "number" && input.maxImages > 0
      ? Math.floor(input.maxImages)
      : DEFAULT_NATIVE_MAX_IMAGES;
  const active = new Set<ImageRef>(refs);
  let omittedForLimit = 0;
  let omittedForContext = 0;

  // Provider limit: keep the most recent images, replace the oldest first.
  while (active.size > maxImages) {
    const oldest = refs.find((ref) => active.has(ref));
    if (!oldest) break;
    active.delete(oldest);
    replacePart(oldest, IMAGE_OMITTED_LIMIT);
    omittedForLimit++;
  }

  // Context budget: estimate tokens ≈ chars / 4, including the approximate
  // image contribution. Drop oldest images one at a time until the request fits
  // (all text is preserved; the latest image is only dropped if it still
  // cannot fit).
  if (input.contextLength && input.contextLength > 0) {
    const budgetChars = Math.floor(input.contextLength * CHARS_PER_TOKEN);
    let chars = estimateInputCharacters({ messages, ...(input.tools ? { tools: input.tools } : {}) });
    while (chars > budgetChars && active.size > 0) {
      const oldest = refs.find((ref) => active.has(ref));
      if (!oldest) break;
      active.delete(oldest);
      replacePart(oldest, IMAGE_OMITTED_LIMIT);
      chars -= estimateImageCharacters(oldest.url);
      chars += estimateImageCharacters(IMAGE_OMITTED_LIMIT);
      omittedForContext++;
    }
  }

  // Validate size/format of every image that will actually be sent.
  for (const ref of active) validateImageSize(ref.url);

  return {
    messages,
    changed: omittedForLimit > 0 || omittedForContext > 0,
    totalImages: refs.length,
    keptImages: active.size,
    omittedUnsupported: 0,
    omittedForLimit,
    omittedForContext,
  };
}
