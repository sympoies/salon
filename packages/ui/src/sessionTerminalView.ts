import type { Session } from "./types.ts";

/**
 * Whether Salon offers a terminal for this session. A structured session has
 * none: the conversation is its only view (#1372). Hosts report it as
 * `terminal: "none"`, or as an attached pane that takes no input.
 */
export function hasTerminalView(session: Pick<Session, "terminal" | "terminal_input">): boolean {
  return session.terminal !== "none" && session.terminal_input !== "read_only";
}
