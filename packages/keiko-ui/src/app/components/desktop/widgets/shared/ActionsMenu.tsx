"use client";
// Secondary actions behind a single "⋯" button: a card or row keeps one visible action and moves
// the rest here (Knowledge Pod cards, Settings → Models rows; design-system/settings-models.html).

import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Icons } from "../../Icons";
import { Button, type ButtonProps } from "./Button";
import styles from "./ActionsMenu.module.css";

const DotsIcon = Icons.dots;

export interface ActionsMenuItem {
  readonly key: string;
  readonly label: string;
  readonly ariaLabel?: string;
  readonly danger?: boolean;
  readonly testId?: string;
  /** A kind's mark, shown before the label (the Create pod menu). */
  readonly icon?: ReactNode;
  /** One line on what the item is for, or why it cannot be chosen yet. */
  readonly description?: string;
  /** Stays focusable and says why through its description; choosing it does nothing. */
  readonly disabled?: boolean;
  readonly onSelect: () => void;
}

function menuItems(menu: HTMLElement | null): HTMLButtonElement[] {
  return Array.from(menu?.querySelectorAll<HTMLButtonElement>("[role='menuitem']") ?? []);
}

function nextIndex(key: string, current: number, count: number): number | undefined {
  if (key === "ArrowDown") return (current + 1) % count;
  if (key === "ArrowUp") return (current - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return undefined;
}

/** The room inside a window's border, in measured pixels, and the workspace zoom behind them. */
function innerRoom(frame: HTMLElement): { left: number; width: number; zoom: number } {
  const bounds = frame.getBoundingClientRect();
  const zoom = frame.offsetWidth > 0 ? bounds.width / frame.offsetWidth : 1;
  const width = frame.clientWidth > 0 ? frame.clientWidth * zoom : bounds.width;
  return { left: bounds.left + frame.clientLeft * zoom, width, zoom };
}

/**
 * The list hangs from the trigger's end. A header that wraps on a narrow window can leave the trigger
 * near the start edge, where the list would reach past the window and lie under the left rail: it
 * then hangs from the trigger's start instead.
 */
function useListSide(menu: RefObject<HTMLDivElement | null>): "start" | "end" {
  const [side, setSide] = useState<"start" | "end">("end");
  useLayoutEffect(() => {
    const list = menu.current;
    const frame = list?.closest<HTMLElement>(".window");
    const anchor = list?.parentElement;
    if (!list || !anchor || !frame) return;
    const fit = (): void => {
      const room = innerRoom(frame);
      if (room.width <= 0) return;
      const end = room.left + room.width;
      list.style.setProperty("--actions-frame", `${room.width / room.zoom}px`);
      const trigger = anchor.getBoundingClientRect();
      const width = list.getBoundingClientRect().width;
      const start = trigger.right - width < room.left && trigger.left + width <= end;
      setSide(start ? "start" : "end");
      // A wrapped trigger can leave too little room on either side. Slide only the excess.
      const left = start ? trigger.left : trigger.right - width;
      const clamped = Math.max(room.left, Math.min(left, end - width));
      list.style.translate = `${(clamped - left) / room.zoom}px`;
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fit);
    observer.observe(frame);
    observer.observe(list);
    return (): void => observer.disconnect();
  }, [menu]);
  return side;
}

function useOutsideClose(
  open: boolean,
  root: RefObject<HTMLElement | null>,
  close: () => void,
): void {
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (!(event.target instanceof Node) || root.current?.contains(event.target) !== true) close();
    };
    document.addEventListener("pointerdown", onPointerDown);
    return (): void => document.removeEventListener("pointerdown", onPointerDown);
  }, [open, root, close]);
}

function useMenuKeys(
  menu: RefObject<HTMLDivElement | null>,
  trigger: RefObject<HTMLButtonElement | null>,
  close: () => void,
): (event: KeyboardEvent<HTMLDivElement>) => void {
  return (event) => {
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") event.preventDefault();
      close();
      trigger.current?.focus();
      return;
    }
    const buttons = menuItems(menu.current);
    const active = document.activeElement;
    const current = active instanceof HTMLButtonElement ? buttons.indexOf(active) : -1;
    const target = nextIndex(event.key, current, buttons.length);
    if (target === undefined) return;
    event.preventDefault();
    buttons[target]?.focus();
  };
}

