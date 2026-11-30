import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  ArmClipboardOptions,
  ArmedClipboard,
  ClipboardLike,
  ClipboardTarget,
} from "../../src/platform/clipboard";
import {
  LIVENESS_MS,
  MAX_CLIPBOARD_BYTES,
  TRANSFER_STALL_MS,
  armClipboard,
  writeImage,
} from "../../src/platform/clipboard";
import type { RawChannel } from "../../src/protocol/bytes";
import { createByteSender } from "../../src/protocol/bytes";
import type { WireEnvelope } from "../../src/protocol/envelope";
import {
  ProtocolError,
  asCaptureId,
  readWireEnvelope,
} from "../../src/protocol/envelope";

type ItemData = Record<string, Blob | Promise<Blob>>;

interface FakeClipboard {
  readonly api: ClipboardLike;
  readonly calls: () => number;
  readonly items: ItemData[];
}

interface FakeClipboardOptions {
  readonly failure?: Error;
}

const createFakeClipboard = (
  options: FakeClipboardOptions = {}
): FakeClipboard => {
  const items: ItemData[] = [];
  let calls = 0;

  const api: ClipboardLike = {
    write: async (values) => {
      calls += 1;
      const value = values[0] as { readonly data: ItemData };
      items.push(value.data);
      if (options.failure !== undefined) {
        throw options.failure;
      }
      const data = value.data["image/png"];
      if (data === undefined) {
        throw new Error("No image/png item");
      }
      await data;
    },
  };

  return { api, calls: () => calls, items };
};

class FakeClipboardItem {
  readonly data: ItemData;

  constructor(data: ItemData) {
    this.data = data;
  }
}

interface FakePort extends RawChannel {
  readonly sent: WireEnvelope[];
  readonly deliver: (message: WireEnvelope) => void;
}

