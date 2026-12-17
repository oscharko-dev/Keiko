"use client";

import { useId, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { useTranslate } from "@/lib/i18n";
import styles from "./KeikoAvatarScene.module.css";

/**
 * The places where Keiko's avatar greets a person on an empty surface. Each scene shows the avatar
 * doing the work that surface is for, so the picture explains the surface at a glance.
 */
export type KeikoAvatarSceneKind = "workspace" | "workbench";

interface SceneImage {
  readonly src: string;
  readonly srcSet: string;
  readonly width: number;
  readonly height: number;
}

// Intrinsic 1x sizes of the lossless PNGs in public/avatar/; each has a 2x sibling for sharp
// rendering on high-density screens. The width and height reserve the layout box before decode.
export const KEIKO_AVATAR_SCENE_IMAGES: Readonly<Record<KeikoAvatarSceneKind, SceneImage>> = {
  workspace: {
    src: "/avatar/keiko-avatar-whiteboard.png",
    srcSet: "/avatar/keiko-avatar-whiteboard.png 1x, /avatar/keiko-avatar-whiteboard@2x.png 2x",
    width: 320,
    height: 240,
  },
  workbench: {
    src: "/avatar/keiko-avatar-desk.png",
    srcSet: "/avatar/keiko-avatar-desk.png 1x, /avatar/keiko-avatar-desk@2x.png 2x",
    width: 208,
    height: 154,
  },
};

interface KeikoAvatarSceneBaseProps {
  readonly scene: KeikoAvatarSceneKind;
  readonly ref?: RefObject<HTMLDivElement | null>;
}

type KeikoAvatarSceneProps = KeikoAvatarSceneBaseProps &
  (
    | {
        readonly actionLabel: string;
        /** Read by assistive technology after the action's name. */
        readonly actionDescription: string;
        readonly onActivate: () => void;
      }
    | {
        readonly actionLabel?: never;
        readonly actionDescription?: never;
        readonly onActivate?: never;
      }
  );

function SceneImageElement({ scene }: { readonly scene: KeikoAvatarSceneKind }): ReactNode {
  const image = KEIKO_AVATAR_SCENE_IMAGES[scene];
  return (
    // eslint-disable-next-line @next/next/no-img-element -- static export serves the PNG from public/ as is; next/image optimisation is unavailable there
    <img
      className={styles.cmpAvatarImage}
      src={image.src}
      srcSet={image.srcSet}
      width={image.width}
      height={image.height}
      alt=""
      decoding="async"
      draggable={false}
    />
  );
}

/**
 * Keiko's avatar on an empty surface, with no text beside it. The picture is decorative (empty alt
 * text); an optional action gets its own accessible name and description.
 */
export function KeikoAvatarScene({
  scene,
  ref,
  actionLabel,
  actionDescription,
  onActivate,
}: KeikoAvatarSceneProps): ReactNode {
  const descriptionId = useId();
  return (
    <div ref={ref} className={styles.cmpAvatarScene} data-avatar-scene={scene}>
      {onActivate === undefined ? (
        <SceneImageElement scene={scene} />
      ) : (
        <button
          type="button"
          className={styles.cmpAvatarAction}
          aria-label={actionLabel}
          aria-describedby={descriptionId}
          onClick={onActivate}
        >
          <SceneImageElement scene={scene} />
          <span id={descriptionId} className="visually-hidden">
            {actionDescription}
          </span>
        </button>
      )}
    </div>
  );
}

const BACKDROP_FADE_PROPERTIES = [
  "--scene-fade-x",
  "--scene-fade-y",
  "--scene-fade-rx",
  "--scene-fade-ry",
] as const;

function writeBackdropFade(backdrop: HTMLElement, scene: HTMLElement): void {
  const area = backdrop.getBoundingClientRect();
  const box = scene.getBoundingClientRect();
  const values = [
    box.left - area.left + box.width / 2,
    box.top - area.top + box.height / 2,
    box.width / 2,
    box.height / 2,
  ];
  BACKDROP_FADE_PROPERTIES.forEach((property, index) => {
    backdrop.style.setProperty(property, `${(values[index] ?? 0).toFixed(1)}px`);
  });
}

/**
 * Couples a backdrop layer's fade (see `.cmpSceneBackdrop`) to where the scene actually sits:
 * the scene's centre and half-size, measured against the backdrop and kept current while either
 * box changes size. Removing the scene removes the coupling, so the backdrop shows in full again.
 */
export function useSceneBackdropFade(
  backdropRef: RefObject<HTMLElement | null> | undefined,
  sceneRef: RefObject<HTMLElement | null>,
): void {
  useLayoutEffect(() => {
    const backdrop = backdropRef?.current ?? null;
    const scene = sceneRef.current;
    if (backdrop === null || scene === null) return undefined;
    const update = (): void => {
      writeBackdropFade(backdrop, scene);
    };
    update();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
    observer?.observe(backdrop);
    observer?.observe(scene);
    return (): void => {
      observer?.disconnect();
      BACKDROP_FADE_PROPERTIES.forEach((property) => {
        backdrop.style.removeProperty(property);
      });
    };
  }, [backdropRef, sceneRef]);
}

/** Class for the layer behind the workspace scene that fades out where the scene stands. */
export const SCENE_BACKDROP_CLASS: string = styles.cmpSceneBackdrop ?? "";

interface WorkspaceEmptySceneProps {
  readonly onNewChat: () => void;
  /** The workspace's dot grid; it fades out behind the scene. */
  readonly backdropRef?: RefObject<HTMLElement | null>;
}

/** The empty workspace: Keiko at the whiteboard; activating the picture starts a new chat. */
export function WorkspaceEmptyScene({
  onNewChat,
  backdropRef,
}: WorkspaceEmptySceneProps): ReactNode {
  const t = useTranslate();
  const sceneRef = useRef<HTMLDivElement>(null);
  useSceneBackdropFade(backdropRef, sceneRef);
  return (
    <KeikoAvatarScene
      ref={sceneRef}
      scene="workspace"
      actionLabel={t("workspace.empty.newChat")}
      actionDescription={t("workspace.empty.description")}
      onActivate={onNewChat}
    />
  );
}
