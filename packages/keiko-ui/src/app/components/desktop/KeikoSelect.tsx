"use client";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useImperativeHandle,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { ClientSelectDismissalFocus } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { useTranslate } from "@/lib/i18n";
import styles from "./KeikoSelect.module.css";
import { Icons } from "./Icons";

const SearchIcon = Icons.search;
const CloseIcon = Icons.close;
const CheckIcon = Icons.check;
import { viewportOverlayPosition, windowBounds } from "./viewport-overlay";

type KeikoSelectOption = {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
  readonly disabled?: boolean;
  readonly badge?: string;
  /** Names the option's remove control. Shown only together with `onRemoveOption`. */
  readonly removeLabel?: string;
};

export type KeikoSelectSection = {
  readonly label?: string;
  readonly options: readonly KeikoSelectOption[];
  /**
   * A second choice in the same menu, with its own value and its own handler: the thinking effort
   * below the models, the rights below Build and Plan. The trigger keeps naming the main choice.
   */
  readonly choice?: {
    readonly value: string;
    readonly onValueChange: (next: string) => void;
  };
};

type FlatOption = KeikoSelectOption & {
  readonly key: string;
  readonly sectionLabel?: string | undefined;
  readonly choice?: KeikoSelectSection["choice"];
};

export interface KeikoSelectProps {
  /** A sibling can open this exact trigger without depending on its accessible name. */
  readonly openRef?: RefObject<(() => void) | null> | null;
  readonly value: string;
  readonly sections: readonly KeikoSelectSection[];
  readonly onValueChange: (next: string) => void;
  /**
   * Removes an option that carries a `removeLabel`: with the pointer through the control at the
   * option's end, with the keyboard through Delete on the option. The menu closes first.
   */
  readonly onRemoveOption?: ((value: string) => void) | undefined;
  /** Called after a deliberate pointer or keyboard opening is accepted. */
  readonly onOpen?: (() => void) | undefined;
  readonly disabled?: boolean;
  /**
   * A pending change the control waits for: the trigger keeps focus and stays announced
   * (`aria-disabled`, `aria-busy`) but cannot open, unlike `disabled`, which drops focus.
   */
  readonly busy?: boolean;
  /**
   * An open menu stays open while `busy`, and a choice in it counts at once. For a read that passes
   * by itself, which must neither take the list away from under the person nor lose the choice: the
   * owner of the value has to take a new one at any time. `disabled` still closes the menu.
   */
  readonly stayOpenWhileBusy?: boolean;
  /** A polite line in the open menu that says what is being awaited. */
  readonly menuStatus?: string | undefined;
  readonly placeholder?: string | undefined;
  /** A surface's own classes on the trigger's words and its caret, for its rules in a tight row. */
  readonly triggerPartClassNames?: { readonly copy: string; readonly caret: string } | undefined;
  /** What the trigger reads in place of the chosen option's label. */
  readonly triggerLabel?: ReactNode;
  readonly ariaLabel?: string | undefined;
  readonly ariaDescribedBy?: string | undefined;
  readonly ariaLabelledBy?: string | undefined;
  readonly triggerClassName?: string | undefined;
  /** A native tooltip for the trigger, e.g. the full value of a chip that may ellipsize it. */
  readonly triggerTitle?: string | undefined;
  readonly menuClassName?: string | undefined;
  readonly menuTitle?: string | undefined;
  readonly menuCountLabel?: string | undefined;
  readonly showMenuHeader?: boolean;
  readonly leadingVisual?: ReactNode;
  readonly mono?: boolean;
  readonly showChevron?: boolean;
  /**
   * Whether the trigger repeats the selected option's description under its label (default). A
   * compact control whose menu already explains each option passes `false` to keep one line.
   */
  readonly showTriggerDescription?: boolean;
  readonly menuMinWidth?: number;
  /** Minimum width for a detached menu when its compact trigger is narrower than the options. */
  readonly menuPopoverMinWidth?: number;
  readonly menuPopoverMaxHeight?: number;
  readonly menuPlacement?: "auto" | "up";
  readonly searchPlaceholder?: string | undefined;
  /** The line a search shows when nothing matches, in the caller's own copy. */
  readonly searchEmptyLabel?: string;
  readonly attached?: boolean;
  readonly triggerStyle?: CSSProperties | undefined;
  readonly autoFocus?: boolean;
}

type MenuPosition = {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly optionHeight: number;
  readonly maxHeight: number;
  readonly openUp: boolean;
  readonly attached: boolean;
  readonly fontFamily: string;
  readonly fontSize: string;
  readonly fontWeight: string;
  readonly letterSpacing: string;
  readonly lineHeight: string;
};

type OverflowTooltipPosition = {
  readonly left: number;
  readonly top: number;
  readonly placement: "top-left" | "top-right";
};

const OVERFLOW_TOOLTIP_DELAY_MS = 1500;
const OVERFLOW_TOOLTIP_EDGE_OFFSET_PX = 8;
const OVERFLOW_TOOLTIP_VERTICAL_OFFSET_PX = 6;
const SELECT_OPEN_EVENT = "keiko:select-open";

function selectPortalRoot(anchor: HTMLElement | null): HTMLElement {
  return anchor?.closest<HTMLDialogElement>("dialog[open]") ?? document.body;
}

function isTextEntryTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.tagName === "SELECT" ||
      target.isContentEditable)
  );
}

