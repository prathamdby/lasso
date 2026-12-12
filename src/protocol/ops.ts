/**
 * Payloads carried by the protocol envelopes.
 *
 * Page ops are always Background -> Page and always carry their `CaptureId`
 * (I21). Session commands are Page -> Background. Session events are
 * Background -> Page. The popup uses the same RPC frames on its own port.
 *
 * Every runtime guard validates the whole payload before dispatch, so a
 * malformed message never reaches an operation handler.
 */

import type { DocRect } from "../core/coords";
import { FAILURE_KINDS } from "../core/failure";
import type { Failure } from "../core/failure";
import type {
  ByteWireMessage,
  CaptureId,
  CommandEnvelope,
  DocumentNonce,
  EventEnvelope,
  ProtocolVersion,
  RequestEnvelope,
  ResponseEnvelope,
} from "./envelope";
import { isCaptureId, isDocumentNonce } from "./envelope";

export const CAPTURE_MODES = [
  "visible",
  "element",
  "freestyle",
  "fullpage",
] as const;

export type CaptureMode = (typeof CAPTURE_MODES)[number];

export const CAPTURE_ACTIONS = ["copy", "save"] as const;

export type CaptureAction = (typeof CAPTURE_ACTIONS)[number];

export const CAPTURE_DELIVERIES = [
  "background",
  "page-promise",
  "recover",
  "save",
] as const;

export type CaptureDelivery = (typeof CAPTURE_DELIVERIES)[number];

export const CAPTURE_FORMATS = ["png", "jpeg", "webp"] as const;

export type CaptureFormat = (typeof CAPTURE_FORMATS)[number];

export const OVERLAY_START_MODES = [
  "preview",
  "pick",
  "visible",
  "freestyle",
  "fullpage",
] as const;

export type OverlayStartMode = (typeof OVERLAY_START_MODES)[number];

export const COPY_OUTCOMES = ["written", "blocked", "too-large"] as const;

export type CopyOutcome = (typeof COPY_OUTCOMES)[number];

export const CLIPBOARD_STRATEGIES = [
  "sw-navigator",
  "firefox-image-data",
  "page-promise",
] as const;

export type ClipboardStrategy = (typeof CLIPBOARD_STRATEGIES)[number];

export const DOWNLOADS_STRATEGIES = [
  "offscreen",
  "background-url",
  "page-anchor",
] as const;

export type DownloadsStrategy = (typeof DOWNLOADS_STRATEGIES)[number];

export const PROGRESS_PHASES = [
  "capturing",
  "stitching",
  "encoding",
  "delivering",
] as const;

export type ProgressPhase = (typeof PROGRESS_PHASES)[number];

export interface CaptureJob {
  readonly mode: CaptureMode;
  readonly action: CaptureAction;
  readonly rect?: DocRect;
}

/**
 * CSS pixels, device pixel ratio, and scroll state read from the page.
 *
 * `pageWidthCss` and `pageHeightCss` are the scroll dimensions;
 * `viewportWidthCss` is the layout viewport width used for output (D10) and
 * `viewportHeightCss` is the visual viewport height used for coverage.
 */
export interface PageMetrics {
  readonly pageWidthCss: number;
  readonly pageHeightCss: number;
  readonly viewportWidthCss: number;
  readonly viewportHeightCss: number;
  readonly scrollX: number;
  readonly scrollY: number;
  readonly dpr: number;
  readonly scrollbarWidthCss: number;
  readonly rtl: boolean;
}

export interface DeliverySummary {
  readonly action: CaptureAction;
  readonly mime: string;
  readonly widthDev: number;
  readonly heightDev: number;
  readonly bytes: number;
  readonly parts: number;
  readonly truncated: boolean;
  readonly truncationReason?: string;
  readonly fallbackNotice?: string;
}

export const SESSION_INFO_STATES = ["none", "live", "stale"] as const;

export type SessionInfoState = (typeof SESSION_INFO_STATES)[number];

export interface SessionInfo {
  readonly tabId: number;
  readonly overlay: SessionInfoState;
  readonly nonce?: DocumentNonce;
  readonly restricted?: string;
  readonly format: CaptureFormat;
  readonly insetPx: number;
}

interface PageOpBase<Kind extends string> {
  readonly kind: Kind;
  readonly captureId: CaptureId;
}

