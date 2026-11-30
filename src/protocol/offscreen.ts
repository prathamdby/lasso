/**
 * Service worker <-> offscreen document wire protocol (§8.8).
 *
 * Chrome offscreen documents get only `runtime`, so the service worker owns
 * `downloads` and the offscreen document only turns a Blob into an object URL.
 * The Blob travels by structured clone through `clients.matchAll` +
 * `client.postMessage`; when the offscreen client is not listed, the request
 * falls back to `BroadcastChannel("lasso-offscreen")` with request ids.
 *
 * Runtime messaging is never used for the Blob: it is JSON and capped at
 * 64 MiB. Only the small response and the revoke request use it.
 */

import { ProtocolError } from "./envelope";

export const OFFSCREEN_URL = "offscreen.html";
export const OFFSCREEN_CHANNEL = "lasso-offscreen";
export const OFFSCREEN_TIMEOUT_MS = 10_000;
export const OFFSCREEN_URL_TTL_MS = 5 * 60 * 1000;

// Production Chrome always lists the offscreen document as a window client.
// The BroadcastChannel fallback stays available to tests and the offscreen
// server, but it is not shipped in the background bundle.
const IS_TEST = import.meta.env.MODE === "test";

export interface MakeUrlRequest {
  readonly kind: "make-url";
  readonly id: string;
  readonly blob: Blob;
}

export interface RevokeUrlRequest {
  readonly kind: "revoke-url";
  readonly id: string;
  readonly url: string;
}

export type OffscreenRequest = MakeUrlRequest | RevokeUrlRequest;

export interface UrlResponse {
  readonly kind: "url";
  readonly id: string;
  readonly url: string;
}

export interface UrlErrorResponse {
  readonly kind: "url-error";
  readonly id: string;
  readonly message: string;
}

export interface RevokedResponse {
  readonly kind: "revoked";
  readonly id: string;
}

export type OffscreenResponse =
  | UrlResponse
  | UrlErrorResponse
  | RevokedResponse;

export interface OffscreenClient {
  readonly url?: string;
  postMessage: (message: unknown, options?: unknown) => void;
}

export interface ClientsLike {
  matchAll: (options?: {
    readonly includeUncontrolled?: boolean;
    readonly type?: "window";
  }) => Promise<readonly OffscreenClient[]>;
}

export interface RuntimeMessageEvent {
  addListener: (listener: (message: unknown) => void) => void;
  removeListener: (listener: (message: unknown) => void) => void;
}

export interface OffscreenRuntimeLike {
  readonly onMessage: RuntimeMessageEvent;
  readonly sendMessage?: (message: unknown) => Promise<unknown> | unknown;
}

export interface BroadcastLike {
  postMessage: (message: unknown, options?: unknown) => void;
  addEventListener: (
    type: "message",
    listener: (event: { readonly data: unknown }) => void
  ) => void;
  removeEventListener: (
    type: "message",
    listener: (event: { readonly data: unknown }) => void
  ) => void;
  close: () => void;
}

export interface OffscreenTransportOptions {
  readonly clients?: ClientsLike;
  readonly runtime?: OffscreenRuntimeLike;
  readonly createBroadcastChannel?: (name: string) => BroadcastLike;
  readonly timeoutMs?: number;
  readonly makeId?: () => string;
}

export interface OffscreenMessageSource {
  addEventListener: (
    type: "message",
    listener: (event: { readonly data: unknown }) => void
  ) => void;
  removeEventListener: (
    type: "message",
    listener: (event: { readonly data: unknown }) => void
  ) => void;
}

export interface OffscreenUrlHandlers {
  readonly makeUrl: (blob: Blob) => string;
  readonly revokeUrl: (url: string) => void;
}

export interface OffscreenServerOptions {
  readonly runtime?: OffscreenRuntimeLike | undefined;
  readonly window?: OffscreenMessageSource | undefined;
  readonly serviceWorker?: OffscreenMessageSource | undefined;
  readonly createBroadcastChannel?: (name: string) => BroadcastLike;
  readonly urlTtlMs?: number;
}

