// The composer row's own class on each kind of control it lays out. ComposerBar.module.css styles
// these, so that it needs no selector on a global class. A leaf module: a control that also stands
// outside the row imports it without importing the row.
import styles from "./ComposerBar.module.css";

export const COMPOSER_MODEL_GROUP_CLASS = `cmp-bar-model ${styles.cmpModelGroup ?? ""}`;
export const COMPOSER_ACTIONS_CLASS = `cmp-bar-main ${styles.cmpActions ?? ""}`;
export const COMPOSER_ICON_CLASS = `cmp-icon ${styles.cmpIcon ?? ""}`;
export const COMPOSER_SELECT_CLASS = `cmp-model-select ${styles.cmpSelect ?? ""}`;
