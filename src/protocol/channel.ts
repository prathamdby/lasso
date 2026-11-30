/**
 * Session and popup channels over runtime ports.
 *
 * The background binds a session on `(tabId, frameId 0, port, nonce)` and
 * never reads `sender.documentId` (Firefox 153+ only, §8.1). The page side
 * keeps its nonce across idle service-worker disconnects and re-sends `hello`
 * on the next command, so an idle stop looks like a pause, not a failure.
 *
 * All ports and runtime events are injected, so tests drive fake ports and
 * never need a browser.
 */

import { Scope } from "../core/scope";
import type { DocumentNonce, ResponseEnvelope, WireEnvelope } from "./envelope";
import {
  PROTOCOL_VERSION,
  ProtocolError,
  SESSION_PORT,
  POPUP_PORT,
  commandEnvelope,
  eventEnvelope,
  failureResponse,
  readWireEnvelope,
  requestEnvelope,
  successResponse,
  toProtocolError,
  toWireError,
  wireError,
} from "./envelope";
import type {
  PageOpKind,
  PageOpRequest,
  PageOpResponse,
  PageOpResultByKind,
  PopupCommand,
  PopupCommandKind,
  PopupCommandResultByKind,
  PopupEvent,
  SessionCommand,
  SessionCommandKind,
  SessionCommandResultByKind,
  SessionEvent,
} from "./ops";
import {
  isPageOpRequest,
  isPopupCommand,
  isPopupEvent,
  isSessionCommand,
  isSessionEvent,
} from "./ops";

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const MAX_REQUEST_ID = 2_147_483_647;

export interface PortMessageEvent<Message> {
  addListener: (listener: (message: Message) => void) => void;
  removeListener: (listener: (message: Message) => void) => void;
}

export interface PortDisconnectEvent {
  addListener: (listener: () => void) => void;
  removeListener: (listener: () => void) => void;
}

export interface PortSenderLike {
  readonly tab?: { readonly id?: number };
  readonly frameId?: number;
}

export interface PortLike {
  readonly name: string;
  readonly sender?: PortSenderLike | undefined;
  readonly onMessage: PortMessageEvent<unknown>;
  readonly onDisconnect: PortDisconnectEvent;
  postMessage: (message: unknown, options?: unknown) => void;
  disconnect: () => void;
}

export interface RuntimeConnectEvent {
  addListener: (listener: (port: PortLike) => void) => void;
  removeListener: (listener: (port: PortLike) => void) => void;
}

export interface RuntimeLike {
  connect: (connectInfo: { readonly name: string }) => PortLike;
  readonly onConnect: RuntimeConnectEvent;
}

export type RawHandler = (message: WireEnvelope) => void;

export type CommandHandler<Command> = (
  command: Command
) => unknown | Promise<unknown>;

export type PageOpHandler = (
  op: PageOpRequest
) => PageOpResponse | Promise<PageOpResponse>;

export type SessionCommandHandler = CommandHandler<SessionCommand>;

export type PopupCommandHandler = CommandHandler<PopupCommand>;

