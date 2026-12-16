# Status notice acceptance recipe

## Ground rules

- Use an isolated test principal and resources for these checks.
- Do not stop a shared machine or change another principal's sessions.
- Do not send malformed requests outside the test principal's own authenticated edge session.
- The recipes use existing Salon behavior.
- Except for the host-offline switch below, they require no product code or special build.
- For each notice, open the installed client as the test principal.
- Dismiss with the close button to repeat sooner where noted.

## Expected placement

On a phone:

- The notice appears at the right side of the status-count row.
- The **Single-session count row** setting controls the persistent counts.
- Phones show that row unless the device switched the setting off.
- With it on, the counts remain beneath the notice.
- With it off, the row appears only while the notice is visible.

On desktop and native macOS:

- The notice appears at the right end of the title bar.
- It must not float over the conversation or add a row below the header.

## Host offline

Use the test-only fixture host. It needs no real host to stop and changes no real host's state.

1. Enable: the operator sets `AGENT_CONSOLE_TEST_OFFLINE_HOST=<test principal id>` in the edge
   environment and restarts the edge.
   - The principal must be configured and not root; the edge refuses to start otherwise.
   - The switch is off when unset.
   - Only an operator with edge environment access can set it.
2. Observe: open or reload the installed client as that test principal.
   - The principal gains one extra machine named `fixture-offline-host`.
   - The session status path always reports it as `offline (cooling down after a failed probe)`.
   - After the initial successful load, the notice text is
     `fixture-offline-host: offline (cooling down after a failed probe)`.
3. Confirm the placement above.
   - The notice auto-dismisses after 8 seconds.
   - While the fixture host remains offline, it is suppressed for 120 seconds from the previous
     display.
   - Host-offline notices wait for the first successful load or 5 seconds from hook mount,
     whichever is later.
   - After 120 seconds, the next polling update can display it again.
4. Disable: unset `AGENT_CONSOLE_TEST_OFFLINE_HOST` and restart the edge.
   - The fixture host and its notice are gone.
   - Other principals never see the fixture host.

How the fixture flows:

- The edge never contacts the fixture host.
- It flows through the same machine status list and header notice as a genuinely offline host.
- The client only treats known-machine failures as host-offline notices.
- The fixture name is a known machine for the test principal.

## Attention

1. Use a disposable session on a test-only machine whose daemon does not expose title revision
   support. Keep other machines and sessions unchanged.
2. In the installed client, edit that session's title and save a non-empty title.
   - The existing title update flow refuses to send a write without title revision support.
   - It reports `session daemon does not expose title revision support`.
   - The client surfaces the error as an `attention` status notice.
   - Confirm it appears in the status-count row on phone and at the title-bar end on
     desktop/native macOS.
3. Attention notices do not auto-dismiss.
   - They are not subject to the host-offline 120-second repeat suppression.
   - Close the notice to clear it.
   - Repeat the request to show it again, then remove the disposable session if desired.

Only use the test principal's own disposable session and test-only machine. The failed title
update leaves the session title unchanged.

## Phone history unavailable

1. Use an isolated test principal with a machine that has no conversation history capability.
   - For example, a test-only machine whose configured daemon does not expose the history API.
   - Create or select a session on that machine.
   - Do not disable history on a shared machine.
2. On a phone, set **Open session as** to **Conversation**, then select the session from the
   overview.
   - That machine is not in the client's history-capable machine set.
   - So the phone opens its terminal and shows
     `Conversation history is unavailable for this session. Opened terminal.`
3. Confirm the notice uses the phone status-count row.
   - It remains until dismissed with the close button or another status notice takes
     precedence.
   - This informational notice has no timed auto-dismiss or repeat-suppression window.
   - Select the session again to reproduce it.

This fallback is phone-only; it does not appear on desktop or native macOS.

## Source behavior

- The edge machine probe reports a cooling-down error after a failed probe.
- The test-only fixture host reports the same error without a probe.
- `useStatusNotice` recognizes errors for configured machine names.
- It applies the 8-second expiry, 120-second repeat window, and 5-second startup grace.
- The title controller reports an attention error when the daemon lacks title revision support.
- The phone fallback is selected when a session's machine is not in `historyMachineNames`.
- All three notices flow through the existing header placement.
