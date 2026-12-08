import {
  GITHUB_ACCOUNTING_DEPLOYMENTS,
  GITHUB_ACCOUNTING_REASONS,
  GITHUB_ACCOUNTING_ROUTES,
  GITHUB_ACCOUNTING_VARIANTS,
} from "./accountingLedger.generated.js";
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

function candidates(name: string): readonly string[] {
  const text = name.trim();
  if (text === "" || text.length > MAX_NAME_LENGTH) return [];
  index ??= buildIndex();
  for (const key of lookupKeys(text)) {
    const found = index.byRoute.get(key);
    if (found !== undefined) return found;
  }
  const short = text.toLowerCase().replaceAll("_", "-");
  return SHORT_NAME.test(short) ? (index.byName.get(short) ?? []) : [];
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
  return { route, grade: grade as GitHubUnsupportedOperation["grade"], why };
}
