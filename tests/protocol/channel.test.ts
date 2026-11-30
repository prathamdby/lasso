import { describe, expect, it } from "vitest";

import {
  acceptPopups,
  acceptSessions,
  connectSession,
} from "../../src/protocol/channel";
import type {
  BackgroundLink,
  PageSession,
  PopupSession,
  PortLike,
  PortSenderLike,
  RuntimeLike,
  SessionRejection,
} from "../../src/protocol/channel";
import {
  PROTOCOL_VERSION,
  POPUP_PORT,
  SESSION_PORT,
  asCaptureId,
  commandEnvelope,
  readWireEnvelope,
} from "../../src/protocol/envelope";
import type { CaptureId, DocumentNonce } from "../../src/protocol/envelope";
import type {
  PageOpResponse,
  PopupCommand,
  SessionCommand,
} from "../../src/protocol/ops";

interface FakeEvent<Value> {
  readonly addListener: (listener: (value: Value) => void) => void;
  readonly removeListener: (listener: (value: Value) => void) => void;
  readonly emit: (value: Value) => void;
  readonly size: () => number;
}

const createFakeEvent = <Value>(): FakeEvent<Value> => {
  const listeners = new Set<(value: Value) => void>();
  return {
    addListener: (listener) => {
      listeners.add(listener);
    },
    emit: (value) => {
      for (const listener of listeners) {
        listener(value);
      }
    },
    removeListener: (listener) => {
      listeners.delete(listener);
    },
    size: () => listeners.size,
  };
};

interface FakePort extends PortLike {
  readonly sent: unknown[];
  readonly closed: boolean;
  readonly disconnectCalls: number;
  readonly connectPeer: (peer: FakePort) => void;
  readonly deliver: (message: unknown) => void;
  readonly closeFromRemote: () => void;
  readonly setSender: (sender: PortSenderLike) => void;
}

const createFakePort = (
  name: string,
  initialSender?: PortSenderLike
): FakePort => {
  const onMessage = createFakeEvent<unknown>();
  const onDisconnect = createFakeEvent<undefined>();
  const sent: unknown[] = [];
  let sender = initialSender;
  let peer: FakePort | undefined;
  let closed = false;
  let disconnectCalls = 0;

  const deliver = (message: unknown): void => {
    if (!closed) {
      onMessage.emit(message);
    }
  };

  const closeFromRemote = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    onDisconnect.emit(undefined);
  };

  return {
    closeFromRemote,
    get closed() {
      return closed;
    },
    connectPeer: (nextPeer) => {
      peer = nextPeer;
    },
    deliver,
    disconnect: () => {
      disconnectCalls += 1;
      if (closed) {
        return;
      }
      closed = true;
      if (peer !== undefined) {
        queueMicrotask(() => {
          peer?.closeFromRemote();
        });
      }
    },
    get disconnectCalls() {
      return disconnectCalls;
    },
    name,
    onDisconnect,
    onMessage,
    postMessage: (message, _options?: unknown) => {
      if (closed) {
        throw new Error(`Port ${name} is closed`);
      }
      sent.push(message);
      if (peer !== undefined) {
        queueMicrotask(() => {
          peer?.deliver(message);
        });
      }
    },
    get sender() {
      return sender;
    },
    sent,
    setSender: (nextSender) => {
      sender = nextSender;
    },
  };
};

interface FakeRuntime extends RuntimeLike {
  readonly clients: FakePort[];
  readonly servers: FakePort[];
  readonly fire: (port: FakePort) => void;
}

const createFakeRuntime = (sessionSender?: PortSenderLike): FakeRuntime => {
  const onConnect = createFakeEvent<PortLike>();
  const clients: FakePort[] = [];
  const servers: FakePort[] = [];

  const connect = (connectInfo: { readonly name: string }): PortLike => {
    const client = createFakePort(connectInfo.name);
    const server = createFakePort(
      connectInfo.name,
      connectInfo.name === SESSION_PORT ? sessionSender : undefined
    );
    client.connectPeer(server);
    server.connectPeer(client);
    clients.push(client);
    servers.push(server);
    queueMicrotask(() => {
      if (!server.closed) {
        onConnect.emit(server);
      }
    });
    return client;
  };

  return {
    clients,
    connect,
    fire: (port) => {
      onConnect.emit(port);
    },
    onConnect,
    servers,
  };
};

const flush = (): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  setTimeout(() => {
    resolve(undefined);
  }, 0);
  return promise;
};

const asNonce = (value: string): DocumentNonce => value as DocumentNonce;

