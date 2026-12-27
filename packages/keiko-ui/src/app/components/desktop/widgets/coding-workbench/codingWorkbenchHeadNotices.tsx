// Where a failed read that belongs below the header stands (#4947). The session holds that place above
// its transcript, where it can give way in a short window; the header's own height cannot, and it
// pushed the input out of view. Without a session the notice stays in the header.
import {
  createContext,
  useContext,
  useMemo,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { createPortal } from "react-dom";
import styles from "./CodingWorkbenchWindow.module.css";

interface HeadNoticePlace {
  readonly place: HTMLDivElement | null;
  readonly setPlace: Dispatch<SetStateAction<HTMLDivElement | null>>;
}

const HeadNoticeContext = createContext<HeadNoticePlace>({
  place: null,
  setPlace: () => undefined,
});

export function WorkbenchHeadNotices({ children }: { readonly children: ReactNode }): ReactNode {
  const [place, setPlace] = useState<HTMLDivElement | null>(null);
  const value = useMemo(() => ({ place, setPlace }), [place]);
  return <HeadNoticeContext.Provider value={value}>{children}</HeadNoticeContext.Provider>;
}

export function WorkbenchHeadNoticePlace(): ReactNode {
  const { setPlace } = useContext(HeadNoticeContext);
  return <div ref={setPlace} className={styles.cmpHeadNotices} data-testid="coding-head-notices" />;
}

export function AsWorkbenchHeadNotice({ children }: { readonly children: ReactNode }): ReactNode {
  const { place } = useContext(HeadNoticeContext);
  return place === null ? children : createPortal(children, place);
}
