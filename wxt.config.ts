import { defineConfig } from "wxt";
import type { UserManifest } from "wxt";

const COMMAND_NAME = "open-preview";

const chromePermissions: NonNullable<UserManifest["permissions"]> = [
  "activeTab",
  "scripting",
  "downloads",
  "clipboardWrite",
  "storage",
  "offscreen",
];

const firefoxPermissions: NonNullable<UserManifest["permissions"]> = [
  "activeTab",
  "scripting",
  "downloads",
  "clipboardWrite",
  "storage",
];

const safariPermissions: NonNullable<UserManifest["permissions"]> = [
  "activeTab",
  "scripting",
  "clipboardWrite",
  "storage",
];

const chromeManifest: UserManifest = {
  name: "Lasso",
  description: "Screenshot visible area, full page, or pick element/region",
  permissions: chromePermissions,
  minimum_chrome_version: "124",
  commands: {
    [COMMAND_NAME]: {
      description: "Open Lasso capture preview",
      suggested_key: {
        default: "Ctrl+Shift+S",
        mac: "Command+Shift+S",
      },
    },
  },
};

const firefoxManifest: UserManifest = {
  name: "Lasso",
  description: "Screenshot visible area, full page, or pick element/region",
  permissions: firefoxPermissions,
  commands: {
    [COMMAND_NAME]: {
      description: "Open Lasso capture preview",
      suggested_key: {
        default: "Alt+Shift+S",
        mac: "Alt+Shift+S",
      },
    },
  },
  browser_specific_settings: {
    gecko: {
      id: "lasso@prathamdby",
      strict_min_version: "128.0",
      data_collection_permissions: {
        required: ["none"],
      },
    },
  },
};

const safariManifest: UserManifest = {
  name: "Lasso",
  description: "Screenshot visible area, full page, or pick element/region",
  permissions: safariPermissions,
  commands: {
    [COMMAND_NAME]: {
      description: "Open Lasso capture preview",
      suggested_key: {
        default: "Ctrl+Shift+S",
        mac: "Command+Shift+S",
      },
    },
  },
};

const manifestFor = (browser: string): UserManifest => {
  if (browser === "firefox") {
    return firefoxManifest;
  }
  if (browser === "safari") {
    return safariManifest;
  }
  return chromeManifest;
};

export default defineConfig({
  manifestVersion: 3,
  modules: ["@wxt-dev/module-solid"],
  solid: { vite: { solid: { delegateEvents: false } } },
  manifest: ({ browser }) => manifestFor(browser),
});