// A registration may be unavailable to open while still offering Delete.
function canFocus(option: KeikoSelectOption): boolean {
  return option.disabled !== true || option.removeLabel !== undefined;
}

function firstEnabledIndex(options: readonly FlatOption[]): number {
  return options.findIndex(canFocus);
}

function nextEnabledIndex(
  options: readonly FlatOption[],
  start: number,
  direction: -1 | 1,
): number {
  if (options.length === 0) return -1;
  for (const offset of options.keys()) {
    const index = (start + (offset + 1) * direction + options.length) % options.length;
    const option = options[index];
    if (option !== undefined && canFocus(option)) return index;
  }
  return -1;
}

function resolveTypeaheadStartIndex(activeIndex: number, selectedIndex: number): number {
  return activeIndex >= 0 ? activeIndex : Math.max(selectedIndex, 0);
}

// S3358 — the index to open the menu on, in priority order: an explicit still-enabled
// preferred index, then the still-enabled current selection, then the first enabled option.
function resolveOpenMenuIndex(
  options: readonly FlatOption[],
  preferredIndex: number | undefined,
  selectedIndex: number,
): number {
  if (preferredIndex !== undefined && options[preferredIndex]?.disabled !== true) {
    return preferredIndex;
  }
  if (selectedIndex >= 0 && options[selectedIndex]?.disabled !== true) {
    return selectedIndex;
  }
  return firstEnabledIndex(options);
}

function triggerOpenDirectionClass(openUp: boolean): string {
  return openUp ? "ksel-trigger-open-up" : "ksel-trigger-open-down";
}

function findTypeaheadIndex(options: readonly FlatOption[], start: number, query: string): number {
  for (let i = 1; i <= options.length; i += 1) {
    const idx = (start + i) % options.length;
    const option = options[idx];
    if (option !== undefined && canFocus(option) && option.label.toLowerCase().startsWith(query)) {
      return idx;
    }
  }
  return -1;
}

function searchRank(label: string, query: string): number {
  const candidate = label.toLocaleLowerCase();
  if (candidate === query) return 0;
  return candidate.startsWith(query) ? 1 : 2;
}

const MENU_VIEWPORT_PADDING = 16;

interface MenuSizing {
  readonly menuMinWidth: number | undefined;
  readonly menuPopoverMinWidth: number | undefined;
  readonly menuPopoverMaxHeight: number | undefined;
  /** The height the menu's header and search field take above its options. */
  readonly chromeReserve: number;
}

// A compact trigger narrower than the options gets a readable menu, never wider than the viewport.
function menuWidth(rect: DOMRect, sizing: MenuSizing): number {
  const compactReadableWidth =
    sizing.menuMinWidth !== undefined && rect.width < Math.min(sizing.menuMinWidth, 96)
      ? sizing.menuMinWidth
      : rect.width;
  return Math.min(
    Math.max(compactReadableWidth, sizing.menuPopoverMinWidth ?? 0),
    window.innerWidth - MENU_VIEWPORT_PADDING * 2,
  );
}

// The options a search shows, exact and leading matches first.
function searchSections(
  sections: readonly KeikoSelectSection[],
  rawQuery: string,
): readonly KeikoSelectSection[] {
  const query = rawQuery.trim().toLocaleLowerCase();
  if (query === "") return sections;
  return sections.map((section) => ({
    ...section,
    options: section.options
      .filter((option) => option.label.toLocaleLowerCase().includes(query))
      .sort((a, b) => searchRank(a.label, query) - searchRank(b.label, query)),
  }));
}

// A new query activates its first enabled match, or none when nothing matches (PR #3625 review:
// index 0 could name a disabled option or no option at all).
function firstEnabledSearchMatch(sections: readonly KeikoSelectSection[], query: string): number {
  return searchSections(sections, query)
    .flatMap((section) => section.options)
    .findIndex(canFocus);
}

function buildTriggerClasses(params: {
  readonly disabled: boolean;
  readonly mono: boolean;
  readonly open: boolean;
  readonly openUp: boolean;
  readonly position: MenuPosition | null;
  readonly triggerClassName: string | undefined;
}): string {
  return [
    "ksel-trigger",
    params.mono ? "mono" : "",
    params.triggerClassName ?? "",
    params.open ? "ksel-trigger-open" : "",
    params.open && params.position?.attached === true
      ? triggerOpenDirectionClass(params.openUp)
      : "",
    params.disabled ? "ksel-trigger-disabled" : "",
  ]
    .filter((token) => token !== undefined && token.length > 0)
    .join(" ");
}

// #3873 live review: an option's text sits two spans deep (the ellipsis and the overflow tooltip
// measure the inner label), and the Coding Workbench listboxes appeared as nameless "option" nodes in
// the accessibility tree. Every option therefore names itself with exactly its visible text: the
// label, then its description and badge, which were part of its content-derived name before.
function optionAccessibleName(option: KeikoSelectOption): string {
  return [option.label, option.description, option.badge]
    .filter((part): part is string => part !== undefined && part.trim().length > 0)
    .join(", ");
}

// A listbox may own only options, so this control is the pointer's shortcut and stays out of the
// accessibility tree; the keyboard removes the focused option with Delete, which the option names.
function OptionRemoveControl({
  option,
  onRemove,
}: {
  readonly option: KeikoSelectOption;
  readonly onRemove: ((value: string) => void) | undefined;
}): ReactNode {
  if (onRemove === undefined || option.removeLabel === undefined) return null;
  return (
    <button
      type="button"
      aria-hidden="true"
      tabIndex={-1}
      className={styles.cmpOptionRemove}
      title={option.removeLabel}
      data-option-remove={option.value}
      onClick={() => onRemove(option.value)}
    >
      <CloseIcon size={13} />
    </button>
  );
}