export interface BeginCaptureOp extends PageOpBase<"beginCapture"> {
  readonly mode: CaptureMode;
}

export type EndCaptureOp = PageOpBase<"endCapture">;

export type MeasurePageOp = PageOpBase<"measurePage">;

export type HideForGrabOp = PageOpBase<"hideForGrab">;

export type ShowAfterGrabOp = PageOpBase<"showAfterGrab">;

export type PrepareFullPageOp = PageOpBase<"prepareFullPage">;

export interface ScrollAndPinOp extends PageOpBase<"scrollAndPin"> {
  readonly targetY: number;
}

export type MeasureHudBandOp = PageOpBase<"measureHudBand">;

export interface SaveViaAnchorOp extends PageOpBase<"saveViaAnchor"> {
  readonly transferId: string;
  readonly filename: string;
  readonly mime: string;
}

export type PageOpRequest =
  | BeginCaptureOp
  | EndCaptureOp
  | MeasurePageOp
  | HideForGrabOp
  | ShowAfterGrabOp
  | PrepareFullPageOp
  | ScrollAndPinOp
  | MeasureHudBandOp
  | SaveViaAnchorOp;

export const PAGE_OP_KINDS = [
  "beginCapture",
  "endCapture",
  "measurePage",
  "hideForGrab",
  "showAfterGrab",
  "prepareFullPage",
  "scrollAndPin",
  "measureHudBand",
  "saveViaAnchor",
] as const;

export type PageOpKind = (typeof PAGE_OP_KINDS)[number];

export interface PageOpResultByKind {
  readonly beginCapture: { readonly started: true };
  readonly endCapture: { readonly ended: true };
  readonly measurePage: PageMetrics;
  readonly hideForGrab: {
    readonly hidden: true;
    readonly hudBandDev: number;
  };
  readonly showAfterGrab: { readonly shown: true };
  readonly prepareFullPage: {
    readonly metrics: PageMetrics;
    readonly hudBandDev: number;
  };
  readonly scrollAndPin: {
    readonly actualY: number;
    readonly pageHeightCss: number;
    readonly viewportHeightCss: number;
    readonly hudBandDev: number;
  };
  readonly measureHudBand: { readonly hudBandDev: number };
  readonly saveViaAnchor: { readonly saved: true };
}

export type PageOpResult<Kind extends PageOpKind = PageOpKind> =
  PageOpResultByKind[Kind];

export type PageOpResponse = PageOpResultByKind[PageOpKind];

export interface SessionCommandResultByKind {
  readonly hello: { readonly protocol: ProtocolVersion };
  readonly start: { readonly captureId: CaptureId };
  readonly cancel: { readonly cancelled: boolean };
  readonly saveRecovered: { readonly outcome: SaveRecoveryOutcome };
  readonly copyRecovered: { readonly started: boolean };
  readonly copyOutcome: { readonly recorded: boolean };
  readonly dismissRecovery: { readonly dismissed: boolean };
  readonly hold: { readonly held: boolean };
}

export const SAVE_RECOVERY_OUTCOMES = ["saved", "gone"] as const;

export type SaveRecoveryOutcome = (typeof SAVE_RECOVERY_OUTCOMES)[number];

export interface HelloCommand {
  readonly kind: "hello";
  readonly nonce: DocumentNonce;
  readonly protocol: number;
}

export interface StartCommand {
  readonly kind: "start";
  readonly job: CaptureJob;
  readonly delivery: CaptureDelivery;
}

export interface CancelCommand {
  readonly kind: "cancel";
  readonly captureId: CaptureId;
}

export interface SaveRecoveredCommand {
  readonly kind: "saveRecovered";
  readonly captureId: CaptureId;
}

export interface CopyRecoveredCommand {
  readonly kind: "copyRecovered";
  readonly captureId: CaptureId;
  readonly delivery: "background" | "page-promise";
}

export interface CopyOutcomeCommand {
  readonly kind: "copyOutcome";
  readonly captureId: CaptureId;
  readonly transferId: string;
  readonly outcome: CopyOutcome;
  readonly reason?: string;
}

export interface DismissRecoveryCommand {
  readonly kind: "dismissRecovery";
  readonly captureId: CaptureId;
}

export interface HoldCommand {
  readonly kind: "hold";
  readonly captureId: CaptureId;
}

