// Everything the help feature loads after the first paint. The button in the window frame and the Help
// window import this one module, so the first page load names a single lazy chunk (#4650).
export { HelpWindowHost } from "./HelpWindowHost";
export { WindowHelpButton } from "./WindowHelpButton";
export { openWindowHelp, reportHelpWindowsClosed } from "./openWindowHelp";
