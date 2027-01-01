# Salon user guide

This guide covers day-to-day use of the Salon web UI.
The [README](../README.md#use-salon) has a short summary of each feature.

## Sign in another device

- Open **More → Settings → System → Devices**.
- A main-token sign-in can create a one-time QR, link or manual code.
- Compare both screens and confirm the account before you finish.
- Each device gets its own 30-day credential.
- The device list offers **Renew** and **Revoke**.
- Native apps can add **Scan QR** and **Open in app**.
  OS link registration and camera support belong to the app.

See the [device sign-in guide](device-sign-in-guide.md) for the full flow.

## Choose the agent for a new session

- The **New** session dialog lists Claude and Codex.
- It also lists Antigravity on a machine that reports it can launch it.
- **Settings → Sessions → Default harness** picks the agent listed first and preselected.
  The default is **Claude**.
- The other agents follow in alphabetical order.
- If the default is not available on the chosen machine, the first listed agent is preselected.
- The choice is saved on this device.

### Choose how the session runs

- When the machine offers a choice for the agent, the dialog shows **Runs as**: **Terminal** or
  **Structured**.
- In a structured session you talk to the agent in the message box, and it has no terminal.
- The machine's default is preselected. If it has no usable default, pick a mode before you create
  the session.
- A mode that is not available is disabled, with the reason below it.
- A launch profile has its own modes. They can differ from the agent's modes.
- **Resume by ID** offers no choice.
- If the machine refuses the mode, the dialog shows the reason. Salon does not try the other mode.

## Customize the Settings display

Settings opens on **Display** the first time.
After that, it opens on the last category you used on this device.

### Session rows

Open **Settings → Display → Session rows**.

- Uncheck an item to hide it from the page rail and page menu.
- Drag the handles or use the arrow buttons to change the order.
- The title always stays visible, at the end.
- The rail and the menu show the repo badge. When room is tight, the badges give way to the title first.
  The badge hides when the rail is too narrow. The phone layout never shows it in the menu.

The page menu lists every session of each page, two to a line. A narrow screen shows one to a line.
It opens at the current page.

### Top bar usage

Open **Settings → Display → Top bar usage**.

- Drag the handles or use the arrow buttons to put harnesses in order.
- Uncheck a harness to hide it. Uncheck all of them to remove the strip.
- New harnesses appear at the end.
- Uncheck **Show 5-hour usage** to leave the 5-hour window out of the strip.
  An account that reports only a 5-hour window still shows it.
  The Usage page and the focused session header do not change.
- When the top bar is too narrow for both windows, each account keeps only its weekly window.
- Some Antigravity accounts report separate limits for two model groups, Gemini and Claude and GPT.
  The Usage page shows both. The strip shows the first group and names it in its tooltip.
- The Usage page uses the same order for its harness filter and cards.
  Unchecked harnesses still appear there, after the checked ones.

Salon saves these choices on this device.

## Read session previews and restore drafts

### Card preview

Session cards show a preview line:

- **Latest message** (default): the latest user or agent message.
  Older servers fall back to the last user prompt.
- **My last prompt**: your last prompt.
- Choose it in **Settings → Sessions → Card preview**.
- The choice is saved on this device, including the mobile layout.

### Saved drafts

- When the session runtime saves a draft, the session shows the save time.
- Open the conversation to read saved drafts.
- Restore one to the reply composer.
- Replacing existing text asks for confirmation.
- Restoring does not send the draft.

## Listen to a reply

- Turn on the **Read aloud** button in Settings, then select it on an assistant reply.
  Salon speaks the reply as plain text: Markdown marks are removed and a code block is
  replaced by a short spoken note.
- Salon sends the reply in sentence-sized pieces. It plays the first piece as soon as it is
  ready and fetches the next one while it plays.
- Select **Stop** to cancel loading or playback. Pieces that were not played are not requested.
- Starting another reply stops the first.
- Audio is kept on this device for 24 hours, so playing a reply again does not call the speech
  service. The Salon edge does not store audio.
- A failure shows its reason, for example that the speech service is unavailable.

### Which service is used

- The action appears only when a service offers speech synthesis.
- Salon uses the first service with a speech engine selected on this device.
- Otherwise it uses the first available synthesis service.
- It uses the service's default voice.

## Sessions without a terminal

- Some sessions, such as Antigravity sessions, have no terminal view. Salon always shows them as a
  conversation, whatever your display settings are.
- Their session menu has no **Terminal** or **Conversation** item, and the provider icon is not a
  switch.
- If the machine offers no conversation history, Salon says so. You can still send messages.
- If the session failed to start or cannot be resumed, the reason shows above the conversation.
  The owner also sees the available recovery actions. A read-only viewer does not.
- When the machine reports how a session runs, the session details show **Mode**: **Terminal** or
  **Structured**. A structured session has no terminal view.

## When the provider is in another conversation

If you type `/resume` in a Claude or Codex session, the provider can move to a conversation that the
session does not follow. The session then shows a notice with the reason:

- Another active session holds that conversation. If you may read that session, the notice names it
  and you can open it from there.
- The other session records could not be read.
- The provider did not report the id of the conversation.
- The session has not followed the switch. This reason appears only after it lasts for a few seconds.

While the notice shows, the machine refuses restarts and account switches. A Claude account switch
that is already queued stays queued, and the account details say why. To continue, do one of these:

- Resume the previous conversation in the provider.
- Make the current conversation one that the session can follow, as the notice describes, and run
  `agent-session rebind` on the machine.
- If the session is stopped, select **Recover**. It opens the conversation that the session is
  bound to.

A resume always opens the conversation that the session is bound to. If the provider showed another
one before it stopped, the notice says that it was not opened. Use **Copy command** to copy the
command that opens it. Salon does not run the command.

## Quote a reply

- Select **Quote** under an assistant answer to append it to the reply composer as a Markdown
  blockquote, under a header with the role and the message time, after anything you already typed.
- An answer over 600 characters or 12 lines is quoted as its first 400 characters, a line with the
  number of omitted characters, and its last 150 characters.
- Tabs and control characters never join the draft, so the quote sends like typed text.
- Quotes stack and stay editable: trim or remove the quoted text before sending. The agent receives
  the text as typed and recognizes the quoted message by its content.
- **Quote** shows only in a conversation with a reply composer, never in the history viewer or a
  read-only session. Settings → Message buttons hides, reorders or turns the buttons off.

## Inspect agent tools

### Tool rows

- Live and saved conversations show compact tool rows
  when the runtime supplies typed history parts.
- Select a tool name to expand its input summary and result.
- File-edit results with unified diffs highlight added and removed lines.
- The runtime bounds summaries. Truncated results are marked.
- Session owners and root see owner display text when the runtime supplies it.
  Credentials stay masked.
- Shared viewers see the masked summaries.
- **Settings → Sessions → Conversation → Show tool calls** is on by default.
  Turn it off to hide tool calls and results right away.
  Text and attachments stay visible.

### Thinking rows

- Reasoning appears as **Thinking** rows with a character count.
- **Settings → Sessions → Conversation → Thinking blocks** sets how a row starts.
  See the table below.
- A folded row shows a one-line preview of the start of the reasoning.
  The label and count stay visible.
- Each row still toggles on its own.

| Thinking blocks | How a row starts |
| --- | --- |
| **Expanded** | Every block is open. |
| **Collapse long** (default) | Blocks longer than 300 characters are folded. |
| **Collapsed** | Every block is folded. |

The **Show tool calls** and **Thinking blocks** choices are both saved on this device.

## Track outgoing replies and attachments

### Reply status

| Reply status | Meaning |
| --- | --- |
| **Sending…** | Salon saved the reply and is waiting to send it or hear back. |
| **Not delivered** | Read the reason. Use **Resend** to try again or **Discard** to remove the saved reply. |
| **Unknown** | The reply may have arrived. Use **Check and resend** to settle it. |
| No badge | The session accepted the reply. Its transcript turn replaces the bubble. |

If the runtime rejected the request before sending it, update the runtime before pressing **Resend**.
If a request ID conflicts with another reply, Salon cannot prove what arrived.
Only **Discard** is available in that case. Check the conversation before discarding the saved text.

### Change the order of waiting replies

Choose **Move up** or **Move down** to move a reply past the next waiting reply you can see.
Only available directions appear. You can move past a reply held for editing, but the held reply itself stays put
until the hold ends. Once sending starts, you cannot move the reply.

If another device changes the queue first, Salon refreshes the list and tells you the move failed.
Check the new order before trying again. You cannot move past another user's waiting reply,
even if you cannot see it.

### Cancel or edit a reply that is still waiting

- **Cancel** takes a waiting reply back. Salon never sends it afterwards, and later replies continue.
- **Edit** takes it back and puts its text and files in the composer, after anything you already typed.

- The buttons show only on replies you sent from this device, and only until Salon starts to send them.
  While Claude compacts, they stay after the first try.
- If sending already started, the reply stays and a note says so. Its status shows what happens next.
- If Salon cannot confirm the change, the reply may still be sent. Try again.
- Cancelling removes the text from the conversation. To keep it, copy it first.
- Files you attached stay in the session's storage, but nothing is sent to the agent.
  Attach them again if you still need them.

While Claude compacts, Salon may be in the middle of a try when you press a button:

- The reply shows **Cancel requested** or **Edit requested**. The result can take about a minute.
- If Claude does not accept that try, the reply is taken back and never sent.
  After **Edit**, its text shows in the conversation. Press **Edit** again to open it in the composer.
- If Claude accepts it first, the reply is sent and a note says that it was too late.

When you edit a reply:

- Nothing is sent until you press send. The edited reply then joins the end of the queue.
- If you reload or close the page first, the original text and files come back in the conversation.
  Changes you typed after **Edit** are lost. Press **Edit** to continue or **Discard** to delete the reply.
- If the composer is sending, or one of the texts is a `!` command, Salon keeps the two apart.
  Send or clear the current draft, then press **Edit** on the reply.

### How the queue sends

- Claude and Codex receive queued replies in order, even mid-turn.
- Antigravity queues text replies until the session is ready for input.
  This includes dictation and the first prompt when you create a session.
  The first prompt goes out as soon as the new session has started.
  You cannot attach files.
- The server holds replies while the session waits at a permission prompt.
- Replies normally expire after 5 minutes and wait for you to press **Resend**.
  Each time the server sees Antigravity still starting up or working, it refreshes the 5-minute window.
  A reply held at a permission prompt gets 15 minutes.
- A reply sent while Claude compacts waits for up to 30 minutes and is sent when compaction ends.
  Later replies keep their order.

### Switch an unavailable model

A Claude Code turn fails when the session's model is no longer served, for example after a local
model is renamed. The conversation then shows **Switch model** beside **Continue**.

1. Press **Switch model**. Pick a model or type its name, then press **Switch**.
   Salon sends `/model <name>` to the session and keeps your draft.
2. Press **Continue**. Salon never continues by itself.

- The list shows models that running sessions with the same machine, agent and launch profile report.
  Salon does not check that they are still served.
- Claude Code also saves the model as the default for new sessions.
- If the session answered recently, Claude Code asks you to confirm the switch in the terminal.
  Confirm it there before you press **Continue**.

Codex reports a missing model outside the conversation, so Salon does not offer the switch there.

### Shell commands in Antigravity

Start a reply with `!` to run a shell command in an Antigravity session, for example `! ls`.
The command and its output appear as one **Shell command** block.

- The session's machine must support it. Otherwise Salon refuses the reply and keeps your draft.
- Only the session's owner or root can run one.
- It does not work in dictation outside the conversation or in the first prompt of a new session.
- The command waits for the current turn to finish. It never becomes a prompt.
- It runs in `/bin/sh` with a minimal environment, so your shell profile and aliases do not apply.
- It stops after 30 seconds.
- It starts in the session's working directory, but that is not a sandbox.
  The command can reach every file that the session's account can.
- If Salon cannot confirm the result, the command may have run. Salon will not run it again.
  A command block without output does not show that the command ran.

### Shell commands in Codex

Start a reply with `!` to run a shell command in a Codex session, for example `! ls`.
The command and its output appear as one **Shell command** block.

- The command runs outside the Codex sandbox with full access, even if the session is read-only.
  The composer reminds you before you send it.
- The session's machine must support it. Otherwise Salon refuses the reply and keeps your draft.
  You can still run the command in the terminal view.
- Only the session's owner or root can run one, and the reply cannot have attachments.
- The command does not wait for the current turn to finish. It never becomes a prompt.
- If Salon cannot confirm the result, the command may have run. Salon will not run it again.

### Check an unknown reply

Press **Check and resend**. Salon asks the session about the original attempt first:

- If the reply arrived, nothing is sent.
- If it is proven that the reply did not arrive, Salon sends it again once.
- If the result is still **Unknown**, Salon says why and sends nothing. Your text stays in the conversation.

Some replies stay **Unknown**, for example while the agent works or when Claude wraps a long draft.
You can check again later. If you do not want to wait, use **Send again anyway** and confirm.
The first attempt may already have arrived, so the agent can then receive the reply twice.
**Send again anyway** appears only after a check that could not decide. After a reload, check again first.
A check that fails or times out does not count, so check again.
If your access changed after you sent the reply, Salon cannot check it. Look at the session and copy the text.

A reply that is sent again joins the end of the queue.
Older runtimes may lack this check. The main button then disappears after the first press.
Review the conversation or ask the operator to update the runtime.

An unconfirmed Antigravity `!` command only has **Check**, because it may have run.

Later replies wait up to 2 minutes. **Continue queue** lets them proceed sooner.
It leaves the original reply and its status alone. **Discard** removes the saved reply.
Neither action recalls a message that already arrived.

### When a session is deleted

If a session is deleted outside Salon while your reply is pending, a notice appears above the sessions.
It shows the session title and your text.

- **Not delivered** means that the session never received the reply.
- If Salon could not confirm the reply, the notice says that it may have arrived.
- Press **Copy** to keep the text, or **Dismiss** to remove the notice. Salon does not send the reply again.
- The notice appears on the device that sent the reply and stays after a reload.

### Other actions

- **Refresh conversation** reloads this session's history on this device.
  It clears local echoes the server or transcript confirmed.
- Right-click, long-press or use the keyboard menu key on an outgoing reply to copy its text.

### Transfer from an older browser queue

- Up to 2,500 pending or undecided replies and 2 MiB, per principal and session.
- Sent and discarded history does not count toward this share.
- The first transfer can exceed the normal 256-reply queue limit.
  Later transfers must fit that limit.
- A transfer request can hold about 8 MiB.
- If a transfer exceeds a limit, its replies stay on that device.
  Copy any text you need and dismiss replies to shrink the batch.
- A reply that was attempted before may already have arrived.

### Server storage limits

- Up to 10,000 active replies, visible history and retired attempts in total.
- Up to 2,500 retired attempts per sender, and 5,000 across the server.
- If a retirement limit is reached, the attempt keeps using the pending share.

### Attachments

- The outbox shows sanitized upload names.
- New raster images show a local preview while the reply is pending or refused.
- History shows the original name when the runtime supplies it.
  Otherwise it shows a neutral image or file-kind label.
- Other files appear as cards with the name or kind, the size when known, and a copy icon.
- Long file names wrap, so the extension stays visible.
- Select a file card to copy its file path.

### External images

- Salon does not load external images.
- A refused one shows "External image, not loaded" and its source origin when known.
- **Open in browser** appears when the full link is in the message text.
