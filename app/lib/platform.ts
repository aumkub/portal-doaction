import type { ClientPlatform } from "~/types";

export const PLATFORMS: { value: ClientPlatform; label: string }[] = [
  { value: "wordpress", label: "WordPress" },
  { value: "nextjs", label: "Next.js / React" },
  { value: "static", label: "HTML / Static" },
  { value: "shopify", label: "Shopify" },
  { value: "wix", label: "Wix / Webflow / Squarespace" },
  { value: "other", label: "อื่น ๆ" },
];

export function parsePlatform(v: unknown): ClientPlatform {
  return PLATFORMS.some((p) => p.value === v) ? (v as ClientPlatform) : "wordpress";
}

export function platformLabel(v: string | null | undefined): string {
  return PLATFORMS.find((p) => p.value === v)?.label ?? "WordPress";
}

/** Site care (Do Action: Care plugin, remote updates, plugin backups) applies only to WordPress. */
export function usesCarePlugin(c: { platform?: string | null }): boolean {
  return (c.platform ?? "wordpress") === "wordpress";
}
