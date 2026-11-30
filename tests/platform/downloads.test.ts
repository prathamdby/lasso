// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Failure } from "../../src/core/failure";
import type { Scope } from "../../src/core/scope";
import { Scope as CaptureScope } from "../../src/core/scope";
import type {
  AnchorSaveRequest,
  DownloadBrowser,
  DownloadOptions,
  OffscreenBrowser,
  SaveOutcome,
  UrlObjectApi,
} from "../../src/platform/downloads";
import {
  ANCHOR_REVOKE_MS,
  OFFSCREEN_IDLE_CLOSE_MS,
  createDownloadManager,
  filenameForPart,
  isSaveFailed,
  triggerAnchorDownload,
} from "../../src/platform/downloads";
import type { RawChannel, ByteSender } from "../../src/protocol/bytes";
import { createByteReceiver, createByteSender } from "../../src/protocol/bytes";
import type { WireEnvelope } from "../../src/protocol/envelope";
import { asCaptureId, readWireEnvelope } from "../../src/protocol/envelope";

interface FakeDownloads {
  readonly api: DownloadBrowser;
  readonly calls: DownloadOptions[];
  readonly failNext: (error: Error) => void;
  readonly nextId: () => number;
}

const createFakeDownloads = (): FakeDownloads => {
  const calls: DownloadOptions[] = [];
  let nextId = 1;
  let failure: Error | undefined;

  const api: DownloadBrowser = {
    downloads: {
      download: (options) => {
        calls.push(options);
        if (failure !== undefined) {
          const error = failure;
          failure = undefined;
          return Promise.reject(error);
        }
        const id = nextId;
        nextId += 1;
        return Promise.resolve(id);
      },
    },
  };

  return {
    api,
    calls,
    failNext: (error) => {
      failure = error;
    },
    nextId: () => nextId,
  };
};

interface FakeOffscreen {
  readonly api: OffscreenBrowser;
  readonly closeCalls: () => number;
  readonly createCalls: {
    readonly reasons: readonly string[];
    readonly url: string;
    readonly justification: string;
  }[];
  readonly hold: () => void;
  readonly release: () => void;
}

const createFakeOffscreen = (): FakeOffscreen => {
  const createCalls: FakeOffscreen["createCalls"] = [];
  let closeCount = 0;
  let gate: Promise<undefined> | undefined;
  let releaseGate: (() => void) | undefined;

  const api: OffscreenBrowser = {
    offscreen: {
      closeDocument: () => {
        closeCount += 1;
        return Promise.resolve();
      },
      createDocument: (options) => {
        createCalls.push(options);
        return gate ?? Promise.resolve();
      },
    },
  };

  return {
    api,
    closeCalls: () => closeCount,
    createCalls,
    hold: () => {
      const deferred = Promise.withResolvers<undefined>();
      gate = deferred.promise;
      releaseGate = () => {
        deferred.resolve(undefined);
      };
    },
    release: () => {
      releaseGate?.();
      releaseGate = undefined;
      gate = undefined;
    },
  };
};

interface FakeUrlApi {
  readonly api: UrlObjectApi;
  readonly created: string[];
  readonly revoked: string[];
}

const createFakeUrlApi = (): FakeUrlApi => {
  const created: string[] = [];
  const revoked: string[] = [];
  let nextId = 1;

  return {
    api: {
      createObjectURL: () => {
        const url = `blob:background-${nextId}`;
        nextId += 1;
        created.push(url);
        return url;
      },
      revokeObjectURL: (url) => {
        revoked.push(url);
      },
    },
    created,
    revoked,
  };
};

const flush = async (remaining = 12): Promise<void> => {
  if (remaining <= 0) {
    return;
  }
  await Promise.resolve();
  await flush(remaining - 1);
};

const ignoreUrl = (): void => {
  // The spy records the call; happy-dom has no object URL to release.
};

const ignoreAnchorClick = function ignoreAnchorClick(): void {
  // happy-dom has no navigation to trigger.
};

const noop = (): void => {
  // Nothing to do in this fake transport.
};

