import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";

const ROOT = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const WXT_BIN = path.join(ROOT, "node_modules", ".bin", "wxt");
const BUILD_TIMEOUT_MS = 180_000;
const BUILD_ALL_TIMEOUT_MS = 600_000;
const MANIFEST_VERSION = 3;
const POPUP_PATH = "popup.html";
const COMMAND_NAME = "open-preview";
const CHROME_MINIMUM_VERSION = "120";
const FIREFOX_MINIMUM_VERSION = "128.0";
const FIREFOX_ID = "lasso@prathamdby";
const FORBIDDEN_KEYS = [
  "debugger",
  "optional_permissions",
  "host_permissions",
  "content_scripts",
  "web_accessible_resources",
  "alarms",
] as const;

interface GeckoFloor {
  readonly dataCollection: readonly string[] | null;
  readonly id: string | null;
  readonly strictMinVersion: string | null;
}

interface VersionFloor {
  readonly gecko: GeckoFloor | null;
  readonly minimumChrome: string | null;
}

interface ManifestTarget {
  readonly args: readonly string[];
  readonly browser: "chrome" | "firefox" | "safari";
  readonly output: string;
  readonly permissions: readonly string[];
  readonly suggestedKey: Readonly<Record<string, string>>;
  readonly versionFloor: VersionFloor;
}

const TARGETS: ManifestTarget[] = [
  {
    args: ["build", "-b", "chrome"],
    browser: "chrome",
    output: ".output/chrome-mv3",
    permissions: [
      "activeTab",
      "clipboardWrite",
      "downloads",
      "offscreen",
      "scripting",
      "storage",
    ],
    suggestedKey: { default: "Ctrl+Shift+S", mac: "Command+Shift+S" },
    versionFloor: {
      gecko: null,
      minimumChrome: CHROME_MINIMUM_VERSION,
    },
  },
  {
    args: ["build", "-b", "firefox", "--mv3"],
    browser: "firefox",
    output: ".output/firefox-mv3",
    permissions: [
      "activeTab",
      "clipboardWrite",
      "downloads",
      "scripting",
      "storage",
    ],
    suggestedKey: { default: "Alt+Shift+S", mac: "Alt+Shift+S" },
    versionFloor: {
      gecko: {
        dataCollection: ["none"],
        id: FIREFOX_ID,
        strictMinVersion: FIREFOX_MINIMUM_VERSION,
      },
      minimumChrome: null,
    },
  },
  {
    args: ["build", "-b", "safari", "--mv3"],
    browser: "safari",
    output: ".output/safari-mv3",
    permissions: ["activeTab", "clipboardWrite", "scripting", "storage"],
    suggestedKey: { default: "Ctrl+Shift+S", mac: "Command+Shift+S" },
    versionFloor: {
      gecko: null,
      minimumChrome: null,
    },
  },
];

