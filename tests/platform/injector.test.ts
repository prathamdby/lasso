import { describe, expect, it } from "vitest";

import type {
  InjectorBrowser,
  InjectorTab,
  ScriptInjection,
} from "../../src/platform/injector";
import { classifyUrl, ensureOverlay } from "../../src/platform/injector";

interface FakeInjector {
  readonly api: InjectorBrowser;
  readonly executeCalls: ScriptInjection[];
  readonly setError: (error: Error | undefined) => void;
  readonly setFileAccess: (value: boolean) => void;
  readonly setScriptResult: (value: unknown) => void;
  readonly setTab: (tab: InjectorTab | undefined) => void;
}

const createFakeInjector = (): FakeInjector => {
  let tab: InjectorTab | undefined = { url: "https://example.com/article" };
  let scriptResult: unknown = { nonce: "nonce-1", state: "booted" };
  let executeError: Error | undefined;
  let fileAccess = false;
  const executeCalls: ScriptInjection[] = [];

  const api: InjectorBrowser = {
    extension: {
      isAllowedFileSchemeAccess: () => fileAccess,
    },
    scripting: {
      executeScript: (injection) => {
        executeCalls.push(injection);
        if (executeError !== undefined) {
          return Promise.reject(executeError);
        }
        return Promise.resolve([{ result: scriptResult }]);
      },
    },
    tabs: {
      get: () => {
        if (tab === undefined) {
          return Promise.reject(new Error("No tab with id: 1"));
        }
        return Promise.resolve(tab);
      },
    },
  };

  return {
    api,
    executeCalls,
    setError: (error) => {
      executeError = error;
    },
    setFileAccess: (value) => {
      fileAccess = value;
    },
    setScriptResult: (value) => {
      scriptResult = value;
    },
    setTab: (value) => {
      tab = value;
    },
  };
};

const FILE_URL = "file:///home/prathamd/screenshots/showcase.png";

