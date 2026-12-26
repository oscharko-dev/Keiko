// What the model has reported to the host and the host has not shown back yet. A key press reaches
// the host before the host's buffer has re-rendered, so for that moment the buffer is behind the
// screen: saving it, or writing it back into the model, loses the letters typed since.
export interface TypedTextLedger {
  readonly report: (text: string) => void;
  /** The newest text the model reported that the buffer may not hold yet. */
  readonly newest: () => string | undefined;
  /** True when a buffer text that differs from the model is only the host catching up. */
  readonly isBehind: (bufferText: string) => boolean;
  /** The buffer and the model agree, or the host's text now replaces the model's. */
  readonly settle: (bufferText: string) => void;
  /** Another document: nothing reported before belongs to it. */
  readonly reset: () => void;
}

export function createTypedTextLedger(): TypedTextLedger {
  let pending: string[] = [];
  let shown: string | undefined;
  return {
    report: (text): void => {
      pending.push(text);
    },
    newest: (): string | undefined => pending.at(-1),
    isBehind: (bufferText): boolean => {
      if (pending.length === 0) return false;
      if (bufferText === shown) return true;
      // The first report of this text: the same text typed again later may still be followed by
      // renders of what came between.
      const index = pending.indexOf(bufferText);
      if (index < 0) return false;
      // Older reports can no longer arrive; the one just shown stays the reference.
      pending = pending.slice(index + 1);
      shown = bufferText;
      return true;
    },
    settle: (bufferText): void => {
      pending = [];
      shown = bufferText;
    },
    reset: (): void => {
      pending = [];
      shown = undefined;
    },
  };
}
