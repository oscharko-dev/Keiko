import { isLiveConnectorKind } from "@/app/local-knowledge/connector-drag";
import { translate, type I18nTranslate } from "@/lib/i18n";
import type { ChatConnectedScope } from "@/lib/types";
import { scopePathBasename } from "../connectedScopePresentation";
import type { WindowType } from "./WindowsRegistry";

// GEN-DUP-SEMANTIC-012 — the single owner of "which window types ingest a connected Files scope".
// relLabel (this file) and WindowFrame.computeLinkedContext both consumed a hand-maintained copy of
// this predicate; drift between them would draw a "uses <folder>" edge label the linked-context
// resolver never honours (or vice-versa). Keep the set here and let WindowFrame import it downward —
// connectionUtils must NOT import WindowFrame (module cycle).
const FILES_CONTEXT_TYPES: ReadonlySet<WindowType> = new Set<WindowType>([
  "chat",
  "agents",
  "quality",
  "editor",
  "promptEnhancer",
]);

// Types that additionally read the CONNECTED Files window's focused-file path (a subset of the
// files-context receivers — chat uses its acknowledged folder, directory or file scope).
const FOCUSED_FILE_CONTEXT_TYPES: ReadonlySet<WindowType> = new Set<WindowType>([
  "agents",
  "quality",
  "editor",
  "promptEnhancer",
]);

/** True when a window of `type` ingests a connected Files window's folder scope. */
export function receivesFilesContext(type: WindowType): boolean {
  return FILES_CONTEXT_TYPES.has(type);
}

/** True when a window of `type` ingests a connected Files window's focused-file path. */
export function receivesFocusedFileContext(type: WindowType): boolean {
  return FOCUSED_FILE_CONTEXT_TYPES.has(type);
}

export interface WinSnapshot {
  readonly id: string;
  readonly type: WindowType;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly cfg?: Record<string, unknown>;
}

export const CONNECTABLE: Readonly<Partial<Record<WindowType, readonly WindowType[]>>> = {
  agents: ["files", "terminal", "plugins", "review", "browser", "agents"],
  // Epic #189 Slice 3 M3 — a Chat window can bind to a Connector window via a relationship edge.
  chat: ["files", "browser", "plugins", "connector", "governedGit"],
  files: ["agents", "chat", "quality", "editor", "promptEnhancer"],
  // Issue #1199 — an Editor can bind to Files for focused file context and to Connector for
  // selected Local Knowledge scope. Completion still posts only to the governed BFF route.
  editor: ["files", "connector"],
  terminal: ["agents"],
  plugins: ["agents", "chat"],
  review: ["agents"],
  browser: ["agents", "chat"],
  // A Connector window can bind to a Chat window (triggers localKnowledgeScopes binding) or to a
  // Quality Intelligence hub (the selected capsule / capsule-set becomes the Generate source — Epic
  // #710, Issue #718).
  connector: ["chat", "quality", "editor"],
  governedGit: ["chat"],
  // Epic #270 — Quality Intelligence binds to a Files window: the connected folder (or the active
  // file) becomes the source for "Generate test cases". Epic #710 — QI also binds to a Connector
  // window, adopting its selected capsule / capsule-set as the Generate source.
  // Epic #750 #756 — QI also binds to a Figma Snapshot window: the stored snapshot run becomes the
  // figma-snapshot source for the next Generate run.
  quality: ["files", "connector", "figma", "figmaView", "figmaJson", "figmaImage"],
  // The Prompt Enhancer never ingests file content, but a Files edge marks the generated prompt as
  // grounded against an explicit workspace/file scope for downstream use.
  promptEnhancer: ["files"],
  // Epic #750 #756 — a Figma Snapshot window can only bind to the QI hub. The window itself holds
  // no PAT; it stores the snapshotRunId in cfg after a successful server-side build, and the QI hub
  // reads that id via the relationship edge.
  figma: ["quality"],
  // A Figma View card is a scoped screen-level source. It can bind to QI directly, or the user can
  // split it into separate JSON/Image source cards first.
  figmaView: ["quality"],
  // A Figma JSON window is a scoped Screen-IR evidence handle. It is connectable to QI like the
  // source view, but contributes only the persisted JSON scope.
  figmaJson: ["quality"],
  // A Figma Image window is an image-only evidence handle. QI turns it into a textual image
  // description through an image-input capable model before test generation.
  figmaImage: ["quality"],
};