export type SessionCommand =
  | HelloCommand
  | StartCommand
  | CancelCommand
  | SaveRecoveredCommand
  | CopyRecoveredCommand
  | CopyOutcomeCommand
  | DismissRecoveryCommand
  | HoldCommand;

export const SESSION_COMMAND_KINDS = [
  "hello",
  "start",
  "cancel",
  "saveRecovered",
  "copyRecovered",
  "copyOutcome",
  "dismissRecovery",
  "hold",
] as const;

export type SessionCommandKind = (typeof SESSION_COMMAND_KINDS)[number];

export type SessionCommandResult<
  Kind extends SessionCommandKind = SessionCommandKind,
> = SessionCommandResultByKind[Kind];

export interface WelcomeEvent {
  readonly kind: "welcome";
  readonly clipboardStrategy: ClipboardStrategy;
  readonly downloadsStrategy: DownloadsStrategy;
  readonly shortcutLabel: string;
  readonly format: CaptureFormat;
  readonly insetPx: number;
}

export interface OpenPreviewEvent {
  readonly kind: "openPreview";
  readonly mode?: OverlayStartMode;
}

export interface CapturedEvent {
  readonly kind: "captured";
  readonly captureId: CaptureId;
}

export interface ProgressEvent {
  readonly kind: "progress";
  readonly captureId: CaptureId;
  readonly phase: ProgressPhase;
  readonly done?: number;
  readonly total?: number;
}

export interface DoneEvent {
  readonly kind: "done";
  readonly captureId: CaptureId;
  readonly outcome: DeliverySummary;
}

export interface FailedEvent {
  readonly kind: "failed";
  readonly captureId: CaptureId;
  readonly failure: Failure;
  readonly recoverable: boolean;
  readonly canRetryCopy: boolean;
}

export interface StaleEvent {
  readonly kind: "stale";
  readonly captureId: CaptureId;
}

export type SessionEvent =
  | WelcomeEvent
  | OpenPreviewEvent
  | CapturedEvent
  | ProgressEvent
  | DoneEvent
  | FailedEvent
  | StaleEvent;

export const SESSION_EVENT_KINDS = [
  "welcome",
  "openPreview",
  "captured",
  "progress",
  "done",
  "failed",
  "stale",
] as const;

export type SessionEventKind = (typeof SESSION_EVENT_KINDS)[number];

export const POPUP_OVERLAY_MODES = OVERLAY_START_MODES;

export type PopupOverlayMode = OverlayStartMode;

export const POPUP_DIRECT_MODES = ["visible", "fullpage"] as const;

export type PopupDirectMode = (typeof POPUP_DIRECT_MODES)[number];

export const POPUP_DIRECT_DELIVERIES = [
  "background",
  "page-promise",
  "recover",
] as const;

export type PopupDirectDelivery = (typeof POPUP_DIRECT_DELIVERIES)[number];

export interface OpenOverlayCommand {
  readonly kind: "openOverlay";
  readonly tabId: number;
  readonly mode?: PopupOverlayMode;
}

export interface DirectCaptureCommand {
  readonly kind: "directCapture";
  readonly tabId: number;
  readonly mode: PopupDirectMode;
  readonly action: CaptureAction;
  readonly delivery: PopupDirectDelivery;
}

export interface GetSessionInfoCommand {
  readonly kind: "getSessionInfo";
  readonly tabId: number;
}

export type PopupCommand =
  | OpenOverlayCommand
  | DirectCaptureCommand
  | GetSessionInfoCommand;

export const POPUP_COMMAND_KINDS = [
  "openOverlay",
  "directCapture",
  "getSessionInfo",
] as const;

export type PopupCommandKind = (typeof POPUP_COMMAND_KINDS)[number];

export interface PopupSessionInfoEvent {
  readonly kind: "sessionInfo";
  readonly info: SessionInfo;
}

export interface PopupOverlayOpenedEvent {
  readonly kind: "overlayOpened";
  readonly tabId: number;
  readonly nonce: DocumentNonce;
}

export interface PopupCaptureStartedEvent {
  readonly kind: "captureStarted";
  readonly tabId: number;
  readonly captureId: CaptureId;
  readonly action: CaptureAction;
  readonly mode: CaptureMode;
  readonly delivery: PopupDirectDelivery;
}

export interface PopupProgressEvent {
  readonly kind: "progress";
  readonly captureId: CaptureId;
  readonly phase: ProgressPhase;
  readonly done?: number;
  readonly total?: number;
}

