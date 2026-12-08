/**
 * Names a model sends for a route it has never seen written out: a verb and a noun in snake,
 * kebab or camel case with an optional `github` prefix (`delete_release`, `github-update-release`,
 * `cancelWorkflowRun`). The ledger's routes are indexed by the same verb-and-noun shape, so a name
 * resolves only when exactly one route fits; anything else stays unresolved (never a guess).
 */

const REPOSITORY_PREFIX = "repos/{owner}/{repo}/";
const NAME_SHAPE = /^[A-Za-z][A-Za-z0-9_.\-\s]{2,120}$/u;
const MAX_TOKENS = 8;

/** The verbs a model uses for each method; a route's own last segment (`cancel`) is a verb too. */
const METHOD_VERBS: Readonly<Record<string, readonly string[]>> = {
  GET: ["get", "read", "fetch", "view"],
  POST: ["create", "add", "start", "trigger", "post", "open"],
  PATCH: ["update", "edit", "patch", "modify"],
  PUT: ["update", "set", "put", "replace", "add"],
  DELETE: ["delete", "remove", "destroy"],
};

/** Words that stand for the Actions family when a name leads with them (`workflow run` = a run). */
const FAMILY_WORDS: ReadonlySet<string> = new Set(["actions", "action"]);

function singular(word: string): string {
  if (word.endsWith("ies") && word.length > 4) return word.slice(0, -3) + "y";
  if (/(?:ss|us|is)$/u.test(word)) return word;
  if (/(?:ches|shes|xes|sses|zzes)$/u.test(word)) return word.slice(0, -2);
  return word.endsWith("s") && word.length > 3 ? word.slice(0, -1) : word;
}

function words(text: string): readonly string[] {
  return text
    .replaceAll(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((word) => word !== "");
}

/** `workflow run` and `workflow job` are what GitHub's own routes call a run and a job. */
function collapse(nouns: readonly string[]): readonly string[] {
  const out: string[] = [];
  for (const [at, word] of nouns.entries()) {
    const next = nouns[at + 1];
    if (word === "workflow" && (next === "run" || next === "job")) continue;
    out.push(word);
  }
  return out;
}

/** Noun spellings of one route path: all words, and the same without a leading family word. */
function nounKeys(nouns: readonly string[]): readonly string[] {
  const whole = collapse(nouns);
  const keys = [whole.join("-")];
  const [first] = whole;
  if (first !== undefined && FAMILY_WORDS.has(first) && whole.length > 1)
    keys.push(whole.slice(1).join("-"));
  return keys;
}

function entriesOf(route: string): readonly string[] {
  const space = route.indexOf(" ");
  const method = route.slice(0, space);
  const path = route.slice(space + 2).replace(REPOSITORY_PREFIX, "");
  const segments = path.split("/");
  const fixed = segments.filter((segment) => !segment.startsWith("{"));
  const wholeNoun = fixed.flatMap((segment) => words(segment).map(singular));
  const endsWithParameter = segments.at(-1)?.startsWith("{") === true;
  // A read of one item (the path ends in a parameter) is a get; a read of a collection is a list.
  const verbs = method === "GET" && !endsWithParameter ? ["list"] : (METHOD_VERBS[method] ?? []);
  const keys = verbs.flatMap((verb) => nounKeys(wholeNoun).map((noun) => `${verb}|${noun}`));
  const action = segments.length > 1 ? segments.at(-1) : undefined;
  if (action !== undefined && !action.startsWith("{") && (method === "POST" || method === "PUT")) {
    const rest = segments.slice(0, -1).filter((segment) => !segment.startsWith("{"));
    const noun = rest.flatMap((segment) => words(segment).map(singular));
    keys.push(...nounKeys(noun).map((key) => `${words(action).join("-")}|${key}`));
  }
  return keys;
}

export type VerbNameIndex = ReadonlyMap<string, readonly string[]>;

export function buildVerbNameIndex(routes: Iterable<string>): VerbNameIndex {
  const index = new Map<string, string[]>();
  for (const route of routes)
    for (const key of new Set(entriesOf(route))) index.set(key, [...(index.get(key) ?? []), route]);
  return index;
}

/** The routes a verb-and-noun name can mean; empty for anything that is not such a name. */
export function verbNameRoutes(index: VerbNameIndex, name: string): readonly string[] {
  if (!NAME_SHAPE.test(name)) return [];
  const all = words(name);
  const tokens = all[0] === "github" ? all.slice(1) : all;
  if (tokens.length < 2 || tokens.length > MAX_TOKENS) return [];
  const found = new Set<string>();
  for (const verbLength of [1, 2]) {
    const verb = tokens.slice(0, verbLength).join("-");
    const noun = tokens.slice(verbLength).map(singular);
    if (noun.length === 0) continue;
    for (const key of nounKeys(noun))
      for (const route of index.get(`${verb}|${key}`) ?? []) found.add(route);
  }
  return [...found];
}

/** Verbs a model uses to change what is attached to one issue or pull request. */
const ISSUE_ATTACH_VERBS: ReadonlySet<string> = new Set([
  "add",
  "remove",
  "set",
  "replace",
  "clear",
  "apply",
  "assign",
  "unassign",
]);
const ISSUE_ATTACH_NOUNS: ReadonlySet<string> = new Set(["label", "milestone", "assignee"]);
/** Words a model puts between the verb and the noun to say whose label it means. */
const ISSUE_SCOPE_WORDS: ReadonlySet<string> = new Set(["issue", "pr", "pull", "request"]);

/**
 * Whether a verb-and-noun name asks to attach or detach labels, a milestone or assignees on one
 * issue or pull request (`add_labels`, `remove_label`, `set_milestone`). Such a name means the
 * issue's own fields, which `github.update-issue` sets, never the repository-level label and
 * milestone routes that share the noun.
 */
export function isIssueScopedAttachment(name: string): boolean {
  if (!NAME_SHAPE.test(name)) return false;
  const all = words(name);
  const tokens = all[0] === "github" ? all.slice(1) : all;
  const [verb, ...rest] = tokens;
  if (verb === undefined || !ISSUE_ATTACH_VERBS.has(verb)) return false;
  const noun = rest.filter((word) => !ISSUE_SCOPE_WORDS.has(word)).map(singular);
  return noun.length === 1 && ISSUE_ATTACH_NOUNS.has(noun[0] ?? "") && rest.length <= 4;
}
