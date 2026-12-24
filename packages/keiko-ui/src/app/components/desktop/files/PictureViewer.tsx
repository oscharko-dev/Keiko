"use client";

import { useEffect, useEffectEvent, useRef, useState, type ReactNode, type RefObject } from "react";
import { formatBytes } from "@/lib/format";
import { useLocale, type Locale } from "@/lib/i18n";
import { Icons } from "../Icons";
import { VIEWER_SCROLL_REGION, ViewerDialog, viewerActionClassName } from "../modals/ViewerDialog";
import { FileTypeIcon } from "./FileTypeIcon";
import styles from "./fileCard.module.css";
import type { ShownFile } from "./file-model";
import { useFileText, type FileTranslate } from "./file-text";
import { usePicture, type Picture } from "./usePicture";

const OriginalIcon = Icons.maximize;
const FitIcon = Icons.restore;
const DownloadIcon = Icons.download;
const NextIcon = Icons.chevronR;

export interface PictureViewerProps {
  readonly pictures: readonly ShownFile[];
  readonly shown: ShownFile;
  readonly onShow: (id: string) => void;
  readonly onClose: () => void;
}

interface Pixels {
  readonly id: string;
  readonly width: number;
  readonly height: number;
}

function ViewerActions({
  t,
  url,
  name,
  original,
  onOriginal,
  onStep,
}: {
  readonly t: FileTranslate;
  readonly url: string | undefined;
  readonly name: string;
  readonly original: boolean;
  readonly onOriginal: () => void;
  readonly onStep: ((by: -1 | 1) => void) | undefined;
}): ReactNode {
  const size = t(original ? "view.fit" : "view.original");
  return (
    <>
      {onStep === undefined ? null : (
        <>
          <ViewerAction label={t("view.previous")} onClick={() => onStep(-1)}>
            <span className={styles.cmpPictureBack}>
              <NextIcon size={18} />
            </span>
          </ViewerAction>
          <ViewerAction label={t("view.next")} onClick={() => onStep(1)}>
            <NextIcon size={18} />
          </ViewerAction>
        </>
      )}
      {url === undefined ? null : (
        <>
          <ViewerAction label={size} onClick={onOriginal}>
            {original ? <FitIcon size={18} /> : <OriginalIcon size={18} />}
          </ViewerAction>
          <a
            className={viewerActionClassName}
            href={url}
            download={name}
            aria-label={t("view.download")}
            title={t("view.download")}
          >
            <DownloadIcon size={18} />
          </a>
        </>
      )}
    </>
  );
}

