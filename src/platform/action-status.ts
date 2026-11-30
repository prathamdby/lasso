/**
 * Toolbar badge and title feedback.
 *
 * The clear timer is a plain `setTimeout`; alarms are not used (§7.2). Every
 * badge and title write is best-effort because the tab can close at any time,
 * and a new flag or progress update always cancels the previous timer so two
 * timers never race for the same tab.
 */

import { browser } from "wxt/browser";

import { FailureError } from "../core/failure";
import type { Failure } from "../core/failure";

export const CLEAR_AFTER_MS = 4000;
export const DEFAULT_TITLE = "Lasso";
export const RESTRICTED_TITLE = "Lasso: can't run on this page";
export const FLAG_BADGE_TEXT = "!";
export const FLAG_BADGE_COLOR = "#E05252";

interface BadgeTextDetails {
  readonly tabId: number;
  readonly text: string;
}

interface BadgeColorDetails {
  readonly tabId: number;
  readonly color: string;
}

interface TitleDetails {
  readonly tabId: number;
  readonly title: string;
}

export interface ActionStatusApi {
  readonly setBadgeText: (details: BadgeTextDetails) => Promise<void> | void;
  readonly setBadgeBackgroundColor: (
    details: BadgeColorDetails
  ) => Promise<void> | void;
  readonly setTitle: (details: TitleDetails) => Promise<void> | void;
}

export interface ActionStatusBrowser {
  readonly action?: ActionStatusApi;
}

export interface ActionStatusDeps {
  readonly browser?: ActionStatusBrowser;
}

export interface ActionStatus {
  readonly flag: (tabId: number, failure: Failure) => void;
  readonly progress: (tabId: number, done: number, total: number) => void;
  readonly clear: (tabId: number) => void;
}

type ClearTimer = ReturnType<typeof setTimeout>;

const extensionBrowser = browser as unknown as ActionStatusBrowser | undefined;

const failureTitle = (failure: Failure): string => {
  if (failure.kind === "restricted") {
    return RESTRICTED_TITLE;
  }
  return `Lasso: ${new FailureError(failure).message}`;
};

export const createActionStatus = (
  deps: ActionStatusDeps = {}
): ActionStatus => {
  const api = deps.browser ?? extensionBrowser;
  const action = api?.action;
  const timers = new Map<number, ClearTimer>();

  const run = (
    invoke: (target: ActionStatusApi) => Promise<void> | void
  ): void => {
    if (action === undefined) {
      return;
    }
    try {
      void Promise.resolve(invoke(action)).catch(() => null);
    } catch (error) {
      void error;
    }
  };

  const setBadge = (tabId: number, text: string): void => {
    run((target) => target.setBadgeText({ tabId, text }));
  };

  const setTitle = (tabId: number, title: string): void => {
    run((target) => target.setTitle({ tabId, title }));
  };

  const cancelTimer = (tabId: number): void => {
    const timer = timers.get(tabId);
    if (timer === undefined) {
      return;
    }
    clearTimeout(timer);
    timers.delete(tabId);
  };

  const clear = (tabId: number): void => {
    cancelTimer(tabId);
    setBadge(tabId, "");
    setTitle(tabId, DEFAULT_TITLE);
  };

  const scheduleClear = (tabId: number): void => {
    cancelTimer(tabId);
    const timer = setTimeout(() => {
      timers.delete(tabId);
      clear(tabId);
    }, CLEAR_AFTER_MS);
    timers.set(tabId, timer);
  };

  const flag = (tabId: number, failure: Failure): void => {
    run((target) => target.setBadgeText({ tabId, text: FLAG_BADGE_TEXT }));
    run((target) =>
      target.setBadgeBackgroundColor({ color: FLAG_BADGE_COLOR, tabId })
    );
    setTitle(tabId, failureTitle(failure));
    scheduleClear(tabId);
  };

  const progress = (tabId: number, done: number, total: number): void => {
    cancelTimer(tabId);
    setTitle(tabId, DEFAULT_TITLE);
    setBadge(tabId, `${done}/${total}`);
  };

  return { clear, flag, progress };
};
