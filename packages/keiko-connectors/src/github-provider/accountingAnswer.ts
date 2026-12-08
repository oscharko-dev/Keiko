import {
  GITHUB_ACCOUNTING_DEPLOYMENTS,
  GITHUB_ACCOUNTING_REASONS,
  GITHUB_ACCOUNTING_ROUTES,
  GITHUB_ACCOUNTING_VARIANTS,
} from "./accountingLedger.generated.js";
import { githubReadOperations, githubWriteOperations } from "./registry.js";
import {
  buildVerbNameIndex,
  isIssueScopedAttachment,
  verbNameRoutes,
  type VerbNameIndex,
} from "./accountingVerbNames.js";
import type { GitHubDeployment } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";

/** How far Keiko is from running a route, weakest first. `executable` never reaches the model as a refusal. */
const GRADE_ORDER = ["unavailable", "not-planned", "deferred", "executable"] as const;
type GitHubAccountingGrade = (typeof GRADE_ORDER)[number];

/** What the accounting ledger says about a GitHub route Keiko does not run. */
export interface GitHubUnsupportedOperation {
  /** The route as the official inventory names it, for example `POST /repos/{owner}/{repo}/...`. */
  readonly route: string;
  readonly grade: Exclude<GitHubAccountingGrade, "executable">;
  /** The ledger's own reason text, written for people. */
  readonly why: string;
}

/**
 * Routes with no operation of their own that `github.content` reads as an ordinary file, so a
 * question about them is answered with the way to read them, never with a bare "not supported".
 */
const READ_AS_FILE: Readonly<Record<string, string>> = {
  "GET /repos/{owner}/{repo}/readme":
    "Keiko has no separate operation for this. Read the file README.md (or README.rst) with github.content.",
  "GET /repos/{owner}/{repo}/readme/{dir}":
    "Keiko has no separate operation for this. Read the README file of that folder with github.content.",
  "GET /repos/{owner}/{repo}/license":
    "Keiko has no separate operation for this. Read the file LICENSE (or LICENSE.md) with github.content.",
};

/** The route `github.update-issue` runs; the answer for a name that means one issue's own fields. */
const ISSUE_ROUTE = "PATCH /repos/{owner}/{repo}/issues/{issue_number}";
const ISSUE_ATTACHMENT_ANSWER =
  "Keiko has no separate operation for this. Change an issue's or pull request's labels, assignees or milestone with github.update-issue: labels and assignees replace the whole set, so send the full list; milestone takes one milestone number.";

const MAX_NAME_LENGTH = 200;
const REPOSITORY_PREFIX = "repos/{owner}/{repo}/";
const SHORT_NAME = /^[a-z][a-z0-9_-]{2,60}$/u;

interface Index {
  readonly byRoute: ReadonlyMap<string, readonly string[]>;
  readonly byName: ReadonlyMap<string, readonly string[]>;
}

function add(map: Map<string, string[]>, key: string, route: string): void {
  map.set(key, [...(map.get(key) ?? []), route]);
}

function pathOf(route: string): { readonly method: string; readonly path: string } {
  const space = route.indexOf(" ");
  const path = route.slice(space + 2);
  return {
    method: route.slice(0, space),
    path: path.startsWith(REPOSITORY_PREFIX) ? path.slice(REPOSITORY_PREFIX.length) : path,
  };
}

function buildIndex(): Index {
  const byRoute = new Map<string, string[]>();
  const byName = new Map<string, string[]>();
  for (const route of Object.keys(GITHUB_ACCOUNTING_ROUTES)) {
    const { method, path } = pathOf(route);
    const full = route.slice(route.indexOf(" ") + 2);
    for (const key of [route, `${method} ${path}`, path, full]) add(byRoute, key, route);
    const last = path.split("/").at(-1);
    if (last !== undefined && !last.startsWith("{")) add(byName, last, route);
  }
  return { byRoute, byName };
}

let index: Index | undefined;
let verbIndex: VerbNameIndex | undefined;

const METHOD_HEAD = /^(GET|POST|PUT|PATCH|DELETE|HEAD)\s/iu;
const LINE_BREAK = /[\n\r\u2028\u2029]/u;

/** Splits `METHOD /path` in linear time; a path of only slashes stays a single slash. */
function splitMethod(text: string): { method: string; rest: string } | undefined {
  const head = METHOD_HEAD.exec(text);
  if (head === null) return undefined;
  const remainder = text.slice(head[0].length).trimStart();
  if (remainder === "") return undefined;
  const path = remainder.replace(/^\/+/u, "");
  const rest = path === "" ? "/" : path;
  return LINE_BREAK.test(rest) ? undefined : { method: (head[1] ?? "").toUpperCase(), rest };
}

