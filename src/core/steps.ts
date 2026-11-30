/**
 * Sequential async work without `await` inside a loop.
 *
 * Both helpers keep a flat stack: each step schedules the next one from a
 * promise reaction, so a thousand steps cost a promise chain, not call frames.
 * Cancellation is checked immediately before every step.
 */

export type StepOutcome<S, R> =
  | { readonly done: true; readonly value: R }
  | { readonly done: false; readonly next: S };

export type StepFunction<S, R> = (
  state: S,
  signal: AbortSignal
) => Promise<StepOutcome<S, R>>;

export type SequenceFunction<T, R> = (
  item: T,
  index: number,
  signal: AbortSignal
) => Promise<R>;

export const iterate = <S, R>(
  initial: S,
  step: StepFunction<S, R>,
  signal: AbortSignal
): Promise<R> => {
  const run = (state: S): Promise<R> =>
    Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return step(state, signal);
      })
      .then((result) => {
        if (result.done) {
          return result.value;
        }
        return run(result.next);
      });

  return run(initial);
};

export const sequence = async <T, R>(
  items: readonly T[],
  fn: SequenceFunction<T, R>,
  signal: AbortSignal
): Promise<R[]> => {
  const results: R[] = [];

  const append = (item: T, index: number): Promise<number> => {
    signal.throwIfAborted();
    return fn(item, index, signal).then((value) => results.push(value));
  };

  let chain: Promise<unknown> = Promise.resolve();
  let index = 0;
  for (const item of items) {
    const itemIndex = index;
    index += 1;
    chain = chain.then(() => append(item, itemIndex));
  }

  await chain;
  return results;
};
