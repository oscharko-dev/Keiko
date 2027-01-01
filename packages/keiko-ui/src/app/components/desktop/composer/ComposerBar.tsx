"use client";
// The composer's one row, shared by Chat and the Coding Workbench
// (design-system/components.html#composer). Every control says what it takes in the row and what it
// is called in the plus menu; the row decides which of them give way (composerBarPlan.ts).

import {
  createContext,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { Icons } from "../Icons";
import { useContextDisclosure } from "../useContextDisclosure";
import {
  COMPOSER_BAR_GAP,
  COMPOSER_GIVE_WAY_ORDER,
  COMPOSER_ICON_WIDTH,
  planComposerBar,
  type ComposerControlId,
} from "./composerBarPlan";
import { COMPOSER_ICON_CLASS } from "./composerClasses";
import styles from "./ComposerBar.module.css";

const PlusIcon = Icons.plus;
const CubeIcon = Icons.cube;

/** The entries of the plus menu, top to bottom; the first ones come before what gave way. */
const MENU_ORDER = ["attach", "skill", "skill-remove", "connectors", "place"] as const;
type ComposerEntryId = ComposerControlId | (typeof MENU_ORDER)[number];

interface ComposerMenuEntry {
  readonly label: string;
  readonly icon: ReactNode;
  /** What stands there now: the reading, the chosen skill, how many connectors. */
  readonly detail?: string | undefined;
  /** On, chosen or in need of attention: the plus shows it while the entry stands in the menu. */
  readonly active?: boolean;
  readonly disabled?: boolean;
  /** Cannot act now but keeps the focus and still answers a press, as its button in the row does. */
  readonly blocked?: boolean;
  /** What the button in the row says beside its name: its help or its privacy text. */
  readonly help?: string;
  readonly keyShortcuts?: string;
  readonly opensDialog?: boolean;
  /** Absent for a reading, which has nothing to press. */
  readonly onSelect?: (() => void) | undefined;
}

export interface ComposerControl {
  readonly id: ComposerEntryId;
  /** What the control takes in the row; 0 while it belongs in the menu alone. */
  readonly width: number;
  /** A shorter form in the row, in place of the move into the menu. */
  readonly shortWidth?: number;
  /** Stays in the row whatever its width, such as a dictation that is being recorded. */
  readonly pinned?: boolean;
  readonly menu?: ComposerMenuEntry | undefined;
  /** Listed in the menu also while the control stands in the row. */
  readonly always?: boolean;
}

interface ComposerBarRegistry {
  readonly set: (id: ComposerEntryId, control: ComposerControl | null) => void;
  readonly plus: RefObject<HTMLButtonElement | null>;
  readonly reduced: ReadonlySet<ComposerEntryId>;
}

const ComposerBarContext = createContext<ComposerBarRegistry | null>(null);
const NOTHING_REDUCED: ReadonlySet<ComposerEntryId> = new Set();

// A chip's frame, icon and caret beside its words, and the width of one letter: generous, so that a
// word is never cut because the estimate was short.
const CHIP_CHROME = 68;
const LETTER = 7.6;
/** The model's name gives way inside its chip down to here, before the chip becomes an icon. */
const MODEL_CHIP_MIN = 110;

/** The chip for how Keiko works in two small lines: icon, "Full access" or "Vollzugriff", padding. */
export const STACKED_CHIP_WIDTH = 112;

export function chipWidth(text: string): number {
  return Math.ceil(CHIP_CHROME + LETTER * text.length);
}

function modelChipWidth(name: string): number {
  return Math.min(MODEL_CHIP_MIN, chipWidth(name));
}

/** The facts the row is laid out from; icons and handlers change on every render and do not count. */
function layoutKey(control: ComposerControl): string {
  const { id, width, shortWidth, pinned, menu, always } = control;
  return JSON.stringify([
    id,
    width,
    shortWidth,
    pinned,
    always,
    menu?.label,
    menu?.detail,
    menu?.active,
    menu?.disabled,
    menu?.blocked,
    menu?.help,
    menu?.onSelect === undefined,
  ]);
}

/**
 * Tells the row about one control and returns whether that control gives way. Outside a row (a
 * control on its own) nothing does. `plus` anchors what a menu entry opens.
 */
export function useComposerControl(control: ComposerControl | null): {
  readonly reduced: boolean;
  readonly plus: RefObject<HTMLButtonElement | null> | undefined;
} {
  const bar = useContext(ComposerBarContext);
  const set = bar?.set;
  const id = control?.id;
  useLayoutEffect(() => {
    if (control !== null) set?.(control.id, control);
  });
  useLayoutEffect(() => {
    if (id === undefined || set === undefined) return;
    return (): void => set(id, null);
  }, [id, set]);
  return { reduced: id !== undefined && bar?.reduced.has(id) === true, plus: bar?.plus };
}

/**
 * The model chip's place, one rule for both composers: its name, then its icon alone, and while the
 * narrowest row records a dictation a line behind the plus that still says which model it is.
 */
export function useModelPlace(
  name: string,
  label: string,
  shown = true,
): { readonly iconOnly: boolean; readonly inMenu: boolean } {
  const words = useComposerControl(
    shown
      ? { id: "model", width: modelChipWidth(name) - COMPOSER_ICON_WIDTH - COMPOSER_BAR_GAP }
      : null,
  );
  const icon = useComposerControl(
    shown
      ? {
          id: "model-icon",
          width: COMPOSER_ICON_WIDTH,
          menu: { label, icon: <CubeIcon size={16} />, detail: name },
        }
      : null,
  );
  return { iconOnly: words.reduced, inMenu: icon.reduced };
}

function roomOf(control: ComposerControl): { full: number; reduced: number } {
  if (control.pinned === true) return { full: control.width, reduced: control.width };
  return { full: control.width, reduced: control.shortWidth ?? 0 };
}

function useRowWidth(): readonly [RefObject<HTMLDivElement | null>, number | null] {
  const row = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    const node = row.current;
    if (node === null) return;
    const measure = (): void => setWidth(node.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return (): void => observer.disconnect();
  }, []);
  return [row, width];
}

