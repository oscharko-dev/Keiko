// The route-template reducer for the activity log's `path` field.
//
// WHY A TEMPLATE AND NOT THE PATH
//
// The HTTP request line is the first thing an operator reads, and its most useful field is which
// route was hit. It used to log the raw pathname, kept legible by an exemption in the path guard:
// an absolute value whose first segment was `api`, `_next`, `health`, … was handed back verbatim.
// That exemption made the fail-closed path detector fail OPEN for the entire API surface, and the
// API surface is exactly where customer-chosen identifiers live — `capsuleId`, `sourceId`,
// `projectId`, `sessionHandle` are all values a customer typed or named. A single GET therefore
// wrote `/api/local-knowledge/capsules/Acme-Q3-Financials/index` to disk in clear, in a file whose
// entire contract is that it carries counts, hashes and statuses and never customer data.
//
// A route is now reduced to its TEMPLATE: every segment that is a literal in the server's declared
// route patterns survives, and every other segment is replaced by a fixed `{id}` placeholder. The
// direction of the unknown case is the whole point — an unrecognised segment is elided, never
// echoed — so a route added tomorrow degrades to a less readable line instead of leaking.
//
// The residual, stated honestly: a customer identifier that is character-for-character one of the
// declared route words (a capsule someone named `index`) survives, because the reducer cannot tell
// it apart from the route word in that position and the line it produces is identical either way.
// Nothing about that value is disclosed that the route table does not already publish.
//
// WHY THE VOCABULARY IS A CONSTANT AND NOT AN IMPORT
//
// The literal segments below are exactly the literals of `API_ROUTES` (`routes.ts`) plus the UI
// asset roots. They are duplicated as data rather than imported because `routes.ts` pulls in every
// route handler, and every route handler reaches the logger — importing it here would close a
// module cycle straight through the redaction choke point. `route-template.test.ts` imports
// `API_ROUTES` instead and asserts set equality, so the copy cannot drift silently: adding a route
// without adding its literals turns that test red rather than quietly eliding the new route.
//
// WHY THERE IS NO DIGEST HERE
//
// An earlier revision digested the segment so a request line could be joined to a job's own lines.
// That digest was an unsalted sha-256 over a low-entropy, customer-chosen value — reversible by
// brute force, and a stable per-value token for anything secret-shaped is an oracle that confirms a
// guess without ever being reversed. CodeQL found a flow reaching it from an api-key header name,
// and no guard placed in front of a fast hash makes that construction right.
//
// Nothing is lost. The join key an operator greps is the correlation id, which every line of a run
// carries, and the domain lines add `capsuleIdDigest` where a capsule is genuinely the subject
// (`indexingRouteLog`). The request line only has to say WHICH ROUTE was called.

// The declared route table is 8 segments deep at its deepest. 12 leaves room for growth and bounds
// the work this function can be made to do by a hostile request line.
const MAX_ROUTE_SEGMENTS = 12;

// A traversal segment means the value is a filesystem path wearing a route's clothes; the caller
// must fall through to the path guard rather than template it.
const TRAVERSAL_SEGMENT_PATTERN = /^\.\.?$/;

// The static roots the UI is served from. Not route literals — the static file server, not
// `API_ROUTES`, owns them — so they are declared separately and the drift test knows to expect
// exactly these on top of the route literals.
export const UI_ASSET_ROOT_SEGMENTS: ReadonlySet<string> = new Set(["_next", "assets", "static"]);

// Every literal (non-`:param`) segment of every pattern in `API_ROUTES`. Pinned by
// `route-template.test.ts`; see the note above on why this is data and not an import. It is one
// space-separated vocabulary string rather than a literal-per-line list, so the table is data the
// reducer splits once and not a token run that every other long string list matches as a clone.
export const API_ROUTE_LITERAL_SEGMENTS: ReadonlySet<string> = new Set(
  (
    "action-approvals action-sheet actions activate active activity agent agent-runs " +
    "answer api app-session apply apply-description approval-review approvals approve " +
    "approve-description atlassian-connectors attachments attempt audit authorization " +
    "authorize autonomy-policy bind blame bootstrap branches breakpoints browser build cancel " +
    "capabilities capability capsule-sets capsules capture-from-conversation catalog certificate " +
    "challenge channel chat chats check citation-preview cleanup client clone code " +
    "codex-subscription coding-sidecar coding-workbench commands commit commit-drafts compact completion " +
    "completions config connect connection connections containers content " +
    "context control copy correct create credentials damaged-data deactivate " +
    "deactivation debug delete dependencies description-draft desktop diagnostics diff directories " +
    "document download draft drafts dryrun-figma dryrun-jira edit editor editor-target " +
    "embedding-migration enablement end " +
    "evaluate events evidence exception-breakpoints execute executions explain export fetch " +
    "figma files focus folder follow-up forget gateway git git-change github-authorization github-connectors " +
    "git-delivery grounded handoff health history hot-exit human-inputs image images " +
    "impact import inbox index initialize inline-completion instrumentation issue " +
    "jira-drafts jira-reports jira-templates jobs journey json language leave local local-branch " +
    "local-history local-knowledge local-session lsp maintenance manual-citation manual-pods mark-ready mcp memories " +
    "servers chat-write-approval memory merge messages model-choice model-policy model-status models " +
    "native-file-dialog navigate open open-browser operations options order orphans packs pair pairing-failure " +
    "patch-apply pause pin pods policy pr pr-description preflight preview producer profile " +
    "profiles projects prompt-enhancement propose protection-notice registry-login-notice prove pull push " +
    "quality-intelligence questions re-check read readiness recap reconcile reconciliation " +
    "refresh regenerate regenerate-stale reindex reject relationships " +
    "remediation remotes rename repair replace-apply replace-preview report repository " +
    "repositories request research restart resume retrieval-settings retrieve retry revert review " +
    "review-description revoke root roots rotate rotation runs runtime " +
    "schedules scopes screens screenshot search select selection semantic-tokens sent-picture session " +
    "sessions set " +
    "settings setup sign-out skill skills snapshot snapshots snippets sources speak stack " +
    "stage staging state status stop stream streams structured summary switch sync-jobs takeover " +
    "task-workspaces telemetry terminal test-generation text token tombstones tool tool-detail " +
    "traceability transcribe tree trust turn turns unpin unprotected-choice unstage update validate variables verification verify " +
    "verify-restart voice watches workflows workspace workspace-search workspace-symbols " +
    "workspace-watch workspaces write"
  ).split(" "),
);

