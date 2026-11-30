/**
 * Wire format shared by the background, the overlay, and the popup.
 *
 * Every message that crosses a runtime port is one of the envelopes below.
 * Payload types live in `ops`; this module only owns the frame shape, the
 * version, the port names, and the identity brands. Nothing outside
 * `src/protocol/` may depend on these shapes (I21, §5.1).
 */

export const SESSION_PORT = "lasso/session@1";
export const POPUP_PORT = "lasso/popup@1";
export const PROTOCOL_VERSION = 1;

export type ProtocolVersion = typeof PROTOCOL_VERSION;

export type CaptureId = string & { readonly __brand: "CaptureId" };

export type DocumentNonce = string & { readonly __brand: "DocumentNonce" };

export const asCaptureId = (value: string): CaptureId => {
  if (value.length === 0) {
    throw new RangeError("CaptureId must not be empty");
  }
  return value as CaptureId;
};

export const createCaptureId = (): CaptureId =>
  asCaptureId(globalThis.crypto.randomUUID());

export const createDocumentNonce = (): DocumentNonce =>
  globalThis.crypto.randomUUID() as DocumentNonce;

export const isCaptureId = (value: unknown): value is CaptureId =>
  typeof value === "string" && value.length > 0;

export const isDocumentNonce = isCaptureId as unknown as (
  value: unknown
) => value is DocumentNonce;

/**
 * Transport-level failure codes. `invalid`, `protocol`, `no-handler`, and
 * `stale` describe a rejected message; `aborted`, `timeout`, `disconnected`,
 * `stalled`, `too-large`, and `failed` describe a request or transfer that
 * could not complete.
 */
export const PROTOCOL_ERROR_CODES = [
  "invalid",
  "protocol",
  "no-handler",
  "stale",
  "aborted",
  "timeout",
  "disconnected",
  "stalled",
  "too-large",
  "failed",
  "offscreen",
] as const;

export type ProtocolErrorCode = (typeof PROTOCOL_ERROR_CODES)[number];

/**
 * One error type for the whole protocol layer. Callers switch on `code`;
 * the message is for logs and debugging, never for user-facing copy.
 */
export class ProtocolError extends Error {
  readonly code: ProtocolErrorCode;

  constructor(
    code: ProtocolErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "ProtocolError";
    this.code = code;
  }
}

export interface WireError {
  readonly code: ProtocolErrorCode;
  readonly message: string;
}

export const wireError = (
  code: ProtocolErrorCode,
  message: string
): WireError => ({ code, message });

const ERROR_CODE_PATTERN =
  /^(?:invalid|protocol|no-handler|stale|aborted|timeout|disconnected|stalled|too-large|failed|offscreen)$/u;

export const isProtocolErrorCode = (
  value: unknown
): value is ProtocolErrorCode =>
  typeof value === "string" && ERROR_CODE_PATTERN.test(value);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isWireError = (value: unknown): value is WireError =>
  isRecord(value) &&
  isProtocolErrorCode(value.code) &&
  typeof value.message === "string";

export const toProtocolError = (
  error: unknown,
  fallbackCode: ProtocolErrorCode = "failed"
): ProtocolError => {
  if (error instanceof ProtocolError) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  return new ProtocolError(fallbackCode, message, { cause: error });
};

export const toWireError = (
  error: unknown,
  fallbackCode: ProtocolErrorCode = "failed"
): WireError => {
  const { code, message } = toProtocolError(error, fallbackCode);
  return { code, message };
};

export interface CommandEnvelope<Command> {
  readonly kind: "cmd";
  readonly v: ProtocolVersion;
  readonly command: Command;
}

export interface EventEnvelope<Event> {
  readonly kind: "evt";
  readonly v: ProtocolVersion;
  readonly event: Event;
}

export interface RequestEnvelope<Operation> {
  readonly kind: "req";
  readonly v: ProtocolVersion;
  readonly id: number;
  readonly op: Operation;
}

export interface SuccessEnvelope<Result> {
  readonly kind: "res";
  readonly v: ProtocolVersion;
  readonly id: number;
  readonly ok: true;
  readonly result: Result;
}

export interface FailureEnvelope {
  readonly kind: "res";
  readonly v: ProtocolVersion;
  readonly id: number;
  readonly ok: false;
  readonly error: WireError;
}

export type ResponseEnvelope<Result> =
  | SuccessEnvelope<Result>
  | FailureEnvelope;

export interface ByteFrameEnvelope {
  readonly kind: "bytes-frame";
  readonly v: ProtocolVersion;
  readonly transferId: string;
  readonly captureId: CaptureId;
  readonly seq: number;
  readonly last: boolean;
  readonly data: string;
}

export interface ByteAckEnvelope {
  readonly kind: "bytes-ack";
  readonly v: ProtocolVersion;
  readonly transferId: string;
  readonly seq: number;
}

export interface ByteAbortEnvelope {
  readonly kind: "bytes-abort";
  readonly v: ProtocolVersion;
  readonly transferId: string;
  readonly reason: string;
}

