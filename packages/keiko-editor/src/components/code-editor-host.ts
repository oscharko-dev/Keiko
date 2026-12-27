/**
 * Marks the element that holds a Monaco editor. The host application finds it by this attribute, so
 * that its own shortcuts stay out of the editor without naming the engine's class in first load.
 */
export const CODE_EDITOR_HOST_PROPS = { "data-code-editor": "" } as const;