// A route pattern may end in a `*name` rest segment that stands for one or more path segments
// (the repository relay's `*path`, #4522). Like a `:param` it is never a literal. The reducer folds
// everything under such a route into ONE placeholder, so neither an artifact coordinate nor the
// depth of the path reaches a log line, and a deep repository path is not refused for its length.
// `route-template.test.ts` derives these heads from `API_ROUTES`, so a new rest route cannot be
// added without the reducer learning it.
export const REST_ROUTE_HEADS: readonly (readonly string[])[] = [
  // `<head>/<one parameter segment>/<rest>`
  ["api", "coding-sidecar", "repository"],
];

function foldRestSegments(segments: readonly string[]): readonly string[] {
  for (const head of REST_ROUTE_HEADS) {
    const restStart = head.length + 1;
    if (
      segments.length > restStart &&
      head.every((literal, index) => segments[index] === literal)
    ) {
      return [...segments.slice(0, restStart), "*"];
    }
  }
  return segments;
}

function isStaticRouteSegment(segment: string): boolean {
  return API_ROUTE_LITERAL_SEGMENTS.has(segment) || UI_ASSET_ROOT_SEGMENTS.has(segment);
}

// A dynamic segment is ELIDED, not pseudonymised. An earlier revision digested it so a request
// line could be joined to a job's own lines, but that digest was an unsalted sha-256 over a
// low-entropy, customer-chosen value — reversible by brute force, and a stable per-value token for
// anything secret-shaped is an oracle that confirms a guess without ever being reversed. CodeQL
// found a flow reaching it from an api-key header name, and no guard in front of a fast hash makes
// that construction right.
//
// Nothing is lost. The join key an operator actually greps is the correlation id, which every line
// of a run carries, and the domain lines add `capsuleIdDigest` where a capsule is genuinely the
// subject (`indexingRouteLog`). The request line only has to say WHICH ROUTE was called.
function elidedSegment(): string {
  return "{id}";
}

// Drops one trailing slash so `/api/health/` and `/api/health` produce the same template rather
// than one of them ending in a digest of the empty string.
function routeSegments(pathname: string): readonly string[] {
  const trimmed = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  return trimmed.slice(1).split("/");
}

function isTemplatableRoute(segments: readonly string[]): boolean {
  if (segments.length > MAX_ROUTE_SEGMENTS) return false;
  if (segments.some((segment) => TRAVERSAL_SEGMENT_PATTERN.test(segment))) return false;
  return isStaticRouteSegment(segments[0] ?? "");
}

// Names this reducer when the server installs it into the Activity Log redaction. A source copy and
// a built copy of the server carry distinct but identical functions; the shared id lets the second
// installation keep the first instead of conflicting with it (ADR-0179).
export const ROUTE_TEMPLATE_REDACTOR_ID = "keiko-server/route-template";

// Reduces an absolute request path to its route template, or returns `undefined` when the value is
// not a route this server serves — in which case the caller must treat it as a filesystem path and
// refuse it. `maxLength` is the caller's own string cap: eliding a short segment to a placeholder makes
// a template LONGER than the path it came from, and a value over the cap must be refused rather
// than truncated.
export function redactRoutePath(pathname: string, maxLength: number): string | undefined {
  if (!pathname.startsWith("/")) return undefined;
  if (pathname === "/") return "/";
  const all = routeSegments(pathname);
  // A traversal segment anywhere, even inside a rest segment, declines the whole value.
  if (all.some((segment) => TRAVERSAL_SEGMENT_PATTERN.test(segment))) return undefined;
  const segments = foldRestSegments(all);
  if (!isTemplatableRoute(segments)) return undefined;
  const template = segments
    .map((segment) => (isStaticRouteSegment(segment) ? segment : elidedSegment()))
    .join("/");
  return template.length + 1 > maxLength ? undefined : `/${template}`;
}