// #3506 review — a bare `Object.fromEntries(...)` result still resolves its prototype-chain keys
// (`__proto__`, `constructor`, `toString`, …). `CONNECTABLE_SETS["__proto__"]` would then return
// a non-Set value and the subsequent `.has()` would throw `TypeError: has is not a function`.
// Compose the lookup on a null-prototype object so hostile inputs miss cleanly and `canConnect`
// stays a pure predicate. `CONNECTABLE_PEERS` is a Set, which is prototype-safe by construction —
// it only accepts strings that were EXPLICITLY inserted, so `__proto__` / `constructor` never
// resolve to a peer.
const CONNECTABLE_SETS: Readonly<Record<string, ReadonlySet<string>>> = Object.assign(
  Object.create(null) as Record<string, ReadonlySet<string>>,
  Object.fromEntries(Object.entries(CONNECTABLE).map(([type, peers]) => [type, new Set(peers)])),
);
const CONNECTABLE_PEERS = new Set<string>([
  ...Object.keys(CONNECTABLE),
  ...Object.values(CONNECTABLE).flat(),
]);

function connectableSetFor(type: string): ReadonlySet<string> | undefined {
  // Belt-and-braces alongside the null-prototype base: a caller-provided string that happens to
  // match a Set-instance method (`has`, `add`, …) would still return a function via prototype
  // lookup if we ever swapped the storage. `Object.hasOwn` reads only own keys.
  return Object.hasOwn(CONNECTABLE_SETS, type) ? CONNECTABLE_SETS[type] : undefined;
}

export function canConnect(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined || a === b) return false;
  return connectableSetFor(a)?.has(b) === true || connectableSetFor(b)?.has(a) === true;
}

export function hasConnectablePeer(type: string | undefined): boolean {
  if (type === undefined) return false;
  return CONNECTABLE_PEERS.has(type);
}

