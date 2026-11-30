import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  DeliveryHandle,
  DeliveryOutput,
  DeliveryPart,
  DeliveryTarget,
} from "../../src/capture/delivery";
import {
  LEASE_TTL_MS,
  createDeliveryRegistry,
  deliver,
} from "../../src/capture/delivery";
import type { Failure } from "../../src/core/failure";
import { Scope } from "../../src/core/scope";
import type { ClipboardStrategy } from "../../src/platform/capabilities";
import type {
  ClipboardDeps,
  ClipboardTarget,
  ClipboardWriteOutcome,
} from "../../src/platform/clipboard";
import type {
  DownloadManager,
  SaveOutcome,
  SaveTarget,
} from "../../src/platform/downloads";
import type {
  ByteSendRequest,
  ByteSender,
  RawChannel,
} from "../../src/protocol/bytes";
import { asCaptureId } from "../../src/protocol/envelope";
import type { CaptureAction, CaptureDelivery } from "../../src/protocol/ops";

type ItemData = Readonly<Record<string, Blob | Promise<Blob>>>;

class FakeClipboardItem {
  readonly data: ItemData;

  constructor(data: ItemData) {
    this.data = data;
  }
}

const captureId = asCaptureId("capture-delivery");

const partAt = (encoded: DeliveryOutput, index: number): DeliveryPart => {
  const part = encoded.parts[index];
  if (part === undefined) {
    throw new Error(`Expected an encoded part at index ${index}`);
  }
  return part;
};

const createPart = (
  label: string,
  mime: string,
  width = 40,
  height = 20
): DeliveryPart => ({
  blob: new Blob([label], { type: mime }),
  mime,
  width,
  height,
});

const createOutput = (
  parts: readonly DeliveryPart[],
  mime: string,
  extra: {
    readonly fallbackNotice?: string;
    readonly relabeledFrom?: string;
    readonly truncated?: boolean;
    readonly truncationReason?: string;
  } = {}
): DeliveryOutput => {
  const [first] = parts;
  if (first === undefined) {
    throw new Error("createOutput requires at least one part");
  }
  return {
    parts,
    mime,
    width: first.width,
    height: parts.reduce((total, part) => total + part.height, 0),
    ...extra,
  };
};

interface NavigatorClipboard {
  readonly calls: () => number;
  readonly deps: ClipboardDeps;
  readonly writes: Blob[];
}

const createNavigatorClipboard = (failure?: Error): NavigatorClipboard => {
  const writes: Blob[] = [];
  let calls = 0;

  const deps: ClipboardDeps = {
    clipboardItem: FakeClipboardItem,
    navigatorClipboard: {
      write: async (items) => {
        calls += 1;
        const first = items[0] as { readonly data: ItemData } | undefined;
        const value = first?.data["image/png"];
        if (value === undefined) {
          throw new Error("The fake clipboard received no image/png item");
        }
        const blob = await value;
        writes.push(blob);
        if (failure !== undefined) {
          throw failure;
        }
      },
    },
  };

  return { calls: () => calls, deps, writes };
};

interface FirefoxClipboard {
  readonly calls: {
    readonly bytes: ArrayBuffer;
    readonly type: "png" | "jpeg";
  }[];
  readonly deps: ClipboardDeps;
}

const createFirefoxClipboard = (): FirefoxClipboard => {
  const calls: FirefoxClipboard["calls"] = [];

  return {
    calls,
    deps: {
      browserClipboard: {
        setImageData: (bytes, type) => {
          calls.push({ bytes, type });
          return Promise.resolve();
        },
      },
    },
  };
};

const createPort = (): RawChannel => ({
  onRaw: () => () => {
    // The fake sender never reads from the port.
  },
  sendRaw: () => {
    // The fake sender never writes to the port.
  },
});

interface PageClipboard {
  readonly announcements: () => number;
  readonly deps: ClipboardDeps;
  readonly sent: ByteSendRequest[];
  readonly target: ClipboardTarget;
}

const createPageClipboard = (outcome: ClipboardWriteOutcome): PageClipboard => {
  const sent: ByteSendRequest[] = [];
  let announcements = 0;

  const target: ClipboardTarget = {
    announce: () => {
      announcements += 1;
      return outcome;
    },
    captureId,
    port: createPort(),
  };
  const byteSender: ByteSender = {
    send: (_port, request) => {
      sent.push(request);
      return Promise.resolve();
    },
  };

  return {
    announcements: () => announcements,
    deps: { byteSender },
    sent,
    target,
  };
};

