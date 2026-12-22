// Evaluates GitHub Actions expressions for the local CI run (docs/qa/local-ci.md), so the
// workflow files stay the only description of what CI does. Node builtins only: the job agent runs
// this inside the container before any dependency is installed.
//
// Everything outside the supported grammar throws, and what asked for it is not checked. A silent `null` would let a condition skip a
// check that CI runs, and the local verdict would then claim more than it measured.

/** The value needs a credential or service only GitHub has. The step that asks is not checked here. */
export class UnavailableHereError extends Error {
  constructor(name) {
    super(`needs ${name}, which only GitHub has`);
    this.name = "UnavailableHereError";
  }
}

/** Outside the grammar this command knows. GitHub may well evaluate it, so nothing failed here. */
export class UnsupportedExpressionError extends UnavailableHereError {
  constructor(message) {
    super(message);
    this.name = "UnsupportedExpressionError";
    this.message = message;
  }
}

const TOKENS = [
  ["number", /-?0x[0-9a-f]+/iuy],
  ["number", /-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/iuy],
  ["string", /'(?:[^']|'')*'/uy],
  ["name", /[a-z_][a-z0-9_-]*/iuy],
  ["operator", /&&|\|\||[=!<>]=|[<>!()[\].,]/uy],
];
const LITERALS = new Map([
  ["true", true],
  ["false", false],
  ["null", null],
]);

function tokenAt(source, position) {
  for (const [kind, pattern] of TOKENS) {
    pattern.lastIndex = position;
    const text = pattern.exec(source)?.[0];
    if (text !== undefined) return { [kind]: text, end: position + text.length };
  }
  throw new UnsupportedExpressionError(`Unsupported expression at "${source.slice(position)}"`);
}

function tokenize(source) {
  const tokens = [];
  let position = 0;
  for (;;) {
    while (/\s/u.test(source.charAt(position))) position += 1;
    if (position >= source.length) return tokens;
    const token = tokenAt(source, position);
    tokens.push(token);
    position = token.end;
  }
}

function toNumber(value) {
  if (value === null || value === undefined || value === "") return 0;
  if (typeof value === "object") return Number.NaN;
  return Number(value);
}

function isTruthy(value) {
  return !(value === false || value === 0 || value === "" || value === null || value === undefined);
}

function looseEquals(left, right) {
  const a = left ?? null;
  const b = right ?? null;
  if (typeof a === "string" && typeof b === "string") return a.toLowerCase() === b.toLowerCase();
  if (typeof a === typeof b) return a === b;
  return toNumber(a) === toNumber(b);
}

