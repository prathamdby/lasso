import { describe, expect, it } from "vitest";

import { MAX_CANVAS_AREA, MAX_CANVAS_DIM } from "../../src/core/geometry";
import type {
  Capabilities,
  CapabilityEnvironment,
} from "../../src/platform/capabilities";
import {
  createCapabilitiesCache,
  detectBrowser,
  getCapabilities,
  MAX_RECT_CHUNK_DEVICE_PX,
  probeCapabilities,
  SAFARI_MAX_CANVAS_DIM,
} from "../../src/platform/capabilities";
import type { PixelBackend } from "../../src/platform/pixels";
import { createMemoryPixelBackend } from "../../src/platform/pixels";

const CHROME_157_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36";
const CHROME_120_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const EDGE_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0";
const FIREFOX_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0";
const SAFARI_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

const USER_AGENT_BY_BROWSER: Readonly<
  Record<"chrome" | "edge" | "firefox", string>
> = {
  chrome: CHROME_157_USER_AGENT,
  edge: EDGE_USER_AGENT,
  firefox: FIREFOX_USER_AGENT,
};

const environment = (
  overrides: Partial<CapabilityEnvironment> = {}
): CapabilityEnvironment => ({
  clipboardItem: undefined,
  clipboardWrite: undefined,
  createObjectURL: undefined,
  offscreen: undefined,
  setImageData: undefined,
  userAgent: CHROME_157_USER_AGENT,
  ...overrides,
});

const probe = async (
  overrides: Partial<CapabilityEnvironment> = {},
  pixelBackend: PixelBackend = createMemoryPixelBackend()
): Promise<Capabilities> =>
  await probeCapabilities({ env: environment(overrides), pixelBackend });