type Controls = ReadonlyMap<ComposerEntryId, ComposerControl>;

function useControls(): readonly [Controls, ComposerBarRegistry["set"], RefObject<Controls>] {
  // The newest handlers live in the ref; the state changes only when the layout does.
  const latest = useRef(new Map<ComposerEntryId, ComposerControl>());
  const [controls, setControls] = useState<Controls>(new Map());
  const set = useCallback((id: ComposerEntryId, control: ComposerControl | null): void => {
    const previous = latest.current.get(id);
    if (control === null) latest.current.delete(id);
    else latest.current.set(id, control);
    const before = previous === undefined ? undefined : layoutKey(previous);
    if (before !== (control === null ? undefined : layoutKey(control))) {
      setControls(new Map(latest.current));
    }
  }, []);
  return [controls, set, latest];
}

function reducedControls(
  controls: Controls,
  width: number | null,
  actions: number,
): ReadonlySet<ComposerEntryId> {
  // The model's icon leaves only for a dictation that is being recorded in the narrowest window.
  const recording = controls.get("dictation")?.pinned === true;
  const rooms = COMPOSER_GIVE_WAY_ORDER.flatMap((id) => {
    const control = controls.get(id);
    if (control === undefined) return [];
    const kept = id === "model-icon" && !recording;
    return [{ id, ...roomOf(kept ? { ...control, pinned: true } : control) }];
  });
  const fixed = Array.from({ length: actions + 1 }, () => COMPOSER_ICON_WIDTH);
  const reduced = planComposerBar(width, fixed, rooms);
  return reduced.size === 0 ? NOTHING_REDUCED : reduced;
}

function menuEntries(
  controls: Controls,
  reduced: ReadonlySet<ComposerEntryId>,
): readonly ComposerControl[] {
  const order = [...new Set<ComposerEntryId>([...MENU_ORDER, ...COMPOSER_GIVE_WAY_ORDER])];
  return order.flatMap((id) => {
    const control = controls.get(id);
    if (control?.menu === undefined) return [];
    const moved = reduced.has(id) && control.shortWidth === undefined;
    return moved || control.always === true ? [control] : [];
  });
}

/** What is on in the menu and shown nowhere else in the row. */
function hiddenActivity(
  entries: readonly ComposerControl[],
  reduced: ReadonlySet<ComposerEntryId>,
): readonly string[] {
  return entries.flatMap(({ id, width, menu }) => {
    if (menu?.active !== true || (width > 0 && !reduced.has(id))) return [];
    return [menu.detail === undefined ? menu.label : `${menu.label}: ${menu.detail}`];
  });
}

interface FocusKept {
  readonly onFocus: (event: FocusEvent) => void;
  readonly onBlur: (event: FocusEvent) => void;
}

/** A focused control that leaves the row, for the menu or for good, hands its focus to the plus. */
function useFocusKept(plus: RefObject<HTMLButtonElement | null>): FocusKept {
  const focused = useRef<Element | null>(null);
  useLayoutEffect(() => {
    const last = focused.current;
    if (last === null || (last.isConnected && last.closest("[hidden]") === null)) return;
    focused.current = null;
    // A hidden control keeps the focus until the browser takes it away; a removed one lost it.
    const active = document.activeElement;
    if (active === last || active === document.body) plus.current?.focus();
  });
  return {
    onFocus: (event): void => {
      // React hands on the focus of panels the row opened; they stand outside it in the page.
      if (event.currentTarget.contains(event.target)) focused.current = event.target;
    },
    onBlur: (event): void => {
      if (event.target.isConnected) focused.current = null;
    },
  };
}

/**
 * The composer's row. `actions` counts the controls that never give way beside the plus: Send, Stop
 * and the voice conversation.
 */
