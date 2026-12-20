"use client";
// Secondary actions behind a single "⋯" button: a card or row keeps one visible action and moves
// the rest here (Knowledge Pod cards, Settings → Models rows; design-system/settings-models.html).

import {
  useEffect,
  useId,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import { Icons } from "../../Icons";
import { Button } from "./Button";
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
  return (
    <div
      ref={menu}
      id={id}
      role="menu"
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
  readonly setOpen: Dispatch<SetStateAction<boolean>>;
  readonly root: RefObject<HTMLDivElement | null>;
  readonly trigger: RefObject<HTMLButtonElement | null>;
  readonly menu: RefObject<HTMLDivElement | null>;
  readonly close: () => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
} {
  const id = useId();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const menu = useRef<HTMLDivElement | null>(null);
  const close = useRef((): void => setOpen(false)).current;
  useOutsideClose(open, root, close);
  useEffect(() => {
    if (open) menuItems(menu.current)[0]?.focus();
  }, [open]);
  const onKeyDown = useMenuKeys(menu, trigger, close);
  return { id, open, setOpen, root, trigger, menu, close, onKeyDown };
}

/** The row menu. It has one size, the small control, so it never makes its row taller. */
export function ActionsMenu({
  label,
  items,
  disabled,
  testId,
  trigger: triggerContent,
  triggerClassName,
}: {
  readonly label: string;
  readonly items: readonly ActionsMenuItem[];
  readonly disabled: boolean;
  readonly testId?: string;
  /** Visible trigger content (the "Add documents" menu); the default is the quiet "⋯" button. */
  readonly trigger?: ReactNode;
  readonly triggerClassName?: string;
}): ReactNode {
  const { id, open, setOpen, root, trigger, menu, close, onKeyDown } = useActionsMenuState();
  const list = open ? (
    <MenuList
      id={id}
      label={label}
      items={items}
      menu={menu}
      onKeyDown={onKeyDown}
      close={close}
      trigger={trigger}
    />
  ) : null;
  return (
    <div ref={root} className={styles.cmpActionsMenu}>
      <MenuTrigger
        trigger={trigger}
        content={triggerContent}
        className={triggerClassName}
        label={label}
        open={open}
        controls={open ? id : undefined}
        disabled={disabled}
        testId={testId}
        onToggle={() => setOpen((value) => !value)}
      />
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
  readonly testId: string | undefined;
  readonly onToggle: () => void;
}

// The quiet "⋯" button by default; a menu with visible trigger content gets a plain button.
function MenuTrigger({
  content,
  className,
  ...props
}: TriggerProps & {
  readonly content: ReactNode | undefined;
  readonly className: string | undefined;
}): ReactNode {
  if (content === undefined) return <DotsTrigger {...props} />;
  return (
    <button
      ref={props.trigger}
      type="button"
      className={className}
      aria-haspopup="menu"
      aria-expanded={props.open}
      aria-controls={props.controls}
      disabled={props.disabled}
      data-testid={props.testId}
      onClick={props.onToggle}
    >
      {content}
    </button>
  );
}

function DotsTrigger({
  trigger,
  label,
  open,
  controls,
  disabled,
  testId,
  onToggle,
}: TriggerProps): ReactNode {
  return (
    <Button
      ref={trigger}
      variant="ghost"
      size="sm"
      iconOnly
      aria-label={label}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-controls={controls}
      disabled={disabled}
      data-testid={testId}
      onClick={onToggle}
    >
      <DotsIcon size={16} />
    </Button>
  );
}