export interface PopupTransferEvent {
  readonly kind: "transfer";
  readonly captureId: CaptureId;
  readonly transferId: string;
  readonly mime: string;
  readonly filename: string;
  readonly sizeBytes: number;
}

export interface PopupDoneEvent {
  readonly kind: "done";
  readonly captureId: CaptureId;
  readonly outcome: DeliverySummary;
}

export interface PopupFailedEvent {
  readonly kind: "failed";
  readonly captureId: CaptureId;
  readonly failure: Failure;
  readonly recoverable: boolean;
  readonly canRetryCopy: boolean;
}

export type PopupEvent =
  | PopupSessionInfoEvent
  | PopupOverlayOpenedEvent
  | PopupCaptureStartedEvent
  | PopupProgressEvent
  | PopupTransferEvent
  | PopupDoneEvent
  | PopupFailedEvent;

export const POPUP_EVENT_KINDS = [
  "sessionInfo",
  "overlayOpened",
  "captureStarted",
  "progress",
  "transfer",
  "done",
  "failed",
] as const;

export type PopupEventKind = (typeof POPUP_EVENT_KINDS)[number];

export interface PopupCommandResultByKind {
  readonly openOverlay: {
    readonly opened: boolean;
    readonly nonce?: DocumentNonce;
  };
  readonly directCapture: { readonly captureId: CaptureId };
  readonly getSessionInfo: SessionInfo;
}

export type PopupCommandResult<
  Kind extends PopupCommandKind = PopupCommandKind,
> = PopupCommandResultByKind[Kind];

export type SessionCommandEnvelope = CommandEnvelope<SessionCommand>;

export type SessionEventEnvelope = EventEnvelope<SessionEvent>;

export type SessionRequestEnvelope = RequestEnvelope<
  SessionCommand | PageOpRequest
>;

export type SessionResponseEnvelope = ResponseEnvelope<unknown>;

export type SessionWireMessage =
  | SessionCommandEnvelope
  | SessionEventEnvelope
  | SessionRequestEnvelope
  | SessionResponseEnvelope
  | ByteWireMessage;

export type PopupCommandEnvelope = CommandEnvelope<PopupCommand>;

export type PopupEventEnvelope = EventEnvelope<PopupEvent>;

export type PopupWireMessage =
  | PopupCommandEnvelope
  | PopupEventEnvelope
  | RequestEnvelope<PopupCommand>
  | ResponseEnvelope<unknown>
  | ByteWireMessage;

type Guard = (value: Record<string, unknown>) => boolean;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isString = (value: unknown): value is string => typeof value === "string";

const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isInt = (value: unknown, min: number): value is number =>
  isNumber(value) && Number.isInteger(value) && value >= min;

const isPositive = (value: unknown): value is number =>
  isNumber(value) && value > 0;

const isNonEmpty = (value: unknown): value is string =>
  isString(value) && value.length > 0;

const isOneOf = <Value extends string>(
  values: readonly Value[],
  value: unknown
): value is Value =>
  typeof value === "string" && (values as readonly string[]).includes(value);

const kindIndex = (values: readonly string[], value: unknown): number =>
  typeof value === "string" ? values.indexOf(value) : -1;

export const isCaptureMode = (value: unknown): value is CaptureMode =>
  isOneOf(CAPTURE_MODES, value);

export const isCaptureAction = (value: unknown): value is CaptureAction =>
  isOneOf(CAPTURE_ACTIONS, value);

export const isCaptureDelivery = (value: unknown): value is CaptureDelivery =>
  isOneOf(CAPTURE_DELIVERIES, value);

export const isCaptureFormat = (value: unknown): value is CaptureFormat =>
  isOneOf(CAPTURE_FORMATS, value);

export const isClipboardStrategy = (
  value: unknown
): value is ClipboardStrategy => isOneOf(CLIPBOARD_STRATEGIES, value);

export const isDownloadsStrategy = (
  value: unknown
): value is DownloadsStrategy => isOneOf(DOWNLOADS_STRATEGIES, value);

export const isOverlayStartMode = (value: unknown): value is OverlayStartMode =>
  isOneOf(OVERLAY_START_MODES, value);

export const isCopyOutcome = (value: unknown): value is CopyOutcome =>
  isOneOf(COPY_OUTCOMES, value);

