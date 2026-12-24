"use client";

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { formatBytes } from "@/lib/format";
import { useLocale, type Locale } from "@/lib/i18n";
import { Icons } from "../Icons";
import { NATIVE_LIST_KEEP_PADDING_STYLE } from "../native-element-styles";
import { FileTypeIcon } from "./FileTypeIcon";
import { PictureViewer } from "./PictureViewer";
import styles from "./fileCard.module.css";
import { isPicture, type ShownFile } from "./file-model";
import { fileTypeName, useFileText } from "./file-text";
import { usePicture, type Picture } from "./usePicture";

const CloseIcon = Icons.close;

// The part of a long name that stays whole: its ending and the few letters before it.
const KEPT_END = 7;

// Letters as a person sees them: an accent or an emoji of several code points is never cut apart.
const segmenters = new Map<Locale, Intl.Segmenter>();
function lettersOf(name: string, locale: Locale): readonly string[] {
  const segmenter =
    segmenters.get(locale) ?? new Intl.Segmenter(locale, { granularity: "grapheme" });
  segmenters.set(locale, segmenter);
  return Array.from(segmenter.segment(name), ({ segment }) => segment);
}

/** A name cut in the middle, so its ending stays readable; the whole name is its title. */
export function FileName({ name }: { readonly name: string }): ReactNode {
  const letters = lettersOf(name, useLocale());
  const cut = letters.length - KEPT_END;
  if (cut <= 0) return <span className={styles.cmpFileName}>{name}</span>;
  return (
    <span className={styles.cmpFileName} title={name}>
      <span className="sr-only">{name}</span>
      <span className={styles.cmpFileNameShown} aria-hidden="true">
        <span>{letters.slice(0, cut).join("")}</span>
        <span>{letters.slice(cut).join("")}</span>
      </span>
    </span>
  );
}

function FileFacts({ file, name }: { readonly file: ShownFile; readonly name: string }): ReactNode {
  const t = useFileText();
  const locale = useLocale();
  if (file.reading === true)
    return (
      <span className={styles.cmpFileFacts}>
        <span className={styles.cmpFileReading} aria-hidden="true" />
        {t("card.reading")}
      </span>
    );
  if (file.shortened === true)
    return (
      <span className={styles.cmpFileFacts} title={t("card.shortenedHint")}>
        {t("card.shortened")}
        <span className="sr-only">. {t("card.shortenedHint")}</span>
      </span>
    );
  const size = file.sizeBytes === undefined ? "" : formatBytes(file.sizeBytes, locale);
  const type = file.kind === "image" ? t("picture.unnamed") : fileTypeName(name, locale);
  return (
    <span className={styles.cmpFileFacts}>
      {[type, size].filter((part) => part !== "").join(" · ")}
    </span>
  );
}