// The trigger takes the focus first, so a confirmation the caller opens gives it back there.
function optionRemoval(
  onRemoveOption: ((value: string) => void) | undefined,
  returnToTrigger: () => void,
): ((value: string) => void) | undefined {
  if (onRemoveOption === undefined) return undefined;
  return (removed): void => {
    returnToTrigger();
    onRemoveOption(removed);
  };
}

type OptionKeyHandler = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => void;

// Delete removes the focused option when it can be removed; every other key keeps its meaning.
function withOptionRemoval(
  onOptionKeyDown: OptionKeyHandler,
  options: readonly KeikoSelectOption[],
  onRemove: ((value: string) => void) | undefined,
): OptionKeyHandler {
  if (onRemove === undefined) return onOptionKeyDown;
  return (event, index): void => {
    const option = options[index];
    if (event.key !== "Delete" || option?.removeLabel === undefined) {
      onOptionKeyDown(event, index);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    onRemove(option.value);
  };
}

// Keep a removable unavailable option focusable for Delete. It cannot be selected.
function optionAvailability(
  removable: boolean,
  disabled: boolean | undefined,
): {
  readonly "aria-disabled": true | undefined;
  readonly "data-disabled": "true" | undefined;
  readonly disabled: boolean | undefined;
} {
  const unavailable = disabled === true;
  return {
    "aria-disabled": removable && unavailable ? true : undefined,
    "data-disabled": unavailable ? "true" : undefined,
    disabled: !removable && disabled,
  };
}

function optionClass(active: boolean, marked: boolean): string {
  const own = active ? "ksel-option ksel-option-active" : "ksel-option";
  return marked ? `${own} ${styles.cmpPairedOption ?? ""}` : own;
}

function OverflowOptionButton({
  active,
  index,
  marked,
  onCommit,
  onOptionKeyDown,
  option,
  removable,
  selected,
  setOptionRef,
}: {
  readonly active: boolean;
  /** The menu holds two choices, so each chosen option carries a check of its own. */
  readonly marked: boolean;
  readonly removable: boolean;
  readonly index: number;
  readonly onCommit: (option: FlatOption) => void;
  readonly onOptionKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => void;
  readonly option: FlatOption;
  readonly selected: boolean;
  readonly setOptionRef: (index: number, element: HTMLButtonElement | null) => void;
}): ReactNode {
  const optionRef = useRef<HTMLButtonElement | null>(null);
  const labelRef = useRef<HTMLSpanElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [tooltipPosition, setTooltipPosition] = useState<OverflowTooltipPosition | null>(null);

  const clearTooltip = (): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setTooltipPosition(null);
  };

  const scheduleTooltip = (): void => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      const labelNode = labelRef.current;
      const optionNode = optionRef.current;
      if (
        labelNode === null ||
        optionNode === null ||
        labelNode.scrollWidth <= labelNode.clientWidth
      ) {
        return;
      }
      const rect = optionNode.getBoundingClientRect();
      const preferredWidth = Math.min(520, window.innerWidth - 32);
      const hasRoomRight =
        rect.right + OVERFLOW_TOOLTIP_EDGE_OFFSET_PX + preferredWidth <= window.innerWidth - 16;
      const placement = hasRoomRight ? "top-left" : "top-right";
      setTooltipPosition({
        left:
          placement === "top-left"
            ? rect.right + OVERFLOW_TOOLTIP_EDGE_OFFSET_PX
            : rect.left - OVERFLOW_TOOLTIP_EDGE_OFFSET_PX,
        placement,
        top: rect.top - OVERFLOW_TOOLTIP_VERTICAL_OFFSET_PX,
      });
    }, OVERFLOW_TOOLTIP_DELAY_MS);
  };

  useEffect(() => clearTooltip, []);

  return (
    <button
      ref={(element) => {
        optionRef.current = element;
        setOptionRef(index, element);
      }}
      aria-label={optionAccessibleName(option)}
      aria-selected={selected}
      aria-keyshortcuts={removable ? "Delete" : undefined}
      className={optionClass(active, marked)}
      {...optionAvailability(removable, option.disabled)}
      onBlur={clearTooltip}
      onClick={() => onCommit(option)}
      onFocus={scheduleTooltip}
      onKeyDown={(event) => onOptionKeyDown(event, index)}
      onPointerEnter={scheduleTooltip}
      onPointerLeave={clearTooltip}
      role="option"
      type="button"
    >
      <span className="ksel-option-copy">
        <span className="ksel-option-label" ref={labelRef}>
          {option.label}
        </span>
        {option.description !== undefined ? (
          <span className="ksel-option-desc"> {option.description}</span>
        ) : null}
      </span>
      {option.badge !== undefined ? (
        <span className="ksel-option-badge"> {option.badge}</span>
      ) : null}
      {marked && selected ? <CheckIcon size={14} className={styles.cmpChosen ?? ""} /> : null}
      {tooltipPosition !== null
        ? createPortal(
            <div
              className="ksel-overflow-tooltip"
              data-placement={tooltipPosition.placement}
              role="tooltip"
              style={{
                left: `${tooltipPosition.left.toString()}px`,
                top: `${tooltipPosition.top.toString()}px`,
              }}
            >
              {option.label}
            </div>,
            selectPortalRoot(optionRef.current),
          )
        : null}
    </button>
  );
}