// uiux-fix F008 C074 — never invent a path: prefer the resolved root persisted by the Files
// widget (same precedence as filesContextFor in workspaceActions.ts), fall back to the
// configured root, and return null instead of the fabricated "src" sentinel when neither is set.
function configRoot(cfg: Record<string, unknown> | undefined): string | null {
  if (cfg === undefined) return null;
  const resolved = cfg["resolvedRoot"];
  if (typeof resolved === "string" && resolved.length > 0) return resolved;
  const value = cfg["root"];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function filesScopeLabel(cfg: Record<string, unknown> | undefined, root: string): string {
  const activeFile = cfg?.["activeFilePath"];
  if (typeof activeFile === "string" && activeFile.length > 0) {
    return scopePathBasename(activeFile);
  }
  const activeDirectory = cfg?.["activeDirectoryPath"];
  if (typeof activeDirectory === "string" && activeDirectory.length > 0) {
    return `${scopePathBasename(activeDirectory)}/`;
  }
  return `${scopePathBasename(root)}/`;
}

// The window in the pair whose type matches, or null when neither does.
function resolveSideOfType(a: WinSnapshot, b: WinSnapshot, type: WindowType): WinSnapshot | null {
  if (a.type === type) return a;
  if (b.type === type) return b;
  return null;
}

// The other window in the pair once `side` has been identified as one of the two.
function otherSideOf(side: WinSnapshot | null, a: WinSnapshot, b: WinSnapshot): WinSnapshot | null {
  if (side === null) return null;
  return side === a ? b : a;
}

// Files-context edge: one side is a Files window whose bound partner (chat, agents, quality,
// editor, promptEnhancer) consumes its folder scope. Returns null when the pair isn't a
// files-context edge so relLabel can fall through to the generic pair classifier below.
export interface ConnectionLabelContext {
  readonly t?: I18nTranslate;
  // undefined: canonical chat still loading; null: canonical scope absent or ambiguous.
  readonly scope?: ChatConnectedScope | null;
}

export const englishConnectionTranslate: I18nTranslate = (key, values) =>
  translate("en", key, values);

function canonicalScopeLabel(scope: ChatConnectedScope): string {
  if (scope.kind === "files") {
    return scope.relativePaths.length === 1
      ? scopePathBasename(scope.relativePaths[0] ?? "")
      : String(scope.relativePaths.length);
  }
  const path = scope.kind === "directory" ? scope.relativePaths[0] : scope.root;
  return `${scopePathBasename(path ?? "")}/`;
}

function filesRelLabel(
  a: WinSnapshot,
  b: WinSnapshot,
  context: ConnectionLabelContext,
): string | null {
  const filesSide = resolveSideOfType(a, b, "files");
  const other = otherSideOf(filesSide, a, b);
  if (filesSide === null || other === null || !receivesFilesContext(other.type)) return null;
  const t = context.t ?? englishConnectionTranslate;
  if (context.scope === null) return t("connection.noFolder");
  if (context.scope !== undefined) {
    return context.scope.kind === "files" && context.scope.relativePaths.length > 1
      ? t("connection.usesFiles", { count: context.scope.relativePaths.length })
      : t("connection.uses", { name: canonicalScopeLabel(context.scope) });
  }
  const root = configRoot(filesSide.cfg);
  return root === null
    ? t("connection.noFolder")
    : t("connection.uses", { name: filesScopeLabel(filesSide.cfg, root) });
}

// Epic #750 #756 — a Figma edge means the QI hub will generate from the captured snapshot,
// unless a specific screen was selected on the Figma Snapshot window, in which case the edge
// reads as "uses view".
function figmaRelLabel(a: WinSnapshot, b: WinSnapshot, t: I18nTranslate): string {
  const figmaSide = resolveSideOfType(a, b, "figma");
  const selectedScreenName = figmaSide?.cfg?.["selectedScreenName"];
  return typeof selectedScreenName === "string" && selectedScreenName.trim().length > 0
    ? t("connection.usesView")
    : t("connection.usesSnapshot");
}

type PairLabelResolver = (a: WinSnapshot, b: WinSnapshot, t: I18nTranslate) => string;

// Ordered classifier for non-files edges: the first entry whose type is present in the pair
// wins, so entry order matters whenever a pair could match more than one entry. None of these
// types is "agents", so this list is independent of (and order-neutral with) the agents↔agents
// check in pairRelLabel below.
const PAIR_LABEL_RESOLVERS: readonly (readonly [WindowType, PairLabelResolver])[] = [
  // A Connector edge (chat↔connector or quality↔connector) means the bound window draws on the
  // connector's selected capsule / capsule-set as knowledge (Epic #189 / Epic #710, Issue #718).
  [
    "connector",
    (a, b, t): string =>
      t(
        isLiveConnectorKind(resolveSideOfType(a, b, "connector")?.cfg?.["selectedKind"])
          ? "connection.usesTools"
          : "connection.usesKnowledge",
      ),
  ],
  ["governedGit", (_a, _b, t): string => t("connection.usesGitChange")],
  ["figmaJson", (_a, _b, t): string => t("connection.usesJson")],
  ["figmaImage", (_a, _b, t): string => t("connection.usesImage")],
  ["figmaView", (_a, _b, t): string => t("connection.usesView")],
  ["figma", figmaRelLabel],
  ["terminal", (_a, _b, t): string => t("connection.runsIn")],
  // Every label must read as a mini-sentence predicate ("Chat uses tools Plugins");
  // bare "tools" / "linked" carried no relationship meaning (uiux-fix F048, C409).
  ["plugins", (_a, _b, t): string => t("connection.usesTools")],
  ["review", (_a, _b, t): string => t("connection.reviews")],
  ["browser", (_a, _b, t): string => t("connection.browses")],
];

function pairRelLabel(
  a: WinSnapshot,
  b: WinSnapshot,
  pair: readonly [string, string],
  t: I18nTranslate,
): string {
  if (pair[0] === "agents" && pair[1] === "agents") return t("connection.delegates");
  for (const [type, resolve] of PAIR_LABEL_RESOLVERS) {
    if (pair.includes(type)) return resolve(a, b, t);
  }
  return t("connection.connected");
}

export function relLabel(
  a: WinSnapshot,
  b: WinSnapshot,
  context: ConnectionLabelContext = {},
): string {
  const filesLabel = filesRelLabel(a, b, context);
  if (filesLabel !== null) return filesLabel;
  const pair: readonly [string, string] = [a.type, b.type];
  return pairRelLabel(a, b, pair, context.t ?? englishConnectionTranslate);
}

export interface BezierPath {
  readonly d: string;
  readonly mid: { readonly x: number; readonly y: number };
}

interface Point {
  readonly x: number;
  readonly y: number;
}

export function connPath(a: WinSnapshot, b: WinSnapshot): BezierPath {
  const ca: Point = { x: a.x + a.w / 2, y: a.y + a.h / 2 };
  const cb: Point = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
  const dx = cb.x - ca.x;
  const dy = cb.y - ca.y;
  let s: Point;
  let e: Point;
  let c1: Point;
  let c2: Point;
  if (Math.abs(dx) >= Math.abs(dy)) {
    s = dx >= 0 ? { x: a.x + a.w, y: ca.y } : { x: a.x, y: ca.y };
    e = dx >= 0 ? { x: b.x, y: cb.y } : { x: b.x + b.w, y: cb.y };
    const k = Math.max(40, Math.abs(e.x - s.x) / 2);
    const sign = dx >= 0 ? 1 : -1;
    c1 = { x: s.x + sign * k, y: s.y };
    c2 = { x: e.x - sign * k, y: e.y };
  } else {
    s = dy >= 0 ? { x: ca.x, y: a.y + a.h } : { x: ca.x, y: a.y };
    e = dy >= 0 ? { x: cb.x, y: b.y } : { x: cb.x, y: b.y + b.h };
    const k = Math.max(40, Math.abs(e.y - s.y) / 2);
    const sign = dy >= 0 ? 1 : -1;
    c1 = { x: s.x, y: s.y + sign * k };
    c2 = { x: e.x, y: e.y - sign * k };
  }
  const mid: Point = {
    x: (s.x + 3 * c1.x + 3 * c2.x + e.x) / 8,
    y: (s.y + 3 * c1.y + 3 * c2.y + e.y) / 8,
  };
  return {
    d: `M${String(s.x)},${String(s.y)} C${String(c1.x)},${String(c1.y)} ${String(c2.x)},${String(c2.y)} ${String(e.x)},${String(e.y)}`,
    mid,
  };
}

export interface SnapRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export type SnapZone = "left" | "right" | "maxi" | "tl" | "tr" | "bl" | "br";

export function snapMap(vp: SnapRect): Readonly<Record<SnapZone, SnapRect>> {
  return {
    left: { x: vp.x, y: vp.y, w: vp.w / 2, h: vp.h },
    right: { x: vp.x + vp.w / 2, y: vp.y, w: vp.w / 2, h: vp.h },
    maxi: { x: vp.x, y: vp.y, w: vp.w, h: vp.h },
    tl: { x: vp.x, y: vp.y, w: vp.w / 2, h: vp.h / 2 },
    tr: { x: vp.x + vp.w / 2, y: vp.y, w: vp.w / 2, h: vp.h / 2 },
    bl: { x: vp.x, y: vp.y + vp.h / 2, w: vp.w / 2, h: vp.h / 2 },
    br: { x: vp.x + vp.w / 2, y: vp.y + vp.h / 2, w: vp.w / 2, h: vp.h / 2 },
  };
}

export interface DefaultLayoutWindow {
  readonly id: string;
  readonly type: WindowType;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly z: number;
  readonly cfg: Record<string, unknown>;
  readonly max: false;
  readonly zoom: 1;
}

// Welle 4: design's three-window default — chat (left ~54%), files (top-right),
// terminal (bottom-right). Mirrors project/windows.jsx 134-143.
export function defaultLayout(W: number, H: number): DefaultLayoutWindow[] {
  const p = 14;
  const g = 14;
  const leftW = Math.round((W - p * 2 - g) * 0.54);
  const rightW = W - p * 2 - g - leftW;
  const filesH = Math.round((H - p * 2 - g) * 0.52);
  return [
    {
      id: "chat-0",
      type: "chat",
      x: p,
      y: p,
      w: leftW,
      h: H - p * 2,
      z: 3,
      cfg: {},
      max: false,
      zoom: 1,
    },
    {
      id: "files-0",
      type: "files",
      x: p + leftW + g,
      y: p,
      w: rightW,
      h: filesH,
      z: 2,
      cfg: {},
      max: false,
      zoom: 1,
    },
    {
      id: "term-0",
      type: "terminal",
      x: p + leftW + g,
      y: p + filesH + g,
      w: rightW,
      h: H - p * 2 - filesH - g,
      z: 1,
      cfg: {},
      max: false,
      zoom: 1,
    },
  ];
}

// 0.3.0 release audit — the locale-independent answer to "has this chat been named yet?".
//
// The chat window's subtitle must repeat a title only when the operator (or the server's
// first-turn auto-title) actually chose one. That question used to be answered by comparing the
// title against the English literal "New chat", which the German locale ("Neuer Chat") never
// matches — so every freshly created German chat window echoed its own default title back as a
// subtitle. Behaviour must never hang off display copy, so the answer is now a structural cfg
// marker written by the creation dialog and cleared by the one place that re-synchronises
// `cfg.title` from the chat record.
//
// The marker is only ever written as `true` (untitled) or `false` (named). ABSENT means named:
// windows persisted before the marker existed, and windows opened for an existing chat from the
// history panel, carry no marker and fail closed to showing their real title — surfacing a title
// is never a lie, hiding one withholds information.
export const CHAT_TITLE_IS_DEFAULT_CFG_KEY = "titleIsDefault";

// The pre-marker English default. Retained ONLY to classify windows persisted (or opened from the
// chat history) with the server's canonical stored title, so no existing English workspace
// regresses to a noisier subtitle. It is NOT the sentinel any more: never add behaviour that keys
// on it, and never add a localized variant here — that is the bug this marker replaced.
const LEGACY_UNTITLED_CHAT_TITLE = "New chat";

/** True when `cfg` structurally declares its chat as still carrying the untitled default title. */
function chatTitleIsDefault(cfg: Record<string, unknown>): boolean {
  return cfg[CHAT_TITLE_IS_DEFAULT_CFG_KEY] === true;
}

function chatSubText(cfg: Record<string, unknown>, title: string | null): string | null {
  if (title === null || chatTitleIsDefault(cfg)) return null;
  if (cfg[CHAT_TITLE_IS_DEFAULT_CFG_KEY] === undefined && title === LEGACY_UNTITLED_CHAT_TITLE) {
    return null;
  }
  return title;
}

export function subText(type: WindowType, cfg: Record<string, unknown> | undefined): string | null {
  if (cfg === undefined) return null;
  const cfgString = (key: string): string | null => {
    const v = cfg[key];
    return typeof v === "string" && v.length > 0 ? v : null;
  };
  switch (type) {
    case "files":
      return configRoot(cfg);
    case "browser":
      return cfgString("url");
    case "editor": {
      const file = cfgString("file");
      const root = cfgString("root");
      return file !== null && root !== null ? `${file} — ${root}` : (file ?? root);
    }
    case "terminal":
      return cfgString("cwd");
    case "commands":
    case "runtime":
      return cfgString("projectPath");
    case "chat":
      return chatSubText(cfg, cfgString("title"));
    case "figma":
      return cfgString("selectedScreenName");
    case "figmaView":
      return cfgString("selectedScreenName");
    case "figmaJson":
      return cfgString("selectedScreenName") ?? cfgString("screenId");
    case "pdfCitationPreview":
      return cfgString("documentLabel") ?? cfgString("pageLabel");
    default:
      return null;
  }
}