function MenuItem({
  item,
  close,
  trigger,
}: {
  readonly item: ActionsMenuItem;
  readonly close: () => void;
  readonly trigger: RefObject<HTMLButtonElement | null>;
}): ReactNode {
  const rich = item.icon !== undefined || item.description !== undefined;
  return (
    <button
      type="button"
      role="menuitem"
      aria-label={item.ariaLabel}
      aria-disabled={item.disabled === true ? "true" : undefined}
      data-testid={item.testId}
      tabIndex={-1}
      className={
        rich
          ? `${styles.cmpActionsMenuItem} ${styles.cmpActionsMenuItemRich}`
          : styles.cmpActionsMenuItem
      }
      data-danger={item.danger === true ? "true" : undefined}
      onClick={() => {
        if (item.disabled === true) return;
        close();
        trigger.current?.focus();
        item.onSelect();
      }}
    >
      {item.icon === undefined ? null : (
        <span className={styles.cmpActionsMenuItemIcon} aria-hidden="true">
          {item.icon}
        </span>
      )}
      {rich ? (
        <span className={styles.cmpActionsMenuItemText}>
          <span>{item.label}</span>
          {item.description === undefined ? null : <small>{item.description}</small>}
        </span>
      ) : (
        item.label
      )}
    </button>
  );
}

function MenuList({
  id,
  label,
  items,
  menu,
  onKeyDown,
  close,
  trigger,
}: {
  readonly id: string;
  readonly label: string;
  readonly items: readonly ActionsMenuItem[];
  readonly menu: RefObject<HTMLDivElement | null>;
  readonly onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  readonly close: () => void;
  readonly trigger: RefObject<HTMLButtonElement | null>;
}): ReactNode {
  const side = useListSide(menu);
  return (
    <div
      ref={menu}
      id={id}
      role="menu"
      data-side={side}
      aria-label={label}
      tabIndex={-1}
      className={styles.cmpActionsMenuList}
      onKeyDown={onKeyDown}
    >
      {items.map((item) => (
        <MenuItem key={item.key} item={item} close={close} trigger={trigger} />
      ))}
    </div>
  );
}

function useActionsMenuState(): {
  readonly id: string;
  readonly open: boolean;
  readonly show: (index: number) => void;
  readonly root: RefObject<HTMLDivElement | null>;
  readonly trigger: RefObject<HTMLButtonElement | null>;
  readonly menu: RefObject<HTMLDivElement | null>;
  readonly close: () => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
} {
  const id = useId();
  const [initialIndex, setInitialIndex] = useState<number | null>(null);
  const show = setInitialIndex;
  const open = initialIndex !== null;
  const root = useRef<HTMLDivElement | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const menu = useRef<HTMLDivElement | null>(null);
  const close = useRef((): void => show(null)).current;
  useOutsideClose(open, root, close);
  useEffect(() => {
    if (initialIndex !== null) menuItems(menu.current).at(initialIndex)?.focus();
  }, [initialIndex]);
  const onKeyDown = useMenuKeys(menu, trigger, close);
  return { id, open, show, root, trigger, menu, close, onKeyDown };
}

export interface ActionsMenuCount {
  readonly value: number;
  readonly description: string;
}

// Beside the trigger, not inside it: text inside would join its accessible name (WCAG 2.5.3).
function menuBadge(
  menuId: string,
  count: ActionsMenuCount | undefined,
): { readonly describedBy: string | undefined; readonly mark: ReactNode } {
  if (count === undefined || count.value <= 0) return { describedBy: undefined, mark: null };
  const id = `${menuId}-count`;
  return {
    describedBy: id,
    mark: (
      <>
        <span className={styles.cmpActionsMenuCount} aria-hidden="true">
          {count.value}
        </span>
        <span id={id} className="sr-only">
          {count.description}
        </span>
      </>
    ),
  };
}