function KeikoSelectMenuSection({
  activeIndex,
  flatOptions,
  marked,
  menuId,
  onCommit,
  onOptionKeyDown,
  onRemove,
  section,
  sectionIndex,
  selectedIndex,
  setOptionRef,
}: {
  readonly activeIndex: number;
  readonly flatOptions: readonly FlatOption[];
  readonly marked: boolean;
  readonly menuId: string;
  readonly onCommit: (option: FlatOption) => void;
  readonly onOptionKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => void;
  readonly onRemove: ((value: string) => void) | undefined;
  readonly section: KeikoSelectSection;
  readonly sectionIndex: number;
  readonly selectedIndex: number;
  readonly setOptionRef: (index: number, element: HTMLButtonElement | null) => void;
}): ReactNode {
  // A labelled section is a real listbox group so its options stay
  // owned by the listbox and screen readers announce the group name;
  // an unlabelled wrapper is role="presentation" so its options are
  // treated as direct listbox children (WAI-ARIA listbox pattern).
  const sectionLabelId =
    section.label !== undefined ? `${menuId}-section-${sectionIndex.toString()}` : undefined;
  return (
    <div
      className="ksel-section"
      role={section.label !== undefined ? "group" : "presentation"}
      aria-labelledby={sectionLabelId}
    >
      {section.label !== undefined ? (
        <div
          className={partClass("ksel-section-label", marked ? styles.cmpPairedLabel : undefined)}
          id={sectionLabelId}
        >
          {section.label}
        </div>
      ) : null}
      {section.options.map((option) => {
        const index = flatOptions.findIndex(
          (entry) => entry.value === option.value && entry.sectionLabel === section.label,
        );
        const active = index === activeIndex;
        const flatOption = flatOptions[index];
        if (flatOption === undefined) return null;
        const key = `${section.label ?? "section"}-${option.value}`;
        const removable = onRemove !== undefined && option.removeLabel !== undefined;
        const row = (
          <OverflowOptionButton
            active={active}
            index={index}
            key={key}
            marked={marked}
            onCommit={onCommit}
            onOptionKeyDown={onOptionKeyDown}
            option={flatOption}
            removable={removable}
            selected={
              section.choice === undefined
                ? index === selectedIndex
                : option.value === section.choice.value
            }
            setOptionRef={setOptionRef}
          />
        );
        if (!removable) return row;
        return (
          <div role="presentation" className={styles.cmpOptionRow} key={key}>
            {row}
            <OptionRemoveControl option={option} onRemove={onRemove} />
          </div>
        );
      })}
    </div>
  );
}

/** An opt-in menu search: its field, current query and the line shown when nothing matches. */
interface KeikoSelectMenuSearch {
  readonly placeholder: string;
  readonly query: string;
  readonly emptyLabel: string | undefined;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly onChange: (value: string) => void;
  readonly onKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
}

function KeikoSelectSearchField({
  search,
}: {
  readonly search: KeikoSelectMenuSearch | undefined;
}): ReactNode {
  if (search === undefined) return null;
  return (
    <div className={styles.cmpMenuSearch}>
      <div className={`c-combo-input ${styles.cmpSearchControl}`}>
        <SearchIcon size={15} />
        <input
          ref={search.inputRef}
          type="search"
          aria-label={search.placeholder}
          placeholder={search.placeholder}
          value={search.query}
          onChange={(event): void => {
            search.onChange(event.currentTarget.value);
          }}
          onKeyDown={search.onKeyDown}
        />
      </div>
    </div>
  );
}

function KeikoSelectNoMatches({
  search,
  visible,
}: {
  readonly search: KeikoSelectMenuSearch | undefined;
  readonly visible: boolean;
}): ReactNode {
  if (!visible || search?.emptyLabel === undefined) return null;
  return <p className={styles.cmpMenuEmpty}>{search.emptyLabel}</p>;
}

// Mounted before it speaks: a region inserted together with its text is often not read.
function KeikoSelectStatus({
  announces,
  status,
}: {
  readonly announces: boolean;
  readonly status: string | undefined;
}): ReactNode {
  if (!announces && status === undefined) return null;
  return (
    <div aria-live="polite" className={status === undefined ? undefined : styles.cmpMenuEmpty}>
      {status}
    </div>
  );
}

interface KeikoSelectMenuProps {
  readonly activeIndex: number;
  readonly ariaLabel: string | undefined;
  readonly flatOptions: readonly FlatOption[];
  readonly status: string | undefined;
  readonly announces: boolean;
  readonly menuClassName: string | undefined;
  readonly menuCountLabel: string | undefined;
  readonly menuId: string;
  readonly menuLabel: string;
  readonly menuRef: RefObject<HTMLDivElement | null>;
  readonly menuTitle: string | undefined;
  readonly onCommit: (option: FlatOption) => void;
  readonly onKeyDownCapture: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  readonly onOptionKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => void;
  readonly onRemove: ((value: string) => void) | undefined;
  readonly placeholder: string | undefined;
  readonly portalRoot: HTMLElement;
  readonly position: MenuPosition;
  readonly selectedIndex: number;
  readonly sections: readonly KeikoSelectSection[];
  readonly search: KeikoSelectMenuSearch | undefined;
  readonly setOptionRef: (index: number, element: HTMLButtonElement | null) => void;
  readonly showMenuHeader: boolean;
}

