/**
 * The id Keiko gives its first Coding Workbench (`codingWorkbenchWindowId(0)` in keiko-contracts, held
 * equal by a test, because these scripts also run where no package is built). Keiko keeps a person's
 * unsent text only for ids of its own: in a window with an invented id that text is lost after a
 * reload, and a check there reports a defect nobody has or misses one.
 */
export const FIRST_WORKBENCH_WINDOW_ID = "coding";
