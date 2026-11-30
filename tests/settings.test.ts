import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";

import {
  FORMAT_VALUES,
  INSET_VALUES,
  formatSetting,
  insetSetting,
  isImageFormat,
  isInsetPx,
  migrateLegacySettings,
} from "../src/settings";

describe("settings", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    fakeBrowser.reset();
  });

  it("defines the format and inset defaults", async () => {
    await expect(formatSetting.getValue()).resolves.toBe("png");
    await expect(insetSetting.getValue()).resolves.toBe(0);
    expect(formatSetting.key).toBe("local:format");
    expect(insetSetting.key).toBe("local:insetPx");
  });

  it("exports the selectable values in order", () => {
    expect(FORMAT_VALUES).toStrictEqual(["png", "jpeg", "webp"]);
    expect(INSET_VALUES).toStrictEqual([0, 8, 16, 24]);
  });

  it("validates image format values", () => {
    expect(isImageFormat("png")).toBeTruthy();
    expect(isImageFormat("jpeg")).toBeTruthy();
    expect(isImageFormat("webp")).toBeTruthy();
    expect(isImageFormat("gif")).toBeFalsy();
    expect(isImageFormat(1)).toBeFalsy();
  });

  it("validates inset values", () => {
    expect(isInsetPx(0)).toBeTruthy();
    expect(isInsetPx(24)).toBeTruthy();
    expect(isInsetPx(7)).toBeFalsy();
    expect(isInsetPx("8")).toBeFalsy();
  });

  it("migrates a legacy jpeg setting exactly once", async () => {
    await fakeBrowser.storage.local.set({ lassoFormat: "jpeg" });
    const setFormat = vi.spyOn(formatSetting, "setValue");

    await migrateLegacySettings();
    await migrateLegacySettings();

    await expect(formatSetting.getValue()).resolves.toBe("jpeg");
    expect(setFormat).toHaveBeenCalledOnce();
    const legacy = await fakeBrowser.storage.local.get("lassoFormat");
    expect(legacy.lassoFormat).toBeUndefined();
  });

  it("keeps an existing v2 format when legacy data appears", async () => {
    await formatSetting.setValue("webp");
    await fakeBrowser.storage.local.set({ lassoFormat: "jpeg" });
    const setFormat = vi.spyOn(formatSetting, "setValue");

    await migrateLegacySettings();

    await expect(formatSetting.getValue()).resolves.toBe("webp");
    expect(setFormat).not.toHaveBeenCalled();
    const legacy = await fakeBrowser.storage.local.get("lassoFormat");
    expect(legacy.lassoFormat).toBeUndefined();
  });

  it("ignores an invalid legacy format", async () => {
    await fakeBrowser.storage.local.set({ lassoFormat: "gif" });
    const setFormat = vi.spyOn(formatSetting, "setValue");

    await migrateLegacySettings();

    await expect(formatSetting.getValue()).resolves.toBe("png");
    expect(setFormat).not.toHaveBeenCalled();
    const legacy = await fakeBrowser.storage.local.get("lassoFormat");
    expect(legacy.lassoFormat).toBeUndefined();
  });

  it("does nothing when legacy storage is empty", async () => {
    const setFormat = vi.spyOn(formatSetting, "setValue");

    await migrateLegacySettings();

    expect(setFormat).not.toHaveBeenCalled();
  });

  it("resolves when reading storage fails", async () => {
    vi.spyOn(fakeBrowser.storage.local, "get").mockRejectedValue(
      new Error("storage unavailable")
    );

    await expect(migrateLegacySettings()).resolves.toBeUndefined();
  });

  it("leaves the legacy value when writing fails", async () => {
    await fakeBrowser.storage.local.set({ lassoFormat: "jpeg" });
    vi.spyOn(formatSetting, "setValue").mockRejectedValue(
      new Error("quota exceeded")
    );

    await expect(migrateLegacySettings()).resolves.toBeUndefined();
    const legacy = await fakeBrowser.storage.local.get("lassoFormat");
    expect(legacy.lassoFormat).toBe("jpeg");
  });
});