/** A composer's menu may be wider than its chip; it stays inside the window it belongs to. */
function upwardMenuBounds(
  trigger: Element,
  placement: KeikoSelectProps["menuPlacement"],
): ReturnType<typeof windowBounds> {
  return placement === "up" ? windowBounds(trigger) : undefined;
}

function KeikoSelectMenuHead({
  ariaLabel,
  flatOptions,
  menuCountLabel,
  menuTitle,
  placeholder,
}: Pick<
  KeikoSelectMenuProps,
  "ariaLabel" | "flatOptions" | "menuCountLabel" | "menuTitle" | "placeholder"
>): ReactNode {
  const t = useTranslate();
  // The title names the main choice, so a second one is not part of its number.
  const main = flatOptions.filter((option) => option.choice === undefined);
  const count = (main.length === 0 ? flatOptions : main).length;
  return (
    <div className="ksel-menu-head">
      <div className="ksel-menu-title">{menuTitle ?? ariaLabel ?? placeholder}</div>
      <div className="ksel-menu-note">
        {menuCountLabel ??
          t(count === 1 ? "select.optionCount.one" : "select.optionCount.other", { count })}
      </div>
    </div>
  );
}

function KeikoSelectMenu(props: KeikoSelectMenuProps): ReactNode {
  const { position, sections, flatOptions, search } = props;
  const twoChoices = sections.some((section) => section.choice !== undefined);
  return createPortal(
    <div
      ref={props.menuRef}
      onKeyDownCapture={props.onKeyDownCapture}
      className={[
        "ksel-menu",
        styles.cmpViewportMenu,
        position.attached ? "ksel-menu-attached" : "",
        position.openUp ? "ksel-menu-open-up" : "ksel-menu-open-down",
        props.menuClassName ?? "",
      ]
        .filter((token) => token !== undefined && token.length > 0)
        .join(" ")}
      style={{
        left: `${position.left.toString()}px`,
        top: `${position.top.toString()}px`,
        width: `${position.width.toString()}px`,
        ["--ksel-option-height" as string]: `${position.optionHeight.toString()}px`,
        fontFamily: position.fontFamily,
        fontSize: position.fontSize,
        fontWeight: position.fontWeight,
        letterSpacing: position.letterSpacing,
        lineHeight: position.lineHeight,
        maxHeight: Math.max(0, window.innerHeight - position.top - MENU_VIEWPORT_PADDING),
      }}
    >
      {props.showMenuHeader ? (
        <KeikoSelectMenuHead
          ariaLabel={props.ariaLabel}
          flatOptions={flatOptions}
          menuCountLabel={props.menuCountLabel}
          menuTitle={props.menuTitle}
          placeholder={props.placeholder}
        />
      ) : null}
      <KeikoSelectSearchField search={search} />
      <KeikoSelectStatus announces={props.announces} status={props.status} />
      <div
        className={`ksel-menu-scroll ${styles.cmpViewportMenuScroll}`}
        data-two-choices={twoChoices ? "" : undefined}
        role="listbox"
        id={props.menuId}
        aria-label={props.menuLabel}
        aria-multiselectable={twoChoices ? true : undefined}
        style={{ maxHeight: `${position.maxHeight.toString()}px` }}
      >
        {sections.map((section, sectionIndex) => (
          <KeikoSelectMenuSection
            activeIndex={props.activeIndex}
            flatOptions={flatOptions}
            marked={twoChoices}
            key={`${section.label ?? "section"}-${sectionIndex.toString()}`}
            menuId={props.menuId}
            onCommit={props.onCommit}
            onOptionKeyDown={props.onOptionKeyDown}
            onRemove={props.onRemove}
            section={section}
            sectionIndex={sectionIndex}
            selectedIndex={props.selectedIndex}
            setOptionRef={props.setOptionRef}
          />
        ))}
        <KeikoSelectNoMatches search={search} visible={flatOptions.length === 0} />
      </div>
    </div>,
    props.portalRoot,
  );
}

function partClass(own: string, added: string | undefined): string {
  return added === undefined ? own : `${own} ${added}`;
}

function SelectTriggerCopy({
  parts,
  label,
  selected,
  placeholder,
  showDescription,
}: {
  readonly parts: KeikoSelectProps["triggerPartClassNames"];
  readonly label: ReactNode;
  readonly selected: KeikoSelectOption | undefined;
  readonly placeholder: string;
  readonly showDescription: boolean;
}): ReactNode {
  const visibleLabel = label ?? selected?.label ?? placeholder;
  const visibleDescription = showDescription ? (selected?.description ?? null) : null;
  return (
    <span className={partClass("ksel-trigger-copy", parts?.copy)}>
      <span className="ksel-trigger-label">{visibleLabel}</span>
      {visibleDescription !== null ? (
        <span className="ksel-trigger-desc">{visibleDescription}</span>
      ) : null}
    </span>
  );
}

function SelectChevron({
  parts,
  open,
}: {
  readonly parts: KeikoSelectProps["triggerPartClassNames"];
  readonly open: boolean;
}): ReactNode {
  return (
    <span
      aria-hidden="true"
      className={partClass(
        `ksel-trigger-caret${open ? " ksel-trigger-caret-open" : ""}`,
        parts?.caret,
      )}
    >
      <svg fill="none" height="12" viewBox="0 0 12 12" width="12">
        <path
          d="M2.25 4.5 6 8.25 9.75 4.5"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="1.5"
        />
      </svg>
    </span>
  );
}

