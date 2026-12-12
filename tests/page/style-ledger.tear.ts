import { choice, expect, host, test } from "@anomaly/tear/mbt";
import { Window } from "happy-dom";

import { Scope } from "../../src/core/scope";
import { createStyleLedger } from "../../src/page/style-ledger";

interface Action {
  op: "pin" | "hide" | "close";
}

const doc = new Window().document;
const open = () => {
  const scope = new Scope();
  const element = doc.createElement("div") as unknown as HTMLElement;
  element.style.setProperty("position", "fixed", "important");
  return { scope, element, ledger: createStyleLedger(scope) };
};

const page = host<ReturnType<typeof open>, Action, null, string | null>({
  open,
  async act({ scope, element, ledger }, { op }) {
    if (op === "close") {
      await scope.close();
    } else if (op === "pin") {
      ledger.set(element, "position", "absolute", "important");
    } else {
      ledger.set(element, "visibility", "hidden", "important");
    }
    return null;
  },
  observe: ({ scope, element }) =>
    scope.signal.aborted ? element.style.cssText : null,
});

export default test<Action, undefined, { page: typeof page }>({
  id: "page-restoration",
  hosts: { page },
  maxSteps: 10,
  concurrency: 2,
  choices: () => [
    choice<Action>({ op: "pin" }),
    choice<Action>({ op: "hide" }),
    choice<Action>({ op: "close" }),
  ],
  act: (world, action) => {
    world.hosts.page.send(action);
  },
  check: (world) => {
    if (world.snapshots.page !== null) {
      expect(world.snapshots.page, "closed-page-restored").toEqual(
        "position: fixed !important;"
      );
    }
  },
});
