/**
 * Persisted user settings. Keys, defaults, and the one-time migration from the
 * legacy `lassoFormat` key live here so no other module knows storage names.
 */

import { browser } from "wxt/browser";
import { storage } from "wxt/utils/storage";

export type ImageFormat = "png" | "jpeg" | "webp";

export type InsetPx = 0 | 8 | 16 | 24;

export const FORMAT_VALUES: readonly ImageFormat[] = ["png", "jpeg", "webp"];

export const INSET_VALUES: readonly InsetPx[] = [0, 8, 16, 24];

const FORMAT_KEY = "local:format";
const INSET_KEY = "local:insetPx";
const LEGACY_FORMAT_KEY = "lassoFormat";

export const isImageFormat = (value: unknown): value is ImageFormat =>
  typeof value === "string" && FORMAT_VALUES.some((format) => format === value);

export const isInsetPx = (value: unknown): value is InsetPx =>
  typeof value === "number" && INSET_VALUES.some((inset) => inset === value);

export const formatSetting = storage.defineItem<ImageFormat>(FORMAT_KEY, {
  fallback: "png",
});

export const insetSetting = storage.defineItem<InsetPx>(INSET_KEY, {
  fallback: 0,
});

/**
 * Moves a valid legacy `lassoFormat` value to the v2 key exactly once.
 *
 * Migration is best effort: private windows, a suspended service worker, or a
 * racing write can make storage unavailable, and a later call retries safely.
 * The new key always wins when both keys exist.
 */
export const migrateLegacySettings = async (): Promise<void> => {
  try {
    const legacy = await browser.storage.local.get(LEGACY_FORMAT_KEY);
    const legacyFormat: unknown = legacy[LEGACY_FORMAT_KEY];
    if (!isImageFormat(legacyFormat)) {
      if (legacyFormat !== undefined) {
        await browser.storage.local.remove(LEGACY_FORMAT_KEY);
      }
      return;
    }

    const storedFormat = await storage.getItem<ImageFormat>(FORMAT_KEY);
    if (storedFormat === null) {
      await formatSetting.setValue(legacyFormat);
    }
    await browser.storage.local.remove(LEGACY_FORMAT_KEY);
  } catch {
    // Storage can be unavailable; the next call retries the migration.
  }
};