interface SaveCall {
  readonly filename: string;
  readonly mime: string;
  readonly size: number;
  readonly target: SaveTarget;
}

interface FakeDownloads {
  readonly calls: SaveCall[];
  readonly failAt: (index: number, failure: Failure) => void;
  readonly manager: DownloadManager;
}

const createFakeDownloads = (): FakeDownloads => {
  const calls: SaveCall[] = [];
  const failures = new Map<number, Failure>();

  const manager: DownloadManager = {
    dispose: () => {
      // The fake settles every save inline.
    },
    handleDownloadChanged: () => {
      // The fake settles every save inline.
    },
    saveBlob: (blob, filename, target): Promise<SaveOutcome> => {
      const index = calls.length;
      calls.push({ filename, mime: blob.type, size: blob.size, target });
      const failure = failures.get(index);
      if (failure !== undefined) {
        failures.delete(index);
        return Promise.resolve({ failure, ok: false });
      }
      return Promise.resolve({ downloadId: index + 1, ok: true });
    },
  };

  return {
    calls,
    failAt: (index, failure) => {
      failures.set(index, failure);
    },
    manager,
  };
};

interface ReleaseCounter {
  readonly count: () => number;
  readonly hook: () => void;
}

const createReleaseCounter = (): ReleaseCounter => {
  let count = 0;
  return {
    count: () => count,
    hook: () => {
      count += 1;
    },
  };
};

interface DeliverArgs {
  readonly action: CaptureAction;
  readonly clipboardDeps?: ClipboardDeps;
  readonly deliveryMode?: CaptureDelivery;
  readonly downloads: DownloadManager;
  readonly encoded: DeliveryOutput;
  readonly leaseTtlMs?: number;
  readonly now?: () => number;
  readonly onLeaseRelease?: () => void;
  readonly sessionScope: Scope;
  readonly signal?: AbortSignal;
  readonly strategy?: ClipboardStrategy;
  readonly target: DeliveryTarget;
}

const runDeliver = async (args: DeliverArgs): Promise<DeliveryHandle> =>
  await deliver({
    action: args.action,
    deliveryMode: args.deliveryMode ?? "background",
    downloads: args.downloads,
    encoded: args.encoded,
    sessionScope: args.sessionScope,
    strategy: args.strategy ?? "sw-navigator",
    target: args.target,
    ...(args.clipboardDeps === undefined
      ? {}
      : { clipboardDeps: args.clipboardDeps }),
    ...(args.leaseTtlMs === undefined ? {} : { leaseTtlMs: args.leaseTtlMs }),
    ...(args.now === undefined ? {} : { now: args.now }),
    ...(args.onLeaseRelease === undefined
      ? {}
      : { onLeaseRelease: args.onLeaseRelease }),
    ...(args.signal === undefined ? {} : { signal: args.signal }),
  });

const backgroundTarget = (): DeliveryTarget => ({
  save: { kind: "background" },
});

const copyTarget = (clipboard: ClipboardTarget): DeliveryTarget => ({
  clipboard,
  save: { kind: "background" },
});

const expectDone = (
  outcome: DeliveryHandle["outcome"]
): Extract<DeliveryHandle["outcome"], { readonly status: "done" }> => {
  if (outcome.status !== "done") {
    throw new Error(`Expected a done outcome, got ${outcome.status}`);
  }
  return outcome;
};

const expectFailed = (
  outcome: DeliveryHandle["outcome"]
): Extract<DeliveryHandle["outcome"], { readonly status: "failed" }> => {
  if (outcome.status !== "failed") {
    throw new Error(`Expected a failed outcome, got ${outcome.status}`);
  }
  return outcome;
};