interface SelectTriggerProps {
  readonly options: KeikoSelectProps;
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly menuId: string;
  readonly open: boolean;
  readonly openUp: boolean;
  readonly position: MenuPosition | null;
  readonly noChoices: boolean;
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly selectedOption: KeikoSelectOption | undefined;
  readonly resolvedPlaceholder: string;
  readonly toggle: () => void;
  readonly onTriggerKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  readonly onEscape: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
}

function SelectTrigger(props: SelectTriggerProps): ReactNode {
  const { options, open, noChoices, busy, disabled } = props;
  const triggerUnavailable = busy || noChoices;
  const triggerClasses = buildTriggerClasses({
    disabled: disabled || triggerUnavailable,
    mono: options.mono === true,
    open,
    openUp: props.openUp,
    position: props.position,
    triggerClassName: options.triggerClassName,
  });

  return (
    <button
      ref={props.triggerRef}
      aria-controls={props.menuId}
      aria-describedby={options.ariaDescribedBy}
      aria-expanded={open}
      aria-haspopup="listbox"
      aria-label={options.ariaLabel}
      aria-labelledby={options.ariaLabelledBy}
      /* eslint-disable-next-line jsx-a11y/no-autofocus -- callers opt in for modal initial-focus handoff. */
      autoFocus={options.autoFocus}
      className={noChoices ? `${triggerClasses} ${styles.cmpEmptyTrigger ?? ""}` : triggerClasses}
      disabled={disabled}
      aria-disabled={triggerUnavailable ? true : undefined}
      aria-busy={busy ? true : undefined}
      onClick={props.toggle}
      onKeyDown={props.onTriggerKeyDown}
      onKeyDownCapture={props.onEscape}
      role="combobox"
      style={options.triggerStyle}
      title={options.triggerTitle}
      type="button"
    >
      {options.leadingVisual !== undefined ? (
        <span className="ksel-trigger-leading">{options.leadingVisual}</span>
      ) : null}
      <SelectTriggerCopy
        parts={options.triggerPartClassNames}
        label={options.triggerLabel}
        selected={props.selectedOption}
        placeholder={props.resolvedPlaceholder}
        showDescription={options.showTriggerDescription !== false}
      />
      {options.showChevron !== false ? (
        <SelectChevron parts={options.triggerPartClassNames} open={open} />
      ) : null}
    </button>
  );
}

function selectInteraction({
  disabled = false,
  busy = false,
  stayOpenWhileBusy = false,
}: KeikoSelectProps): {
  readonly disabled: boolean;
  readonly busy: boolean;
  readonly stayOpenWhileBusy: boolean;
  readonly locks: boolean;
} {
  return {
    disabled,
    busy,
    stayOpenWhileBusy,
    locks: stayOpenWhileBusy ? disabled : busy,
  };
}

function menuLayout({
  attached = true,
  menuPlacement = "auto",
  showMenuHeader = true,
}: KeikoSelectProps): Required<
  Pick<KeikoSelectProps, "attached" | "menuPlacement" | "showMenuHeader">
> {
  return { attached, menuPlacement, showMenuHeader };
}