interface PendingCall {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly signal: AbortSignal | undefined;
  readonly onAbort: () => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface PendingCalls {
  request: (
    post: (id: number) => void,
    signal?: AbortSignal,
    timeoutMs?: number
  ) => Promise<unknown>;
  settle: (envelope: ResponseEnvelope<unknown>) => boolean;
  failAll: (error: ProtocolError) => void;
  close: (error: ProtocolError) => void;
}

const abortReason = (signal: AbortSignal): Error => {
  const { reason } = signal;
  if (reason instanceof Error) {
    return reason;
  }
  const error = new Error("aborted", { cause: reason });
  error.name = "AbortError";
  return error;
};

const disconnectedError = (label: string, cause?: unknown): ProtocolError =>
  new ProtocolError(
    "disconnected",
    `${label} disconnected`,
    cause === undefined ? undefined : { cause }
  );

const noop = (): void => {
  // no-op
};

const addToSet = <Value>(set: Set<Value>, value: Value): (() => void) => {
  set.add(value);
  return () => {
    set.delete(value);
  };
};

const createPendingCalls = (defaultTimeoutMs: number): PendingCalls => {
  const calls = new Map<number, PendingCall>();
  let nextId = 1;

  const take = (id: number): PendingCall | undefined => {
    const pending = calls.get(id);
    calls.delete(id);
    return pending;
  };

  const finish = (
    pending: PendingCall,
    error: Error | undefined,
    value?: unknown
  ): void => {
    clearTimeout(pending.timer);
    pending.signal?.removeEventListener("abort", pending.onAbort);
    if (error === undefined) {
      pending.resolve(value);
    } else {
      pending.reject(error);
    }
  };

  const failAll = (error: ProtocolError): void => {
    for (const [id, pending] of calls) {
      calls.delete(id);
      finish(pending, error);
    }
  };

  const request = (
    post: (id: number) => void,
    signal?: AbortSignal,
    timeoutMs: number = defaultTimeoutMs
  ): Promise<unknown> => {
    if (signal?.aborted) {
      return Promise.reject(abortReason(signal));
    }

    const id = nextId;
    nextId = nextId >= MAX_REQUEST_ID ? 1 : nextId + 1;
    const { promise, reject, resolve } = Promise.withResolvers<unknown>();
    const pending: PendingCall = {
      onAbort: () => {
        if (calls.get(id) === pending) {
          calls.delete(id);
          finish(pending, abortReason(signal as AbortSignal));
        }
      },
      reject,
      resolve,
      signal,
      timer: setTimeout(() => {
        if (calls.get(id) === pending) {
          calls.delete(id);
          finish(pending, new ProtocolError("timeout", "timed out"));
        }
      }, timeoutMs),
    };
    calls.set(id, pending);
    signal?.addEventListener("abort", pending.onAbort, { once: true });

    try {
      post(id);
    } catch (error) {
      const entry = take(id);
      if (entry !== undefined) {
        finish(entry, toProtocolError(error, "disconnected"));
      }
    }
    return promise;
  };

  const settle = (envelope: ResponseEnvelope<unknown>): boolean => {
    const pending = take(envelope.id);
    if (pending === undefined) {
      return false;
    }
    finish(
      pending,
      envelope.ok
        ? undefined
        : new ProtocolError(envelope.error.code, envelope.error.message),
      envelope.ok ? envelope.result : undefined
    );
    return true;
  };

  const close = (error: ProtocolError): void => {
    failAll(error);
  };

  return { close, failAll, request, settle };
};

const answer = <Value>(
  id: number,
  value: Value,
  handlers: readonly ((value: Value) => unknown)[],
  send: (message: unknown) => boolean,
  respond: boolean
): void => {
  if (handlers.length === 0) {
    if (respond) {
      send(failureResponse(id, wireError("no-handler", "No handler")));
    }
    return;
  }
  const run = async (): Promise<void> => {
    try {
      const results = await Promise.all(
        handlers.map((handler) => handler(value))
      );
      if (respond) {
        send(successResponse(id, results[0] ?? null));
      }
    } catch (error) {
      if (respond) {
        send(failureResponse(id, toWireError(error)));
      }
    }
  };
  void run();
};

const disconnectQuietly = (port: PortLike): void => {
  try {
    port.disconnect();
  } catch (error) {
    void error;
  }
};

interface AcceptedSession {
  readonly scope: Scope;
  readonly open: boolean;
  send: (message: unknown) => void;
  close: () => Promise<void>;
}

interface AcceptedOptions<Command> {
  readonly parent: Scope;
  readonly port: PortLike;
  readonly label: string;
  readonly onDisconnect: () => void;
  readonly pending?: PendingCalls;
  readonly commands: Set<CommandHandler<Command>>;
  readonly raw: Set<RawHandler>;
  readonly guard: (value: unknown) => value is Command;
  readonly page: boolean;
}

const createAcceptedSession = <Command>(
  options: AcceptedOptions<Command>
): AcceptedSession => {
  const { commands, guard, label, page, pending, port, raw } = options;
  const scope = options.parent.child();
  let open = true;
  let closePromise: Promise<void> | undefined;

  const close = (): Promise<void> => {
    if (closePromise !== undefined) {
      return closePromise;
    }
    open = false;
    pending?.close(disconnectedError(label));
    closePromise = scope.close();
    return closePromise;
  };

  const trySend = (message: unknown): boolean => {
    if (!open) {
      return false;
    }
    try {
      port.postMessage(message, undefined);
      return true;
    } catch (error) {
      fail(error);
      return false;
    }
  };

  const send = (message: unknown): void => {
    if (!trySend(message)) {
      throw disconnectedError(label);
    }
  };

  const fail = (cause?: unknown): void => {
    if (!open) {
      return;
    }
    open = false;
    pending?.failAll(disconnectedError(label, cause));
    void close();
    options.onDisconnect();
  };

  const session: AcceptedSession = {
    close,
    get open() {
      return open;
    },
    scope,
    send,
  };

  const onMessage = (message: unknown): void => {
    if (!open) {
      return;
    }
    const envelope = readWireEnvelope(message);
    if (envelope === null) {
      return;
    }
    for (const handler of raw) {
      handler(envelope);
    }
    if (envelope.kind === "res") {
      pending?.settle(envelope);
      return;
    }
    if (envelope.kind === "req") {
      if (guard(envelope.op)) {
        answer(envelope.id, envelope.op, [...commands], trySend, true);
      } else {
        trySend(failureResponse(envelope.id, wireError("invalid", "")));
      }
      return;
    }
    if (
      envelope.kind === "cmd" &&
      guard(envelope.command) &&
      !(
        page && (envelope.command as { readonly kind: string }).kind === "hello"
      )
    ) {
      answer(0, envelope.command, [...commands], trySend, false);
    }
  };
  const onDisconnect = (): void => {
    fail();
  };

  port.onMessage.addListener(onMessage);
  port.onDisconnect.addListener(onDisconnect);
  scope.defer(() => {
    port.onMessage.removeListener(onMessage);
    port.onDisconnect.removeListener(onDisconnect);
    disconnectQuietly(port);
    pending?.close(disconnectedError(label));
  });
  return session;
};

export interface PageOpCallOptions {
  /** Overrides the session's default 15 s page-op timeout. */
  readonly timeoutMs?: number;
}

export interface PageSession {
  readonly tabId: number;
  readonly nonce: DocumentNonce;
  readonly scope: Scope;
  readonly connected: boolean;
  sendEvent: (event: SessionEvent) => void;
  callPageOp: <Kind extends PageOpKind>(
    op: Extract<PageOpRequest, { kind: Kind }>,
    signal?: AbortSignal,
    options?: PageOpCallOptions
  ) => Promise<PageOpResultByKind[Kind]>;
  onCommand: (handler: SessionCommandHandler) => () => void;
  sendRaw: (message: unknown) => void;
  onRaw: (handler: RawHandler) => () => void;
  close: () => Promise<void>;
}

export interface SessionRejection {
  readonly tabId: number | undefined;
  readonly reason:
    | "wrong-frame"
    | "wrong-nonce"
    | "protocol-mismatch"
    | "invalid-hello"
    | "disconnected";
}

export interface AcceptSessionsOptions {
  readonly runtime: RuntimeLike;
  readonly expectedNonce: (tabId: number) => DocumentNonce | undefined;
  readonly onSession: (session: PageSession) => void;
  readonly onSessionClosed?: (session: PageSession) => void;
  readonly onRejected?: (rejection: SessionRejection) => void;
  readonly requestTimeoutMs?: number;
}

export interface SessionAcceptor {
  sessions: () => readonly PageSession[];
  close: () => Promise<void>;
}

interface PageSessionInput {
  readonly parent: Scope;
  readonly port: PortLike;
  readonly tabId: number;
  readonly nonce: DocumentNonce;
  readonly requestTimeoutMs: number;
  readonly onDisconnect: () => void;
}

const createPageSession = (input: PageSessionInput): PageSession => {
  const { nonce, port, requestTimeoutMs, tabId } = input;
  const label = `${tabId}:${nonce}`;
  const pending = createPendingCalls(requestTimeoutMs);
  const commandHandlers = new Set<SessionCommandHandler>();
  const rawHandlers = new Set<RawHandler>();
  const core = createAcceptedSession({
    commands: commandHandlers,
    guard: isSessionCommand,
    label,
    onDisconnect: input.onDisconnect,
    page: true,
    parent: input.parent,
    pending,
    port,
    raw: rawHandlers,
  });

  return {
    callPageOp: <Kind extends PageOpKind>(
      op: Extract<PageOpRequest, { kind: Kind }>,
      signal?: AbortSignal,
      options?: PageOpCallOptions
    ): Promise<PageOpResultByKind[Kind]> => {
      if (!core.open) {
        return Promise.reject(disconnectedError(label));
      }
      return pending.request(
        (id) => {
          core.send(requestEnvelope(id, op));
        },
        signal,
        options?.timeoutMs
      ) as Promise<PageOpResultByKind[Kind]>;
    },
    close: core.close,
    get connected() {
      return core.open;
    },
    nonce,
    onCommand: (handler) => addToSet(commandHandlers, handler),
    onRaw: (handler) => addToSet(rawHandlers, handler),
    scope: core.scope,
    sendEvent: (event) => {
      core.send(eventEnvelope(event));
    },
    sendRaw: core.send,
    tabId,
  };
};

const createAcceptSessions = (
  options: AcceptSessionsOptions
): SessionAcceptor => {
  const root = new Scope();
  const byTab = new Map<number, PageSession>();
  const pendingBindings = new Map<PortLike, () => void>();
  const requestTimeoutMs =
    options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  let closePromise: Promise<void> | undefined;

  const reject = (
    port: PortLike,
    rejection: SessionRejection,
    cleanup?: () => void
  ): void => {
    cleanup?.();
    pendingBindings.delete(port);
    disconnectQuietly(port);
    options.onRejected?.(rejection);
  };

  const bind = (port: PortLike, tabId: number, nonce: DocumentNonce): void => {
    const previous = byTab.get(tabId);
    if (previous !== undefined) {
      byTab.delete(tabId);
      void previous.close();
    }

    const session = createPageSession({
      nonce,
      onDisconnect: () => {
        if (byTab.get(tabId) === session) {
          byTab.delete(tabId);
        }
      },
      parent: root,
      port,
      requestTimeoutMs,
      tabId,
    });
    byTab.set(tabId, session);
    session.scope.signal.addEventListener(
      "abort",
      () => {
        if (byTab.get(tabId) === session) {
          byTab.delete(tabId);
        }
        options.onSessionClosed?.(session);
      },
      { once: true }
    );
    try {
      options.onSession(session);
    } catch (error) {
      void session.close();
      throw error;
    }
  };

  const onConnect = (port: PortLike): void => {
    if (port.name !== SESSION_PORT) {
      return;
    }
    const rawTabId = port.sender?.tab?.id;
    const tabId =
      rawTabId !== undefined && Number.isInteger(rawTabId) && rawTabId >= 0
        ? rawTabId
        : undefined;
    if (tabId === undefined || port.sender?.frameId !== 0) {
      reject(port, { reason: "wrong-frame", tabId });
      return;
    }

    let bound = false;
    const cleanup = (): void => {
      port.onMessage.removeListener(onHello);
      port.onDisconnect.removeListener(onHelloDisconnect);
    };

    const onHello = (message: unknown): void => {
      if (bound) {
        return;
      }
      const envelope = readWireEnvelope(message);
      const command = envelope?.kind === "cmd" ? envelope.command : undefined;
      if (!isSessionCommand(command) || command.kind !== "hello") {
        reject(port, { reason: "invalid-hello", tabId }, cleanup);
        return;
      }
      if (command.protocol !== PROTOCOL_VERSION) {
        reject(port, { reason: "protocol-mismatch", tabId }, cleanup);
        return;
      }
      const expected = options.expectedNonce(tabId);
      if (expected !== undefined && expected !== command.nonce) {
        reject(port, { reason: "wrong-nonce", tabId }, cleanup);
        return;
      }
      bound = true;
      cleanup();
      pendingBindings.delete(port);
      bind(port, tabId, command.nonce);
    };

    const onHelloDisconnect = (): void => {
      cleanup();
      pendingBindings.delete(port);
      options.onRejected?.({ reason: "disconnected", tabId });
    };

    pendingBindings.set(port, cleanup);
    port.onMessage.addListener(onHello);
    port.onDisconnect.addListener(onHelloDisconnect);
  };

  options.runtime.onConnect.addListener(onConnect);

  const close = (): Promise<void> => {
    if (closePromise !== undefined) {
      return closePromise;
    }
    options.runtime.onConnect.removeListener(onConnect);
    for (const [port, cleanup] of pendingBindings) {
      cleanup();
      disconnectQuietly(port);
    }
    pendingBindings.clear();
    closePromise = root.close();
    return closePromise;
  };

  return { close, sessions: () => [...byTab.values()] };
};

export const acceptSessions = (
  options: AcceptSessionsOptions
): SessionAcceptor => createAcceptSessions(options);

export interface ConnectSessionOptions {
  readonly runtime: RuntimeLike;
  readonly protocolVersion?: number;
  readonly requestTimeoutMs?: number;
}

export interface BackgroundLink {
  connected: () => boolean;
  ensureConnected: () => Promise<void>;
  sendCommand: (command: SessionCommand) => void;
  request: <Kind extends SessionCommandKind>(
    command: Extract<SessionCommand, { kind: Kind }>,
    signal?: AbortSignal
  ) => Promise<SessionCommandResultByKind[Kind]>;
  onEvent: (handler: (event: SessionEvent) => void) => () => void;
  onPageOp: (handler: PageOpHandler) => () => void;
  onDisconnect: (handler: () => void) => () => void;
  sendRaw: (message: unknown) => void;
  onRaw: (handler: RawHandler) => () => void;
  close: () => Promise<void>;
}

interface ActivePort {
  readonly port: PortLike;
  readonly onMessage: (message: unknown) => void;
  readonly onDisconnect: () => void;
}

interface LinkOptions {
  readonly label: string;
  readonly portName: string;
  readonly getRuntime: () => RuntimeLike;
  readonly requestTimeoutMs: number | undefined;
  readonly hello?: unknown;
  readonly eventGuard?: (value: unknown) => boolean;
  readonly handleEvent?: (event: unknown) => void;
  readonly handleRequest?: (
    id: number,
    op: unknown,
    send: (message: unknown) => boolean
  ) => void;
}

interface LinkCore {
  readonly close: () => Promise<void>;
  readonly connected: () => boolean;
  readonly ensure: () => Promise<void>;
  readonly fail: (cause?: unknown) => void;
  readonly onDisconnect: (handler: () => void) => () => void;
  readonly onRaw: (handler: RawHandler) => () => void;
  readonly request: (
    command: unknown,
    signal?: AbortSignal
  ) => Promise<unknown>;
  readonly sendRaw: (message: unknown) => void;
  readonly trySend: (message: unknown) => boolean;
}

const createLink = (options: LinkOptions): LinkCore => {
  const { label } = options;
  const pending = createPendingCalls(
    options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  );
  const rawHandlers = new Set<RawHandler>();
  const disconnectHandlers = new Set<() => void>();
  let active: ActivePort | undefined;
  let closed = false;
  let closePromise: Promise<void> | undefined;

  const detach = (): void => {
    const current = active;
    if (current === undefined) {
      return;
    }
    active = undefined;
    current.port.onMessage.removeListener(current.onMessage);
    current.port.onDisconnect.removeListener(current.onDisconnect);
    disconnectQuietly(current.port);
  };

  const fail = (cause?: unknown): void => {
    const current = active;
    if (current === undefined) {
      return;
    }
    active = undefined;
    current.port.onMessage.removeListener(current.onMessage);
    current.port.onDisconnect.removeListener(current.onDisconnect);
    pending.failAll(disconnectedError(label, cause));
    disconnectQuietly(current.port);
    for (const handler of disconnectHandlers) {
      handler();
    }
  };

  const trySend = (message: unknown): boolean => {
    const current = active;
    if (closed || current === undefined) {
      return false;
    }
    try {
      current.port.postMessage(message, undefined);
      return true;
    } catch (error) {
      fail(error);
      return false;
    }
  };

  const sendRaw = (message: unknown): void => {
    if (closed) {
      throw disconnectedError(label);
    }
    if (active === undefined) {
      openPort();
    }
    if (!trySend(message)) {
      throw disconnectedError(label);
    }
  };

  const receive = (message: unknown): void => {
    const envelope = readWireEnvelope(message);
    if (envelope === null) {
      return;
    }
    for (const handler of rawHandlers) {
      handler(envelope);
    }
    if (envelope.kind === "evt") {
      if (options.eventGuard?.(envelope.event)) {
        options.handleEvent?.(envelope.event);
      }
      return;
    }
    if (envelope.kind === "res") {
      pending.settle(envelope);
      return;
    }
    if (envelope.kind === "req") {
      options.handleRequest?.(envelope.id, envelope.op, trySend);
    }
  };

  const openPort = (): void => {
    if (closed) {
      throw disconnectedError(label);
    }
    if (active !== undefined) {
      return;
    }

    let port: PortLike;
    try {
      port = options.getRuntime().connect({ name: options.portName });
    } catch (error) {
      throw toProtocolError(error, "disconnected");
    }

    const onMessage = (message: unknown): void => {
      if (active?.port === port) {
        receive(message);
      }
    };
    const onDisconnect = (): void => {
      if (active?.port === port) {
        fail();
      }
    };

    active = { onDisconnect, onMessage, port };
    port.onMessage.addListener(onMessage);
    port.onDisconnect.addListener(onDisconnect);
    if (options.hello !== undefined) {
      try {
        port.postMessage(options.hello, undefined);
      } catch (error) {
        fail(error);
        throw disconnectedError(label, error);
      }
    }
  };

  const ensure = (): Promise<void> => {
    if (closed) {
      return Promise.reject(disconnectedError(label));
    }
    if (active === undefined) {
      try {
        openPort();
      } catch (error) {
        return Promise.reject(error);
      }
    }
    return Promise.resolve();
  };

  const request = (
    command: unknown,
    signal?: AbortSignal
  ): Promise<unknown> => {
    if (closed) {
      return Promise.reject(disconnectedError(label));
    }
    if (active === undefined) {
      try {
        openPort();
      } catch (error) {
        return Promise.reject(error);
      }
    }
    return pending.request((id) => {
      sendRaw(requestEnvelope(id, command));
    }, signal);
  };

  const close = (): Promise<void> => {
    if (closePromise !== undefined) {
      return closePromise;
    }
    closed = true;
    pending.close(disconnectedError(label));
    detach();
    closePromise = Promise.resolve();
    return closePromise;
  };

  return {
    close,
    connected: () => active !== undefined,
    ensure,
    fail,
    onDisconnect: (handler) => addToSet(disconnectHandlers, handler),
    onRaw: (handler) => addToSet(rawHandlers, handler),
    request,
    sendRaw,
    trySend,
  };
};

export const connectSession = (
  nonce: DocumentNonce,
  options: ConnectSessionOptions
): BackgroundLink => {
  const eventHandlers = new Set<(event: SessionEvent) => void>();
  const pageOpHandlers = new Set<PageOpHandler>();
  const link = createLink({
    eventGuard: isSessionEvent,
    getRuntime: () => options.runtime,
    handleEvent: (event) => {
      for (const handler of eventHandlers) {
        handler(event as SessionEvent);
      }
    },
    handleRequest: (id, op, send) => {
      if (isPageOpRequest(op)) {
        answer(id, op, [...pageOpHandlers], send, true);
      } else {
        send(failureResponse(id, wireError("invalid", "Invalid page op")));
      }
    },
    hello: commandEnvelope({
      kind: "hello",
      nonce,
      protocol: options.protocolVersion ?? PROTOCOL_VERSION,
    }),
    label: `overlay:${nonce}`,
    portName: SESSION_PORT,
    requestTimeoutMs: options.requestTimeoutMs,
  });

  return {
    close: link.close,
    connected: link.connected,
    ensureConnected: link.ensure,
    onDisconnect: link.onDisconnect,
    onEvent: (handler) => addToSet(eventHandlers, handler),
    onPageOp: (handler) => addToSet(pageOpHandlers, handler),
    onRaw: link.onRaw,
    request: (command, signal) =>
      link.request(command, signal) as Promise<
        SessionCommandResultByKind[typeof command.kind]
      >,
    sendCommand: (command) => {
      if (command.kind === "hello") {
        throw new ProtocolError(
          "protocol",
          "hello is sent by the link during connect"
        );
      }
      link.sendRaw(commandEnvelope(command));
    },
    sendRaw: link.sendRaw,
  };
};

export interface PopupSession {
  readonly scope: Scope;
  readonly connected: boolean;
  sendEvent: (event: PopupEvent) => void;
  onCommand: (handler: PopupCommandHandler) => () => void;
  sendRaw: (message: unknown) => void;
  onRaw: (handler: RawHandler) => () => void;
  close: () => Promise<void>;
}

export interface AcceptPopupsOptions {
  readonly runtime: RuntimeLike;
  readonly requestTimeoutMs?: number;
}

export interface PopupAcceptor {
  popups: () => readonly PopupSession[];
  close: () => Promise<void>;
}

const createPopupSession = (parent: Scope, port: PortLike): PopupSession => {
  const commandHandlers = new Set<PopupCommandHandler>();
  const rawHandlers = new Set<RawHandler>();
  const core = createAcceptedSession({
    commands: commandHandlers,
    guard: isPopupCommand,
    label: "popup",
    onDisconnect: noop,
    page: false,
    parent,
    port,
    raw: rawHandlers,
  });

  return {
    close: core.close,
    get connected() {
      return core.open;
    },
    onCommand: (handler) => addToSet(commandHandlers, handler),
    onRaw: (handler) => addToSet(rawHandlers, handler),
    scope: core.scope,
    sendEvent: (event) => {
      core.send(eventEnvelope(event));
    },
    sendRaw: core.send,
  };
};

export const acceptPopups = (
  onPopup: (popup: PopupSession) => void,
  options: AcceptPopupsOptions
): PopupAcceptor => {
  const root = new Scope();
  const popups = new Set<PopupSession>();
  let closePromise: Promise<void> | undefined;

  const onConnect = (port: PortLike): void => {
    if (port.name !== POPUP_PORT) {
      return;
    }
    const session = createPopupSession(root, port);
    popups.add(session);
    session.scope.signal.addEventListener(
      "abort",
      () => {
        popups.delete(session);
      },
      { once: true }
    );
    try {
      onPopup(session);
    } catch (error) {
      void session.close();
      throw error;
    }
  };

  options.runtime.onConnect.addListener(onConnect);

  const close = (): Promise<void> => {
    if (closePromise !== undefined) {
      return closePromise;
    }
    options.runtime.onConnect.removeListener(onConnect);
    closePromise = root.close();
    return closePromise;
  };

  return { close, popups: () => [...popups] };
};

export interface ConnectPopupOptions {
  readonly runtime?: RuntimeLike | undefined;
  readonly requestTimeoutMs?: number;
}

export interface PopupLink {
  connected: () => boolean;
  ensureConnected: () => Promise<void>;
  request: <Kind extends PopupCommandKind>(
    command: Extract<PopupCommand, { kind: Kind }>,
    signal?: AbortSignal
  ) => Promise<PopupCommandResultByKind[Kind]>;
  onEvent: (handler: (event: PopupEvent) => void) => () => void;
  onDisconnect: (handler: () => void) => () => void;
  sendRaw: (message: unknown) => void;
  onRaw: (handler: RawHandler) => () => void;
  close: () => Promise<void>;
}

const defaultRuntime = (): RuntimeLike | undefined => {
  const scope = globalThis as typeof globalThis & {
    browser?: { readonly runtime?: RuntimeLike };
    chrome?: { readonly runtime?: RuntimeLike };
  };
  return scope.browser?.runtime ?? scope.chrome?.runtime;
};

export const connectPopup = (options: ConnectPopupOptions = {}): PopupLink => {
  const eventHandlers = new Set<(event: PopupEvent) => void>();
  const link = createLink({
    eventGuard: isPopupEvent,
    getRuntime: () => {
      const runtime = options.runtime ?? defaultRuntime();
      if (runtime === undefined) {
        throw new ProtocolError(
          "disconnected",
          "The Lasso runtime is unavailable"
        );
      }
      return runtime;
    },
    handleEvent: (event) => {
      for (const handler of eventHandlers) {
        handler(event as PopupEvent);
      }
    },
    label: "popup",
    portName: POPUP_PORT,
    requestTimeoutMs: options.requestTimeoutMs,
  });

  return {
    close: link.close,
    connected: link.connected,
    ensureConnected: link.ensure,
    onDisconnect: link.onDisconnect,
    onEvent: (handler) => addToSet(eventHandlers, handler),
    onRaw: link.onRaw,
    request: (command, signal) =>
      link.request(command, signal) as Promise<
        PopupCommandResultByKind[typeof command.kind]
      >,
    sendRaw: link.sendRaw,
  };
};
