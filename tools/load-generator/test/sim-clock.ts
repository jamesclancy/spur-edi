/**
 * A simulated clock for timing tests: `sleep` waits on simulated time, and `drive` runs a task,
 * moving the clock to the next timer whenever the task has nothing else to do. A 15-minute run
 * takes seconds, and its times are exact.
 */
export function simClock() {
  let t = 0;
  let seq = 0;
  // A binary min-heap of timers by time, then order of creation.
  const heap: { at: number; seq: number; resolve: () => void }[] = [];
  const before = (a: (typeof heap)[number], b: (typeof heap)[number]) =>
    a.at < b.at || (a.at === b.at && a.seq < b.seq);
  const push = (timer: (typeof heap)[number]) => {
    heap.push(timer);
    let i = heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!before(heap[i] as never, heap[parent] as never)) break;
      [heap[i], heap[parent]] = [heap[parent] as never, heap[i] as never];
      i = parent;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0 && last !== undefined) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && before(heap[l] as never, heap[m] as never)) m = l;
        if (r < heap.length && before(heap[r] as never, heap[m] as never)) m = r;
        if (m === i) break;
        [heap[i], heap[m]] = [heap[m] as never, heap[i] as never];
        i = m;
      }
    }
    return top;
  };
  const idle = () => new Promise<void>((r) => setImmediate(r));
  return {
    now: () => t,
    sleep: (ms: number) =>
      new Promise<void>((resolve) => {
        seq += 1;
        push({ at: t + Math.max(0, ms), seq, resolve });
      }),
    async drive<T>(task: Promise<T>): Promise<T> {
      let done = false;
      const settled = task.finally(() => {
        done = true;
      });
      settled.catch(() => undefined);
      for (;;) {
        await idle();
        if (done) return task;
        const next = pop();
        if (next === undefined) return task;
        t = next.at;
        next.resolve();
        // Every timer due at the same time, before the task runs on.
        while (heap.length > 0 && (heap[0] as { at: number }).at === t) pop()?.resolve();
      }
    },
  };
}