export const isProgressPhase = (value: unknown): value is ProgressPhase =>
  isOneOf(PROGRESS_PHASES, value);

export const isPageOpKind = (value: unknown): value is PageOpKind =>
  isOneOf(PAGE_OP_KINDS, value);

export const isSessionCommandKind = (
  value: unknown
): value is SessionCommandKind => isOneOf(SESSION_COMMAND_KINDS, value);

export const isSessionEventKind = (value: unknown): value is SessionEventKind =>
  isOneOf(SESSION_EVENT_KINDS, value);

export const isPopupCommandKind = (value: unknown): value is PopupCommandKind =>
  isOneOf(POPUP_COMMAND_KINDS, value);

export const isPopupEventKind = (value: unknown): value is PopupEventKind =>
  isOneOf(POPUP_EVENT_KINDS, value);

const isDocRect = (value: unknown): value is DocRect =>
  isRecord(value) &&
  isNumber(value.x) &&
  isNumber(value.y) &&
  isNumber(value.width) &&
  value.width >= 0 &&
  isNumber(value.height) &&
  value.height >= 0;

const isCaptureJob = (value: unknown): value is CaptureJob =>
  isRecord(value) &&
  isCaptureMode(value.mode) &&
  isCaptureAction(value.action) &&
  (value.rect === undefined || isDocRect(value.rect));

export const isPageMetrics = (value: unknown): value is PageMetrics =>
  isRecord(value) &&
  isNumber(value.pageWidthCss) &&
  value.pageWidthCss >= 0 &&
  isNumber(value.pageHeightCss) &&
  value.pageHeightCss >= 0 &&
  isNumber(value.viewportWidthCss) &&
  value.viewportWidthCss >= 0 &&
  isNumber(value.viewportHeightCss) &&
  value.viewportHeightCss >= 0 &&
  isNumber(value.scrollX) &&
  isNumber(value.scrollY) &&
  isPositive(value.dpr) &&
  isNumber(value.scrollbarWidthCss) &&
  value.scrollbarWidthCss >= 0 &&
  typeof value.rtl === "boolean";

export const isDeliverySummary = (value: unknown): value is DeliverySummary =>
  isRecord(value) &&
  isCaptureAction(value.action) &&
  isNonEmpty(value.mime) &&
  isInt(value.widthDev, 0) &&
  isInt(value.heightDev, 0) &&
  isInt(value.bytes, 0) &&
  isInt(value.parts, 1) &&
  typeof value.truncated === "boolean" &&
  (value.truncationReason === undefined || isString(value.truncationReason)) &&
  (value.fallbackNotice === undefined || isString(value.fallbackNotice));

export const isFailure = (value: unknown): value is Failure =>
  isRecord(value) &&
  typeof value.kind === "string" &&
  (FAILURE_KINDS as readonly string[]).includes(value.kind);

export const isSessionInfo = (value: unknown): value is SessionInfo =>
  isRecord(value) &&
  isInt(value.tabId, 0) &&
  isOneOf(SESSION_INFO_STATES, value.overlay) &&
  isCaptureFormat(value.format) &&
  isNumber(value.insetPx) &&
  value.insetPx >= 0 &&
  (value.nonce === undefined || isDocumentNonce(value.nonce)) &&
  (value.restricted === undefined || isString(value.restricted));

const isProgressPayload = (value: Record<string, unknown>): boolean =>
  isProgressPhase(value.phase) &&
  (value.done === undefined || isInt(value.done, 0)) &&
  (value.total === undefined || isInt(value.total, 0));

const isFailurePayload = (value: Record<string, unknown>): boolean =>
  isFailure(value.failure) &&
  typeof value.recoverable === "boolean" &&
  typeof value.canRetryCopy === "boolean";

const always = (): boolean => true;

// Each array is positional: the guard at index i validates the kind at index i
// in the matching public kinds array.
const PAGE_OP_GUARDS: readonly Guard[] = [
  (value) => isCaptureMode(value.mode),
  always,
  always,
  always,
  always,
  always,
  (value) => isNumber(value.targetY),
  always,
  (value) =>
    isNonEmpty(value.transferId) &&
    isNonEmpty(value.filename) &&
    isNonEmpty(value.mime),
];

const commandCaptureIdGuard: Guard = (value) => isCaptureId(value.captureId);

