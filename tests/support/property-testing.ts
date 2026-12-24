// Seeded property testing for Keiko's pure text rules, without a third-party dependency.
//
// A property states what must hold for every input; the harness draws inputs from a seeded
// generator, and on the first failure shrinks the input to a small counterexample and reports how
// to replay it. Everything is deterministic: a fixed seed per property, a fixed run count, and a
// pseudo-random generator that reads only its own state (sfc32, seeded through splitmix32). A run
// can be widened locally or nightly through two variables, never silently:
//
//   KEIKO_PROPERTY_SEED=<uint32>  replays one base seed (the failure message prints it)
//   KEIKO_PROPERTY_RUNS=<count>   overrides every property's run count
//
// Both apply to every property in the run: replay one failure with vitest's `-t "<test name>"`.
// A coverage floor a test asserts after its property should follow the runs it actually made,
// which `propertySettings` answers.
//
// Invalid values fail the run instead of falling back, so a typo cannot pass for a deep run.

export interface Random {
  // A float in [0, 1).
  readonly next: () => number;
  // An integer in [min, max], both inclusive.
  readonly integer: (min: number, max: number) => number;
  readonly pick: <T>(items: readonly T[]) => T;
  readonly chance: (probability: number) => boolean;
}

export type Generator<T> = (random: Random) => T;
export type Shrinker<T> = (value: T) => Iterable<T>;

export interface PropertyOptions<T> {
  readonly name: string;
  readonly generate: Generator<T>;
  // Throws (or rejects) when the property does not hold for `value`.
  readonly property: (value: T) => void | Promise<void>;
  readonly shrink?: Shrinker<T>;
  readonly runs?: number;
  readonly seed?: number;
}

const DEFAULT_RUNS = 200;
// Each candidate is one property evaluation; the budget keeps a shrink of a slow input bounded.
const SHRINK_EVALUATIONS_MAX = 400;
const UINT32 = 0x1_0000_0000;

function splitmix32(seed: number): () => number {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x9e3779b9) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 16), 0x85ebca6b);
    mixed = Math.imul(mixed ^ (mixed >>> 13), 0xc2b2ae35);
    return (mixed ^ (mixed >>> 16)) >>> 0;
  };
}

function sfc32(seed: number): () => number {
  const init = splitmix32(seed);
  let a = init();
  let b = init();
  let c = init();
  let d = init();
  return (): number => {
    const t = (((a + b) | 0) + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) | 0;
    return (t >>> 0) / UINT32;
  };
}

export function createRandom(seed: number): Random {
  const next = sfc32(seed);
  const integer = (min: number, max: number): number => {
    if (!Number.isInteger(min) || !Number.isInteger(max) || max < min) {
      throw new RangeError("integer() needs integer bounds with min <= max.");
    }
    return min + Math.floor(next() * (max - min + 1));
  };
  return {
    next,
    integer,
    pick: <T>(items: readonly T[]): T => {
      if (items.length === 0) throw new RangeError("pick() needs at least one item.");
      return items[integer(0, items.length - 1)] as T;
    },
    chance: (probability: number): boolean => next() < probability,
  };
}

// A stable default seed per property name, so two properties never share an input sequence.
export function seedOf(name: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < name.length; index += 1) {
    hash = Math.imul(hash ^ name.charCodeAt(index), 0x01000193);
  }
  return hash >>> 0;
}

function caseSeed(base: number, index: number): number {
  return splitmix32(base ^ Math.imul(index + 1, 0x9e3779b9))();
}

function integerFromEnv(name: string, min: number, max: number): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return undefined;
  const value = /^\d{1,10}$/u.test(raw) ? Number(raw) : Number.NaN;
  if (!(value >= min && value <= max)) {
    throw new RangeError(`${name} must be an integer between ${String(min)} and ${String(max)}.`);
  }
  return value;
}

// A frequency floor ("vacuity guard") says that a generator reached a situation often enough for a
// property to mean something. The exact share is asserted from `validatedRuns` upwards, the run
// count the author validated it at. A shorter but still substantial run (KEIKO_PROPERTY_RUNS lowered
// on purpose) must at least have reached the situation once, so it cannot pass vacuously. A handful
// of runs is the replay of one seed (KEIKO_PROPERTY_RUNS=1 with KEIKO_PROPERTY_SEED): there the
// property's own assertions decide, and a sampling quota must never replace the counterexample.
export const MIN_RUNS_FOR_ANY_FLOOR = 50;