/** The index keys a name can stand for: the route with a method, or a path or full path without. */
function lookupKeys(text: string): readonly string[] {
  const parsed = splitMethod(text);
  const method = parsed?.method;
  const rest = parsed?.rest ?? text.replace(/^\/+/u, "");
  if (method === undefined) return [rest];
  const short = rest.startsWith(REPOSITORY_PREFIX) ? rest.slice(REPOSITORY_PREFIX.length) : rest;
  return [`${method} /${rest}`, `${method} ${short}`];
}

/** The short names of the file routes: other routes end in the same word, so the index is ambiguous. */
const FILE_ROUTE_NAMES: Readonly<Record<string, string>> = {
  readme: "GET /repos/{owner}/{repo}/readme",
  license: "GET /repos/{owner}/{repo}/license",
};

/** The spelling every model-sent form of an operation name shares: no `github` prefix, dashes. */
function runnableKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/^github[._-]/u, "")
    .replaceAll(/[._\s]+/gu, "-");
}

let runnable: ReadonlySet<string> | undefined;

/** Operations Keiko lists are never "not supported yet", whatever way a model spells them. */
function isListedOperation(name: string): boolean {
  runnable ??= new Set(
    [...githubReadOperations(), ...githubWriteOperations].map(({ tool }) => runnableKey(tool)),
  );
  return runnable.has(runnableKey(name));
}

function candidates(name: string): readonly string[] {
  const text = name.trim();
  if (text === "" || text.length > MAX_NAME_LENGTH || isListedOperation(text)) return [];
  const file = FILE_ROUTE_NAMES[text.toLowerCase()];
  if (file !== undefined) return [file];
  index ??= buildIndex();
  for (const key of lookupKeys(text)) {
    const found = index.byRoute.get(key);
    if (found !== undefined) return found;
  }
  return nameRoutes(text, index);
}

/** A route's last word (`force-cancel`), else a verb and a noun (`delete_release`). */
function nameRoutes(text: string, known: Index): readonly string[] {
  const short = text.toLowerCase().replaceAll("_", "-");
  const named = SHORT_NAME.test(short) ? (known.byName.get(short) ?? []) : [];
  if (named.length > 0) return named;
  verbIndex ??= buildVerbNameIndex(Object.keys(GITHUB_ACCOUNTING_ROUTES));
  return verbNameRoutes(verbIndex, text);
}

/** The ledger entry for the connection's deployment; a self-hosted server by its weakest release. */
function entryFor(
  route: string,
  deployment: GitHubDeployment,
): readonly [string, string] | undefined {
  const variant = GITHUB_ACCOUNTING_VARIANTS[GITHUB_ACCOUNTING_ROUTES[route] ?? -1];
  if (variant === undefined) return undefined;
  const entries = variant.split(";");
  const wanted = (id: string): boolean => {
    if (deployment === "enterprise-server") return id.startsWith("ghes-");
    return id === (deployment === "github-com" ? "api.github.com" : "ghec");
  };
  const weight = (entry: readonly [string, string]): number =>
    GRADE_ORDER.indexOf(entry[0] as GitHubAccountingGrade);
  const picked = GITHUB_ACCOUNTING_DEPLOYMENTS.flatMap((id, position) =>
    wanted(id) && entries[position] !== undefined ? [entries[position]] : [],
  ).map((entry): readonly [string, string] => {
    const [grade = "", key = ""] = entry.split("|");
    return [grade, key];
  });
  return [...picked].sort((left, right) => weight(left) - weight(right))[0];
}

/**
 * The ledger's answer for a route or operation name Keiko does not run, or `undefined` when the
 * name is unknown, ambiguous (it names several routes) or already executable. A model asking for
 * such an operation gets the grade and the reason instead of "unknown operation".
 */
export function unsupportedGitHubOperation(
  name: string,
  deployment: GitHubDeployment,
): GitHubUnsupportedOperation | undefined {
  if (isIssueScopedAttachment(name.trim()) && !isListedOperation(name.trim()))
    return { route: ISSUE_ROUTE, grade: "deferred", why: ISSUE_ATTACHMENT_ANSWER };
  const found = candidates(name);
  const route = found.length === 1 ? found[0] : undefined;
  if (route === undefined) return undefined;
  const entry = entryFor(route, deployment);
  if (entry === undefined) return undefined;
  const [grade, key] = entry;
  const why = GITHUB_ACCOUNTING_REASONS[key];
  if (
    grade === "executable" ||
    !GRADE_ORDER.includes(grade as GitHubAccountingGrade) ||
    why === undefined
  )
    return undefined;
  return {
    route,
    grade: grade as GitHubUnsupportedOperation["grade"],
    why: READ_AS_FILE[route] ?? why,
  };
}