const asId = (value: string): CaptureId => asCaptureId(value);

interface SessionHarness {
  readonly acceptor: ReturnType<typeof acceptSessions>;
  readonly runtime: FakeRuntime;
  readonly sessions: PageSession[];
  readonly closed: PageSession[];
  readonly rejections: SessionRejection[];
  readonly expected: Map<number, DocumentNonce>;
}

const createSessionHarness = (
  requestTimeoutMs?: number,
  sessionSender?: PortSenderLike
): SessionHarness => {
  const runtime = createFakeRuntime(sessionSender);
  const sessions: PageSession[] = [];
  const closed: PageSession[] = [];
  const rejections: SessionRejection[] = [];
  const expected = new Map<number, DocumentNonce>();

  const acceptor = acceptSessions({
    expectedNonce: (tabId) => expected.get(tabId),
    onRejected: (rejection) => {
      rejections.push(rejection);
    },
    onSession: (session) => {
      sessions.push(session);
    },
    onSessionClosed: (session) => {
      closed.push(session);
    },
    runtime,
    ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
  });

  return { acceptor, closed, expected, rejections, runtime, sessions };
};

const bindManualSession = (
  harness: SessionHarness,
  tabId: number,
  nonce: DocumentNonce
): PageSession => {
  harness.expected.set(tabId, nonce);
  const server = createFakePort(SESSION_PORT, {
    frameId: 0,
    tab: { id: tabId },
  });
  harness.runtime.fire(server);
  server.deliver(
    commandEnvelope({
      kind: "hello",
      nonce,
      protocol: PROTOCOL_VERSION,
    })
  );
  const [session] = harness.acceptor.sessions();
  if (session === undefined) {
    throw new Error("Session was not bound");
  }
  return session;
};

const openLink = async (
  harness: SessionHarness,
  nonce: DocumentNonce
): Promise<BackgroundLink> => {
  const link = connectSession(nonce, {
    requestTimeoutMs: 100,
    runtime: harness.runtime,
  });
  await link.ensureConnected();
  await flush();
  return link;
};

const sessionOf = (harness: SessionHarness): PageSession => {
  const [session] = harness.acceptor.sessions();
  if (session === undefined) {
    throw new Error("Session was not bound");
  }
  return session;
};

