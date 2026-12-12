import { choice, expect, host, test } from "@anomaly/tear/mbt";

import { Scope } from "../../src/core/scope";

interface Action {
  op: "close" | "register" | "listen";
}

const open = () => ({
  scope: new Scope(),
  pending: 0,
  closedWithPending: false,
  closes: new Set<Promise<void>>(),
});

const scope = host<
  ReturnType<typeof open>,
  Action,
  null,
  { pending: boolean; shared: boolean }
>({
  open,
  async act(app, action) {
    if (action.op === "close") {
      const closing = app.scope.close();
      app.closes.add(closing);
      await closing;
      app.closedWithPending ||= app.pending !== 0;
    } else if (action.op === "listen") {
      app.scope.signal.addEventListener(
        "abort",
        () => {
          app.closes.add(app.scope.close());
        },
        { once: true }
      );
    } else if (!app.scope.signal.aborted) {
      app.pending += 1;
      app.scope.defer(async () => {
        await Promise.resolve();
        app.pending -= 1;
      });
    }
    return null;
  },
  observe: (app) => ({
    pending: app.closedWithPending,
    shared: app.closes.size <= 1,
  }),
});

export default test<Action, undefined, { scope: typeof scope }>({
  id: "scope-close",
  maxSteps: 10,
  concurrency: 2,
  hosts: { scope },
  choices: () => [
    choice<Action>({ op: "register" }),
    choice<Action>({ op: "close" }),
    choice<Action>({ op: "listen" }),
  ],
  act: (world, action) => {
    world.hosts.scope.send(action);
  },
  check: (world) => {
    expect(world.snapshots.scope.pending, "close-waits-for-disposal").toEqual(
      false
    );
    expect(world.snapshots.scope.shared, "one-close-promise").toEqual(true);
  },
});