interface ActionsMenuProps {
  readonly label: string;
  readonly items: readonly ActionsMenuItem[];
  readonly disabled: boolean;
  /** What was chosen here is under way: the trigger opens nothing and keeps the focus (Button). */
  readonly working?: boolean;
  readonly testId?: string;
  /** Visible trigger content (the "Add documents" menu); the default is the quiet "⋯" button. */
  readonly trigger?: ReactNode;
  readonly triggerClassName?: string | undefined;
  /** Opts a visible trigger into the shared Button styles. */
  readonly triggerVariant?: ButtonProps["variant"];
  /** Match the neighbouring controls when the menu sits in a page header. */
  readonly dotsSize?: ButtonProps["size"];
  /** How much waits behind the menu, shown on the "⋯" trigger; the description says what. */
  readonly count?: ActionsMenuCount | undefined;
}

/** The row menu defaults to the small control so it never makes a compact row taller. */
export function ActionsMenu({
  label,
  items,
  disabled,
  working = false,
  testId,
  trigger: triggerContent,
  triggerClassName,
  triggerVariant,
  dotsSize,
  count,
}: ActionsMenuProps): ReactNode {
  const { id, open, show, root, trigger, menu, close, onKeyDown } = useActionsMenuState();
  const openWithArrow = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (disabled || working || open) return;
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    show(event.key === "ArrowUp" ? -1 : 0);
  };
  const badge = menuBadge(id, count);
  const list = open ? (
    <MenuList {...{ id, label, items, menu, onKeyDown, close, trigger }} />
  ) : null;
  return (
    <div ref={root} className={styles.cmpActionsMenu}>
      <MenuTrigger
        trigger={trigger}
        content={triggerContent}
        className={triggerClassName}
        variant={triggerVariant}
        dotsSize={dotsSize}
        label={label}
        open={open}
        controls={open ? id : undefined}
        disabled={disabled}
        working={working}
        testId={testId}
        onKeyDown={openWithArrow}
        onToggle={() => (open || working ? close() : show(0))}
        describedBy={badge.describedBy}
      />
      {badge.mark}
      {list}
    </div>
  );
}

interface TriggerProps {
  readonly trigger: RefObject<HTMLButtonElement | null>;
  readonly label: string;
  readonly open: boolean;
  readonly controls: string | undefined;
  readonly disabled: boolean;
  readonly working: boolean;
  readonly testId: string | undefined;
  readonly onToggle: () => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  readonly describedBy?: string | undefined;
}

// Visible content can participate in the Button system while existing custom triggers keep their
// current classes. Icon-only triggers always use the compact Button.
function MenuTrigger({
  content,
  className,
  variant,
  dotsSize,
  ...props
}: TriggerProps & {
  readonly dotsSize: ButtonProps["size"];
  readonly content: ReactNode | undefined;
  readonly className: string | undefined;
  readonly variant: ButtonProps["variant"];
}): ReactNode {
  if (content === undefined) return <DotsTrigger {...props} size={dotsSize} />;
  const button = {
    ref: props.trigger,
    type: "button",
    className,
    "aria-haspopup": "menu",
    "aria-expanded": props.open,
    "aria-controls": props.controls,
    "data-testid": props.testId,
    "aria-disabled": props.working || undefined,
    "aria-busy": props.working || undefined,
    disabled: props.disabled,
    onClick: props.onToggle,
    onKeyDown: props.onKeyDown,
  } as const;
  return variant === undefined ? (
    <button {...button}>{content}</button>
  ) : (
    <Button {...button} variant={variant}>
      {content}
    </Button>
  );
}

function DotsTrigger({
  size = "sm",
  trigger,
  label,
  open,
  controls,
  disabled,
  working,
  testId,
  onToggle,
  onKeyDown,
  describedBy,
}: TriggerProps & { readonly size: ButtonProps["size"] }): ReactNode {
  return (
    <Button
      ref={trigger}
      variant="ghost"
      size={size}
      iconOnly
      aria-label={label}
      aria-describedby={describedBy}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-controls={controls}
      disabled={disabled}
      working={working}
      data-testid={testId}
      onClick={onToggle}
      onKeyDown={onKeyDown}
    >
      <DotsIcon size={16} />
    </Button>
  );
}