describe("platform/injector", () => {
  describe("URL classification", () => {
    it.each([
      ["chrome://settings", "chrome", "browser-protected", true],
      ["edge://settings", "edge", "browser-protected", true],
      ["brave://settings", "chrome", "browser-protected", true],
      ["about:blank", "firefox", "browser-protected", true],
      ["view-source:https://example.com/", "chrome", "browser-protected", true],
      [
        "devtools://devtools/bundled/inspector.html",
        "chrome",
        "browser-protected",
        true,
      ],
      [
        "chrome-search://local-ntp/local-ntp.html",
        "chrome",
        "browser-protected",
        true,
      ],
      [
        "chrome-extension://abcdefghijklmnop/popup.html",
        "chrome",
        "browser-protected",
        true,
      ],
      [
        "moz-extension://abc-def/overlay.html",
        "firefox",
        "browser-protected",
        true,
      ],
      [
        "safari-web-extension://abc-def/overlay.html",
        "safari",
        "browser-protected",
        true,
      ],
      [
        "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html",
        "chrome",
        "browser-protected",
        true,
      ],
      [
        "https://example.com/reports/annual.pdf",
        "chrome",
        "browser-protected",
        true,
      ],
      [
        "resource://pdf.js/web/viewer.html",
        "firefox",
        "browser-protected",
        true,
      ],
      [
        "https://chromewebstore.google.com/detail/lasso/abc",
        "chrome",
        "browser-protected",
        false,
      ],
      [
        "https://chrome.google.com/webstore/category/extensions",
        "chrome",
        "browser-protected",
        false,
      ],
      [
        "https://microsoftedge.microsoft.com/addons/detail/lasso/abc",
        "edge",
        "browser-protected",
        false,
      ],
      [
        "https://addons.mozilla.org/en-US/firefox/addon/lasso/",
        "firefox",
        "browser-protected",
        false,
      ],
      [
        "https://accounts.firefox.com/settings",
        "firefox",
        "browser-protected",
        false,
      ],
      [
        "https://support.mozilla.org/en-US/kb/lasso",
        "firefox",
        "browser-protected",
        false,
      ],
      ["chrome-error://chromewebdata/", "chrome", "browser-protected", false],
      ["https://example.com/article", "chrome", "allowed", true],
      ["https://example.com/article", "firefox", "allowed", true],
    ] as const)("classifies %s", (url, browserKind, kind, direct) => {
      expect(classifyUrl(url, browserKind)).toStrictEqual({
        directCaptureAllowed: direct,
        kind,
      });
    });

    it.each([undefined, "", "   "] as const)(
      "classifies a missing URL %s as protected",
      (url) => {
        expect(classifyUrl(url, "chrome")).toStrictEqual({
          directCaptureAllowed: false,
          kind: "browser-protected",
        });
      }
    );

    it("classifies an unparseable URL as protected", () => {
      expect(classifyUrl("not a url", "chrome")).toStrictEqual({
        directCaptureAllowed: false,
        kind: "browser-protected",
      });
    });

    it("requires file access for file URLs", () => {
      expect(classifyUrl(FILE_URL, "chrome")).toStrictEqual({
        directCaptureAllowed: false,
        kind: "file-needs-access",
      });
    });

    it("allows file URLs when file access is granted", () => {
      expect(
        classifyUrl(FILE_URL, "chrome", { fileSchemeAccess: true })
      ).toStrictEqual({
        directCaptureAllowed: true,
        kind: "allowed",
      });
    });
  });

  describe("overlay injection", () => {
    it("skips injection when the tab already has a live session", async () => {
      const fake = createFakeInjector();
      fake.setTab(undefined);

      const result = await ensureOverlay(1, {
        browser: fake.api,
        hasLiveSession: () => "live-nonce",
      });

      expect(result).toStrictEqual({
        nonce: "live-nonce",
        ok: true,
        state: "live",
      });
      expect(fake.executeCalls).toHaveLength(0);
    });

    it("injects the overlay into frame zero and returns booted", async () => {
      const fake = createFakeInjector();

      const result = await ensureOverlay(1, {
        browser: fake.api,
        browserKind: "chrome",
      });

      expect(result).toStrictEqual({
        nonce: "nonce-1",
        ok: true,
        state: "booted",
      });
      expect(fake.executeCalls).toStrictEqual([
        {
          files: ["/overlay.js"],
          target: { frameIds: [0], tabId: 1 },
        },
      ]);
    });

    it("returns present for a live singleton", async () => {
      const fake = createFakeInjector();
      fake.setScriptResult({ nonce: "existing", state: "present" });

      const result = await ensureOverlay(1, { browser: fake.api });

      expect(result).toStrictEqual({
        nonce: "existing",
        ok: true,
        state: "present",
      });
    });

    it("returns reconnected for a dead-port singleton", async () => {
      const fake = createFakeInjector();
      fake.setScriptResult({ nonce: "same-nonce", state: "reconnected" });

      const result = await ensureOverlay(1, { browser: fake.api });

      expect(result).toStrictEqual({
        nonce: "same-nonce",
        ok: true,
        state: "reconnected",
      });
    });

    it("reports styles-blocked from the injected script", async () => {
      const fake = createFakeInjector();
      fake.setScriptResult({ state: "styles-blocked" });

      const result = await ensureOverlay(1, { browser: fake.api });

      expect(result).toStrictEqual({ ok: false, reason: "styles-blocked" });
    });

    it("reports gone when the script returns no usable value", async () => {
      const fake = createFakeInjector();
      fake.setScriptResult({ state: "present" });

      const result = await ensureOverlay(1, { browser: fake.api });

      expect(result).toStrictEqual({ ok: false, reason: "gone" });
    });

    it("rejects a protected URL without injecting", async () => {
      const fake = createFakeInjector();
      fake.setTab({ url: "chrome://settings/privacy" });

      const result = await ensureOverlay(1, {
        browser: fake.api,
        browserKind: "chrome",
      });

      expect(result).toStrictEqual({
        ok: false,
        reason: "browser-protected",
      });
      expect(fake.executeCalls).toHaveLength(0);
    });

    it("reports file-needs-access without injecting", async () => {
      const fake = createFakeInjector();
      fake.setTab({ url: FILE_URL });

      const result = await ensureOverlay(1, {
        browser: fake.api,
        browserKind: "chrome",
      });

      expect(result).toStrictEqual({
        ok: false,
        reason: "file-needs-access",
      });
      expect(fake.executeCalls).toHaveLength(0);
    });

    it("injects a file URL when file access is granted", async () => {
      const fake = createFakeInjector();
      fake.setTab({ url: FILE_URL });
      fake.setFileAccess(true);

      const result = await ensureOverlay(1, {
        browser: fake.api,
        browserKind: "chrome",
      });

      expect(result).toStrictEqual({
        nonce: "nonce-1",
        ok: true,
        state: "booted",
      });
      expect(fake.executeCalls).toHaveLength(1);
    });

    it("treats a rejected file-access check as no access", async () => {
      const fake = createFakeInjector();
      fake.setTab({ url: FILE_URL });

      const result = await ensureOverlay(1, {
        browser: fake.api,
        isAllowedFileSchemeAccess: () =>
          Promise.reject(new Error("file access unavailable")),
      });

      expect(result).toStrictEqual({
        ok: false,
        reason: "file-needs-access",
      });
    });

    it("reports gone when the tab no longer exists", async () => {
      const fake = createFakeInjector();
      fake.setTab(undefined);

      const result = await ensureOverlay(1, { browser: fake.api });

      expect(result).toStrictEqual({ ok: false, reason: "gone" });
      expect(fake.executeCalls).toHaveLength(0);
    });

    it.each([
      [
        "Cannot access contents of the url. Extension manifest must request permission.",
        "browser-protected",
      ],
      ["No tab with id: 1.", "gone"],
      ["Frame with ID 0 was removed.", "gone"],
      [
        'Cannot access contents of the url "file:///tmp/a.png". Extension manifest must request permission to access this host.',
        "file-needs-access",
      ],
      ["styles-blocked: the page rejected the stylesheet", "styles-blocked"],
    ] as const)(
      "classifies the injection error %s",
      async (message, reason) => {
        const fake = createFakeInjector();
        fake.setError(new Error(message));

        const result = await ensureOverlay(1, { browser: fake.api });

        expect(result).toStrictEqual({ ok: false, reason });
      }
    );

    it("falls back to the current URL for an unrecognized error", async () => {
      const fake = createFakeInjector();
      fake.setError(new Error("Something unexpected happened"));

      const result = await ensureOverlay(1, { browser: fake.api });

      expect(result).toStrictEqual({
        ok: false,
        reason: "browser-protected",
      });
    });
  });
});
