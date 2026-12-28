export type UiStyleId = "minimal" | "classic" | "glass" | "compact" | "editorial";

export type UiStyleMeta = {
  id: UiStyleId;
  name: string;
  tagline: string;
  detail: string;
};

export const UI_STYLES: UiStyleMeta[] = [
  {
    id: "minimal",
    name: "Minimal",
    tagline: "Quiet & focused",
    detail: "Borderless transcript, generous spacing and a calm composer.",
  },
  {
    id: "classic",
    name: "Classic",
    tagline: "Original layout",
    detail: "The original AgentChat density, cards and teal chrome.",
  },
  {
    id: "glass",
    name: "Aurora Glass",
    tagline: "Soft & luminous",
    detail: "Frosted panels, rounded corners and ambient gradients.",
  },
  {
    id: "compact",
    name: "Compact",
    tagline: "Maximum density",
    detail: "Tighter type, sharper corners and mono details for power users.",
  },
  {
    id: "editorial",
    name: "Editorial",
    tagline: "Warm & readable",
    detail: "Warm palette, centered reading column and expressive type.",
  },
];

export function normalizeUiStyle(value: unknown): UiStyleId {
  return UI_STYLES.some((style) => style.id === value) ? (value as UiStyleId) : "minimal";
}
