// All-round release lab (#4857): the one rule that ties a journey catalogue case to a test. The
// catalogue names a test by its full title exactly as written in the spec source; a title with
// `${…}` placeholders (a parameterised test) names every concrete title that fills them. The static
// catalogue test and the lab report both use these functions, so a reference the static test
// accepts is the reference the report counts.

// `test(` as a call of its own, never `regex.test(` or `foo.test(`.
const TEST_CALL = /(?<![.\w])test\(\s*([`"'])/gu;

function withoutComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/(^|[^:])\/\/.*$/gmu, "$1");
}

/** Every active `test(` title in a spec source; skipped, fixme, only and commented tests are not. */
export function sourceTestTitles(source) {
  const code = withoutComments(source);
  const titles = [];
  for (const match of code.matchAll(TEST_CALL)) {
    const quote = match[1];
    const start = match.index + match[0].length;
    const end = code.indexOf(quote, start);
    if (end > start) titles.push(code.slice(start, end));
  }
  return titles;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** An anchored pattern for the concrete titles a source title produces. */
export function concreteTitlePattern(sourceTitle) {
  const parts = sourceTitle.split(/\$\{[^}]*\}/u).map(escapeRegExp);
  return new RegExp(`^${parts.join(".+")}$`, "u");
}

/** Whether a concrete (reported) test title is one the catalogue's source title names. */
export function namesConcreteTitle(sourceTitle, concreteTitle) {
  return concreteTitlePattern(sourceTitle).test(concreteTitle);
}
