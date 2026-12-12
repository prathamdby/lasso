/**
 * The single owner of every inline style Lasso writes on page elements.
 *
 * The first write to a property records the declaration the page already had
 * (`getPropertyValue` and `getPropertyPriority`, including "absent"). Restore
 * replays the log newest-first and puts each declaration back exactly, so page
 * edits to properties Lasso never wrote survive the capture untouched.
 */

import type { Scope } from "../core/scope";

const IMPORTANT = "important";

type StylePriority = "" | typeof IMPORTANT;

interface StyleRecord {
  readonly el: HTMLElement;
  readonly priority: StylePriority;
  readonly prop: string;
  readonly value: string;
}

export interface StyleLedger {
  /**
   * Writes a declaration and records the page's original one on the first
   * write to this element and property. Writes after restore are ignored.
   */
  readonly set: (
    el: HTMLElement,
    prop: string,
    value: string,
    priority?: StylePriority
  ) => void;

  /** Restores every recorded declaration in reverse order. Idempotent. */
  readonly restore: () => void;

  /** Number of distinct `(element, property)` declarations written. */
  readonly size: () => number;

  /**
   * Writes a declaration for the duration of a synchronous callback and then
   * puts the page's own declaration back. Used for measurement-only writes
   * such as suppressing `transform` while reading a layout rect.
   */
  readonly withTemporary: <T>(
    el: HTMLElement,
    prop: string,
    value: string,
    priority: StylePriority,
    fn: () => T
  ) => T;
}

const asPriority = (priority: string): StylePriority =>
  priority === IMPORTANT ? IMPORTANT : "";

export const createStyleLedger = (scope: Scope): StyleLedger => {
  const records: StyleRecord[] = [];
  const written = new WeakMap<HTMLElement, Set<string>>();
  let restored = false;

  const restore = (): void => {
    if (restored) {
      return;
    }
    restored = true;

    for (let index = records.length - 1; index >= 0; index -= 1) {
      const record = records[index];
      if (record === undefined) {
        continue;
      }
      if (record.value === "") {
        record.el.style.removeProperty(record.prop);
      } else {
        record.el.style.setProperty(record.prop, record.value, record.priority);
      }
    }
  };

  const ledger: StyleLedger = {
    set: (el, prop, value, priority = "") => {
      if (restored) {
        return;
      }
      let properties = written.get(el);
      if (properties === undefined) {
        properties = new Set<string>();
        written.set(el, properties);
      }

      if (!properties.has(prop)) {
        properties.add(prop);
        records.push({
          el,
          priority: asPriority(el.style.getPropertyPriority(prop)),
          prop,
          value: el.style.getPropertyValue(prop),
        });
      }

      el.style.setProperty(prop, value, priority);
    },

    restore,

    size: () => records.length,

    withTemporary: (el, prop, value, priority, fn) => {
      const originalValue = el.style.getPropertyValue(prop);
      const originalPriority = asPriority(el.style.getPropertyPriority(prop));
      el.style.setProperty(prop, value, priority);
      try {
        return fn();
      } finally {
        if (originalValue === "") {
          el.style.removeProperty(prop);
        } else {
          el.style.setProperty(prop, originalValue, originalPriority);
        }
      }
    },
  };

  scope.defer(
    () => {
      restore();
    },
    { label: "style ledger" }
  );

  return ledger;
};