const buildTarget = (target: ManifestTarget): void => {
  rmSync(path.join(ROOT, target.output), { force: true, recursive: true });

  try {
    execFileSync(WXT_BIN, target.args, {
      cwd: ROOT,
      encoding: "utf-8",
      env: { ...process.env, CI: "1" },
      stdio: "pipe",
      timeout: BUILD_TIMEOUT_MS,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown error";
    throw new Error(`wxt build failed for ${target.browser}: ${message}`, {
      cause: error,
    });
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asRecord = (value: unknown, label: string): Record<string, unknown> => {
  if (!isRecord(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value;
};

const optionalRecord = (
  record: Record<string, unknown>,
  key: string,
  label: string
): Record<string, unknown> | null => {
  const value = record[key];
  if (value === undefined) {
    return null;
  }
  return asRecord(value, label);
};

const requireRecord = (
  record: Record<string, unknown>,
  key: string,
  label: string
): Record<string, unknown> => {
  const value = record[key];
  if (value === undefined) {
    throw new TypeError(`${label} is missing`);
  }
  return asRecord(value, label);
};

const optionalString = (
  record: Record<string, unknown>,
  key: string,
  label: string
): string | null => {
  const value = record[key];
  if (value === undefined) {
    return null;
  }
  if (typeof value !== "string") {
    throw new TypeError(`${label} must be a string`);
  }
  return value;
};

const optionalStringArray = (
  record: Record<string, unknown>,
  key: string,
  label: string
): readonly string[] | null => {
  const value = record[key];
  if (value === undefined) {
    return null;
  }
  if (
    !Array.isArray(value) ||
    !value.every((item: unknown) => typeof item === "string")
  ) {
    throw new TypeError(`${label} must be a string array`);
  }
  return value;
};

const requiredStringArray = (
  record: Record<string, unknown>,
  key: string,
  label: string
): readonly string[] => {
  const value = optionalStringArray(record, key, label);
  if (value === null) {
    throw new TypeError(`${label} is missing`);
  }
  return value;
};

const readManifest = (target: ManifestTarget): Record<string, unknown> => {
  const file = path.join(ROOT, target.output, "manifest.json");
  const text = readFileSync(file, "utf-8");
  return asRecord(JSON.parse(text), `${target.browser} manifest`);
};

const readVersionFloor = (manifest: Record<string, unknown>): VersionFloor => {
  const minimumChrome = optionalString(
    manifest,
    "minimum_chrome_version",
    "minimum_chrome_version"
  );
  const settings = optionalRecord(
    manifest,
    "browser_specific_settings",
    "browser_specific_settings"
  );
  const gecko =
    settings === null
      ? null
      : optionalRecord(settings, "gecko", "browser_specific_settings.gecko");

  if (gecko === null) {
    return { gecko: null, minimumChrome };
  }

  const dataPermissions = optionalRecord(
    gecko,
    "data_collection_permissions",
    "gecko.data_collection_permissions"
  );

  return {
    gecko: {
      dataCollection:
        dataPermissions === null
          ? null
          : optionalStringArray(
              dataPermissions,
              "required",
              "gecko.data_collection_permissions.required"
            ),
      id: optionalString(gecko, "id", "gecko.id"),
      strictMinVersion: optionalString(
        gecko,
        "strict_min_version",
        "gecko.strict_min_version"
      ),
    },
    minimumChrome,
  };
};

const readSuggestedKey = (
  manifest: Record<string, unknown>
): Record<string, unknown> => {
  const commands = requireRecord(manifest, "commands", "commands");
  const command = requireRecord(
    commands,
    COMMAND_NAME,
    `commands.${COMMAND_NAME}`
  );
  return requireRecord(command, "suggested_key", "suggested_key");
};

describe("built extension manifests", () => {
  beforeAll(() => {
    if (!existsSync(WXT_BIN)) {
      throw new Error(`Missing WXT binary at ${WXT_BIN}`);
    }
    for (const target of TARGETS) {
      buildTarget(target);
    }
  }, BUILD_ALL_TIMEOUT_MS);

  describe.each(TARGETS)("$browser manifest", (target) => {
    it("is a Manifest V3 extension with the exact permissions", () => {
      const manifest = readManifest(target);
      const { manifest_version: manifestVersion } = manifest;
      const permissions = requiredStringArray(
        manifest,
        "permissions",
        "permissions"
      );

      expect(manifestVersion).toBe(MANIFEST_VERSION);
      expect(permissions.toSorted()).toStrictEqual(
        [...target.permissions].toSorted()
      );
    });

    it("defines the exact open-preview shortcut", () => {
      expect(readSuggestedKey(readManifest(target))).toStrictEqual(
        target.suggestedKey
      );
    });

    it("defines the browser version floor", () => {
      expect(readVersionFloor(readManifest(target))).toStrictEqual(
        target.versionFloor
      );
    });

    it("points action.default_popup at the popup page", () => {
      const action = requireRecord(readManifest(target), "action", "action");
      const { default_popup: defaultPopup } = action;

      expect(defaultPopup).toBe(POPUP_PATH);
    });

    it("omits every forbidden manifest key", () => {
      const manifest = readManifest(target);
      const present = FORBIDDEN_KEYS.filter((key) => key in manifest);

      expect(present).toStrictEqual([]);
    });
  });
});
