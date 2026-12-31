// Counts how much text the regular expressions of one call read, so a test can hold "linear, not
// quadratic" (SonarCloud S8786) without a clock. A backtracking engine tries a pattern at one start
// offset after the other. When the pattern begins with an unbounded run and then fails, every
// attempt reads the rest of that run again. JavaScript does not report that work, so this models it:
// at each attempted offset, the longest text that any beginning of the pattern matches.
//
// `RegExp.prototype.exec` is the one step that `test`, `replace`, `matchAll`, `split` and `search`
// all go through, so the count covers every regular expression the call uses.

function prefixesOf(pattern: RegExp): readonly RegExp[] {
  // Plain string calls: a regular expression here would be counted itself.
  const flags = `${pattern.flags.replace("g", "").replace("y", "")}y`;
  const prefixes: RegExp[] = [];
  for (let length = 1; length <= pattern.source.length; length += 1) {
    try {
      prefixes.push(new RegExp(pattern.source.slice(0, length), flags));
    } catch (error) {
      // A cut inside a group, class or escape is no pattern of its own; the next longer one is.
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return prefixes;
}

/** The characters read by the regular expressions that `run` applies, counted per attempted offset. */
export function regexScanWork(run: () => void): number {
  const descriptor = Object.getOwnPropertyDescriptor(RegExp.prototype, "exec");
  if (descriptor === undefined) throw new Error("RegExp.prototype.exec is missing");
  const native = descriptor.value as RegExp["exec"];
  const known = new Map<string, readonly RegExp[]>();
  let work = 0;

  const readAt = (prefixes: readonly RegExp[], text: string, offset: number): number => {
    let longest = 0;
    for (const prefix of prefixes) {
      prefix.lastIndex = offset;
      longest = Math.max(longest, native.call(prefix, text)?.[0].length ?? 0);
    }
    return longest + 1;
  };

  function countingExec(this: RegExp, text: string): RegExpExecArray | null {
    const first = this.global || this.sticky ? this.lastIndex : 0;
    const match = native.call(this, text);
    const key = this.toString();
    const prefixes = known.get(key) ?? prefixesOf(this);
    known.set(key, prefixes);
    const last = this.sticky ? first : (match?.index ?? text.length);
    for (let offset = first; offset <= last; offset += 1) work += readAt(prefixes, text, offset);
    return match;
  }

  Object.defineProperty(RegExp.prototype, "exec", { ...descriptor, value: countingExec });
  try {
    run();
  } finally {
    Object.defineProperty(RegExp.prototype, "exec", descriptor);
  }
  return work;
}

/**
 * How much the work of `run` grows when its input doubles: about 2 for a linear call, about 4 for a
 * quadratic one. The same input gives the same number on every machine.
 */
export function regexScanGrowth(run: (size: number) => void, size = 200): number {
  const single = regexScanWork(() => {
    run(size);
  });
  const double = regexScanWork(() => {
    run(size * 2);
  });
  // A call that uses no regular expression at all reads nothing twice.
  return single === 0 ? 0 : double / single;
}
