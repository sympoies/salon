import { preventKeyBarMouseFocus } from "./terminalViewport.ts";
import type { ProviderCommand } from "./providerCommands.ts";
import { Tooltipped } from "./Tooltipped.tsx";

/** The row of provider commands, shared by the terminal and conversation views. */
export function ProviderCommandBar({ commands, onCommand, blockedReason }: {
  readonly commands: readonly ProviderCommand[];
  readonly onCommand: (command: ProviderCommand) => void;
  /** Why a command cannot be used here, or null; a blocked command is disabled with this reason. */
  readonly blockedReason?: (command: ProviderCommand) => string | null;
}) {
  if (commands.length === 0) return null;
  return (
    <nav className="provider-command-bar" aria-label="Provider command list">
      {commands.map((command) => {
        const reason = blockedReason?.(command) ?? null;
        return (
          <Tooltipped as="button" key={command.id} type="button" className="control-key key command-key"
            aria-label={command.kind === "sequence" ? command.ariaLabel : undefined}
            disabled={reason !== null} tooltip={reason} describe={false} aria-description={reason ?? undefined}
            onMouseDown={preventKeyBarMouseFocus} onClick={() => onCommand(command)}>
            {command.label}
          </Tooltipped>
        );
      })}
    </nav>
  );
}