const settled = async (promise: Promise<SaveOutcome>): Promise<SaveOutcome> =>
  await promise;

const expectSaveFailed = (outcome: SaveOutcome): Failure => {
  expect(outcome.ok).toBeFalsy();
  if (outcome.ok) {
    throw new Error("expected a failed save");
  }
  expect(isSaveFailed(outcome.failure)).toBeTruthy();
  return outcome.failure;
};

describe("platform/downloads", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("part filenames", () => {
    it("uses the actual MIME extension for a single part", () => {
      expect(filenameForPart(0, 1, "image/png")).toBe("screenshot.png");
      expect(filenameForPart(0, 1, "image/jpeg")).toBe("screenshot.jpg");
      expect(filenameForPart(0, 1, "image/webp")).toBe("screenshot.webp");
    });

    it("numbers multi-part files with the actual MIME extension (A8)", () => {
      expect(filenameForPart(0, 3, "image/jpeg")).toBe("screenshot-1of3.jpg");
      expect(filenameForPart(1, 3, "image/webp")).toBe("screenshot-2of3.webp");
      expect(filenameForPart(2, 3, "image/png")).toBe("screenshot-3of3.png");
    });

    it("normalizes MIME parameters and casing", () => {
      expect(filenameForPart(0, 1, "IMAGE/JPEG; charset=binary")).toBe(
        "screenshot.jpg"
      );
    });

    it("rejects an index outside the part range", () => {
      expect(() => filenameForPart(3, 3, "image/png")).toThrow(RangeError);
      expect(() => filenameForPart(-1, 3, "image/png")).toThrow(RangeError);
      expect(() => filenameForPart(0, 0, "image/png")).toThrow(RangeError);
    });
  });

  describe("Chrome offscreen", () => {
    it("reuses an offscreen document that survived a service-worker restart", async () => {
      const downloads = createFakeDownloads();
      const offscreen = createFakeOffscreen();
      const contextQueries: string[][] = [];
      const manager = createDownloadManager({
        browser: downloads.api,
        offscreen: offscreen.api,
        revokeOffscreenUrl: () => Promise.resolve(),
        runtime: {
          getContexts: (filter) => {
            contextQueries.push([...filter.contextTypes]);
            return Promise.resolve(
              filter.contextTypes.includes("OFFSCREEN_DOCUMENT") ? [{}] : []
            );
          },
        },
        sendBlobToOffscreen: () => Promise.resolve("blob:offscreen-reused"),
        strategy: "offscreen",
      });

      const saving = manager.saveBlob(new Blob(["png"]), "screenshot.png", {
        kind: "background",
      });
      await flush();

      expect(offscreen.createCalls).toHaveLength(0);
      expect(contextQueries).toStrictEqual([["OFFSCREEN_DOCUMENT"]]);
      expect(downloads.calls).toStrictEqual([
        {
          filename: "screenshot.png",
          saveAs: false,
          url: "blob:offscreen-reused",
        },
      ]);

      manager.handleDownloadChanged({ id: 1, state: { current: "complete" } });
      await expect(settled(saving)).resolves.toStrictEqual({
        downloadId: 1,
        ok: true,
      });
      await vi.advanceTimersByTimeAsync(OFFSCREEN_IDLE_CLOSE_MS);
      expect(offscreen.closeCalls()).toBe(1);
    });

    it("creates the document once for concurrent saves", async () => {
      const downloads = createFakeDownloads();
      const offscreen = createFakeOffscreen();
      const sent: Blob[] = [];
      offscreen.hold();
      const manager = createDownloadManager({
        browser: downloads.api,
        offscreen: offscreen.api,
        revokeOffscreenUrl: () => Promise.resolve(),
        sendBlobToOffscreen: (blob) => {
          sent.push(blob);
          return Promise.resolve(`blob:offscreen-${sent.length}`);
        },
        strategy: "offscreen",
      });

      const first = manager.saveBlob(
        new Blob(["first"]),
        "screenshot-1of2.png",
        { kind: "background" }
      );
      const second = manager.saveBlob(
        new Blob(["second"]),
        "screenshot-2of2.png",
        { kind: "background" }
      );

      expect(offscreen.createCalls[0]).toStrictEqual({
        justification: "Create object URLs for screenshot downloads",
        reasons: ["BLOBS"],
        url: "offscreen.html",
      });
      offscreen.release();
      await flush();
      expect(offscreen.createCalls).toHaveLength(1);
      expect(downloads.calls).toHaveLength(2);

      manager.handleDownloadChanged({ id: 1, state: { current: "complete" } });
      manager.handleDownloadChanged({ id: 2, state: { current: "complete" } });
      await expect(settled(first)).resolves.toStrictEqual({
        downloadId: 1,
        ok: true,
      });
      await expect(settled(second)).resolves.toStrictEqual({
        downloadId: 2,
        ok: true,
      });
    });

    it("revokes the URL on complete and closes the document after 30 s idle", async () => {
      const downloads = createFakeDownloads();
      const offscreen = createFakeOffscreen();
      const revoked: string[] = [];
      const manager = createDownloadManager({
        browser: downloads.api,
        offscreen: offscreen.api,
        revokeOffscreenUrl: (url) => {
          revoked.push(url);
          return Promise.resolve();
        },
        sendBlobToOffscreen: () => Promise.resolve("blob:offscreen-1"),
        strategy: "offscreen",
      });

      const saving = manager.saveBlob(new Blob(["png"]), "screenshot.png", {
        kind: "background",
      });
      await flush();
      expect(downloads.calls[0]).toStrictEqual({
        filename: "screenshot.png",
        saveAs: false,
        url: "blob:offscreen-1",
      });

      manager.handleDownloadChanged({ id: 1, state: { current: "complete" } });
      await expect(settled(saving)).resolves.toStrictEqual({
        downloadId: 1,
        ok: true,
      });
      expect(revoked).toStrictEqual(["blob:offscreen-1"]);

      await vi.advanceTimersByTimeAsync(OFFSCREEN_IDLE_CLOSE_MS - 1);
      expect(offscreen.closeCalls()).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(offscreen.closeCalls()).toBe(1);
    });

    it("cancels the idle close when another download starts", async () => {
      const downloads = createFakeDownloads();
      const offscreen = createFakeOffscreen();
      const manager = createDownloadManager({
        browser: downloads.api,
        offscreen: offscreen.api,
        revokeOffscreenUrl: () => Promise.resolve(),
        sendBlobToOffscreen: (_blob) =>
          Promise.resolve(`blob:offscreen-${downloads.nextId()}`),
        strategy: "offscreen",
      });

      const first = manager.saveBlob(new Blob(["one"]), "screenshot-1of2.png", {
        kind: "background",
      });
      await flush();
      manager.handleDownloadChanged({ id: 1, state: { current: "complete" } });
      await settled(first);

      await vi.advanceTimersByTimeAsync(OFFSCREEN_IDLE_CLOSE_MS - 1000);
      const second = manager.saveBlob(
        new Blob(["two"]),
        "screenshot-2of2.png",
        { kind: "background" }
      );
      await flush();

      await vi.advanceTimersByTimeAsync(1000);
      expect(offscreen.closeCalls()).toBe(0);

      manager.handleDownloadChanged({ id: 2, state: { current: "complete" } });
      await settled(second);
      await vi.advanceTimersByTimeAsync(OFFSCREEN_IDLE_CLOSE_MS);
      expect(offscreen.closeCalls()).toBe(1);
    });

    it("revokes the URL and fails when onChanged reports interrupted", async () => {
      const downloads = createFakeDownloads();
      const offscreen = createFakeOffscreen();
      const revoked: string[] = [];
      const manager = createDownloadManager({
        browser: downloads.api,
        offscreen: offscreen.api,
        revokeOffscreenUrl: (url) => {
          revoked.push(url);
          return Promise.resolve();
        },
        sendBlobToOffscreen: () => Promise.resolve("blob:offscreen-1"),
        strategy: "offscreen",
      });

      const saving = manager.saveBlob(new Blob(["png"]), "screenshot.png", {
        kind: "background",
      });
      await flush();
      manager.handleDownloadChanged({
        error: { current: "NETWORK_FAILED" },
        id: 1,
        state: { current: "interrupted" },
      });

      const failure = expectSaveFailed(await settled(saving));
      expect(failure.kind).toBe("unknown");
      expect(String(failure.kind === "unknown" ? failure.cause : "")).toContain(
        "NETWORK_FAILED"
      );
      expect(revoked).toStrictEqual(["blob:offscreen-1"]);
    });

    it("revokes the URL immediately when downloads.download rejects", async () => {
      const downloads = createFakeDownloads();
      const offscreen = createFakeOffscreen();
      const revoked: string[] = [];
      downloads.failNext(new Error("downloads API rejected"));
      const manager = createDownloadManager({
        browser: downloads.api,
        offscreen: offscreen.api,
        revokeOffscreenUrl: (url) => {
          revoked.push(url);
          return Promise.resolve();
        },
        sendBlobToOffscreen: () => Promise.resolve("blob:offscreen-1"),
        strategy: "offscreen",
      });

      const outcome = await manager.saveBlob(
        new Blob(["png"]),
        "screenshot.png",
        { kind: "background" }
      );

      expectSaveFailed(outcome);
      expect(revoked).toStrictEqual(["blob:offscreen-1"]);
      await vi.advanceTimersByTimeAsync(OFFSCREEN_IDLE_CLOSE_MS);
      expect(offscreen.closeCalls()).toBe(1);
    });

    it("does not close the offscreen document before it is created", async () => {
      const downloads = createFakeDownloads();
      const offscreen = createFakeOffscreen();
      const manager = createDownloadManager({
        browser: downloads.api,
        offscreen: offscreen.api,
        revokeOffscreenUrl: () => Promise.resolve(),
        sendBlobToOffscreen: () => Promise.reject(new Error("handoff failed")),
        strategy: "offscreen",
      });

      const outcome = await manager.saveBlob(
        new Blob(["png"]),
        "screenshot.png",
        { kind: "background" }
      );
      expect(outcome.ok).toBeFalsy();
      await vi.advanceTimersByTimeAsync(OFFSCREEN_IDLE_CLOSE_MS);
      expect(offscreen.closeCalls()).toBe(1);
    });

    it("clears timers and closes an open document on dispose", async () => {
      const downloads = createFakeDownloads();
      const offscreen = createFakeOffscreen();
      const manager = createDownloadManager({
        browser: downloads.api,
        offscreen: offscreen.api,
        revokeOffscreenUrl: () => Promise.resolve(),
        sendBlobToOffscreen: () => Promise.resolve("blob:offscreen-1"),
        strategy: "offscreen",
      });
      const saving = manager.saveBlob(new Blob(["png"]), "screenshot.png", {
        kind: "background",
      });
      await flush();
      manager.handleDownloadChanged({ id: 1, state: { current: "complete" } });
      await settled(saving);

      manager.dispose();
      await vi.advanceTimersByTimeAsync(OFFSCREEN_IDLE_CLOSE_MS);
      expect(offscreen.closeCalls()).toBe(1);
    });
  });

  describe("Firefox background URL", () => {
    it("creates an object URL and revokes it on complete", async () => {
      const downloads = createFakeDownloads();
      const urls = createFakeUrlApi();
      const manager = createDownloadManager({
        browser: downloads.api,
        strategy: "background-url",
        urlApi: urls.api,
      });

      const saving = manager.saveBlob(new Blob(["png"]), "screenshot.png", {
        kind: "background",
      });
      await flush();
      expect(downloads.calls[0]).toStrictEqual({
        filename: "screenshot.png",
        saveAs: false,
        url: "blob:background-1",
      });
      expect(urls.revoked).toStrictEqual([]);

      manager.handleDownloadChanged({ id: 1, state: { current: "complete" } });
      await expect(settled(saving)).resolves.toStrictEqual({
        downloadId: 1,
        ok: true,
      });
      expect(urls.revoked).toStrictEqual(["blob:background-1"]);
    });

    it("revokes the object URL on interrupted", async () => {
      const downloads = createFakeDownloads();
      const urls = createFakeUrlApi();
      const manager = createDownloadManager({
        browser: downloads.api,
        strategy: "background-url",
        urlApi: urls.api,
      });

      const saving = manager.saveBlob(new Blob(["png"]), "screenshot.png", {
        kind: "background",
      });
      await flush();
      manager.handleDownloadChanged({
        id: 1,
        state: { current: "interrupted" },
      });
      const outcome = await settled(saving);
      expect(outcome.ok).toBeFalsy();
      expect(urls.revoked).toStrictEqual(["blob:background-1"]);
    });

    it("revokes the object URL when downloads.download rejects", async () => {
      const downloads = createFakeDownloads();
      const urls = createFakeUrlApi();
      downloads.failNext(new Error("download rejected"));
      const manager = createDownloadManager({
        browser: downloads.api,
        strategy: "background-url",
        urlApi: urls.api,
      });

      const outcome = await manager.saveBlob(
        new Blob(["png"]),
        "screenshot.png",
        { kind: "background" }
      );
      expectSaveFailed(outcome);
      expect(urls.created).toStrictEqual(["blob:background-1"]);
      expect(urls.revoked).toStrictEqual(["blob:background-1"]);
    });
  });

  describe("Safari page anchor", () => {
    it("streams the blob to the page port and announces the save", async () => {
      const sent: {
        readonly port: RawChannel;
        readonly blob: Blob;
        readonly transferId: string;
      }[] = [];
      const sender: ByteSender = {
        send: (port, request) => {
          sent.push({
            blob: request.blob,
            port,
            transferId: request.transferId,
          });
          return Promise.resolve();
        },
      };
      const announcements: AnchorSaveRequest[] = [];
      const port = createRawPort();
      const captureId = asCaptureId("capture-anchor");
      const manager = createDownloadManager({
        byteSender: sender,
        makeTransferId: () => "transfer-anchor",
        strategy: "page-anchor",
      });
      const blob = new Blob(["png"], { type: "image/png" });

      const outcome = await manager.saveBlob(blob, "screenshot-2of3.png", {
        announce: (request) => {
          announcements.push(request);
          return Promise.resolve({ saved: true });
        },
        captureId,
        kind: "page",
        port,
      });

      expect(outcome).toStrictEqual({ ok: true });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toStrictEqual({
        blob,
        port,
        transferId: "transfer-anchor",
      });
      expect(announcements[0]).toStrictEqual({
        captureId,
        filename: "screenshot-2of3.png",
        mime: "image/png",
        sizeBytes: blob.size,
        transferId: "transfer-anchor",
      });
    });

    it("streams over the real byte channel and clicks the page anchor", async () => {
      const page = createRawEndpoint();
      const background = createRawEndpoint();
      page.connectPeer(background);
      background.connectPeer(page);

      const scope = new CaptureScope({ label: "page-anchor-test" });
      const revokeObjectURL = vi
        .spyOn(URL, "revokeObjectURL")
        .mockImplementation(ignoreUrl);
      const clicked: HTMLAnchorElement[] = [];
      vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
        function recordAnchorClick(this: HTMLAnchorElement): void {
          clicked.push(this);
        }
      );

      const captureId = asCaptureId("capture-stream");
      const manager = createDownloadManager({
        byteSender: createByteSender({ chunkBytes: 64 }),
        makeTransferId: () => "transfer-stream",
        strategy: "page-anchor",
      });
      const blob = new Blob(["a".repeat(300)], { type: "image/png" });

      const outcome = await manager.saveBlob(blob, "screenshot.png", {
        announce: async (request) => {
          const receiver = createByteReceiver();
          const received = await receiver.receive(page, {
            captureId: request.captureId,
            mime: request.mime,
            signal: new AbortController().signal,
            transferId: request.transferId,
          });
          triggerAnchorDownload(received, request.filename, document, scope);
          return { saved: true };
        },
        captureId,
        kind: "page",
        port: background,
      });

      expect(outcome).toStrictEqual({ ok: true });
      expect(clicked).toHaveLength(1);
      expect(clicked[0]).toMatchObject({ download: "screenshot.png" });
      expect(revokeObjectURL).not.toHaveBeenCalled();

      await scope.close();
      expect(revokeObjectURL).toHaveBeenCalledOnce();
    });

    it("fails when the receiver refuses the save", async () => {
      const sender: ByteSender = { send: () => Promise.resolve() };
      const manager = createDownloadManager({
        byteSender: sender,
        makeTransferId: () => "transfer-rejected",
        strategy: "page-anchor",
      });

      const outcome = await manager.saveBlob(
        new Blob(["png"]),
        "screenshot.png",
        {
          announce: () => Promise.reject(new Error("page refused the anchor")),
          captureId: asCaptureId("capture-rejected"),
          kind: "page",
          port: createRawPort(),
        }
      );

      expect(outcome.ok).toBeFalsy();
      if (outcome.ok) {
        throw new Error("expected a failed save");
      }
      expect(isSaveFailed(outcome.failure)).toBeTruthy();
    });

    it("fails a page-anchor save without a page target", async () => {
      const manager = createDownloadManager({
        byteSender: { send: () => Promise.resolve() },
        strategy: "page-anchor",
      });
      const outcome = await manager.saveBlob(
        new Blob(["png"]),
        "screenshot.png",
        { kind: "background" }
      );
      expect(outcome.ok).toBeFalsy();
    });
  });

  describe("anchor downloads", () => {
    it("creates an anchor, clicks it, and revokes after 60 s", () => {
      const createObjectURL = vi
        .spyOn(URL, "createObjectURL")
        .mockReturnValue("blob:anchor-1");
      const revokeObjectURL = vi
        .spyOn(URL, "revokeObjectURL")
        .mockImplementation(ignoreUrl);
      const clicked: HTMLAnchorElement[] = [];
      vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
        function recordAnchorClick(this: HTMLAnchorElement): void {
          clicked.push(this);
        }
      );

      triggerAnchorDownload(new Blob(["png"]), "screenshot-1of2.jpg", document);

      expect(createObjectURL).toHaveBeenCalledOnce();
      expect(clicked).toHaveLength(1);
      expect(clicked[0]).toMatchObject({
        download: "screenshot-1of2.jpg",
        href: "blob:anchor-1",
      });

      vi.advanceTimersByTime(ANCHOR_REVOKE_MS - 1);
      expect(revokeObjectURL).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:anchor-1");
    });

    it("revokes once when the scope closes before the timer", async () => {
      const revokeObjectURL = vi
        .spyOn(URL, "revokeObjectURL")
        .mockImplementation(ignoreUrl);
      vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:anchor-2");
      vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
        ignoreAnchorClick
      );
      const scope: Scope = new CaptureScope({ label: "anchor-scope" });

      triggerAnchorDownload(
        new Blob(["png"]),
        "screenshot.png",
        document,
        scope
      );
      await scope.close();
      expect(revokeObjectURL).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(ANCHOR_REVOKE_MS);
      expect(revokeObjectURL).toHaveBeenCalledOnce();
    });

    it("revokes immediately when the scope is already closed", () => {
      const revokeObjectURL = vi
        .spyOn(URL, "revokeObjectURL")
        .mockImplementation(ignoreUrl);
      vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:anchor-3");
      vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
        ignoreAnchorClick
      );
      const scope = new CaptureScope({ label: "closed-scope" });
      void scope.close();

      triggerAnchorDownload(
        new Blob(["png"]),
        "screenshot.png",
        document,
        scope
      );
      expect(revokeObjectURL).toHaveBeenCalledOnce();
    });
  });
});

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

const createRawPort = (): RawChannel => ({
  onRaw: () => noop,
  sendRaw: noop,
});
