/** Shown when a Shell request gets no response; `navigator.onLine` can stay true without a network. */
export const SHELL_UNREACHABLE = "Shell is unreachable. Check the network connection.";
/** A pressed Reconnect without a result reports `SHELL_UNREACHABLE` after this time. */
export const SHELL_RECONNECT_NOTICE_MS = 3_000;