export function ComposerBar({
  actions,
  children,
}: {
  readonly actions: number;
  readonly children: ReactNode;
}): ReactNode {
  const [row, width] = useRowWidth();
  const [controls, set, latest] = useControls();
  const plus = useRef<HTMLButtonElement>(null);
  const reduced = useMemo(
    () => reducedControls(controls, width, actions),
    [actions, controls, width],
  );
  const registry = useMemo(() => ({ set, plus, reduced }), [reduced, set]);
  const keepFocus = useFocusKept(plus);
  return (
    <ComposerBarContext value={registry}>
      <div
        ref={row}
        className={`cmp-bar ${styles.cmpBar ?? ""}`}
        data-composer-bar=""
        {...keepFocus}
      >
        <ComposerPlusMenu
          entries={menuEntries(controls, reduced)}
          reduced={reduced}
          plus={plus}
          select={(id): void => latest.current.get(id)?.menu?.onSelect?.()}
        />
        {children}
      </div>
    </ComposerBarContext>
  );
}

function ComposerPlusMenu({
  entries,
  reduced,
  plus,
  select,
}: {
  readonly entries: readonly ComposerControl[];
  readonly reduced: ReadonlySet<ComposerEntryId>;
  readonly plus: RefObject<HTMLButtonElement | null>;
  readonly select: (id: ComposerEntryId) => void;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const id = useId();
  const disclosure = useContextDisclosure(plus);
  const active = hiddenActivity(entries, reduced);
  const press = (entry: ComposerEntryId): void => {
    disclosure.toggle();
    plus.current?.focus();
    select(entry);
  };
  if (entries.length === 0) return null;
  const title = t("composer.menu.title");
  const label =
    active.length === 0 ? title : t("composer.menu.active", { items: active.join(", ") });
  return (
    <>
      <button
        type="button"
        ref={plus}
        className={`${COMPOSER_ICON_CLASS} ui-tip cmp-tip-start`}
        aria-label={label}
        aria-controls={disclosure.open ? id : undefined}
        aria-expanded={disclosure.open}
        data-composer-plus=""
        data-tip={disclosure.open ? undefined : label}
        onClick={disclosure.toggle}
        onKeyDown={(event): void => {
          if (disclosure.open) moveByArrow(event, disclosure.panel.current);
        }}
      >
        <PlusIcon size={16} />
        {active.length === 0 ? null : <span className={styles.cmpPlusMark} aria-hidden="true" />}
      </button>
      {disclosure.open ? <PlusPanel {...{ id, title, disclosure, entries, press }} /> : null}
    </>
  );
}

/** Arrow keys walk the menu's rows from the plus on, round its ends; Tab keeps working as well. */
function moveByArrow(event: KeyboardEvent, panel: HTMLElement | null): void {
  if (panel === null || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
  event.preventDefault();
  const rows = [...panel.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
  const at = event.target instanceof HTMLButtonElement ? rows.indexOf(event.target) : -1;
  const step = event.key === "ArrowDown" ? 1 : -1;
  const from = at === -1 && step === -1 ? 0 : at;
  rows.at((from + step + rows.length) % rows.length)?.focus();
}

function PlusPanel({
  id,
  title,
  disclosure,
  entries,
  press,
}: {
  readonly id: string;
  readonly title: string;
  readonly disclosure: ReturnType<typeof useContextDisclosure>;
  readonly entries: readonly ComposerControl[];
  readonly press: (id: ComposerEntryId) => void;
}): ReactNode {
  return createPortal(
    <section
      ref={disclosure.panel}
      id={id}
      className={styles.cmpMenu}
      style={disclosure.position}
      aria-label={title}
    >
      {entries.map((entry) => (
        <MenuRow
          key={entry.id}
          entry={entry}
          onPress={() => press(entry.id)}
          onKeyDown={(event): void => moveByArrow(event, disclosure.panel.current)}
        />
      ))}
    </section>,
    document.body,
  );
}

function MenuRow({
  entry: { id, menu },
  onPress,
  onKeyDown,
}: {
  readonly entry: ComposerControl;
  readonly onPress: () => void;
  readonly onKeyDown: (event: KeyboardEvent) => void;
}): ReactNode {
  if (menu === undefined) return null;
  const copy = (
    <>
      <span className={styles.cmpMenuIcon} aria-hidden="true">
        {menu.icon}
      </span>
      <span className={styles.cmpMenuLabel}>{menu.label}</span>
      {menu.detail === undefined ? null : (
        <span className={styles.cmpMenuDetail} data-active={menu.active === true ? "" : undefined}>
          {menu.detail}
        </span>
      )}
    </>
  );
  if (menu.onSelect === undefined) return <p className={styles.cmpMenuRow}>{copy}</p>;
  return (
    <button
      type="button"
      className={styles.cmpMenuRow}
      data-composer-entry={id}
      disabled={menu.disabled}
      aria-disabled={menu.blocked}
      aria-haspopup={menu.opensDialog === true ? "dialog" : undefined}
      aria-keyshortcuts={menu.keyShortcuts}
      title={menu.help}
      onClick={onPress}
      onKeyDown={onKeyDown}
    >
      {copy}
    </button>
  );
}