describe("protocol/channel", () => {
  it("binds a session on tabId, frameId 0, port, and nonce", async () => {
    const harness = createSessionHarness();
    const nonce = asNonce("nonce-a");
    const session = bindManualSession(harness, 7, nonce);

    expect({
      nonce: session.nonce,
      tabId: session.tabId,
    }).toStrictEqual({ nonce, tabId: 7 });

    await harness.acceptor.close();
  });

  it("ignores sender.documentId when binding", async () => {
    const harness = createSessionHarness();
    const nonce = asNonce("nonce-a");
    harness.expected.set(7, nonce);
    const sender = {
      documentId: "firefox-153-only",
      frameId: 0,
      tab: { id: 7 },
    };
    const server = createFakePort(SESSION_PORT, sender);
    harness.runtime.fire(server);
    server.deliver(
      commandEnvelope({ kind: "hello", nonce, protocol: PROTOCOL_VERSION })
    );

    expect(harness.acceptor.sessions()).toHaveLength(1);

    await harness.acceptor.close();
  });

  it("rejects a hello with a mismatched nonce", async () => {
    const harness = createSessionHarness();
    const expected = asNonce("expected");
    harness.expected.set(7, expected);
    const server = createFakePort(SESSION_PORT, {
      frameId: 0,
      tab: { id: 7 },
    });
    harness.runtime.fire(server);
    server.deliver(
      commandEnvelope({
        kind: "hello",
        nonce: asNonce("stale"),
        protocol: PROTOCOL_VERSION,
      })
    );

    expect({
      rejections: harness.rejections.map((rejection) => rejection.reason),
      sessions: harness.acceptor.sessions().length,
    }).toStrictEqual({ rejections: ["wrong-nonce"], sessions: 0 });

    await harness.acceptor.close();
  });

  it("rejects a connection from a subframe", async () => {
    const harness = createSessionHarness();
    harness.expected.set(7, asNonce("expected"));
    const server = createFakePort(SESSION_PORT, {
      frameId: 1,
      tab: { id: 7 },
    });
    harness.runtime.fire(server);

    expect(harness.rejections[0]?.reason).toBe("wrong-frame");

    await harness.acceptor.close();
  });

  it("replaces an older session when the same tab sends a new nonce", async () => {
    const harness = createSessionHarness();
    const firstNonce = asNonce("nonce-1");
    const first = bindManualSession(harness, 7, firstNonce);
    const secondNonce = asNonce("nonce-2");
    harness.expected.set(7, secondNonce);
    const server = createFakePort(SESSION_PORT, {
      frameId: 0,
      tab: { id: 7 },
    });
    harness.runtime.fire(server);
    server.deliver(
      commandEnvelope({
        kind: "hello",
        nonce: secondNonce,
        protocol: PROTOCOL_VERSION,
      })
    );
    await flush();

    expect({
      closed: harness.closed.includes(first),
      oldAborted: first.scope.signal.aborted,
      sessions: harness.acceptor.sessions().map((session) => session.nonce),
    }).toStrictEqual({
      closed: true,
      oldAborted: true,
      sessions: [secondNonce],
    });

    await harness.acceptor.close();
  });

  it("reconnects with the same nonce after an idle disconnect", async () => {
    const nonce = asNonce("nonce-reconnect");
    const harness = createSessionHarness(undefined, {
      frameId: 0,
      tab: { id: 7 },
    });
    harness.expected.set(7, nonce);
    const link = await openLink(harness, nonce);
    const disconnects: number[] = [];
    const unsubscribe = link.onDisconnect(() => {
      disconnects.push(1);
    });

    harness.runtime.clients[0]?.closeFromRemote();
    await flush();
    const wasConnected = link.connected();

    link.sendCommand({ captureId: asId("capture-1"), kind: "cancel" });
    await flush();
    const [, secondClient] = harness.runtime.clients;

    expect({
      frames: secondClient?.sent.map((message) => readWireEnvelope(message)),
      wasConnected,
      disconnectCount: disconnects.length,
    }).toStrictEqual({
      disconnectCount: 1,
      frames: [
        commandEnvelope({
          kind: "hello",
          nonce,
          protocol: PROTOCOL_VERSION,
        }),
        commandEnvelope({ captureId: asId("capture-1"), kind: "cancel" }),
      ],
      wasConnected: false,
    });

    unsubscribe();
    await link.close();
    await harness.acceptor.close();
  });

  it("answers a page op request and rejects it on abort", async () => {
    const nonce = asNonce("nonce-ops");
    const harness = createSessionHarness(undefined, {
      frameId: 0,
      tab: { id: 7 },
    });
    harness.expected.set(7, nonce);
    const link = await openLink(harness, nonce);
    const session = sessionOf(harness);
    const started = Promise.withResolvers<undefined>();
    const pending = Promise.withResolvers<PageOpResponse>();

    link.onPageOp((op) => {
      started.resolve(undefined);
      if (op.kind !== "hideForGrab") {
        throw new Error(`Unexpected op ${op.kind}`);
      }
      return pending.promise;
    });

    const controller = new AbortController();
    const call = session.callPageOp(
      { captureId: asId("capture-1"), kind: "hideForGrab" },
      controller.signal
    );
    await started.promise;
    controller.abort();
    await expect(call).rejects.toMatchObject({ name: "AbortError" });
    pending.resolve({ hidden: true, hudBandDev: 0 });
    await flush();

    expect(link.connected()).toBeTruthy();

    await link.close();
    await harness.acceptor.close();
  });

  it("resolves a page op response", async () => {
    const nonce = asNonce("nonce-result");
    const harness = createSessionHarness(undefined, {
      frameId: 0,
      tab: { id: 7 },
    });
    harness.expected.set(7, nonce);
    const link = await openLink(harness, nonce);
    const session = sessionOf(harness);
    link.onPageOp(() => ({ hidden: true, hudBandDev: 44 }));

    const result = await session.callPageOp({
      captureId: asId("capture-1"),
      kind: "hideForGrab",
    });

    expect(result).toStrictEqual({ hidden: true, hudBandDev: 44 });

    await link.close();
    await harness.acceptor.close();
  });

  it("rejects a pending page op when the port disconnects", async () => {
    const nonce = asNonce("nonce-disconnect");
    const harness = createSessionHarness(undefined, {
      frameId: 0,
      tab: { id: 7 },
    });
    harness.expected.set(7, nonce);
    const link = await openLink(harness, nonce);
    const session = sessionOf(harness);
    const started = Promise.withResolvers<undefined>();
    const pending = Promise.withResolvers<PageOpResponse>();

    link.onPageOp(() => {
      started.resolve(undefined);
      return pending.promise;
    });

    const call = session.callPageOp({
      captureId: asId("capture-1"),
      kind: "measurePage",
    });
    await started.promise;
    harness.runtime.clients[0]?.disconnect();

    await expect(call).rejects.toMatchObject({ code: "disconnected" });
    pending.resolve({
      dpr: 1,
      pageHeightCss: 100,
      pageWidthCss: 100,
      rtl: false,
      scrollX: 0,
      scrollY: 0,
      scrollbarWidthCss: 0,
      viewportHeightCss: 100,
      viewportWidthCss: 100,
    });
    await flush();

    await harness.acceptor.close();
  });

  it("times out a page op that never answers", async () => {
    const nonce = asNonce("nonce-timeout");
    const harness = createSessionHarness(20, {
      frameId: 0,
      tab: { id: 7 },
    });
    harness.expected.set(7, nonce);
    const link = await openLink(harness, nonce);
    const session = sessionOf(harness);
    const pending = Promise.withResolvers<PageOpResponse>();
    link.onPageOp(() => pending.promise);

    await expect(
      session.callPageOp({
        captureId: asId("capture-1"),
        kind: "measureHudBand",
      })
    ).rejects.toMatchObject({ code: "timeout" });
    pending.resolve({ hudBandDev: 0 });
    await flush();

    await link.close();
    await harness.acceptor.close();
  });

  it("carries a session command request from page to background", async () => {
    const nonce = asNonce("nonce-command");
    const harness = createSessionHarness(undefined, {
      frameId: 0,
      tab: { id: 7 },
    });
    harness.expected.set(7, nonce);
    const link = await openLink(harness, nonce);
    const session = sessionOf(harness);
    const captureId = asId("capture-start");
    session.onCommand((command: SessionCommand) => {
      if (command.kind !== "start") {
        throw new Error(`Unexpected command ${command.kind}`);
      }
      return { captureId };
    });

    const result = await link.request({
      delivery: "background",
      job: { action: "copy", mode: "visible" },
      kind: "start",
    });

    expect(result).toStrictEqual({ captureId });

    await link.close();
    await harness.acceptor.close();
  });

  it("carries a clipboard outcome command from page to background", async () => {
    const nonce = asNonce("nonce-copy-outcome");
    const harness = createSessionHarness(undefined, {
      frameId: 0,
      tab: { id: 7 },
    });
    harness.expected.set(7, nonce);
    const link = await openLink(harness, nonce);
    const session = sessionOf(harness);
    const captureId = asId("capture-copy");
    session.onCommand((command: SessionCommand) => {
      if (command.kind !== "copyOutcome") {
        throw new Error(`Unexpected command ${command.kind}`);
      }
      return { recorded: command.transferId === "transfer-copy" };
    });

    const result = await link.request({
      captureId,
      kind: "copyOutcome",
      outcome: "blocked",
      reason: "no activation",
      transferId: "transfer-copy",
    });

    expect(result).toStrictEqual({ recorded: true });

    await link.close();
    await harness.acceptor.close();
  });

  it("honours a per-call page-op timeout", async () => {
    const nonce = asNonce("nonce-op-timeout-override");
    const harness = createSessionHarness(20, {
      frameId: 0,
      tab: { id: 7 },
    });
    harness.expected.set(7, nonce);
    const link = await openLink(harness, nonce);
    const session = sessionOf(harness);
    link.onPageOp(async () => {
      const delayed = Promise.withResolvers<undefined>();
      setTimeout(() => {
        delayed.resolve(undefined);
      }, 60);
      await delayed.promise;
      return { hudBandDev: 7 };
    });

    const result = await session.callPageOp(
      { captureId: asId("capture-slow"), kind: "measureHudBand" },
      undefined,
      { timeoutMs: 250 }
    );

    expect(result).toStrictEqual({ hudBandDev: 7 });

    await link.close();
    await harness.acceptor.close();
  });

  it("accepts a popup port without a nonce", async () => {
    const runtime = createFakeRuntime();
    const popups: PopupSession[] = [];
    const acceptor = acceptPopups(
      (popup) => {
        popups.push(popup);
      },
      { runtime }
    );
    const client = runtime.connect({ name: POPUP_PORT });
    await flush();
    const [popup] = popups;
    if (popup === undefined) {
      throw new Error("Popup was not accepted");
    }
    const commands: PopupCommand[] = [];
    popup.onCommand((command) => {
      commands.push(command);
    });
    client.postMessage(
      commandEnvelope({ kind: "getSessionInfo", tabId: 7 }),
      undefined
    );
    await flush();

    expect(commands).toStrictEqual([{ kind: "getSessionInfo", tabId: 7 }]);

    await acceptor.close();
  });
});