const SESSION_COMMAND_GUARDS: readonly Guard[] = [
  (value) => isDocumentNonce(value.nonce) && isNumber(value.protocol),
  (value) => isCaptureJob(value.job) && isCaptureDelivery(value.delivery),
  commandCaptureIdGuard,
  commandCaptureIdGuard,
  (value) =>
    isCaptureId(value.captureId) &&
    (value.delivery === "background" || value.delivery === "page-promise"),
  (value) =>
    isCaptureId(value.captureId) &&
    isNonEmpty(value.transferId) &&
    isCopyOutcome(value.outcome) &&
    (value.reason === undefined || isString(value.reason)),
  commandCaptureIdGuard,
  commandCaptureIdGuard,
];

const deliveryOutcomeGuard: Guard = (value) =>
  isCaptureId(value.captureId) && isDeliverySummary(value.outcome);

const failedEventGuard: Guard = (value) =>
  isCaptureId(value.captureId) && isFailurePayload(value);

const progressEventGuard: Guard = (value) =>
  isCaptureId(value.captureId) && isProgressPayload(value);

const SESSION_EVENT_GUARDS: readonly Guard[] = [
  (value) =>
    isClipboardStrategy(value.clipboardStrategy) &&
    isDownloadsStrategy(value.downloadsStrategy) &&
    isString(value.shortcutLabel) &&
    isCaptureFormat(value.format) &&
    isNumber(value.insetPx) &&
    value.insetPx >= 0,
  (value) => value.mode === undefined || isOverlayStartMode(value.mode),
  commandCaptureIdGuard,
  progressEventGuard,
  deliveryOutcomeGuard,
  failedEventGuard,
  commandCaptureIdGuard,
];

const POPUP_COMMAND_GUARDS: readonly Guard[] = [
  (value) =>
    isInt(value.tabId, 0) &&
    (value.mode === undefined || isOneOf(POPUP_OVERLAY_MODES, value.mode)),
  (value) =>
    isInt(value.tabId, 0) &&
    isOneOf(POPUP_DIRECT_MODES, value.mode) &&
    isCaptureAction(value.action) &&
    isOneOf(POPUP_DIRECT_DELIVERIES, value.delivery),
  (value) => isInt(value.tabId, 0),
];

const POPUP_EVENT_GUARDS: readonly Guard[] = [
  (value) => isSessionInfo(value.info),
  (value) => isInt(value.tabId, 0) && isDocumentNonce(value.nonce),
  (value) =>
    isInt(value.tabId, 0) &&
    isCaptureId(value.captureId) &&
    isCaptureAction(value.action) &&
    isCaptureMode(value.mode) &&
    isOneOf(POPUP_DIRECT_DELIVERIES, value.delivery),
  progressEventGuard,
  (value) =>
    isCaptureId(value.captureId) &&
    isNonEmpty(value.transferId) &&
    isNonEmpty(value.mime) &&
    isNonEmpty(value.filename) &&
    isInt(value.sizeBytes, 0),
  deliveryOutcomeGuard,
  failedEventGuard,
];

const guarded = (
  value: unknown,
  kinds: readonly string[],
  guards: readonly Guard[],
  base: boolean
): boolean => {
  if (!isRecord(value) || !base) {
    return false;
  }
  const index = kindIndex(kinds, value.kind);
  return index >= 0 && guards[index]?.(value) === true;
};

export const isPageOpRequest = (value: unknown): value is PageOpRequest =>
  guarded(
    value,
    PAGE_OP_KINDS,
    PAGE_OP_GUARDS,
    isRecord(value) && isCaptureId(value.captureId)
  );

export const isSessionCommand = (value: unknown): value is SessionCommand =>
  guarded(value, SESSION_COMMAND_KINDS, SESSION_COMMAND_GUARDS, true);

export const isSessionEvent = (value: unknown): value is SessionEvent =>
  guarded(value, SESSION_EVENT_KINDS, SESSION_EVENT_GUARDS, true);

export const isPopupCommand = (value: unknown): value is PopupCommand =>
  guarded(value, POPUP_COMMAND_KINDS, POPUP_COMMAND_GUARDS, true);

export const isPopupEvent = (value: unknown): value is PopupEvent =>
  guarded(value, POPUP_EVENT_KINDS, POPUP_EVENT_GUARDS, true);