describe("capture/delivery", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("capture/delivery: copy [I1]", () => {
    it("[I1] copies lossless PNG through sw-navigator and releases once", async () => {
      const session = new Scope();
      const clipboard = createNavigatorClipboard();
      const releases = createReleaseCounter();
      const encoded = createOutput(
        [createPart("png-bytes", "image/png", 120, 80)],
        "image/png"
      );

      const handle = await runDeliver({
        action: "copy",
        clipboardDeps: clipboard.deps,
        downloads: createFakeDownloads().manager,
        encoded,
        onLeaseRelease: releases.hook,
        sessionScope: session,
        strategy: "sw-navigator",
        target: backgroundTarget(),
      });

      const done = expectDone(handle.outcome);
      expect(done.summary).toStrictEqual({
        action: "copy",
        mime: "image/png",
        parts: 1,
        width: 120,
        height: 80,
      });
      expect(clipboard.calls()).toBe(1);
      expect(clipboard.writes[0]).toBe(partAt(encoded, 0).blob);
      expect({
        released: handle.released(),
        releases: releases.count(),
      }).toStrictEqual({ released: true, releases: 1 });

      await session.close();
      expect(releases.count()).toBe(1);
    });

    it("[I1] copies lossless PNG through firefox-image-data", async () => {
      const session = new Scope();
      const clipboard = createFirefoxClipboard();
      const releases = createReleaseCounter();
      const encoded = createOutput(
        [createPart("png-bytes", "image/png")],
        "image/png"
      );

      const handle = await runDeliver({
        action: "copy",
        clipboardDeps: clipboard.deps,
        downloads: createFakeDownloads().manager,
        encoded,
        onLeaseRelease: releases.hook,
        sessionScope: session,
        strategy: "firefox-image-data",
        target: backgroundTarget(),
      });

      expectDone(handle.outcome);
      expect(clipboard.calls).toHaveLength(1);
      expect(clipboard.calls[0]?.type).toBe("png");
      expect(releases.count()).toBe(1);
    });

    it("[I1] copies lossless PNG through the click-armed page promise", async () => {
      const session = new Scope();
      const clipboard = createPageClipboard({ ok: true });
      const releases = createReleaseCounter();
      const encoded = createOutput(
        [createPart("png-bytes", "image/png")],
        "image/png"
      );

      const handle = await runDeliver({
        action: "copy",
        clipboardDeps: clipboard.deps,
        deliveryMode: "page-promise",
        downloads: createFakeDownloads().manager,
        encoded,
        onLeaseRelease: releases.hook,
        sessionScope: session,
        strategy: "page-promise",
        target: copyTarget(clipboard.target),
      });

      expectDone(handle.outcome);
      expect(clipboard.announcements()).toBe(1);
      expect(clipboard.sent).toHaveLength(1);
      expect(clipboard.sent[0]?.blob).toBe(partAt(encoded, 0).blob);
      expect(releases.count()).toBe(1);
    });

    it("[I1] refuses to copy an encoded output that is not PNG", async () => {
      const session = new Scope();
      const clipboard = createNavigatorClipboard();
      const releases = createReleaseCounter();
      const encoded = createOutput(
        [createPart("jpeg-bytes", "image/jpeg")],
        "image/jpeg"
      );

      const handle = await runDeliver({
        action: "copy",
        clipboardDeps: clipboard.deps,
        downloads: createFakeDownloads().manager,
        encoded,
        onLeaseRelease: releases.hook,
        sessionScope: session,
        strategy: "sw-navigator",
        target: backgroundTarget(),
      });

      const failed = expectFailed(handle.outcome);
      expect(failed.failure).toStrictEqual({
        kind: "encode-mismatch",
        expected: "image/png",
        actual: "image/jpeg",
      });
      expect({
        canRetryCopy: failed.canRetryCopy,
        recoverable: failed.recoverable,
      }).toStrictEqual({ canRetryCopy: false, recoverable: false });
      expect(clipboard.calls()).toBe(0);
      expect(releases.count()).toBe(1);
    });
  });

  describe("capture/delivery: save [I20]", () => {
    it("[I20] saves three JPEG parts with the actual MIME extension", async () => {
      const session = new Scope();
      const downloads = createFakeDownloads();
      const releases = createReleaseCounter();
      const encoded = createOutput(
        [
          createPart("part-one", "image/jpeg", 640, 120),
          createPart("part-two", "image/jpeg", 640, 120),
          createPart("part-three", "image/jpeg", 640, 40),
        ],
        "image/jpeg"
      );

      const handle = await runDeliver({
        action: "save",
        downloads: downloads.manager,
        encoded,
        onLeaseRelease: releases.hook,
        sessionScope: session,
        target: backgroundTarget(),
      });

      const done = expectDone(handle.outcome);
      expect(downloads.calls.map((call) => call.filename)).toStrictEqual([
        "screenshot-1of3.jpg",
        "screenshot-2of3.jpg",
        "screenshot-3of3.jpg",
      ]);
      expect(downloads.calls.map((call) => call.mime)).toStrictEqual([
        "image/jpeg",
        "image/jpeg",
        "image/jpeg",
      ]);
      expect(done.summary).toStrictEqual({
        action: "save",
        mime: "image/jpeg",
        parts: 3,
        width: 640,
        height: 280,
      });
      expect(releases.count()).toBe(1);
      expect(handle.released()).toBeTruthy();
    });

    it("[I20] propagates a relabeled PNG consistently to names and summary", async () => {
      const session = new Scope();
      const downloads = createFakeDownloads();
      const releases = createReleaseCounter();
      const encoded = createOutput(
        [
          createPart("part-one", "image/png", 320, 100),
          createPart("part-two", "image/png", 320, 20),
        ],
        "image/png",
        {
          fallbackNotice: "Saved PNG · WebP not supported here",
          relabeledFrom: "image/webp",
        }
      );

      const handle = await runDeliver({
        action: "save",
        downloads: downloads.manager,
        encoded,
        onLeaseRelease: releases.hook,
        sessionScope: session,
        target: backgroundTarget(),
      });

      const done = expectDone(handle.outcome);
      expect(downloads.calls.map((call) => call.filename)).toStrictEqual([
        "screenshot-1of2.png",
        "screenshot-2of2.png",
      ]);
      expect(done.summary).toStrictEqual({
        action: "save",
        mime: "image/png",
        parts: 2,
        width: 320,
        height: 120,
        fallbackNotice: "Saved PNG · WebP not supported here",
      });
      expect(releases.count()).toBe(1);
    });

    it("[I20] stops at the first failed part and keeps the lease for recovery", async () => {
      const session = new Scope();
      const downloads = createFakeDownloads();
      const releases = createReleaseCounter();
      downloads.failAt(1, {
        kind: "unknown",
        cause: new Error("disk full"),
      });
      const encoded = createOutput(
        [
          createPart("part-one", "image/jpeg"),
          createPart("part-two", "image/jpeg"),
          createPart("part-three", "image/jpeg"),
        ],
        "image/jpeg"
      );

      const handle = await runDeliver({
        action: "save",
        downloads: downloads.manager,
        encoded,
        onLeaseRelease: releases.hook,
        sessionScope: session,
        target: backgroundTarget(),
      });

      const failed = expectFailed(handle.outcome);
      expect({
        canRetryCopy: failed.canRetryCopy,
        calls: downloads.calls.length,
        recoverable: failed.recoverable,
        released: handle.released(),
        releases: releases.count(),
      }).toStrictEqual({
        canRetryCopy: false,
        calls: 2,
        recoverable: true,
        released: false,
        releases: 0,
      });

      const recovery = await handle.saveRecovered({ kind: "background" });

      expect({
        calls: downloads.calls.length,
        released: handle.released(),
        releases: releases.count(),
        status: recovery.status,
      }).toStrictEqual({
        calls: 5,
        released: true,
        releases: 1,
        status: "done",
      });
    });
  });

  describe("capture/delivery: lease lifetime [I22]", () => {
    it("[I22] releases exactly once on a confirmed copy", async () => {
      const session = new Scope();
      const releases = createReleaseCounter();
      const clipboard = createNavigatorClipboard();

      const handle = await runDeliver({
        action: "copy",
        clipboardDeps: clipboard.deps,
        downloads: createFakeDownloads().manager,
        encoded: createOutput(
          [createPart("png-bytes", "image/png")],
          "image/png"
        ),
        onLeaseRelease: releases.hook,
        sessionScope: session,
        target: backgroundTarget(),
      });

      expect(handle.outcome.status).toBe("done");
      expect(releases.count()).toBe(1);
    });

    it("[I22] releases exactly once on a confirmed save", async () => {
      const session = new Scope();
      const releases = createReleaseCounter();
      const downloads = createFakeDownloads();

      const handle = await runDeliver({
        action: "save",
        downloads: downloads.manager,
        encoded: createOutput(
          [createPart("png-bytes", "image/png")],
          "image/png"
        ),
        onLeaseRelease: releases.hook,
        sessionScope: session,
        target: backgroundTarget(),
      });

      expect(handle.outcome.status).toBe("done");
      expect(releases.count()).toBe(1);
    });

    it("[I22] releases exactly once when saveRecovered saves a blocked copy", async () => {
      const session = new Scope();
      const releases = createReleaseCounter();
      const clipboard = createNavigatorClipboard(new Error("Clipboard denied"));
      const downloads = createFakeDownloads();

      const handle = await runDeliver({
        action: "copy",
        clipboardDeps: clipboard.deps,
        downloads: downloads.manager,
        encoded: createOutput(
          [createPart("png-bytes", "image/png")],
          "image/png"
        ),
        onLeaseRelease: releases.hook,
        sessionScope: session,
        strategy: "sw-navigator",
        target: backgroundTarget(),
      });

      const failed = expectFailed(handle.outcome);
      expect(failed.failure.kind).toBe("clipboard-blocked");
      expect({
        recoverable: failed.recoverable,
        releases: releases.count(),
      }).toStrictEqual({ recoverable: true, releases: 0 });

      const recovery = await handle.saveRecovered({ kind: "background" });

      expect({
        clipboardCalls: clipboard.calls(),
        released: handle.released(),
        releases: releases.count(),
        saves: downloads.calls.length,
        status: recovery.status,
      }).toStrictEqual({
        clipboardCalls: 1,
        released: true,
        releases: 1,
        saves: 1,
        status: "done",
      });
    });

    it("[I22] releases exactly once when copyRecovered retries successfully", async () => {
      const session = new Scope();
      const releases = createReleaseCounter();
      const first = createPageClipboard({ kind: "blocked", ok: false });
      const retry = createPageClipboard({ ok: true });

      const handle = await runDeliver({
        action: "copy",
        clipboardDeps: first.deps,
        deliveryMode: "page-promise",
        downloads: createFakeDownloads().manager,
        encoded: createOutput(
          [createPart("png-bytes", "image/png")],
          "image/png"
        ),
        onLeaseRelease: releases.hook,
        sessionScope: session,
        strategy: "page-promise",
        target: copyTarget(first.target),
      });

      const failed = expectFailed(handle.outcome);
      expect({
        canRetryCopy: failed.canRetryCopy,
        releases: releases.count(),
      }).toStrictEqual({ canRetryCopy: true, releases: 0 });

      const recovery = await handle.copyRecovered(retry.target);

      expect({
        announcements: retry.announcements(),
        released: handle.released(),
        releases: releases.count(),
        status: recovery.status,
      }).toStrictEqual({
        announcements: 1,
        released: true,
        releases: 1,
        status: "done",
      });
    });

    it("[I22] releases exactly once on explicit release, then never again", async () => {
      const session = new Scope();
      const releases = createReleaseCounter();
      const clipboard = createNavigatorClipboard(new Error("Clipboard denied"));

      const handle = await runDeliver({
        action: "copy",
        clipboardDeps: clipboard.deps,
        downloads: createFakeDownloads().manager,
        encoded: createOutput(
          [createPart("png-bytes", "image/png")],
          "image/png"
        ),
        onLeaseRelease: releases.hook,
        sessionScope: session,
        target: backgroundTarget(),
      });

      expect(releases.count()).toBe(0);
      expect(handle.released()).toBeFalsy();

      await handle.release();
      expect(releases.count()).toBe(1);

      await handle.release();
      await session.close();
      vi.advanceTimersByTime(LEASE_TTL_MS * 2);
      expect(releases.count()).toBe(1);
      expect(handle.released()).toBeTruthy();
    });

    it("[I22] releases exactly once on session close and never again", async () => {
      const session = new Scope();
      const releases = createReleaseCounter();
      const clipboard = createNavigatorClipboard(new Error("Clipboard denied"));

      const handle = await runDeliver({
        action: "copy",
        clipboardDeps: clipboard.deps,
        downloads: createFakeDownloads().manager,
        encoded: createOutput(
          [createPart("png-bytes", "image/png")],
          "image/png"
        ),
        onLeaseRelease: releases.hook,
        sessionScope: session,
        target: backgroundTarget(),
      });

      expect(releases.count()).toBe(0);

      await session.close();
      expect({
        released: handle.released(),
        releases: releases.count(),
      }).toStrictEqual({ released: true, releases: 1 });

      await session.close();
      vi.advanceTimersByTime(LEASE_TTL_MS * 2);
      expect(releases.count()).toBe(1);

      await expect(
        handle.saveRecovered({ kind: "background" })
      ).resolves.toStrictEqual({ status: "gone" });
      expect(releases.count()).toBe(1);
    });

    it("[I22] releases exactly once at the ten-minute lease cap", async () => {
      const session = new Scope();
      const releases = createReleaseCounter();
      const clipboard = createNavigatorClipboard(new Error("Clipboard denied"));

      const handle = await runDeliver({
        action: "copy",
        clipboardDeps: clipboard.deps,
        downloads: createFakeDownloads().manager,
        encoded: createOutput(
          [createPart("png-bytes", "image/png")],
          "image/png"
        ),
        onLeaseRelease: releases.hook,
        sessionScope: session,
        target: backgroundTarget(),
      });

      expect(releases.count()).toBe(0);

      vi.advanceTimersByTime(LEASE_TTL_MS - 1);
      expect(releases.count()).toBe(0);

      vi.advanceTimersByTime(1);
      expect({
        released: handle.released(),
        releases: releases.count(),
      }).toStrictEqual({ released: true, releases: 1 });

      vi.advanceTimersByTime(LEASE_TTL_MS);
      await session.close();
      expect(releases.count()).toBe(1);
      await expect(
        handle.copyRecovered(createPageClipboard({ ok: true }).target)
      ).resolves.toStrictEqual({ status: "gone" });
    });

    it("[I22] releases exactly once when the registry dismisses a handle", async () => {
      const session = new Scope();
      const releases = createReleaseCounter();
      const registry = createDeliveryRegistry();
      const clipboard = createNavigatorClipboard(new Error("Clipboard denied"));

      const handle = await runDeliver({
        action: "copy",
        clipboardDeps: clipboard.deps,
        downloads: createFakeDownloads().manager,
        encoded: createOutput(
          [createPart("png-bytes", "image/png")],
          "image/png"
        ),
        onLeaseRelease: releases.hook,
        sessionScope: session,
        target: backgroundTarget(),
      });

      registry.set(captureId, handle);
      expect(registry.get(captureId)).toBe(handle);

      await expect(registry.dismiss(captureId)).resolves.toBeTruthy();
      expect({
        handle: registry.get(captureId),
        releases: releases.count(),
      }).toStrictEqual({ handle: undefined, releases: 1 });

      await expect(registry.dismiss(captureId)).resolves.toBeFalsy();
      await session.close();
      vi.advanceTimersByTime(LEASE_TTL_MS);
      expect(releases.count()).toBe(1);
    });
  });

  describe("capture/delivery: insecure page recovery [D18]", () => {
    it("skips the clipboard in recover mode and retains the PNG", async () => {
      const session = new Scope();
      const releases = createReleaseCounter();
      const clipboard = createPageClipboard({ ok: true });
      const downloads = createFakeDownloads();
      const encoded = createOutput(
        [createPart("png-bytes", "image/png", 300, 200)],
        "image/png"
      );

      const handle = await runDeliver({
        action: "copy",
        clipboardDeps: clipboard.deps,
        deliveryMode: "recover",
        downloads: downloads.manager,
        encoded,
        onLeaseRelease: releases.hook,
        sessionScope: session,
        strategy: "page-promise",
        target: copyTarget(clipboard.target),
      });

      const failed = expectFailed(handle.outcome);
      expect({
        canRetryCopy: failed.canRetryCopy,
        failure: failed.failure.kind,
        recoverable: failed.recoverable,
      }).toStrictEqual({
        canRetryCopy: false,
        failure: "clipboard-blocked",
        recoverable: true,
      });
      expect({
        announcements: clipboard.announcements(),
        released: handle.released(),
        releases: releases.count(),
        sent: clipboard.sent.length,
      }).toStrictEqual({
        announcements: 0,
        released: false,
        releases: 0,
        sent: 0,
      });

      const recovery = await handle.saveRecovered({ kind: "background" });

      expect({
        filenames: downloads.calls.map((call) => call.filename),
        released: handle.released(),
        releases: releases.count(),
        status: recovery.status,
      }).toStrictEqual({
        filenames: ["screenshot.png"],
        released: true,
        releases: 1,
        status: "done",
      });
    });

    it("returns gone after the lease cap even without a timer callback", async () => {
      const session = new Scope();
      const releases = createReleaseCounter();
      let clock = 0;
      const handle = await runDeliver({
        action: "copy",
        downloads: createFakeDownloads().manager,
        encoded: createOutput(
          [createPart("png-bytes", "image/png")],
          "image/png"
        ),
        leaseTtlMs: 1000,
        now: () => clock,
        onLeaseRelease: releases.hook,
        sessionScope: session,
        strategy: "page-promise",
        deliveryMode: "recover",
        target: backgroundTarget(),
      });

      expect(handle.released()).toBeFalsy();
      clock = 1000;

      await expect(
        handle.saveRecovered({ kind: "background" })
      ).resolves.toStrictEqual({ status: "gone" });
      expect({
        released: handle.released(),
        releases: releases.count(),
      }).toStrictEqual({ released: true, releases: 1 });
    });
  });

  describe("capture/delivery: registry [I22]", () => {
    it("returns gone when the lease is missing after a simulated SW restart", async () => {
      const registry = createDeliveryRegistry();
      const missing = asCaptureId("capture-lost-with-the-sw");
      const clipboard = createPageClipboard({ ok: true });

      await expect(
        registry.saveRecovered(missing, { kind: "background" })
      ).resolves.toStrictEqual({ status: "gone" });
      await expect(
        registry.copyRecovered(missing, clipboard.target)
      ).resolves.toStrictEqual({ status: "gone" });
    });

    it("routes saveRecovered and copyRecovered through the stored handle", async () => {
      const session = new Scope();
      const releases = createReleaseCounter();
      const registry = createDeliveryRegistry();
      const downloads = createFakeDownloads();
      const blocked = createPageClipboard({ kind: "blocked", ok: false });
      const retry = createPageClipboard({ ok: true });

      const handle = await runDeliver({
        action: "copy",
        clipboardDeps: blocked.deps,
        deliveryMode: "page-promise",
        downloads: downloads.manager,
        encoded: createOutput(
          [createPart("png-bytes", "image/png")],
          "image/png"
        ),
        onLeaseRelease: releases.hook,
        sessionScope: session,
        strategy: "page-promise",
        target: copyTarget(blocked.target),
      });
      registry.set(captureId, handle);

      const copyResult = await registry.copyRecovered(captureId, retry.target);

      expect(copyResult.status).toBe("done");
      expect(releases.count()).toBe(1);
      expect(registry.get(captureId)).toBeUndefined();
      await expect(
        registry.saveRecovered(captureId, { kind: "background" })
      ).resolves.toStrictEqual({ status: "gone" });
    });

    it("releases every handle once on clear", async () => {
      const session = new Scope();
      const registry = createDeliveryRegistry();
      const firstCookies = createReleaseCounter();
      const secondCookies = createReleaseCounter();
      const clipboard = createNavigatorClipboard(new Error("Clipboard denied"));

      const first = await runDeliver({
        action: "copy",
        clipboardDeps: clipboard.deps,
        downloads: createFakeDownloads().manager,
        encoded: createOutput([createPart("first", "image/png")], "image/png"),
        onLeaseRelease: firstCookies.hook,
        sessionScope: session,
        target: backgroundTarget(),
      });
      const second = await runDeliver({
        action: "copy",
        clipboardDeps: clipboard.deps,
        downloads: createFakeDownloads().manager,
        encoded: createOutput([createPart("second", "image/png")], "image/png"),
        onLeaseRelease: secondCookies.hook,
        sessionScope: session,
        target: backgroundTarget(),
      });

      registry.set(asCaptureId("first-capture"), first);
      registry.set(asCaptureId("second-capture"), second);

      await registry.clear();

      expect(firstCookies.count()).toBe(1);
      expect(secondCookies.count()).toBe(1);
      expect(registry.get(asCaptureId("first-capture"))).toBeUndefined();
      expect(registry.get(asCaptureId("second-capture"))).toBeUndefined();
    });
  });
});
