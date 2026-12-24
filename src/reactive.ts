/** A deadline can pass without a database update. Re-read on expiry to account for a recent extension. */
export function waitForDeadline(subscribe: (update: (deadline: number | null) => void, error: (e: unknown) => void) => () => void,
  read: () => Promise<number | null>): Promise<void> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    let closed = false;
    const finish = (error?: unknown) => {
      closed = true;
      clearTimeout(timer);
      unsubscribe();
      if (error) reject(error); else resolve();
    };
    const update = (deadline: number | null) => {
      if (closed) return;
      clearTimeout(timer);
      const version = ++generation;
      if (deadline === null) { finish(); return; }
      timer = setTimeout(async () => {
        try {
          const current = await read();
          if (closed || version !== generation) return;
          if (current === null || current <= Date.now()) finish(); else update(current);
        } catch (e) {
          if (!closed && version === generation) finish(e);
        }
      }, Math.max(0, deadline - Date.now()));
    };
    const unsubscribe = subscribe(update, (e) => { if (!closed) finish(e); });
  });
}