export interface FrequencyFloor {
  /** What was reached, for the message. */
  readonly what: string;
  /** How many of the runs reached it (or a count that grows with the runs). */
  readonly count: number;
  /** The runs actually made (`propertySettings(...).runs`). */
  readonly runs: number;
  /** The share of the runs that must be exceeded, validated at `validatedRuns`. */
  readonly share: number;
  /** The run count the share was validated at. */
  readonly validatedRuns: number;
}

export function assertFrequencyFloor(floor: FrequencyFloor): void {
  const { what, count, runs, share, validatedRuns } = floor;
  if (runs >= validatedRuns) {
    if (count > runs * share) return;
    throw new Error(
      `Vacuous property: "${what}" was reached ${String(count)} times in ${String(runs)} runs; more than ${String(runs * share)} are required.`,
    );
  }
  if (runs >= MIN_RUNS_FOR_ANY_FLOOR && count === 0) {
    throw new Error(`Vacuous property: "${what}" was never reached in ${String(runs)} runs.`);
  }
}

export function propertySettings(options: {
  readonly name: string;
  readonly runs?: number;
  readonly seed?: number;
}): { readonly seed: number; readonly runs: number } {
  const seed = integerFromEnv("KEIKO_PROPERTY_SEED", 0, UINT32 - 1) ?? options.seed;
  const runs = integerFromEnv("KEIKO_PROPERTY_RUNS", 1, 1_000_000) ?? options.runs;
  return { seed: seed ?? seedOf(options.name), runs: runs ?? DEFAULT_RUNS };
}

async function failure<T>(property: PropertyOptions<T>["property"], value: T): Promise<unknown> {
  try {
    await property(value);
    return undefined;
  } catch (error: unknown) {
    return error ?? new Error("The property threw a nullish value.");
  }
}

interface Counterexample<T> {
  readonly value: T;
  readonly error: unknown;
  readonly steps: number;
}

async function shrunk<T>(
  options: PropertyOptions<T>,
  start: Counterexample<T>,
): Promise<Counterexample<T>> {
  let current = start;
  let evaluations = 0;
  let improved = options.shrink !== undefined;
  while (improved && evaluations < SHRINK_EVALUATIONS_MAX) {
    improved = false;
    for (const candidate of options.shrink?.(current.value) ?? []) {
      if (evaluations >= SHRINK_EVALUATIONS_MAX) break;
      evaluations += 1;
      const error = await failure(options.property, candidate);
      if (error === undefined) continue;
      current = { value: candidate, error, steps: current.steps + 1 };
      improved = true;
      break;
    }
  }
  return current;
}