export default function KeikoSelect(props: KeikoSelectProps): ReactNode {
  const {
    value,
    sections,
    onValueChange,
    onRemoveOption,
    onOpen,
    menuStatus,
    placeholder,
    ariaLabel,
    menuClassName,
    menuTitle,
    menuCountLabel,
    menuMinWidth,
    menuPopoverMinWidth,
    menuPopoverMaxHeight,
    searchPlaceholder,
    searchEmptyLabel,
  } = props;
  const t = useTranslate();
  const { attached, menuPlacement, showMenuHeader } = menuLayout(props);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  useImperativeHandle(
    props.openRef,
    () => (): void => {
      const trigger = triggerRef.current;
      if (trigger === null || trigger.disabled) return;
      trigger.focus();
      if (trigger.getAttribute("aria-expanded") !== "true") trigger.click();
    },
    [],
  );
  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const menuId = useId();
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [position, setPosition] = useState<MenuPosition | null>(null);
  const [openUp, setOpenUp] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  const visibleSections = useMemo<readonly KeikoSelectSection[]>(
    () => searchSections(sections, searchQuery),
    [searchQuery, sections],
  );

  const flatOptions = useMemo<readonly FlatOption[]>(
    () =>
      visibleSections.flatMap((section, sectionIndex) =>
        section.options.map((option, optionIndex) => ({
          ...option,
          key: `${section.label ?? "section"}-${sectionIndex.toString()}-${option.value}-${optionIndex.toString()}`,
          sectionLabel: section.label,
          choice: section.choice,
        })),
      ),
    [visibleSections],
  );

  const selectedIndex = flatOptions.findIndex(
    (option) => option.choice === undefined && option.value === value,
  );
  // Without a main choice the menu opens on what the second choice has, never on another value.
  const openingIndex =
    selectedIndex >= 0
      ? selectedIndex
      : flatOptions.findIndex((option) => option.choice?.value === option.value);
  const selectedOption = sections
    .filter((section) => section.choice === undefined)
    .flatMap((section) => section.options)
    .find((option) => option.value === value);
  const resolvedPlaceholder = placeholder ?? t("select.placeholder");
  const menuLabel = menuTitle ?? ariaLabel ?? resolvedPlaceholder;

  // Stable, so it doubles as the listener that closes this menu when another select opens.
  const closeMenu = useCallback((): void => {
    setOpen(false);
    setActiveIndex(-1);
    setSearchQuery("");
  }, []);

  // A wait closes an open menu, which would still commit a choice. A menu that outlasts waits
  // stays usable and closes only for a lock. Other menus keep theirs through `disabled`: some
  // turn disabled from their own opening (the chat's grounding picker, while it refreshes).
  const { disabled, busy, stayOpenWhileBusy, locks } = selectInteraction(props);
  useEffect(() => {
    if (!locks) return;
    const focusInMenu = menuRef.current?.contains(document.activeElement) === true;
    closeMenu();
    // The menu unmounts with the focus inside it: the trigger keeps it, as on every close.
    if (focusInMenu) triggerRef.current?.focus();
  }, [locks, closeMenu]);

  const openMenu = (preferredIndex?: number): void => {
    if (disabled || busy || flatOptions.length === 0) return;
    const fallbackIndex = resolveOpenMenuIndex(flatOptions, preferredIndex, openingIndex);
    window.dispatchEvent(new Event(SELECT_OPEN_EVENT));
    setOpen(true);
    setActiveIndex(fallbackIndex);
    setSearchQuery("");
    onOpen?.();
  };

  useEffect(() => {
    window.addEventListener(SELECT_OPEN_EVENT, closeMenu);
    return (): void => {
      window.removeEventListener(SELECT_OPEN_EVENT, closeMenu);
    };
  }, [closeMenu]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (
        (triggerRef.current !== null &&
          target instanceof Node &&
          triggerRef.current.contains(target)) ||
        (menuRef.current !== null && target instanceof Node && menuRef.current.contains(target))
      ) {
        return;
      }
      closeMenu();
    };
    const onWindowBlur = (): void => closeMenu();
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [closeMenu, open]);

  useLayoutEffect(() => {
    if (!open || triggerRef.current === null) return;
    const sizing: MenuSizing = {
      menuMinWidth,
      menuPopoverMinWidth,
      menuPopoverMaxHeight,
      chromeReserve: (showMenuHeader ? 50 : 0) + (searchPlaceholder === undefined ? 0 : 46) + 2,
    };
    const updatePosition = (): void => {
      const trigger = triggerRef.current;
      if (trigger === null) return;
      const rect = trigger.getBoundingClientRect();
      const width = menuWidth(rect, sizing);
      const menuAttached = attached && Math.abs(width - rect.width) < 1;
      const geometry = viewportOverlayPosition({
        anchor: rect,
        width,
        height: (sizing.menuPopoverMaxHeight ?? 380) + sizing.chromeReserve,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        gap: menuAttached ? -1 : 6,
        preferUp: menuPlacement === "up",
        bounds: upwardMenuBounds(trigger, menuPlacement),
      });
      setOpenUp(geometry.openUp);
      const maxHeight = Math.max(0, geometry.maxHeight - sizing.chromeReserve);
      const computed = window.getComputedStyle(trigger);
      setPosition({
        left: geometry.left,
        width: menuPlacement === "up" ? geometry.width : width,
        top: geometry.top,
        optionHeight: Math.max(28, Math.min(rect.height, 30)),
        maxHeight,
        openUp: geometry.openUp,
        attached: menuAttached,
        fontFamily: computed.fontFamily,
        fontSize: computed.fontSize,
        fontWeight: computed.fontWeight,
        letterSpacing: computed.letterSpacing,
        lineHeight: computed.lineHeight,
      });
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [
    open,
    attached,
    menuMinWidth,
    menuPopoverMinWidth,
    menuPopoverMaxHeight,
    menuPlacement,
    searchPlaceholder,
    showMenuHeader,
  ]);

  useLayoutEffect(() => {
    if (
      !open ||
      position === null ||
      !position.openUp ||
      triggerRef.current === null ||
      menuRef.current === null
    ) {
      return;
    }
    const triggerRect = triggerRef.current.getBoundingClientRect();
    const menuRect = menuRef.current.getBoundingClientRect();
    if (menuRect.height <= 0) return;
    const viewportPadding = 16;
    const menuGap = position.attached ? -1 : 6;
    const nextTop = Math.max(viewportPadding, triggerRect.top - menuRect.height - menuGap);
    if (Math.abs(nextTop - position.top) < 0.5) return;
    setPosition((current) => (current === null ? current : { ...current, top: nextTop }));
  }, [open, position, flatOptions.length, menuStatus]);

  const menuReady = open && position !== null;
  useEffect(() => {
    if (!menuReady) return;
    if (searchPlaceholder !== undefined) searchRef.current?.focus();
  }, [menuReady, searchPlaceholder]);

  useEffect(() => {
    if (!menuReady) return;
    if (activeIndex < 0) return;
    if (searchPlaceholder !== undefined && document.activeElement === searchRef.current) return;
    optionRefs.current[activeIndex]?.focus();
    optionRefs.current[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [menuReady, activeIndex, searchPlaceholder]);

  function commit(next: FlatOption): void {
    if (next.disabled) return;
    (next.choice?.onValueChange ?? onValueChange)(next.value);
    closeMenu();
    triggerRef.current?.focus();
  }

  const removeOption = optionRemoval(onRemoveOption, () => {
    closeMenu();
    triggerRef.current?.focus();
  });

  // An open menu owns Escape wherever focus sits in it — the trigger, the search box or an option:
  // it closes the menu, and the key must not also clear the workspace's window selection or dismiss
  // an enclosing dialog (the workspace's Escape shortcut stops propagation once it acts). Which
  // surface stays open is a changed product runtime behaviour with no other trace, so every call
  // here — always a genuinely open menu, since each caller is only reachable while `open` is true —
  // reports body-free evidence of the dismissal (PR #3625 review).
  function consumeEscape(
    focus: ClientSelectDismissalFocus,
    event: ReactKeyboardEvent<HTMLElement>,
  ): void {
    event.preventDefault();
    event.stopPropagation();
    closeMenu();
    triggerRef.current?.focus();
    reportClientDiagnostic(`[keiko] select menu dismissed by Escape (focus=${focus})`, {
      kind: "other",
      selectDismissal: { reason: "escape", focus },
    });
  }

  function onTriggerEscape(event: ReactKeyboardEvent<HTMLButtonElement>): void {
    if (open && event.key === "Escape") consumeEscape("trigger", event);
  }

  function onTriggerKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>): void {
    if (disabled || busy) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      openMenu(openingIndex >= 0 ? openingIndex : firstEnabledIndex(flatOptions));
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (open) closeMenu();
      else openMenu();
    }
  }

  function captureMenuEscape(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (event.key !== "Escape") return;
    const target = event.target;
    if (target === searchRef.current) {
      consumeEscape("search", event);
      return;
    }
    if (target instanceof Element && target.closest('[role="option"]') !== null) {
      consumeEscape("option", event);
      return;
    }
    consumeEscape("menu", event);
  }

  function onOptionKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, index: number): void {
    if (event.key === "Tab") {
      // Consume Tab and restore the trigger so modal focus containment and the
      // select's existing dismissal behavior remain stable (mirrors Escape/commit).
      event.preventDefault();
      closeMenu();
      triggerRef.current?.focus();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex(nextEnabledIndex(flatOptions, index, 1));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex(nextEnabledIndex(flatOptions, index, -1));
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      setActiveIndex(firstEnabledIndex(flatOptions));
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      setActiveIndex(nextEnabledIndex(flatOptions, 0, -1));
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const option = flatOptions[index];
      if (option !== undefined) commit(option);
    }
  }

  function onSearchKeyDown(event: ReactKeyboardEvent<HTMLInputElement>): void {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      const firstIndex = firstEnabledIndex(flatOptions);
      setActiveIndex(firstIndex);
      optionRefs.current[firstIndex]?.focus();
    } else if (event.key === "Enter") {
      event.preventDefault();
      const first = flatOptions[firstEnabledIndex(flatOptions)];
      if (first !== undefined) commit(first);
    }
  }

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        closeMenu();
        triggerRef.current?.focus();
        return;
      }
      if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
        if (isTextEntryTarget(event.target)) return;
        const query = event.key.toLowerCase();
        const start = resolveTypeaheadStartIndex(activeIndex, openingIndex);
        const matchIndex = findTypeaheadIndex(flatOptions, start, query);
        if (matchIndex !== -1) setActiveIndex(matchIndex);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, activeIndex, closeMenu, flatOptions, openingIndex]);

  const noChoices = !open && flatOptions.length === 0;
  const popup = menuReady ? (
    <KeikoSelectMenu
      activeIndex={activeIndex}
      ariaLabel={ariaLabel}
      flatOptions={flatOptions}
      status={menuStatus}
      announces={stayOpenWhileBusy}
      menuClassName={menuClassName}
      menuCountLabel={menuCountLabel}
      menuId={menuId}
      menuLabel={menuLabel}
      menuRef={menuRef}
      menuTitle={menuTitle}
      onCommit={commit}
      onKeyDownCapture={captureMenuEscape}
      onOptionKeyDown={withOptionRemoval(onOptionKeyDown, flatOptions, removeOption)}
      onRemove={removeOption}
      placeholder={placeholder}
      portalRoot={selectPortalRoot(triggerRef.current)}
      position={position}
      selectedIndex={selectedIndex}
      sections={visibleSections}
      search={
        searchPlaceholder === undefined
          ? undefined
          : {
              placeholder: searchPlaceholder,
              query: searchQuery,
              emptyLabel: searchEmptyLabel,
              inputRef: searchRef,
              onChange: (next): void => {
                setSearchQuery(next);
                setActiveIndex(firstEnabledSearchMatch(sections, next));
              },
              onKeyDown: onSearchKeyDown,
            }
      }
      setOptionRef={(optionIndex, element) => {
        optionRefs.current[optionIndex] = element;
      }}
      showMenuHeader={showMenuHeader}
    />
  ) : null;

  return (
    <>
      <SelectTrigger
        options={props}
        triggerRef={triggerRef}
        menuId={menuId}
        open={open}
        openUp={openUp}
        position={position}
        noChoices={noChoices}
        busy={busy}
        disabled={disabled}
        selectedOption={selectedOption}
        resolvedPlaceholder={resolvedPlaceholder}
        toggle={open ? closeMenu : (): void => openMenu()}
        onTriggerKeyDown={onTriggerKeyDown}
        onEscape={onTriggerEscape}
      />
      {popup}
    </>
  );
}