function PictureWell({
  file,
  name,
  onOpen,
}: {
  readonly file: ShownFile;
  readonly name: string;
  readonly onOpen: () => void;
}): ReactNode {
  const t = useFileText();
  const { url, failed } = usePicture(file);
  if (url === undefined) return <TypeWell name={name} image />;
  return (
    <button
      type="button"
      className={`${styles.cmpFileWell ?? ""} ${styles.cmpFileWellPicture ?? ""}`}
      aria-label={t("picture.open", { name })}
      title={t("picture.open", { name })}
      onClick={onOpen}
    >
      {/* An object URL or a same-origin read; the optimizer has nothing to do here. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={url} alt="" width={40} height={40} onError={failed} />
    </button>
  );
}

function TypeWell({
  name,
  image = false,
}: {
  readonly name: string;
  readonly image?: boolean;
}): ReactNode {
  return (
    <span className={styles.cmpFileWell} aria-hidden="true">
      <FileTypeIcon name={image ? "image.png" : name} size={28} />
    </span>
  );
}

function FileCard({
  file,
  onOpen,
  onRemove,
}: {
  readonly file: ShownFile;
  readonly onOpen: () => void;
  readonly onRemove: ((id: string) => void) | undefined;
}): ReactNode {
  const t = useFileText();
  const name = file.name ?? t("picture.unnamed");
  return (
    <li
      className={styles.cmpFileCard}
      data-sent-as={file.asText === true ? "text" : undefined}
      aria-busy={file.reading === true ? "true" : undefined}
    >
      {isPicture(file) ? (
        <PictureWell file={file} name={name} onOpen={onOpen} />
      ) : (
        <TypeWell name={name} />
      )}
      <span className={styles.cmpFileText}>
        <FileName name={name} />
        <FileFacts file={file} name={name} />
      </span>
      {onRemove === undefined ? null : (
        <button
          type="button"
          className={styles.cmpFileRemove}
          aria-label={t("card.remove", { name })}
          title={t("card.remove", { name })}
          onClick={() => {
            onRemove(file.id);
          }}
        >
          <CloseIcon size={16} />
        </button>
      )}
    </li>
  );
}

/** The picture may still be there: the whole tile reads it again. */
function UnreadPicture({
  name,
  onRetry,
}: {
  readonly name: string;
  readonly onRetry: () => void;
}): ReactNode {
  const t = useFileText();
  return (
    <button
      type="button"
      className={styles.cmpSentPictureUnread}
      aria-label={`${name}: ${t("picture.unread")}. ${t("picture.retry")}`}
      title={name}
      onClick={onRetry}
    >
      <FileTypeIcon name="image.png" size={20} quiet />
      <span>{t("picture.unread")}</span>
      <span className={styles.cmpPictureRetry}>{t("picture.retry")}</span>
    </button>
  );
}

function SentPictureContent({
  name,
  picture,
  onOpen,
  onRetry,
}: {
  readonly name: string;
  readonly picture: Picture;
  readonly onOpen: () => void;
  readonly onRetry: () => void;
}): ReactNode {
  const t = useFileText();
  const { url, gone, unread, failed } = picture;
  if (unread) return <UnreadPicture name={name} onRetry={onRetry} />;
  if (gone)
    return (
      <>
        <FileTypeIcon name="image.png" size={20} quiet />
        <FileName name={name} />
        <span>{t("picture.gone")}</span>
      </>
    );
  if (url === undefined) return <output className="sr-only">{t("picture.loading")}</output>;
  return (
    <button
      type="button"
      aria-label={t("picture.open", { name })}
      title={t("picture.open", { name })}
      onClick={onOpen}
    >
      {/* An object URL or a same-origin read; the optimizer has nothing to do here. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={url} alt="" onError={failed} />
    </button>
  );
}

// The tile reads its picture again after the large view showed it, and a tile that kept the focus
// through a retry hands it to its new button.
function useTileFollowsPicture(
  tile: RefObject<HTMLLIElement | null>,
  { unread, url, retry }: Picture,
  viewed: boolean,
): void {
  const wasViewed = useRef(viewed);
  useEffect(() => {
    if (wasViewed.current && !viewed && unread) retry();
    wasViewed.current = viewed;
  }, [viewed, unread, retry]);
  useEffect(() => {
    if ((unread || url !== undefined) && document.activeElement === tile.current)
      tile.current?.querySelector("button")?.focus();
  }, [tile, unread, url]);
}

function SentPicture({
  file,
  viewed,
  onOpen,
}: {
  readonly file: ShownFile;
  /** Whether the large view shows this picture now. */
  readonly viewed: boolean;
  readonly onOpen: () => void;
}): ReactNode {
  const t = useFileText();
  const picture = usePicture(file);
  const tile = useRef<HTMLLIElement>(null);
  useTileFollowsPicture(tile, picture, viewed);
  return (
    <li
      ref={tile}
      tabIndex={-1}
      className={`${styles.cmpSentPicture ?? ""} ${picture.gone ? (styles.cmpSentPictureGone ?? "") : ""}`}
    >
      <SentPictureContent
        name={file.name ?? t("picture.unnamed")}
        picture={picture}
        onOpen={onOpen}
        onRetry={() => {
          // The pressed button goes away while the picture loads; the tile keeps the focus.
          tile.current?.focus();
          picture.retry();
        }}
      />
    </li>
  );
}

// The picture shown large, by its id: a file that leaves the list closes its view.
function useLargeView(files: readonly ShownFile[]): {
  readonly open: (id: string) => void;
  readonly viewedId: string | undefined;
  readonly view: ReactNode;
} {
  const [openId, setOpenId] = useState<string>();
  const pictures = files.filter(isPicture);
  const shown = pictures.find(({ id }) => id === openId);
  // A closed view stays closed, also when the same file comes back later.
  if (openId !== undefined && shown === undefined) setOpenId(undefined);
  return {
    open: setOpenId,
    viewedId: openId,
    view:
      shown === undefined ? null : (
        <PictureViewer
          pictures={pictures}
          shown={shown}
          onShow={setOpenId}
          onClose={() => {
            setOpenId(undefined);
          }}
        />
      ),
  };
}

/** Scrolls the strip to a file just added; taking one away leaves it where the person put it. */
function useNewestInView(count: number): RefObject<HTMLUListElement | null> {
  const list = useRef<HTMLUListElement>(null);
  const shown = useRef(0);
  useLayoutEffect(() => {
    if (count > shown.current && list.current !== null)
      list.current.scrollTop = list.current.scrollHeight;
    shown.current = count;
  }, [count]);
  return list;
}

/** The files added to a message that is still being written, each removable. */
export function AttachedFiles({
  files,
  onRemove,
  className = "",
}: {
  readonly files: readonly ShownFile[];
  /** Absent while the draft the files belong to may not be changed. */
  readonly onRemove: ((id: string) => void) | undefined;
  readonly className?: string | undefined;
}): ReactNode {
  const t = useFileText();
  const { open, view } = useLargeView(files);
  const list = useNewestInView(files.length);
  if (files.length === 0) return null;
  return (
    <>
      <ul
        ref={list}
        className={`${styles.cmpFiles ?? ""} ${className}`}
        style={NATIVE_LIST_KEEP_PADDING_STYLE}
        aria-label={t("list.attached")}
      >
        {files.map((file) => (
          <FileCard
            key={file.id}
            file={file}
            onRemove={onRemove}
            onOpen={() => {
              open(file.id);
            }}
          />
        ))}
      </ul>
      {view}
    </>
  );
}

/** The files a message was sent with: a row of pictures, then a card for every document. */
export function SentFiles({ files }: { readonly files: readonly ShownFile[] }): ReactNode {
  const t = useFileText();
  const { open, viewedId, view } = useLargeView(files);
  if (files.length === 0) return null;
  const pictures = files.filter(isPicture);
  const documents = files.filter((file) => !isPicture(file));
  return (
    <div // NOSONAR typescript:S6819 -- a fieldset would bring form semantics and its own box.
      role="group"
      aria-label={t("list.sent")}
      className={styles.cmpSentFiles}
    >
      {pictures.length === 0 ? null : (
        <ul className={styles.cmpFiles} style={NATIVE_LIST_KEEP_PADDING_STYLE}>
          {pictures.map((file) => (
            <SentPicture
              key={file.id}
              file={file}
              viewed={file.id === viewedId}
              onOpen={() => {
                open(file.id);
              }}
            />
          ))}
        </ul>
      )}
      {documents.length === 0 ? null : (
        <ul className={styles.cmpFiles} style={NATIVE_LIST_KEEP_PADDING_STYLE}>
          {documents.map((file) => (
            <FileCard key={file.id} file={file} onRemove={undefined} onOpen={() => undefined} />
          ))}
        </ul>
      )}
      {view}
    </div>
  );
}
