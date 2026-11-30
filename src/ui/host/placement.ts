/**
 * Top-layer placement for the overlay host.
 *
 * The default parent is `document.documentElement`, shown as a manual popover.
 * A modal dialog makes everything outside its subtree inert, so when one is
 * present at mount the host is placed inside it and moved back out when the
 * dialog closes. The fallback sheet's fixed positioning and maximum z-index
 * remain the rendering path when `showPopover` is unavailable or throws.
 *
 * Mount records the page's focused element and disposal restores it, so an
 * overlay that opened over a dialog leaves the page exactly as it found it.
 */

import type { Scope } from "../../core/scope";

const POPOVER_ATTRIBUTE = "popover";
const POPOVER_MODE = "manual";
const MODAL_DIALOG_SELECTOR = "dialog:modal";
const OPEN_DIALOG_SELECTOR = "dialog[open]";
const INERT_SELECTOR = "[inert]";
const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button",
  "input",
  "select",
  "textarea",
  "summary",
  "audio[controls]",
  "video[controls]",
  "[contenteditable]",
  "[tabindex]",
].join(", ");

export interface PlaceHostOptions {
  readonly doc?: Document | undefined;
  readonly host: HTMLElement;
  readonly preferDialogParent?: boolean | undefined;
  readonly scope: Scope;
}

export interface HostPlacement {
  readonly dispose: () => void;
}

const queryDialogs = (doc: Document, selector: string): HTMLDialogElement[] => {
  try {
    return [...doc.querySelectorAll<HTMLDialogElement>(selector)];
  } catch (error) {
    void error;
    return [];
  }
};

interface DialogSearch {
  readonly dialogs: readonly HTMLDialogElement[];
  readonly modal: boolean;
}

/**
 * `:modal` is the semantic selector; browsers that cannot parse it fall back to
 * every open dialog. With no modal match the open list is also the only usable
 * signal, so it becomes the fallback candidate set. `modal` records whether a
 * genuinely modal dialog was found, which decides the default parent.
 */
const findDialogs = (doc: Document): DialogSearch => {
  const modalDialogs = queryDialogs(doc, MODAL_DIALOG_SELECTOR);
  if (modalDialogs.length > 0) {
    return { dialogs: modalDialogs, modal: true };
  }
  return {
    dialogs: queryDialogs(doc, OPEN_DIALOG_SELECTOR),
    modal: false,
  };
};

const chooseDialog = (
  doc: Document,
  dialogs: readonly HTMLDialogElement[]
): HTMLDialogElement | undefined => {
  const active = doc.activeElement;
  if (active !== null) {
    for (const dialog of dialogs) {
      if (dialog.contains(active)) {
        return dialog;
      }
    }
  }
  return dialogs.at(-1);
};

const canFocus = (element: Element): boolean =>
  element.isConnected &&
  element.closest(INERT_SELECTOR) === null &&
  !element.hasAttribute("disabled") &&
  element.matches(FOCUSABLE_SELECTOR);

const restoreFocus = (element: Element | null): void => {
  if (element === null || !canFocus(element)) {
    return;
  }
  const focus = Reflect.get(element, "focus");
  if (typeof focus !== "function") {
    return;
  }
  try {
    Reflect.apply(focus, element, [{ preventScroll: true }]);
  } catch (error) {
    void error;
  }
};

export const placeHost = (options: PlaceHostOptions): HostPlacement => {
  const doc = options.doc ?? options.host.ownerDocument;
  const savedActiveElement = doc.activeElement;
  const found = findDialogs(doc);
  const dialogCandidate = chooseDialog(doc, found.dialogs);
  // A modal <dialog> makes every sibling inert, including a popover host, so
  // parenting inside the dialog is the only way to stay interactive (§8.12).
  const prefersDialog = options.preferDialogParent ?? found.modal;
  let currentDialog =
    prefersDialog && dialogCandidate !== undefined
      ? dialogCandidate
      : undefined;
  let disposed = false;

  const showPopover = (): boolean => {
    options.host.setAttribute(POPOVER_ATTRIBUTE, POPOVER_MODE);
    if (typeof options.host.showPopover !== "function") {
      return false;
    }
    try {
      options.host.showPopover();
      return true;
    } catch (error) {
      void error;
      return false;
    }
  };

  const hidePopover = (): void => {
    if (typeof options.host.hidePopover !== "function") {
      return;
    }
    try {
      options.host.hidePopover();
    } catch (error) {
      void error;
    }
  };

  const appendTo = (parent: HTMLElement): void => {
    parent.append(options.host);
  };

  appendTo(currentDialog ?? doc.documentElement);
  const popoverShown = showPopover();

  if (!popoverShown && currentDialog === undefined) {
    const inertDialog = chooseDialog(doc, found.dialogs);
    if (inertDialog !== undefined) {
      currentDialog = inertDialog;
      hidePopover();
      options.host.remove();
      appendTo(inertDialog);
      showPopover();
    }
  }

  const onDialogClose = (): void => {
    if (disposed || currentDialog === undefined) {
      return;
    }
    const closedDialog = currentDialog;
    currentDialog = undefined;
    closedDialog.removeEventListener("close", onDialogClose);
    hidePopover();
    options.host.remove();
    appendTo(doc.documentElement);
    showPopover();
  };

  currentDialog?.addEventListener("close", onDialogClose);

  const dispose = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    currentDialog?.removeEventListener("close", onDialogClose);
    currentDialog = undefined;
    hidePopover();
    options.host.remove();
    restoreFocus(savedActiveElement);
  };

  options.scope.defer(dispose);

  return { dispose };
};