function ViewerAction({
  label,
  onClick,
  children,
}: {
  readonly label: string;
  readonly onClick: () => void;
  readonly children: ReactNode;
}): ReactNode {
  return (
    <button
      type="button"
      className={viewerActionClassName}
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

const ARROWS: Readonly<Record<string, readonly [x: -1 | 0 | 1, y: -1 | 0 | 1]>> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};
const SCROLL_STEP_PX = 40;

// An arrow key pressed alone; with a modifier it belongs to the browser.
function arrowOf(event: KeyboardEvent): (typeof ARROWS)[string] | undefined {
  const { altKey, ctrlKey, metaKey, shiftKey, defaultPrevented } = event;
  return [altKey, ctrlKey, metaKey, shiftKey, defaultPrevented].includes(true)
    ? undefined
    : ARROWS[event.key];
}

/**
 * The arrow keys of the whole view, wherever its focus stands: they go to the next picture, and at
 * the original size they scroll.
 */
function useViewArrows(
  stage: RefObject<HTMLElement | null>,
  original: boolean,
  onStep: ((by: -1 | 1) => void) | undefined,
): void {
  const press = useEffectEvent((event: KeyboardEvent): void => {
    const [x, y] = arrowOf(event) ?? [0, 0];
    if (original) {
      // The focused stage scrolls by itself.
      if (stage.current === document.activeElement || (x === 0 && y === 0)) return;
      stage.current?.scrollBy({ left: x * SCROLL_STEP_PX, top: y * SCROLL_STEP_PX });
    } else {
      if (x === 0 || onStep === undefined) return;
      onStep(x);
    }
    event.preventDefault();
  });
  useEffect(() => {
    const listen = (event: KeyboardEvent): void => {
      press(event);
    };
    document.addEventListener("keydown", listen);
    return (): void => {
      document.removeEventListener("keydown", listen);
    };
  }, []);
}

function pictureFacts(
  { pictures, shown }: Pick<PictureViewerProps, "pictures" | "shown">,
  pixels: Pixels | undefined,
  t: FileTranslate,
  locale: Locale,
): string {
  const place = pictures.findIndex(({ id }) => id === shown.id) + 1;
  const count = pictures.length;
  const facts = [t("picture.unnamed")];
  if (pixels?.id === shown.id)
    facts.push(`${pixels.width.toString()} × ${pixels.height.toString()}`);
  if (shown.sizeBytes !== undefined) facts.push(formatBytes(shown.sizeBytes, locale));
  if (count > 1) facts.push(t("view.place", { index: place.toString(), count: count.toString() }));
  return facts.join(" · ");
}

/** What stands in the picture's place: it is gone, or it can be read again. */
function PictureMissing({
  picture,
  onRetry,
}: {
  readonly picture: Picture;
  readonly onRetry: () => void;
}): ReactNode {
  const t = useFileText();
  if (!picture.gone && !picture.unread) return null;
  return (
    <div className={styles.cmpPictureGone}>
      <FileTypeIcon name="image.png" size={40} quiet />
      <p>{t(picture.unread ? "picture.unread" : "picture.gone")}</p>
      {picture.unread ? (
        <button type="button" className={styles.cmpPictureRetry} onClick={onRetry}>
          {t("picture.retry")}
        </button>
      ) : null}
    </div>
  );
}

function PictureStage({
  name,
  picture,
  original,
  stage,
  onPixels,
}: {
  readonly name: string;
  readonly picture: Picture;
  readonly original: boolean;
  readonly stage: RefObject<HTMLDivElement | null>;
  readonly onPixels: (image: HTMLImageElement) => void;
}): ReactNode {
  const { url, failed } = picture;
  return (
    <div // NOSONAR typescript:S6819 -- a focusable scroll region, a fieldset would bring form semantics.
      {...VIEWER_SCROLL_REGION}
      ref={stage}
      className={styles.cmpPictureStage}
      data-original={original ? "true" : undefined}
      role="group"
      aria-label={name}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scroll region needs the keyboard
      tabIndex={0}
    >
      <PictureMissing
        picture={picture}
        onRetry={() => {
          // The pressed button goes away while the picture loads; the stage keeps the focus.
          stage.current?.focus();
          picture.retry();
        }}
      />
      {url === undefined ? null : (
        // eslint-disable-next-line @next/next/no-img-element -- an object URL or a same-origin read
        <img
          key={url}
          src={url}
          alt={name}
          onError={failed}
          onLoad={({ currentTarget }) => {
            onPixels(currentTarget);
          }}
        />
      )}
    </div>
  );
}

/**
 * A picture shown large in the product's one viewer: fitted to the window first, every pixel on
 * request. With several pictures the arrow keys and the two header buttons go round them; at the
 * original size the arrow keys scroll the picture instead.
 */
export function PictureViewer(props: PictureViewerProps): ReactNode {
  const { pictures, shown, onShow, onClose } = props;
  const t = useFileText();
  const locale = useLocale();
  const picture = usePicture(shown);
  const [original, setOriginal] = useState(false);
  const [pixels, setPixels] = useState<Pixels>();
  const name = shown.name ?? t("picture.unnamed");
  const step = (by: -1 | 1): void => {
    const index = pictures.indexOf(shown) + by + pictures.length;
    const next = pictures[index % pictures.length];
    setOriginal(false);
    if (next !== undefined) onShow(next.id);
  };
  const onStep = pictures.length > 1 ? step : undefined;
  const stage = useRef<HTMLDivElement>(null);
  useViewArrows(stage, original, onStep);
  return (
    <ViewerDialog
      title={name}
      icon={<FileTypeIcon name="image.png" size={20} />}
      meta={<span aria-live="polite">{pictureFacts(props, pixels, t, locale)}</span>}
      actions={
        <ViewerActions
          t={t}
          url={picture.url}
          name={name}
          original={original}
          onOriginal={() => {
            setOriginal((current) => !current);
          }}
          onStep={onStep}
        />
      }
      closeLabel={t("view.close")}
      onClose={onClose}
      testId="picture-viewer"
    >
      <PictureStage
        name={name}
        picture={picture}
        original={original}
        stage={stage}
        onPixels={({ naturalWidth: width, naturalHeight: height }) => {
          setPixels({ id: shown.id, width, height });
        }}
      />
    </ViewerDialog>
  );
}