export type ByteWireMessage =
  | ByteFrameEnvelope
  | ByteAckEnvelope
  | ByteAbortEnvelope;

export type WireEnvelope =
  | CommandEnvelope<unknown>
  | EventEnvelope<unknown>
  | RequestEnvelope<unknown>
  | ResponseEnvelope<unknown>
  | ByteWireMessage;

export const commandEnvelope = <Command>(
  command: Command
): CommandEnvelope<Command> => ({
  command,
  kind: "cmd",
  v: PROTOCOL_VERSION,
});

export const eventEnvelope = <Event>(event: Event): EventEnvelope<Event> => ({
  event,
  kind: "evt",
  v: PROTOCOL_VERSION,
});

export const requestEnvelope = <Operation>(
  id: number,
  op: Operation
): RequestEnvelope<Operation> => ({
  id,
  kind: "req",
  op,
  v: PROTOCOL_VERSION,
});

export const successResponse = <Result>(
  id: number,
  result: Result
): SuccessEnvelope<Result> => ({
  id,
  kind: "res",
  ok: true,
  result,
  v: PROTOCOL_VERSION,
});

export const failureResponse = (
  id: number,
  error: WireError
): FailureEnvelope => ({
  error,
  id,
  kind: "res",
  ok: false,
  v: PROTOCOL_VERSION,
});

export interface ByteFrameInput {
  readonly transferId: string;
  readonly captureId: CaptureId;
  readonly seq: number;
  readonly last: boolean;
  readonly data: string;
}

export const byteFrameEnvelope = (
  input: ByteFrameInput
): ByteFrameEnvelope => ({
  captureId: input.captureId,
  data: input.data,
  kind: "bytes-frame",
  last: input.last,
  seq: input.seq,
  transferId: input.transferId,
  v: PROTOCOL_VERSION,
});

export const byteAckEnvelope = (
  transferId: string,
  seq: number
): ByteAckEnvelope => ({
  kind: "bytes-ack",
  seq,
  transferId,
  v: PROTOCOL_VERSION,
});

export const byteAbortEnvelope = (
  transferId: string,
  reason: string
): ByteAbortEnvelope => ({
  kind: "bytes-abort",
  reason,
  transferId,
  v: PROTOCOL_VERSION,
});

const isInt = (value: unknown, min: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min;

const isTransferId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

const readResponse = (value: Record<string, unknown>): WireEnvelope | null => {
  if (!isInt(value.id, 1) || typeof value.ok !== "boolean") {
    return null;
  }
  if (!value.ok) {
    return isWireError(value.error)
      ? failureResponse(value.id, value.error)
      : null;
  }
  return "result" in value ? successResponse(value.id, value.result) : null;
};

const readByteFrame = (value: Record<string, unknown>): WireEnvelope | null => {
  if (
    !isTransferId(value.transferId) ||
    !isCaptureId(value.captureId) ||
    !isInt(value.seq, 0) ||
    typeof value.last !== "boolean" ||
    typeof value.data !== "string"
  ) {
    return null;
  }
  return byteFrameEnvelope({
    captureId: value.captureId,
    data: value.data,
    last: value.last,
    seq: value.seq,
    transferId: value.transferId,
  });
};

const readByteAck = (value: Record<string, unknown>): WireEnvelope | null =>
  isTransferId(value.transferId) && isInt(value.seq, 0)
    ? byteAckEnvelope(value.transferId, value.seq)
    : null;

const readByteAbort = (value: Record<string, unknown>): WireEnvelope | null =>
  isTransferId(value.transferId) && typeof value.reason === "string"
    ? byteAbortEnvelope(value.transferId, value.reason)
    : null;

/**
 * Validates the common frame and returns a normalized envelope. Unknown
 * shapes return `null`; the caller drops them without touching payloads.
 */
export const readWireEnvelope = (value: unknown): WireEnvelope | null => {
  if (
    !isRecord(value) ||
    value.v !== PROTOCOL_VERSION ||
    typeof value.kind !== "string"
  ) {
    return null;
  }

  switch (value.kind) {
    case "cmd": {
      return "command" in value ? commandEnvelope(value.command) : null;
    }
    case "evt": {
      return "event" in value ? eventEnvelope(value.event) : null;
    }
    case "req": {
      return isInt(value.id, 1) && "op" in value
        ? requestEnvelope(value.id, value.op)
        : null;
    }
    case "res": {
      return readResponse(value);
    }
    case "bytes-frame": {
      return readByteFrame(value);
    }
    case "bytes-ack": {
      return readByteAck(value);
    }
    case "bytes-abort": {
      return readByteAbort(value);
    }
    default: {
      return null;
    }
  }
};

export const isByteMessage = (value: unknown): value is ByteWireMessage => {
  const envelope = readWireEnvelope(value);
  return envelope !== null && envelope.kind.startsWith("bytes-");
};
