import type { ReactNode } from "react";
import { Ico, type IcoProps } from "./Ico";

// The header and workspace guard use these glyphs before the other panels load.
export const LockIcon = (p: IcoProps): ReactNode => (
  <Ico {...p}>
    <rect x="5" y="10" width="14" height="11" rx="2" />
    <path d="M8 10V7a4 4 0 0 1 8 0v3" />
    <path d="M12 14v3" />
  </Ico>
);

export const UnlockIcon = (p: IcoProps): ReactNode => (
  <Ico {...p}>
    <rect x="5" y="10" width="14" height="11" rx="2" />
    <path d="M8 10V7a4 4 0 0 1 8 0" />
    <path d="M12 14v3" />
  </Ico>
);

export const ExpandIcon = (p: IcoProps): ReactNode => (
  <Ico {...p} d="M4 9V4h5M20 15v5h-5M20 9V4h-5M4 15v5h5" />
);

export const BranchIcon = (p: IcoProps): ReactNode => (
  <Ico {...p}>
    <path d="M7.63 4.97 A2.3 2.3 0 1 1 4.37 4.97" />
    <circle cx="6" cy="17.4" r="2.3" />
    <circle cx="17.4" cy="8.6" r="2.3" />
    <path d="M6 8.9 V15.1" />
    <path d="M17.4 10.9 c0 4 -4 3.7 -7 4.7" />
  </Ico>
);

export const SplitIcon = (p: IcoProps): ReactNode => (
  <Ico {...p}>
    <path d="M13.50 4.50 H18.00 A2.5 2.5 0 0 1 20.50 7.00 V17.00 A2.5 2.5 0 0 1 18.00 19.50 H6.00 A2.5 2.5 0 0 1 3.50 17.00 V7.00 A2.5 2.5 0 0 1 6.00 4.50 H10.50" />
    <path d="M12 5 V19" />
  </Ico>
);

export const TileIcon = (p: IcoProps): ReactNode => (
  <Ico {...p}>
    <path d="M8.10 4.50 H9.00 A1.5 1.5 0 0 1 10.50 6.00 V10.00 A1.5 1.5 0 0 1 9.00 11.50 H5.00 A1.5 1.5 0 0 1 3.50 10.00 V6.00 A1.5 1.5 0 0 1 5.00 4.50 H5.90" />
    <path d="M15.00 4.50 H19.00 A1.5 1.5 0 0 1 20.50 6.00 V10.00 A1.5 1.5 0 0 1 19.00 11.50 H15.00 A1.5 1.5 0 0 1 13.50 10.00 V6.00 A1.5 1.5 0 0 1 15.00 4.50 Z" />
    <path d="M5.00 13.50 H9.00 A1.5 1.5 0 0 1 10.50 15.00 V19.00 A1.5 1.5 0 0 1 9.00 20.50 H5.00 A1.5 1.5 0 0 1 3.50 19.00 V15.00 A1.5 1.5 0 0 1 5.00 13.50 Z" />
    <path d="M15.00 13.50 H19.00 A1.5 1.5 0 0 1 20.50 15.00 V19.00 A1.5 1.5 0 0 1 19.00 20.50 H15.00 A1.5 1.5 0 0 1 13.50 19.00 V15.00 A1.5 1.5 0 0 1 15.00 13.50 Z" />
  </Ico>
);

export const CascadeIcon = (p: IcoProps): ReactNode => (
  <Ico {...p}>
    <rect x="4" y="4" width="12" height="12" rx="2" />
    <path d="M20 8v10a2 2 0 0 1-2 2H8" />
  </Ico>
);

export const ZoomOutIcon = (p: IcoProps): ReactNode => (
  <Ico {...p}>
    <circle cx="11" cy="11" r="6.5" />
    <path d="M20 20l-4.2-4.2M8.3 11h5.4" />
  </Ico>
);

export const ZoomInIcon = (p: IcoProps): ReactNode => (
  <Ico {...p}>
    <circle cx="11" cy="11" r="6.5" />
    <path d="M20 20l-4.2-4.2M11 8.3v5.4M8.3 11h5.4" />
  </Ico>
);