const noop = (): void => {
  // no-op
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isOffscreenResponse = (
  value: unknown
): value is OffscreenResponse => {
  if (!isRecord(value) || typeof value.id !== "string") {
    return false;
  }
  if (value.kind === "url") {
    return typeof value.url === "string";
  }
  if (value.kind === "url-error") {
    return typeof value.message === "string";
  }
  return value.kind === "revoked";
};

const defaultClients = (): ClientsLike | undefined =>
  (globalThis as typeof globalThis & { clients?: ClientsLike }).clients;

const defaultRuntime = (): OffscreenRuntimeLike | undefined => {
  const scope = globalThis as typeof globalThis & {
    browser?: { runtime?: OffscreenRuntimeLike };
    chrome?: { runtime?: OffscreenRuntimeLike };
  };
  return scope.browser?.runtime ?? scope.chrome?.runtime;
};

const createDefaultBroadcast = (name: string): BroadcastLike => {
  const channel = new BroadcastChannel(name);
  return {
    addEventListener: (type, listener) => {
      channel.addEventListener(type, listener as unknown as EventListener);
    },
    close: () => {
      channel.close();
    },
    postMessage: (message) => {
      const post = channel.postMessage.bind(channel) as (
        value: unknown
      ) => void;
      post(message);
    },
    removeEventListener: (type, listener) => {
      channel.removeEventListener(type, listener as unknown as EventListener);
    },
  };
};

interface ResponseInbox {
  readonly promise: Promise<OffscreenResponse>;
  close: () => void;
}

const createInbox = (
  id: string,
  subscribe: (receive: (message: unknown) => void) => () => void,
  timeoutMs: number
): ResponseInbox => {
  const deferred = Promise.withResolvers<OffscreenResponse>();
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: () => void = noop;

  const cleanup = (): void => {
    settled = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    stop();
  };

  const subscription = subscribe((message) => {
    if (settled || !isOffscreenResponse(message) || message.id !== id) {
      return;
    }
    cleanup();
    deferred.resolve(message);
  });
  stop = subscription;
  if (settled) {
    subscription();
  } else {
    timer = setTimeout(() => {
      if (settled) {
        return;
      }
      cleanup();
      deferred.reject(new ProtocolError("offscreen", "timeout"));
    }, timeoutMs);
  }

  return { close: cleanup, promise: deferred.promise };
};

const fromRuntime =
  (runtime: OffscreenRuntimeLike) =>
  (receive: (message: unknown) => void): (() => void) => {
    const listener = (message: unknown): void => {
      receive(message);
    };
    runtime.onMessage.addListener(listener);
    return () => {
      runtime.onMessage.removeListener(listener);
    };
  };

const fromBroadcast =
  (channel: BroadcastLike) =>
  (receive: (message: unknown) => void): (() => void) => {
    const listener = (event: { readonly data: unknown }): void => {
      receive(event.data);
    };
    channel.addEventListener("message", listener);
    return () => {
      channel.removeEventListener("message", listener);
    };
  };

const matchesOffscreenUrl = (client: OffscreenClient): boolean =>
  client.url !== undefined && client.url.endsWith(OFFSCREEN_URL);

const requestViaClients = async (
  request: OffscreenRequest,
  options: OffscreenTransportOptions,
  timeoutMs: number
): Promise<OffscreenResponse | undefined> => {
  const runtime = options.runtime ?? defaultRuntime();
  const clients = options.clients ?? defaultClients();
  if (runtime === undefined || clients === undefined) {
    return undefined;
  }

  let target: OffscreenClient | undefined;
  try {
    const matches = await clients.matchAll({
      includeUncontrolled: true,
      type: "window",
    });
    target = matches.find(matchesOffscreenUrl);
  } catch (error) {
    void error;
    return undefined;
  }
  if (target === undefined) {
    return undefined;
  }

  const inbox = createInbox(request.id, fromRuntime(runtime), timeoutMs);
  try {
    target.postMessage(request, undefined);
  } catch (error) {
    void error;
    inbox.close();
    return undefined;
  }
  return await inbox.promise;
};

const requestViaBroadcast = async (
  request: OffscreenRequest,
  options: OffscreenTransportOptions,
  timeoutMs: number
): Promise<OffscreenResponse> => {
  const createChannel =
    options.createBroadcastChannel ?? createDefaultBroadcast;
  let channel: BroadcastLike;
  try {
    channel = createChannel(OFFSCREEN_CHANNEL);
  } catch (error) {
    throw new ProtocolError("offscreen", "broadcast unavailable", {
      cause: error,
    });
  }

  const inbox = createInbox(request.id, fromBroadcast(channel), timeoutMs);
  try {
    channel.postMessage(request, undefined);
  } catch (error) {
    inbox.close();
    throw new ProtocolError("offscreen", "send failed", { cause: error });
  }

  try {
    return await inbox.promise;
  } finally {
    inbox.close();
    channel.close();
  }
};

const requestOffscreen = async (
  request: OffscreenRequest,
  options: OffscreenTransportOptions
): Promise<OffscreenResponse> => {
  const timeoutMs = options.timeoutMs ?? OFFSCREEN_TIMEOUT_MS;
  const viaClients = await requestViaClients(request, options, timeoutMs);
  if (viaClients !== undefined) {
    return viaClients;
  }
  if (IS_TEST) {
    return await requestViaBroadcast(request, options, timeoutMs);
  }
  throw new ProtocolError("offscreen", "no offscreen client");
};

const failResponse = (response: OffscreenResponse): never => {
  throw new ProtocolError(
    "offscreen",
    response.kind === "url-error"
      ? response.message
      : "Unexpected offscreen response"
  );
};

const expectUrl = (response: OffscreenResponse): string =>
  response.kind === "url" ? response.url : failResponse(response);

const expectRevoked = (response: OffscreenResponse): void => {
  if (response.kind !== "revoked") {
    failResponse(response);
  }
};

const makeId = (options: OffscreenTransportOptions): string =>
  (options.makeId ?? (() => globalThis.crypto.randomUUID()))();

export const sendBlobToOffscreen = async (
  blob: Blob,
  options: OffscreenTransportOptions = {}
): Promise<string> =>
  expectUrl(
    await requestOffscreen(
      { blob, id: makeId(options), kind: "make-url" },
      options
    )
  );

export const revokeOffscreenUrl = async (
  url: string,
  options: OffscreenTransportOptions = {}
): Promise<void> => {
  expectRevoked(
    await requestOffscreen(
      { id: makeId(options), kind: "revoke-url", url },
      options
    )
  );
};

const defaultWindowSource = (): OffscreenMessageSource | undefined =>
  (globalThis as { readonly window?: unknown }).window as
    | OffscreenMessageSource
    | undefined;

const defaultServiceWorkerSource = (): OffscreenMessageSource | undefined => {
  const scope = globalThis as {
    readonly navigator?: { readonly serviceWorker?: unknown };
  };
  return scope.navigator?.serviceWorker as OffscreenMessageSource | undefined;
};

const readOffscreenRequest = (value: unknown): OffscreenRequest | null => {
  if (!isRecord(value) || typeof value.id !== "string") {
    return null;
  }
  if (value.kind === "make-url" && value.blob instanceof Blob) {
    return { blob: value.blob, id: value.id, kind: "make-url" };
  }
  if (value.kind === "revoke-url" && typeof value.url === "string") {
    return { id: value.id, kind: "revoke-url", url: value.url };
  }
  return null;
};

interface LiveUrl {
  readonly url: string;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * Offscreen half of the transport: listens on every channel the service worker
 * may use, owns the object URL registry and its TTL, and replies over runtime
 * messaging. The DOM URL API is injected so the page stays a thin shell.
 */
export const serveOffscreenRequests = (
  handlers: OffscreenUrlHandlers,
  options: OffscreenServerOptions = {}
): (() => void) => {
  const urlTtlMs = options.urlTtlMs ?? OFFSCREEN_URL_TTL_MS;
  const runtime = options.runtime ?? defaultRuntime();
  const windowSource = options.window ?? defaultWindowSource();
  const serviceWorker = options.serviceWorker ?? defaultServiceWorkerSource();
  const createChannel =
    options.createBroadcastChannel ?? createDefaultBroadcast;
  const liveUrls = new Map<string, LiveUrl>();
  let channel: BroadcastLike | undefined;
  let stopped = false;

  const reply = (response: OffscreenResponse): void => {
    const sendMessage = runtime?.sendMessage;
    if (runtime === undefined || typeof sendMessage !== "function") {
      return;
    }
    try {
      void Promise.resolve(sendMessage.call(runtime, response)).catch(
        () => null
      );
    } catch (error) {
      void error;
    }
  };

  const replyError = (id: string, error: unknown): void => {
    reply({
      id,
      kind: "url-error",
      message: error instanceof Error ? error.message : String(error),
    });
  };

  const revokeQuietly = (url: string): void => {
    try {
      handlers.revokeUrl(url);
    } catch (error) {
      void error;
    }
  };

  const forgetUrl = (id: string): LiveUrl | undefined => {
    const live = liveUrls.get(id);
    if (live === undefined) {
      return undefined;
    }
    clearTimeout(live.timer);
    liveUrls.delete(id);
    return live;
  };

  const expireUrl = (id: string, url: string): void => {
    const live = liveUrls.get(id);
    if (live === undefined || live.url !== url) {
      return;
    }
    liveUrls.delete(id);
    revokeQuietly(url);
  };

  const makeUrl = (request: MakeUrlRequest): void => {
    const existing = liveUrls.get(request.id);
    if (existing !== undefined) {
      reply({ id: request.id, kind: "url", url: existing.url });
      return;
    }

    let url: string;
    try {
      url = handlers.makeUrl(request.blob);
    } catch (error) {
      replyError(request.id, error);
      return;
    }

    const timer = setTimeout(() => {
      expireUrl(request.id, url);
    }, urlTtlMs);
    liveUrls.set(request.id, { timer, url });
    reply({ id: request.id, kind: "url", url });
  };

  const revokeRequest = (request: RevokeUrlRequest): void => {
    const live = forgetUrl(request.id);
    revokeQuietly(live?.url ?? request.url);
    reply({ id: request.id, kind: "revoked" });
  };

  const receive = (value: unknown): void => {
    const request = readOffscreenRequest(value);
    if (request === null) {
      return;
    }
    if (request.kind === "make-url") {
      makeUrl(request);
      return;
    }
    revokeRequest(request);
  };

  const onTransportMessage = (event: { readonly data: unknown }): void => {
    receive(event.data);
  };

  runtime?.onMessage.addListener(receive);
  serviceWorker?.addEventListener("message", onTransportMessage);
  windowSource?.addEventListener("message", onTransportMessage);
  try {
    const created = createChannel(OFFSCREEN_CHANNEL);
    created.addEventListener("message", onTransportMessage);
    channel = created;
  } catch (error) {
    void error;
  }

  const dispose = (): void => {
    if (stopped) {
      return;
    }
    stopped = true;
    runtime?.onMessage.removeListener(receive);
    serviceWorker?.removeEventListener("message", onTransportMessage);
    windowSource?.removeEventListener("message", onTransportMessage);
    channel?.removeEventListener("message", onTransportMessage);
    channel?.close();
    channel = undefined;
    for (const [id] of liveUrls) {
      const live = forgetUrl(id);
      if (live !== undefined) {
        revokeQuietly(live.url);
      }
    }
  };

  return dispose;
};