describe("platform/capabilities", () => {
  describe("browser detection", () => {
    it.each([
      ["Chrome 157", CHROME_157_USER_AGENT, "chrome"],
      ["Chrome 120", CHROME_120_USER_AGENT, "chrome"],
      ["Edge", EDGE_USER_AGENT, "edge"],
      ["Firefox", FIREFOX_USER_AGENT, "firefox"],
      ["Safari", SAFARI_USER_AGENT, "safari"],
      ["an unknown engine", "curl/8.0", "unknown"],
    ] as const)("detects %s", (_label, userAgent, expected) => {
      expect(detectBrowser(userAgent)).toBe(expected);
    });
  });

  describe("clipboard strategy", () => {
    it("uses the service worker clipboard on Chrome 157+", async () => {
      const caps = await probe({
        clipboardItem: () => null,
        clipboardWrite: () => Promise.resolve(),
      });

      expect(caps.clipboard).toBe("sw-navigator");
    });

    it("falls back to the page promise before Chrome 157", async () => {
      const caps = await probe({ clipboardWrite: () => Promise.resolve() });

      expect(caps.clipboard).toBe("page-promise");
    });

    it("uses setImageData from the Firefox background page", async () => {
      const caps = await probe({
        setImageData: () => Promise.resolve(),
        userAgent: FIREFOX_USER_AGENT,
      });

      expect(caps.clipboard).toBe("firefox-image-data");
    });

    it("never chooses the service worker path on Safari", async () => {
      const caps = await probe({
        clipboardItem: () => null,
        clipboardWrite: () => Promise.resolve(),
        setImageData: () => Promise.resolve(),
        userAgent: SAFARI_USER_AGENT,
      });

      expect(caps.clipboard).toBe("page-promise");
    });
  });

  describe("download strategy", () => {
    it("uses the offscreen document on Chromium with the API", async () => {
      const caps = await probe({ offscreen: {} });

      expect(caps.downloads).toBe("offscreen");
    });

    it("uses a background object URL on Firefox", async () => {
      const caps = await probe({
        createObjectURL: () => "blob:test",
        userAgent: FIREFOX_USER_AGENT,
      });

      expect(caps.downloads).toBe("background-url");
    });

    it("uses a page anchor on Safari even with offscreen present", async () => {
      const caps = await probe({
        createObjectURL: () => "blob:test",
        offscreen: {},
        userAgent: SAFARI_USER_AGENT,
      });

      expect(caps.downloads).toBe("page-anchor");
    });

    it("uses a page anchor when no background path exists", async () => {
      const caps = await probe();

      expect(caps.downloads).toBe("page-anchor");
    });
  });

  describe("rect capture", () => {
    it("is enabled on Firefox and disabled elsewhere", async () => {
      const firefox = await probe({ userAgent: FIREFOX_USER_AGENT });
      const chrome = await probe({ userAgent: CHROME_120_USER_AGENT });

      expect(firefox.rectCapture).toBeTruthy();
      expect(chrome.rectCapture).toBeFalsy();
    });

    it("honours the P0-4 fallback flag", async () => {
      const caps = await probeCapabilities({
        env: environment({ userAgent: FIREFOX_USER_AGENT }),
        pixelBackend: createMemoryPixelBackend(),
        rectCapture: false,
      });

      expect(caps.rectCapture).toBeFalsy();
    });
  });

  describe("limits", () => {
    it("uses conservative canvas limits on Safari", async () => {
      const caps = await probe({ userAgent: SAFARI_USER_AGENT });

      expect(caps.limits).toStrictEqual({
        maxCanvasArea: MAX_CANVAS_AREA,
        maxCanvasDim: SAFARI_MAX_CANVAS_DIM,
        maxRectChunkDevicePx: MAX_RECT_CHUNK_DEVICE_PX,
      });
    });

    it.each(["chrome", "edge", "firefox"] as const)(
      "uses the Chromium limits on %s",
      async (browserKind) => {
        const caps = await probe({
          userAgent: USER_AGENT_BY_BROWSER[browserKind],
        });

        expect(caps.limits).toStrictEqual({
          maxCanvasArea: MAX_CANVAS_AREA,
          maxCanvasDim: MAX_CANVAS_DIM,
          maxRectChunkDevicePx: MAX_RECT_CHUNK_DEVICE_PX,
        });
      }
    );

    it("uses the Chromium limits on an unknown engine", async () => {
      const caps = await probe({ userAgent: "curl/8.0" });

      expect(caps.limits.maxCanvasDim).toBe(MAX_CANVAS_DIM);
      expect(caps.limits.maxRectChunkDevicePx).toBe(MAX_RECT_CHUNK_DEVICE_PX);
    });
  });

  describe("encoder probe", () => {
    it("records the MIME type the encoder actually produced", async () => {
      const backend = createMemoryPixelBackend({
        supportedEncoders: ["image/png", "image/jpeg"],
      });
      const caps = await probe({}, backend);

      expect(caps.encoders).toStrictEqual({ jpeg: true, webp: false });
      expect(backend.stats.activeSurfaces).toBe(0);
      expect(backend.stats.openSurfaces).toBe(1);
    });

    it("reports both codecs when the encoder supports them", async () => {
      const caps = await probe();

      expect(caps.encoders).toStrictEqual({ jpeg: true, webp: true });
    });

    it("reports no codecs when only PNG encodes", async () => {
      const caps = await probe(
        {},
        createMemoryPixelBackend({ supportedEncoders: ["image/png"] })
      );

      expect(caps.encoders).toStrictEqual({ jpeg: false, webp: false });
    });

    it("degrades to no codecs when the context cannot create canvases", async () => {
      const backend: PixelBackend = {
        createSurface: () => {
          throw new Error("OffscreenCanvas is not available");
        },
        decode: () => Promise.reject(new Error("unused")),
      };
      const caps = await probe({}, backend);

      expect(caps.encoders).toStrictEqual({ jpeg: false, webp: false });
    });
  });

  describe("caching", () => {
    it("probes once per cache lifetime", async () => {
      const cache = createCapabilitiesCache();
      const backend = createMemoryPixelBackend();
      const first = await getCapabilities({
        cache,
        env: environment(),
        pixelBackend: backend,
      });
      const second = await getCapabilities({
        cache,
        env: environment({ userAgent: FIREFOX_USER_AGENT }),
        pixelBackend: backend,
      });

      expect(second).toBe(first);
      expect(second.browser).toBe("chrome");
      expect(backend.stats.openSurfaces).toBe(1);
    });
  });
});
