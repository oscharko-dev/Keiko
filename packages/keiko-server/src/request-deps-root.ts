// A request-scoped copy of the composed handler dependencies keeps the identity of the graph it was
// copied from. Caches keyed on dependency identity (the PR-description proposal holders) must key on
// that graph, not on the copy: the copy is discarded when its request settles, so anything a Chat
// turn held under it was unreachable for the later review, approval and apply requests.

const DEPS_ROOT: unique symbol = Symbol("keiko.request-deps-root");

interface RootBound<T> {
  readonly [DEPS_ROOT]?: T;
}

/**
 * Binds a request-scoped copy to the graph it was derived from. The binding is non-enumerable, so a
 * further spread of the copy cannot inherit it; the copy of a copy is bound to the original graph.
 */
export function bindDepsRoot<T extends object>(copy: T, source: T): T {
  Object.defineProperty(copy, DEPS_ROOT, {
    value: depsRoot(source),
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return copy;
}

/** The graph a cache keyed on dependency identity must use: the source of a bound copy, or itself. */
export function depsRoot<T extends object>(deps: T): T {
  return (deps as RootBound<T>)[DEPS_ROOT] ?? deps;
}

// A request-scoped copy may wrap one of the graph's functions (a model port factory that also
// reports the request's model status). Identity checks that ask "is this the graph's own factory"
// compare sources, so a wrapper never splits a cache the graph shares across requests.
const DERIVED_FROM = new WeakMap<object, object>();

/** Records that `derived` wraps `source` for one request; returns `derived`. */
export function bindDerivedFrom<T extends object>(derived: T, source: T): T {
  DERIVED_FROM.set(derived, derivedSource(source));
  return derived;
}

/** The graph's own value a request-scoped wrapper was derived from, or the value itself. */
export function derivedSource<T extends object>(value: T): T {
  return (DERIVED_FROM.get(value) as T | undefined) ?? value;
}