function describeValue(value: unknown): string {
  // JSON escapes lone surrogates and control characters, so the counterexample can be pasted back.
  // It answers undefined, despite its declared type, for undefined, functions and symbols.
  const json = JSON.stringify(value) as string | undefined;
  const text = json ?? String(value);
  if (text.length <= 2_000) return text;
  // Cut between characters, never inside a surrogate pair the message would then misprint.
  return `${Array.from(text).slice(0, 2_000).join("")}… (${String(text.length)} chars)`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function checkProperty<T>(options: PropertyOptions<T>): Promise<void> {
  const { seed, runs } = propertySettings(options);
  for (let index = 0; index < runs; index += 1) {
    const value = options.generate(createRandom(caseSeed(seed, index)));
    const error = await failure(options.property, value);
    if (error === undefined) continue;
    const minimal = await shrunk(options, { value, error, steps: 0 });
    throw new Error(
      [
        `Property "${options.name}" failed on case ${String(index + 1)} of ${String(runs)}.`,
        `Replay: KEIKO_PROPERTY_SEED=${String(seed)} (shrunk in ${String(minimal.steps)} steps)`,
        `Counterexample: ${describeValue(minimal.value)}`,
        `Cause: ${messageOf(minimal.error)}`,
      ].join("\n"),
      { cause: minimal.error },
    );
  }
}

// ─── Generators ──────────────────────────────────────────────────────────────

export function arrayOf<T>(item: Generator<T>, min: number, max: number): Generator<T[]> {
  return (random) => Array.from({ length: random.integer(min, max) }, () => item(random));
}

export function oneOf<T>(...generators: readonly Generator<T>[]): Generator<T> {
  return (random) => random.pick(generators)(random);
}

// Characters that broke or slowed text rules before: astral letters, combining marks (including
// the ypogegrammeni), the long s and dotted capital I, ligatures, lone surrogates, NUL and control
// characters, bidi controls, zero-width joiners and every kind of space or line break.
const EDGE_CHARACTERS: readonly string[] = [
  "𠀀",
  "😀",
  "𝐀",
  "́",
  "ͅ",
  "ſ",
  "İ",
  "ı",
  "ß",
  "ẞ",
  "ﬁ",
  "\ud800",
  "\udfff",
  "\u0000",
  "\u0007",
  "\u202e",
  "\u200f",
  "\u200d",
  "\u200b",
  "\u00a0",
  "\u2028",
  "\u3000",
  "\r",
  "\n",
  "\t",
  "ä",
  "Ö",
  "é",
  "ñ",
  "Ω",
  "я",
  "中",
  "ا",
  "'",
  "’",
  '"',
  "„",
  "“",
  "«",
  "»",
  ".",
  ",",
  ":",
  ";",
  "!",
  "?",
  "-",
  "–",
  "—",
  "(",
  ")",
  "/",
  "\\",
  "@",
  "#",
  "=",
  "&",
];

const unicodeCharacter: Generator<string> = (random) => {
  if (random.chance(0.35)) return random.pick(EDGE_CHARACTERS);
  if (random.chance(0.7)) return String.fromCharCode(random.integer(0x20, 0x7e));
  return String.fromCodePoint(random.integer(0x00a0, 0x2fff));
};

export function unicodeString(maxLength: number): Generator<string> {
  return (random) => arrayOf(unicodeCharacter, 0, maxLength)(random).join("");
}

// Joins words with the separators people type, including none at all.
export function textOf(words: Generator<string>, min: number, max: number): Generator<string> {
  const separators = [" ", " ", " ", ", ", ". ", "\n", "", "  ", " — "];
  return (random) =>
    arrayOf(
      words,
      min,
      max,
    )(random)
      .map((word) => `${word}${random.pick(separators)}`)
      .join("")
      .trimEnd();
}

// ─── Shrinkers ───────────────────────────────────────────────────────────────

// Removes ever smaller runs of code points, so a counterexample keeps whole characters.
export function* shrinkString(value: string): Iterable<string> {
  const points = Array.from(value);
  if (points.length === 0) return;
  yield "";
  for (let size = Math.floor(points.length / 2); size >= 1; size = Math.floor(size / 2)) {
    for (let start = 0; start + size <= points.length; start += size) {
      yield [...points.slice(0, start), ...points.slice(start + size)].join("");
    }
  }
}

export function* shrinkArray<T>(values: readonly T[], item?: Shrinker<T>): Iterable<T[]> {
  for (let index = 0; index < values.length; index += 1) {
    yield values.filter((_, at) => at !== index);
  }
  if (item === undefined) return;
  for (let index = 0; index < values.length; index += 1) {
    for (const smaller of item(values[index] as T)) {
      yield values.map((value, at) => (at === index ? smaller : value));
    }
  }
}

export type FieldShrinkers<T> = { readonly [K in keyof T]?: Shrinker<T[K]> };

// Shrinks one field at a time and keeps the others, so every candidate stays a valid record.
export function shrinkRecord<T extends object>(fields: FieldShrinkers<T>): Shrinker<T> {
  return function* shrinkFields(value: T): Iterable<T> {
    for (const key of Object.keys(fields) as (keyof T)[]) {
      const shrinkField = fields[key];
      if (shrinkField === undefined) continue;
      for (const smaller of shrinkField(value[key])) yield { ...value, [key]: smaller };
    }
  };
}

// ─── Scaling ─────────────────────────────────────────────────────────────────

export interface ScalingOptions<Input = string> {
  readonly build: (size: number) => Input;
  readonly run: (input: Input) => unknown;
  // The first size tried; it grows fourfold until the small run takes `minimumMs`, and once it
  // reaches `maximumSize` the rule is run several times per timing instead.
  readonly size: number;
  readonly maximumSize: number;
  readonly minimumMs?: number;
  // The clock, for a test of the measurement itself; the CPU time of this thread by default.
  readonly cpuMs?: () => number;
}

export interface Scaling {
  readonly size: number;
  // How often the rule runs in `smallMs` and in `largeMs`.
  readonly repetitions: number;
  // The time of that many runs at `size` and at four times `size`, from the fastest of the
  // calibration and paired timings: noise only ever adds time.
  readonly smallMs: number;
  readonly largeMs: number;
  // False when even the largest size and repetition count ran faster than timer noise allows to
  // compare.
  readonly measurable: boolean;
}

export const SCALING_FACTOR = 4;
// Linear work grows by the factor and quadratic work by its square; twice the factor leaves room
// for noise and garbage collection. It does not tell n log n from n, nor a quadratic term whose
// constant is too small to show at these sizes; the absolute guard callers add covers a hang.
export const LINEAR_RATIO_MAX = SCALING_FACTOR * 2;

// A rule that stops reading at a cap or returns early stays fast at every size; repeating it is
// what makes its time comparable at all.
const REPETITIONS_MAX = 1 << 20;

// The CPU time of this thread, not the wall clock: a busy runner pauses the thread for longer than a
// whole measurement, and that pause says nothing about the rule.
export function threadCpuMs(): number {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1_000;
}

// Some kernels advance the thread's CPU time only once per scheduler tick, every 4 ms on common ones.
// A timing of three ticks is then wrong by up to a third, which alone can double a ratio (#4923). A
// timing that is compared therefore spans at least this many steps of the clock.
const CLOCK_STEPS_MIN = 12;

// The largest of a few steps the clock takes while the thread works.
function clockStepMs(cpuMs: () => number): number {
  let largest = 0;
  let last = cpuMs();
  for (let steps = 0; steps < 3;) {
    const now = cpuMs();
    if (now === last) continue;
    // The first step began before the loop did, so it says nothing about the length of one.
    if (steps > 0) largest = Math.max(largest, now - last);
    last = now;
    steps += 1;
  }
  return largest;
}

interface Timing {
  readonly repetitions: number;
  readonly ms: number;
  // One more timing of the same input and repetition count.
  readonly again: () => number;
}

// Rounds that time the two sizes in turns. A disturbance that lasts, such as a noisy neighbour or a
// collection, would otherwise cover every timing of one size and none of the other.
const PAIRED_ROUNDS = 3;

// Builds the input first, so only the rule's own work is timed.
// Each size is repeated until its own timing is long enough, so a fast one is not read off noise.
function timedAt<Input>(options: ScalingOptions<Input>, size: number, minimumMs: number): Timing {
  const input = options.build(size);
  const cpuMs = options.cpuMs ?? threadCpuMs;
  const timed = (repetitions: number): number => {
    const started = cpuMs();
    for (let count = 0; count < repetitions; count += 1) options.run(input);
    return cpuMs() - started;
  };
  let repetitions = 1;
  for (;;) {
    let ms = timed(repetitions);
    // A first timing can be slow because the engine had not optimised the rule yet.
    if (ms >= minimumMs) ms = Math.min(ms, timed(repetitions), timed(repetitions));
    if (ms >= minimumMs || repetitions >= REPETITIONS_MAX) {
      return { repetitions, ms, again: () => timed(repetitions) };
    }
    repetitions *= 2;
  }
}

// The first size at which one run takes `minimumMs`, or the largest one allowed.
function sizeToTime<Input>(options: ScalingOptions<Input>, minimumMs: number): number {
  let size = options.size;
  while (size * SCALING_FACTOR <= options.maximumSize && timedAt(options, size, 0).ms < minimumMs)
    size *= SCALING_FACTOR;
  return size;
}

function measureOnce<Input>(options: ScalingOptions<Input>, minimumMs: number): Scaling {
  const size = sizeToTime(options, minimumMs);
  const comparableMs = Math.max(
    minimumMs,
    CLOCK_STEPS_MIN * clockStepMs(options.cpuMs ?? threadCpuMs),
  );
  const small = timedAt(options, size, comparableMs);
  const large = timedAt(options, size * SCALING_FACTOR, comparableMs);
  let smallMs = small.ms;
  let largeMs = large.ms;
  for (let round = 0; round < PAIRED_ROUNDS; round += 1) {
    smallMs = Math.min(smallMs, small.again());
    largeMs = Math.min(largeMs, large.again());
  }
  return {
    size,
    repetitions: small.repetitions,
    smallMs,
    largeMs: (largeMs / large.repetitions) * small.repetitions,
    // Decided by the calibration: the lower minimum of the paired rounds sharpens the ratio only.
    measurable: small.ms >= minimumMs,
  };
}

export function scalingRatio(scaling: Scaling): number {
  return scaling.largeMs / scaling.smallMs;
}

// Compares running times at two sizes instead of trusting one absolute time, so the verdict does
// not depend on the machine's speed. A rule too fast to time at the first size is timed again on
// larger inputs, so a quadratic path cannot pass merely because it is quick on a small input, and
// a rule still too fast at the largest size is timed over repeated runs. A
// ratio over the limit is measured once more, because a stall under load can inflate one run;
// a quadratic rule exceeds it both times.
export function measureScaling<Input = string>(options: ScalingOptions<Input>): Scaling {
  const minimumMs = options.minimumMs ?? 10;
  const first = measureOnce(options, minimumMs);
  if (!first.measurable || scalingRatio(first) < LINEAR_RATIO_MAX) return first;
  const second = measureOnce(options, minimumMs);
  return scalingRatio(second) < scalingRatio(first) ? second : first;
}