const createFakePort = (): FakePort => {
  const handlers = new Set<(message: WireEnvelope) => void>();
  const sent: WireEnvelope[] = [];
  return {
    deliver: (message) => {
      for (const handler of handlers) {
        handler(message);
      }
    },
    onRaw: (handler) => {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    sendRaw: (message) => {
      const envelope = readWireEnvelope(message);
      if (envelope !== null) {
        sent.push(envelope);
      }
    },
    sent,
  };
};

interface RawEndpoint extends RawChannel {
  readonly connectPeer: (peer: RawEndpoint) => void;
  readonly deliver: (message: WireEnvelope) => void;
}

const createRawEndpoint = (): RawEndpoint => {
  const handlers = new Set<(message: WireEnvelope) => void>();
  let peer: RawEndpoint | undefined;

  const endpoint: RawEndpoint = {
    connectPeer: (nextPeer) => {
      peer = nextPeer;
    },
    deliver: (message) => {
      for (const handler of handlers) {
        handler(message);
      }
    },
    onRaw: (handler) => {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    sendRaw: (message) => {
      const envelope = readWireEnvelope(message);
      if (envelope === null) {
        throw new Error("Invalid wire envelope");
      }
      queueMicrotask(() => {
        peer?.deliver(envelope);
      });
    },
  };
  return endpoint;
};

const flush = async (remaining = 12): Promise<void> => {
  if (remaining <= 0) {
    return;
  }
  await Promise.resolve();
  await flush(remaining - 1);
};

const mustArm = (options: ArmClipboardOptions): ArmedClipboard => {
  const result = armClipboard(options);
  if (result.status !== "armed") {
    throw new Error(`Expected an armed clipboard, got ${result.reason}`);
  }
  return result;
};

const fakeBlob = (size: number): Blob => ({ size, type: "image/png" }) as Blob;

const captureId = asCaptureId("capture-clipboard");

describe("platform/clipboard", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("background strategies", () => {
    it("writes through navigator.clipboard in the service worker", async () => {
      const fake = createFakeClipboard();
      const blob = new Blob(["png"], { type: "image/png" });

      const outcome = await writeImage(
        blob,
        "sw-navigator",
        undefined,
        undefined,
        {
          clipboardItem: FakeClipboardItem,
          navigatorClipboard: fake.api,
        }
      );

      expect(outcome).toStrictEqual({ ok: true });
      expect(fake.calls()).toBe(1);
      expect(fake.items[0]?.["image/png"]).toBe(blob);
    });

    it("maps a DOMException from navigator.clipboard to blocked", async () => {
      const fake = createFakeClipboard({
        failure: new DOMException("Clipboard write denied", "NotAllowedError"),
      });

      const outcome = await writeImage(
        new Blob(["png"], { type: "image/png" }),
        "sw-navigator",
        undefined,
        undefined,
        { clipboardItem: FakeClipboardItem, navigatorClipboard: fake.api }
      );

      expect(outcome.ok).toBeFalsy();
      if (outcome.ok) {
        throw new Error("expected a blocked write");
      }
      expect(outcome.kind).toBe("blocked");
      expect(outcome.reason).toContain("NotAllowedError");
    });

    it("writes through Firefox clipboard.setImageData", async () => {
      const setImageData = vi.fn<
        (data: ArrayBuffer, type: "png" | "jpeg") => Promise<void>
      >(() => Promise.resolve());
      const blob = new Blob(["png"], { type: "image/png" });

      const outcome = await writeImage(
        blob,
        "firefox-image-data",
        undefined,
        undefined,
        { browserClipboard: { setImageData } }
      );

      expect(outcome).toStrictEqual({ ok: true });
      expect(setImageData).toHaveBeenCalledOnce();
      const [buffer, type] = setImageData.mock.calls[0] ?? [];
      expect(buffer).toBeInstanceOf(ArrayBuffer);
      expect(type).toBe("png");
    });

    it("maps a rejected Firefox write to blocked", async () => {
      const setImageData = vi.fn<
        (data: ArrayBuffer, type: "png" | "jpeg") => Promise<void>
      >(() => Promise.reject(new Error("DataTransfer failed")));

      const outcome = await writeImage(
        new Blob(["png"], { type: "image/png" }),
        "firefox-image-data",
        undefined,
        undefined,
        { browserClipboard: { setImageData } }
      );

      expect(outcome.ok).toBeFalsy();
      if (outcome.ok) {
        throw new Error("expected a blocked write");
      }
      expect(outcome.kind).toBe("blocked");
      expect(outcome.reason).toContain("DataTransfer failed");
    });

    it("writes through a page-promise target", async () => {
      const port = createFakePort();
      const announced: string[] = [];
      const target: ClipboardTarget = {
        announce: (request) => {
          announced.push(request.transferId);
          return Promise.resolve({ ok: true });
        },
        captureId,
        port,
      };

      const outcome = await writeImage(
        new Blob(["png"], { type: "image/png" }),
        "page-promise",
        target,
        undefined,
        {
          byteSender: { send: () => Promise.resolve() },
          makeTransferId: () => "transfer-page",
        }
      );

      expect(outcome).toStrictEqual({ ok: true });
      expect(announced).toStrictEqual(["transfer-page"]);
    });

    it("maps a page refusal to blocked", async () => {
      const outcome = await writeImage(
        new Blob(["png"], { type: "image/png" }),
        "page-promise",
        {
          announce: () =>
            Promise.resolve({
              kind: "blocked",
              ok: false,
              reason: "no activation",
            }),
          captureId,
          port: createFakePort(),
        },
        undefined,
        { byteSender: { send: () => Promise.resolve() } }
      );

      expect(outcome).toStrictEqual({
        kind: "blocked",
        ok: false,
        reason: "no activation",
      });
    });

    it("streams PNG bytes to an armed page over the real channel", async () => {
      const page = createRawEndpoint();
      const background = createRawEndpoint();
      page.connectPeer(background);
      background.connectPeer(page);

      const fake = createFakeClipboard();
      const armed = mustArm({
        captureId,
        clipboard: fake.api,
        isSecureContext: true,
        port: page,
      });
      const target: ClipboardTarget = {
        announce: (request) => {
          armed.beginTransfer(request.transferId, new AbortController().signal);
          return armed.result;
        },
        captureId,
        port: background,
      };

      const outcome = await writeImage(
        new Blob(["png-bytes"], { type: "image/png" }),
        "page-promise",
        target,
        undefined,
        {
          byteSender: createByteSender({ chunkBytes: 4 }),
          makeTransferId: () => "transfer-integration",
        }
      );

      expect(outcome).toStrictEqual({ ok: true });
      expect(fake.calls()).toBe(1);
      await expect(
        Promise.resolve(fake.items[0]?.["image/png"])
      ).resolves.toBeInstanceOf(Blob);
    });

    it("fails before any write when the blob exceeds 256 MiB", async () => {
      const fake = createFakeClipboard();
      const outcome = await writeImage(
        fakeBlob(MAX_CLIPBOARD_BYTES + 1),
        "sw-navigator",
        undefined,
        undefined,
        { clipboardItem: FakeClipboardItem, navigatorClipboard: fake.api }
      );

      expect(outcome.ok).toBeFalsy();
      if (outcome.ok) {
        throw new Error("expected a too-large write");
      }
      expect(outcome.kind).toBe("too-large");
      expect(fake.calls()).toBe(0);
    });
  });

  describe("armClipboard availability", () => {
    it("returns unavailable on an insecure http page without calling the clipboard", () => {
      const fake = createFakeClipboard();
      const result = armClipboard({
        captureId,
        clipboard: fake.api,
        isSecureContext: false,
        port: createFakePort(),
      });

      expect(result).toStrictEqual({
        reason: "insecure-context",
        status: "unavailable",
      });
      expect(fake.calls()).toBe(0);
    });

    it("returns unavailable without the clipboard API", () => {
      const result = armClipboard({
        captureId,
        isSecureContext: true,
        port: createFakePort(),
      });

      expect(result).toStrictEqual({
        reason: "missing-api",
        status: "unavailable",
      });
    });

    it("returns unavailable without ClipboardItem", () => {
      vi.stubGlobal("ClipboardItem", undefined);
      const fake = createFakeClipboard();
      const result = armClipboard({
        captureId,
        clipboard: fake.api,
        isSecureContext: true,
        port: createFakePort(),
      });

      expect(result).toStrictEqual({
        reason: "missing-api",
        status: "unavailable",
      });
      expect(fake.calls()).toBe(0);
    });

    it("calls clipboard.write synchronously from the click handler", () => {
      const fake = createFakeClipboard();
      const armed = mustArm({
        captureId,
        clipboard: fake.api,
        isSecureContext: true,
        port: createFakePort(),
      });

      expect(armed.status).toBe("armed");
      expect(fake.calls()).toBe(1);
    });
  });

  describe("armed liveness and transfer timing", () => {
    it("stays armed through a simulated six-minute run with progress", async () => {
      const fake = createFakeClipboard();
      const armed = mustArm({
        captureId,
        clipboard: fake.api,
        isSecureContext: true,
        port: createFakePort(),
      });
      const tick = async (remaining: number): Promise<void> => {
        if (remaining <= 0) {
          return;
        }
        armed.touchProgress();
        await vi.advanceTimersByTimeAsync(600);
        return await tick(remaining - 1);
      };
      await tick(600);

      await flush();
      const pending = Symbol("pending");
      const early = await Promise.race([
        armed.result,
        Promise.resolve(pending),
      ]);
      expect(early).toBe(pending);

      armed.settle(new Blob(["png"], { type: "image/png" }));
      await flush();
      await expect(armed.result).resolves.toStrictEqual({ ok: true });
      expect(fake.calls()).toBe(1);
    });

    it("rejects the armed Blob and reports interrupted after 10 s without progress", async () => {
      const fake = createFakeClipboard();
      const armed = mustArm({
        captureId,
        clipboard: fake.api,
        isSecureContext: true,
        port: createFakePort(),
      });

      await vi.advanceTimersByTimeAsync(LIVENESS_MS - 1);
      await flush();
      expect(fake.items).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1);
      await flush();

      const outcome = await armed.result;
      expect(outcome.ok).toBeFalsy();
      if (outcome.ok) {
        throw new Error("expected a liveness failure");
      }
      expect(outcome.kind).toBe("interrupted");
      expect(outcome.reason).toContain("10000ms");
      await expect(fake.items[0]?.["image/png"]).rejects.toThrow(
        "clipboard write stalled"
      );
    });

    it("resets liveness on every touchProgress call", async () => {
      const fake = createFakeClipboard();
      const armed = mustArm({
        captureId,
        clipboard: fake.api,
        isSecureContext: true,
        port: createFakePort(),
      });

      await vi.advanceTimersByTimeAsync(9000);
      armed.touchProgress();
      await vi.advanceTimersByTimeAsync(9000);
      armed.touchProgress();
      await vi.advanceTimersByTimeAsync(9000);
      await flush();
      const pending = Symbol("pending");
      const early = await Promise.race([
        armed.result,
        Promise.resolve(pending),
      ]);
      expect(early).toBe(pending);

      armed.settle(new Blob(["png"], { type: "image/png" }));
      await flush();
      await expect(armed.result).resolves.toStrictEqual({ ok: true });
    });

    it("rejects after a 15 s transfer stall", async () => {
      const fake = createFakeClipboard();
      const port = createFakePort();
      const armed = mustArm({
        captureId,
        clipboard: fake.api,
        isSecureContext: true,
        port,
      });

      armed.beginTransfer("transfer-stall", new AbortController().signal);
      await vi.advanceTimersByTimeAsync(TRANSFER_STALL_MS - 1);
      await flush();
      const pending = Symbol("pending");
      const early = await Promise.race([
        armed.result,
        Promise.resolve(pending),
      ]);
      expect(early).toBe(pending);

      await vi.advanceTimersByTimeAsync(1);
      const outcome = await armed.result;
      expect(outcome.ok).toBeFalsy();
      if (outcome.ok) {
        throw new Error("expected a transfer stall");
      }
      expect(outcome.kind).toBe("interrupted");
      expect(outcome.reason).toContain("stalled");
      expect(port.sent.length).toBeGreaterThan(0);
    });

    it("reports too-large when the received blob exceeds the cap", async () => {
      const fake = createFakeClipboard();
      const armed = mustArm({
        captureId,
        clipboard: fake.api,
        isSecureContext: true,
        maxBytes: 4,
        port: createFakePort(),
      });

      armed.settle(fakeBlob(5));
      const outcome = await armed.result;
      expect(outcome.ok).toBeFalsy();
      if (outcome.ok) {
        throw new Error("expected a too-large blob");
      }
      expect(outcome.kind).toBe("too-large");
      await expect(fake.items[0]?.["image/png"]).rejects.toThrow(
        "clipboard limit"
      );
    });

    it("maps a receiver too-large error to too-large", async () => {
      const fake = createFakeClipboard();
      const armed = mustArm({
        captureId,
        clipboard: fake.api,
        isSecureContext: true,
        port: createFakePort(),
        receiver: {
          receive: () =>
            Promise.reject(new ProtocolError("too-large", "transfer too big")),
        },
      });
      const controller = new AbortController();
      armed.beginTransfer("transfer-big", controller.signal);

      const outcome = await armed.result;
      expect(outcome.ok).toBeFalsy();
      if (outcome.ok) {
        throw new Error("expected a too-large blob");
      }
      expect(outcome.kind).toBe("too-large");
      expect(outcome.reason).toContain("transfer too big");
    });
  });

  describe("terminal events always settle", () => {
    it.each(["cancel", "port disconnected", "TabChanged"])(
      "rejects the armed promise on %s",
      async (reason) => {
        const fake = createFakeClipboard();
        const armed = mustArm({
          captureId,
          clipboard: fake.api,
          isSecureContext: true,
          port: createFakePort(),
        });

        armed.abort(reason);
        const outcome = await armed.result;
        expect(outcome).toStrictEqual({
          kind: "interrupted",
          ok: false,
          reason,
        });
        await expect(fake.items[0]?.["image/png"]).rejects.toThrow(reason);

        armed.settle(new Blob(["late"], { type: "image/png" }));
        await flush();
        await expect(armed.result).resolves.toStrictEqual({
          kind: "interrupted",
          ok: false,
          reason,
        });
      }
    );

    it("aborts immediately when the transfer signal aborts", async () => {
      const fake = createFakeClipboard();
      const armed = mustArm({
        captureId,
        clipboard: fake.api,
        isSecureContext: true,
        port: createFakePort(),
      });
      const controller = new AbortController();

      armed.beginTransfer("transfer-signal", controller.signal);
      controller.abort(new Error("TabChanged"));

      const outcome = await armed.result;
      expect(outcome).toStrictEqual({
        kind: "interrupted",
        ok: false,
        reason: "TabChanged",
      });
    });

    it("aborts a transfer that starts with an already-aborted signal", async () => {
      const fake = createFakeClipboard();
      const armed = mustArm({
        captureId,
        clipboard: fake.api,
        isSecureContext: true,
        port: createFakePort(),
      });
      const controller = new AbortController();
      controller.abort(new Error("TabChanged"));

      armed.beginTransfer("transfer-aborted", controller.signal);
      const outcome = await armed.result;
      expect(outcome).toStrictEqual({
        kind: "interrupted",
        ok: false,
        reason: "TabChanged",
      });
    });

    it("maps a synchronous clipboard.write throw to blocked without hanging", async () => {
      const failing: ClipboardLike = {
        write: () => {
          throw new DOMException("denied", "NotAllowedError");
        },
      };
      const armed = mustArm({
        captureId,
        clipboard: failing,
        isSecureContext: true,
        port: createFakePort(),
      });

      const outcome = await armed.result;
      expect(outcome.ok).toBeFalsy();
      if (outcome.ok) {
        throw new Error("expected a blocked write");
      }
      expect(outcome.kind).toBe("blocked");
      expect(outcome.reason).toContain("NotAllowedError");
    });

    it("maps a rejected clipboard.write to blocked and rejects the Blob", async () => {
      const fake = createFakeClipboard({
        failure: new DOMException("denied", "NotAllowedError"),
      });
      const armed = mustArm({
        captureId,
        clipboard: fake.api,
        isSecureContext: true,
        port: createFakePort(),
      });

      const outcome = await armed.result;
      expect(outcome.ok).toBeFalsy();
      if (outcome.ok) {
        throw new Error("expected a blocked write");
      }
      expect(outcome.kind).toBe("blocked");
      await expect(fake.items[0]?.["image/png"]).rejects.toThrow(
        "NotAllowedError"
      );
    });
  });
});
