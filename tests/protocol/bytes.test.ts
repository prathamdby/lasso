import { Buffer } from "node:buffer";

import { describe, expect, it } from "vitest";

import type { RawChannel } from "../../src/protocol/bytes";
import {
  MAX_FRAME_RAW_BYTES,
  MAX_TRANSFER_BYTES,
  base64ToBytes,
  bytesToBase64,
  createByteReceiver,
  createByteSender,
} from "../../src/protocol/bytes";
import {
  asCaptureId,
  byteAckEnvelope,
  readWireEnvelope,
} from "../../src/protocol/envelope";
import type {
  ByteAbortEnvelope,
  ByteAckEnvelope,
  ByteFrameEnvelope,
  CaptureId,
  WireEnvelope,
} from "../../src/protocol/envelope";

interface RawEndpoint extends RawChannel {
  readonly sent: WireEnvelope[];
  readonly handlerCount: () => number;
  readonly connectPeer: (peer: RawEndpoint) => void;
  readonly deliver: (message: WireEnvelope) => void;
  readonly inject: (message: WireEnvelope) => void;
  onSend: ((message: WireEnvelope) => void) | undefined;
}

const createRawEndpoint = (): RawEndpoint => {
  const handlers = new Set<(message: WireEnvelope) => void>();
  const sent: WireEnvelope[] = [];
  let peer: RawEndpoint | undefined;
  let sendHook: ((message: WireEnvelope) => void) | undefined;

  const deliver = (message: WireEnvelope): void => {
    for (const handler of handlers) {
      handler(message);
    }
  };

  return {
    connectPeer: (nextPeer) => {
      peer = nextPeer;
    },
    deliver,
    get handlerCount() {
      return () => handlers.size;
    },
    inject: (message) => {
      deliver(message);
    },
    get onSend() {
      return sendHook;
    },
    set onSend(nextHook: ((message: WireEnvelope) => void) | undefined) {
      sendHook = nextHook;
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
        throw new Error("Endpoint received an invalid envelope");
      }
      sent.push(envelope);
      sendHook?.(envelope);
      if (peer !== undefined) {
        queueMicrotask(() => {
          peer?.deliver(envelope);
        });
      }
    },
    sent,
  };
};

const flush = (): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  setTimeout(() => {
    resolve(undefined);
  }, 0);
  return promise;
};

const captureId: CaptureId = asCaptureId("capture-bytes");

const makeBytes = (
  length: number,
  seed = 123_456_789
): Uint8Array<ArrayBuffer> => {
  const buffer = new ArrayBuffer(length);
  const bytes = new Uint8Array(buffer);
  let value = seed;
  for (let index = 0; index < length; index += 1) {
    value = (value * 48_271) % 2_147_483_647;
    bytes[index] = value % 256;
  }
  return bytes;
};

const isFrame = (message: WireEnvelope): message is ByteFrameEnvelope =>
  message.kind === "bytes-frame";

const isAck = (message: WireEnvelope): message is ByteAckEnvelope =>
  message.kind === "bytes-ack";

const isAbort = (message: WireEnvelope): message is ByteAbortEnvelope =>
  message.kind === "bytes-abort";

const framesOf = (endpoint: RawEndpoint): ByteFrameEnvelope[] =>
  endpoint.sent.filter(isFrame);

const acksOf = (endpoint: RawEndpoint): ByteAckEnvelope[] =>
  endpoint.sent.filter(isAck);

const encodeFrameSizes = (frames: readonly ByteFrameEnvelope[]): number[] =>
  frames.map((frame) => base64ToBytes(frame.data).byteLength);

