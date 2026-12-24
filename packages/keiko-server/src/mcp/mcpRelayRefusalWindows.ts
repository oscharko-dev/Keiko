// A program that is refused may ask again thousands of times (#4905). Equal refusals of one window
// are written once: the first at once, the number of all of them when the window ends.

const REFUSAL_WINDOW_MS = 60_000;

interface RefusalWindow {
  count: number;
  readonly total: (count: number) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class McpRelayRefusalWindows {
  readonly #open = new Map<string, RefusalWindow>();

  /**
   * Counts one refusal and answers whether it is the first of its window, which the caller writes.
   * `total` writes the count of a window that refused more than that one.
   */
  public first(key: string, total: (count: number) => void): boolean {
    const open = this.#open.get(key);
    if (open !== undefined) {
      open.count += 1;
      return false;
    }
    const timer = setTimeout(() => {
      this.#end(key);
    }, REFUSAL_WINDOW_MS);
    timer.unref();
    this.#open.set(key, { count: 1, total, timer });
    return true;
  }

  /** Reports and forgets every open window, for a server that stops. */
  public flush(): void {
    for (const key of [...this.#open.keys()]) this.#end(key);
  }

  #end(key: string): void {
    const window = this.#open.get(key);
    if (window === undefined) return;
    this.#open.delete(key);
    clearTimeout(window.timer);
    if (window.count > 1) window.total(window.count);
  }
}
