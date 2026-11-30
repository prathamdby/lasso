import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ActionStatusBrowser } from "../../src/platform/action-status";
import {
  CLEAR_AFTER_MS,
  createActionStatus,
  DEFAULT_TITLE,
  FLAG_BADGE_COLOR,
  RESTRICTED_TITLE,
} from "../../src/platform/action-status";

interface BadgeCall {
  readonly tabId: number;
  readonly text: string;
}

interface ColorCall {
  readonly color: string;
  readonly tabId: number;
}

interface TitleCall {
  readonly tabId: number;
  readonly title: string;
}

type FailureMode = "sync" | "async";

interface FakeAction {
  readonly api: ActionStatusBrowser;
  readonly badges: BadgeCall[];
  readonly colors: ColorCall[];
  readonly setFailureMode: (mode: FailureMode | undefined) => void;
  readonly titles: TitleCall[];
}

const createFakeAction = (): FakeAction => {
  const badges: BadgeCall[] = [];
  const colors: ColorCall[] = [];
  const titles: TitleCall[] = [];
  let mode: FailureMode | undefined;

  const shouldRecord = (): boolean => {
    if (mode === "sync") {
      throw new Error("No tab with id");
    }
    return mode !== "async";
  };

  const completion = (): Promise<void> =>
    mode === "async"
      ? Promise.reject(new Error("No tab with id"))
      : Promise.resolve();

  const api: ActionStatusBrowser = {
    action: {
      setBadgeBackgroundColor: (details) => {
        if (shouldRecord()) {
          colors.push({ color: details.color, tabId: details.tabId });
        }
        return completion();
      },
      setBadgeText: (details) => {
        if (shouldRecord()) {
          badges.push({ tabId: details.tabId, text: details.text });
        }
        return completion();
      },
      setTitle: (details) => {
        if (shouldRecord()) {
          titles.push({ tabId: details.tabId, title: details.title });
        }
        return completion();
      },
    },
  };

  return {
    api,
    badges,
    colors,
    setFailureMode: (value) => {
      mode = value;
    },
    titles,
  };
};

const flush = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

describe("platform/action-status", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("flags a restricted page and clears after four seconds", async () => {
    const fake = createFakeAction();
    const status = createActionStatus({ browser: fake.api });

    status.flag(5, { kind: "restricted" });
    await flush();

    expect(fake.badges.at(-1)).toStrictEqual({ tabId: 5, text: "!" });
    expect(fake.colors.at(-1)).toStrictEqual({
      color: FLAG_BADGE_COLOR,
      tabId: 5,
    });
    expect(fake.titles.at(-1)).toStrictEqual({
      tabId: 5,
      title: RESTRICTED_TITLE,
    });

    vi.advanceTimersByTime(CLEAR_AFTER_MS);
    await flush();
    expect(fake.badges.at(-1)?.text).toBe("");
    expect(fake.titles.at(-1)?.title).toBe(DEFAULT_TITLE);
  });

  it("uses the failure label for other failures", async () => {
    const fake = createFakeAction();
    const status = createActionStatus({ browser: fake.api });

    status.flag(5, { kind: "tab-changed" });
    await flush();

    expect(fake.badges.at(-1)).toStrictEqual({ tabId: 5, text: "!" });
    expect(fake.titles.at(-1)).toStrictEqual({
      tabId: 5,
      title: "Lasso: Tab changed",
    });
  });

  it("restarts the clear timer on every flag", () => {
    const fake = createFakeAction();
    const status = createActionStatus({ browser: fake.api });

    status.flag(1, { kind: "restricted" });
    vi.advanceTimersByTime(3000);
    status.flag(1, { kind: "restricted" });
    vi.advanceTimersByTime(CLEAR_AFTER_MS - 1);

    expect(fake.badges.at(-1)?.text).toBe("!");

    vi.advanceTimersByTime(1);
    expect(fake.badges.at(-1)?.text).toBe("");
  });

  it("shows chunk progress and cancels a pending clear", async () => {
    const fake = createFakeAction();
    const status = createActionStatus({ browser: fake.api });

    status.flag(1, { kind: "restricted" });
    status.progress(1, 3, 7);
    await flush();

    expect(fake.badges.at(-1)?.text).toBe("3/7");
    expect(fake.titles.at(-1)?.title).toBe(DEFAULT_TITLE);

    vi.advanceTimersByTime(CLEAR_AFTER_MS);
    expect(fake.badges.at(-1)?.text).toBe("3/7");
  });

  it("clears the badge, restores the title, and cancels the timer", async () => {
    const fake = createFakeAction();
    const status = createActionStatus({ browser: fake.api });

    status.flag(1, { kind: "restricted" });
    const badgesAfterFlag = fake.badges.length;
    status.clear(1);
    await flush();

    expect(fake.badges.at(-1)).toStrictEqual({ tabId: 1, text: "" });
    expect(fake.titles.at(-1)).toStrictEqual({
      tabId: 1,
      title: DEFAULT_TITLE,
    });

    vi.advanceTimersByTime(CLEAR_AFTER_MS);
    await flush();
    expect(fake.badges).toHaveLength(badgesAfterFlag + 1);
  });

  it("swallows synchronous and asynchronous tab errors", async () => {
    const fake = createFakeAction();
    const status = createActionStatus({ browser: fake.api });

    fake.setFailureMode("sync");
    expect(() => status.flag(1, { kind: "restricted" })).not.toThrow();

    fake.setFailureMode("async");
    status.progress(1, 1, 2);
    status.clear(1);
    await flush();
    vi.advanceTimersByTime(CLEAR_AFTER_MS);
    await flush();

    expect(fake.badges).toHaveLength(0);
    expect(fake.titles).toHaveLength(0);
  });
});