describe("protocol/bytes", () => {
  it("round-trips every byte value through base64", () => {
    const bytes = new Uint8Array([0, 1, 127, 128, 254, 255]);
    const decoded = base64ToBytes(bytesToBase64(bytes));

    expect(Buffer.from(decoded).equals(Buffer.from(bytes))).toBeTruthy();
  });

  it("round-trips a multi-frame blob and caps every frame", async () => {
    const input = makeBytes(9 * 1024 * 1024);
    const sender = createByteSender();
    const receiver = createByteReceiver();
    const senderPort = createRawEndpoint();
    const receiverPort = createRawEndpoint();
    senderPort.connectPeer(receiverPort);
    receiverPort.connectPeer(senderPort);
    const transferId = "transfer-large";
    const { signal } = new AbortController();

    const sending = sender.send(senderPort, {
      blob: new Blob([input]),
      captureId,
      signal,
      transferId,
    });
    const received = receiver.receive(receiverPort, {
      captureId,
      mime: "image/png",
      signal,
      transferId,
    });
    const [blob] = await Promise.all([received, sending]);
    const output = new Uint8Array(await blob.arrayBuffer());

    expect({
      bytesEqual: Buffer.from(output).equals(Buffer.from(input)),
      frameSizes: encodeFrameSizes(framesOf(senderPort)),
      frames: framesOf(senderPort).length,
      acked: acksOf(receiverPort).length,
    }).toStrictEqual({
      acked: 3,
      bytesEqual: true,
      frameSizes: [MAX_FRAME_RAW_BYTES, MAX_FRAME_RAW_BYTES, 1024 * 1024],
      frames: 3,
    });
  }, 15_000);

  it("keeps at most two unacked frames in flight", async () => {
    const sender = createByteSender({ chunkBytes: 10 });
    const endpoint = createRawEndpoint();
    const transferId = "transfer-window";
    const sending = sender.send(endpoint, {
      blob: new Blob([makeBytes(45)]),
      captureId,
      signal: new AbortController().signal,
      transferId,
    });
    await flush();

    const beforeAck = framesOf(endpoint).length;
    endpoint.inject(byteAckEnvelope(transferId, 0));
    await flush();
    const afterAck = framesOf(endpoint).length;
    for (const seq of [0, 1, 2, 3, 4]) {
      endpoint.inject(byteAckEnvelope(transferId, seq));
    }
    await sending;

    expect({
      afterAck,
      beforeAck,
      sent: framesOf(endpoint).length,
    }).toStrictEqual({ afterAck: 3, beforeAck: 2, sent: 5 });
  });

  it("queues a third transfer until a slot frees", async () => {
    const sender = createByteSender({ chunkBytes: 1 });
    const firstPort = createRawEndpoint();
    const secondPort = createRawEndpoint();
    const thirdPort = createRawEndpoint();
    const firstController = new AbortController();
    const secondController = new AbortController();
    const thirdController = new AbortController();
    const blob = new Blob([makeBytes(1)]);

    const first = sender.send(firstPort, {
      blob,
      captureId,
      signal: firstController.signal,
      transferId: "transfer-1",
    });
    const second = sender.send(secondPort, {
      blob,
      captureId,
      signal: secondController.signal,
      transferId: "transfer-2",
    });
    const third = sender.send(thirdPort, {
      blob,
      captureId,
      signal: thirdController.signal,
      transferId: "transfer-3",
    });
    await flush();

    const queued = {
      first: framesOf(firstPort).length,
      second: framesOf(secondPort).length,
      third: framesOf(thirdPort).length,
    };

    firstPort.inject(byteAckEnvelope("transfer-1", 0));
    await first;
    await flush();
    const thirdStarted = framesOf(thirdPort).length;
    thirdPort.inject(byteAckEnvelope("transfer-3", 0));
    await third;
    secondController.abort();

    await expect(second).rejects.toMatchObject({ name: "AbortError" });

    expect({ queued, thirdStarted }).toStrictEqual({
      queued: { first: 1, second: 1, third: 0 },
      thirdStarted: 1,
    });
  });

  it("aborts a queued transfer immediately", async () => {
    const sender = createByteSender({ chunkBytes: 1 });
    const firstPort = createRawEndpoint();
    const secondPort = createRawEndpoint();
    const thirdPort = createRawEndpoint();
    const firstController = new AbortController();
    const secondController = new AbortController();
    const thirdController = new AbortController();
    const blob = new Blob([makeBytes(1)]);

    const first = sender.send(firstPort, {
      blob,
      captureId,
      signal: firstController.signal,
      transferId: "transfer-1",
    });
    const second = sender.send(secondPort, {
      blob,
      captureId,
      signal: secondController.signal,
      transferId: "transfer-2",
    });
    const third = sender.send(thirdPort, {
      blob,
      captureId,
      signal: thirdController.signal,
      transferId: "transfer-3",
    });
    await flush();
    thirdController.abort();

    await expect(third).rejects.toMatchObject({ name: "AbortError" });
    const thirdFrames = framesOf(thirdPort).length;
    firstController.abort();
    secondController.abort();
    await Promise.allSettled([first, second]);

    expect(thirdFrames).toBe(0);
  });

  it("rejects an oversized blob before sending a frame", async () => {
    const sender = createByteSender();
    const endpoint = createRawEndpoint();
    const oversized = {
      size: MAX_TRANSFER_BYTES + 1,
    } as unknown as Blob;
    const sending = sender.send(endpoint, {
      blob: oversized,
      captureId,
      signal: new AbortController().signal,
      transferId: "transfer-too-large",
    });

    await expect(sending).rejects.toMatchObject({ code: "too-large" });
    expect(framesOf(endpoint)).toHaveLength(0);
  });

  it("rejects a receiver after the stall timeout and aborts the sender", async () => {
    const receiver = createByteReceiver({ stallMs: 20 });
    const endpoint = createRawEndpoint();
    const receiving = receiver.receive(endpoint, {
      captureId,
      mime: "image/png",
      signal: new AbortController().signal,
      transferId: "transfer-stalled",
    });

    await expect(receiving).rejects.toMatchObject({ code: "stalled" });

    expect({
      aborts: endpoint.sent.filter(isAbort).length,
      handlers: endpoint.handlerCount(),
    }).toStrictEqual({ aborts: 1, handlers: 0 });
  });
});