/** How GitHub prints a value inside a string. */
export function toText(value) {
  if (value === null || value === undefined) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function contains(collection, item) {
  if (Array.isArray(collection)) return collection.some((entry) => looseEquals(entry, item));
  return toText(collection).toLowerCase().includes(toText(item).toLowerCase());
}

const PURE_FUNCTIONS = {
  contains,
  startswith: (text, prefix) => toText(text).toLowerCase().startsWith(toText(prefix).toLowerCase()),
  endswith: (text, suffix) => toText(text).toLowerCase().endsWith(toText(suffix).toLowerCase()),
  format: (template, ...values) =>
    toText(template).replaceAll(/\{\{|\}\}|\{(\d+)\}/gu, (whole, index) =>
      index === undefined ? whole[0] : toText(values[Number(index)]),
    ),
  join: (list, separator = ",") =>
    (Array.isArray(list) ? list : [list]).map(toText).join(toText(separator)),
  tojson: (value) => JSON.stringify(value ?? null, null, 2),
  fromjson: (text) => JSON.parse(toText(text)),
};

/** Two strings compare as text without case, everything else as numbers. */
function ordered(compare) {
  return (left, right) =>
    typeof left === "string" && typeof right === "string"
      ? compare(left.toLowerCase(), right.toLowerCase())
      : compare(toNumber(left), toNumber(right));
}

const COMPARISONS = {
  "==": looseEquals,
  "!=": (left, right) => !looseEquals(left, right),
  "<": ordered((left, right) => left < right),
  "<=": ordered((left, right) => left <= right),
  ">": ordered((left, right) => left > right),
  ">=": ordered((left, right) => left >= right),
};

function property(target, key) {
  if (target === null || target === undefined || typeof target !== "object") return null;
  if (Array.isArray(target)) return target[Number(key)] ?? null;
  const wanted = toText(key).toLowerCase();
  const name = Object.keys(target).find((candidate) => candidate.toLowerCase() === wanted);
  return name === undefined ? null : target[name];
}

// The parser evaluates as it reads. `live` is false inside the branch a short circuit skips, so an
// unavailable value there is never demanded, exactly as on GitHub.
class Evaluator {
  constructor(source, scope) {
    this.tokens = tokenize(source);
    this.position = 0;
    this.scope = scope;
  }

  peek() {
    return this.tokens[this.position]?.operator;
  }

  take(operator) {
    if (this.peek() !== operator) return false;
    this.position += 1;
    return true;
  }

  expect(operator) {
    if (!this.take(operator))
      throw new UnsupportedExpressionError(`Expected "${operator}" in expression`);
  }

  run() {
    const value = this.or(true);
    if (this.position !== this.tokens.length)
      throw new UnsupportedExpressionError("Unexpected end of expression");
    return value;
  }

  or(live) {
    let value = this.and(live);
    while (this.take("||")) {
      const right = this.and(live && !isTruthy(value));
      if (!isTruthy(value)) value = right;
    }
    return value;
  }

  and(live) {
    let value = this.comparison(live);
    while (this.take("&&")) {
      const right = this.comparison(live && isTruthy(value));
      if (isTruthy(value)) value = right;
    }
    return value;
  }

  comparison(live) {
    const left = this.unary(live);
    const operator = this.peek();
    if (operator === undefined || !Object.hasOwn(COMPARISONS, operator)) return left;
    this.position += 1;
    return COMPARISONS[operator](left, this.unary(live));
  }

  unary(live) {
    if (this.take("!")) return !isTruthy(this.unary(live));
    return this.access(this.primary(live), live);
  }

  access(start, live) {
    let value = start;
    for (;;) {
      if (this.take(".")) {
        const name = this.tokens[this.position]?.name;
        if (name === undefined)
          throw new UnsupportedExpressionError("Expected a property name in expression");
        this.position += 1;
        value = property(value, name);
      } else if (this.take("[")) {
        value = property(value, this.or(live));
        this.expect("]");
      } else {
        return value;
      }
    }
  }

  primary(live) {
    if (this.take("(")) {
      const value = this.or(live);
      this.expect(")");
      return value;
    }
    const token = this.tokens[this.position];
    this.position += 1;
    if (token?.number !== undefined) return Number(token.number);
    if (token?.string !== undefined) {
      return token.string.slice(1, -1).replaceAll("''", "'");
    }
    if (token?.name === undefined) throw new UnsupportedExpressionError("Unsupported expression");
    return this.named(token.name, live);
  }

  named(name, live) {
    if (this.take("(")) return this.call(name.toLowerCase(), this.argumentsOf(live), live);
    if (LITERALS.has(name)) return LITERALS.get(name);
    if (!live) return null;
    return this.scope.context(name.toLowerCase());
  }

  argumentsOf(live) {
    const values = [];
    if (this.take(")")) return values;
    do values.push(this.or(live));
    while (this.take(","));
    this.expect(")");
    return values;
  }

  call(name, values, live) {
    const implementation = Object.hasOwn(PURE_FUNCTIONS, name)
      ? PURE_FUNCTIONS[name]
      : this.scope.functions[name];
    if (implementation === undefined)
      throw new UnsupportedExpressionError(`Unsupported function ${name}()`);
    return live ? implementation(...values) : null;
  }
}

/**
 * The names an expression can read. `contexts.secrets` is absent on purpose: reading it, or the
 * run's own token, raises UnavailableHereError instead of the empty string GitHub would never send.
 */
export function expressionScope(contexts, functions = {}) {
  return {
    functions,
    context(name) {
      if (name === "secrets") throw new UnavailableHereError("a repository secret");
      if (!Object.hasOwn(contexts, name))
        throw new UnsupportedExpressionError(`Unknown expression context ${name}`);
      return contexts[name];
    },
  };
}

/** A `github` context whose token cannot be read by accident. */
export function withoutToken(github) {
  return Object.defineProperty({ ...github }, "token", {
    enumerable: true,
    get() {
      throw new UnavailableHereError("the workflow token");
    },
  });
}

export function evaluate(source, scope) {
  return new Evaluator(source, scope).run();
}

/** Where the expression that starts at `from` ends: the first `}}` outside a quoted string. */
function templateEnd(value, from) {
  let quoted = false;
  for (let index = from; index < value.length; index += 1) {
    if (value[index] === "'") quoted = !quoted;
    if (!quoted && value.startsWith("}}", index)) return index;
  }
  throw new UnsupportedExpressionError("Unterminated ${{ }} expression");
}

/** Splits a string into its literal texts and its `${{ }}` expressions. */
export function templateParts(value) {
  const parts = [];
  let position = 0;
  for (;;) {
    const start = value.indexOf("${{", position);
    if (start === -1) return [...parts, { text: value.slice(position) }];
    const end = templateEnd(value, start + 3);
    parts.push({ text: value.slice(position, start) }, { source: value.slice(start + 3, end) });
    position = end + 2;
  }
}

/** Substitutes every `${{ }}` in a string; a string that is one expression keeps its value type. */
export function interpolate(value, scope) {
  if (typeof value !== "string") return value;
  const parts = templateParts(value);
  const [first, ...others] = parts.filter(({ text }) => text?.trim() !== "");
  if (first?.source !== undefined && others.length === 0) return evaluate(first.source, scope);
  return parts.map(({ text, source }) => text ?? toText(evaluate(source, scope))).join("");
}

export function interpolateAll(record, scope) {
  return Object.fromEntries(
    Object.entries(record ?? {}).map(([key, value]) => [key, toText(interpolate(value, scope))]),
  );
}

const STATUS_FUNCTION = /\b(?:success|failure|always|cancelled)\s*\(/iu;

/** An `if:` value: braces are optional, and without a status function it implies `success()`. */
export function evaluateCondition(condition, scope) {
  if (condition === undefined || condition === null) return isTruthy(scope.functions.success());
  const text = toText(condition).trim();
  const body = text.startsWith("${{") && text.endsWith("}}") ? text.slice(3, -2) : text;
  if (!STATUS_FUNCTION.test(body) && !isTruthy(scope.functions.success())) return false;
  return isTruthy(evaluate(body, scope));
}
