# Refused-after-delivery send acceptance recipe

This recipe checks that a send the provider delivered, but that the edge reports as refused,
ends as one delivered bubble with no Resend or Discard row.

## Test setting

- The setting is `AGENT_CONSOLE_TEST_REFUSE_DELIVERED_SEND`.
- It is a test-only edge setting that is off by default.
- It cannot be set from the client or any HTTP request.
- Its value is a JSON object with exactly a configured `machine` name and a `session_id`.
- After the provider accepts the next send to that exact session, the edge records a definite
  refusal with the code `test-refused-after-delivery` instead of a receipt.
- The existing outbox settlement and History reconciliation then run unchanged.
- The setting converts one send per edge process and is then spent.
- The converted send writes one fixed line to the edge log. The line has no names, ids or
  message text. A send that passes through unchanged writes nothing.
- A real refusal, an unknown result or a transport error passes through unchanged and does not
  spend it.

## Requirements

- A disposable session on a machine whose provider reports `prompt_request` on History
  user rows. Without it the row never reconciles and keeps its Resend action.
- The test principal's installed client, edge restart access and read access to the edge log
  (its standard error).

## Steps

1. **Enable.** Set this variable in the edge environment and restart the edge:

   ```bash
   AGENT_CONSOLE_TEST_REFUSE_DELIVERED_SEND='{"machine":"<test-machine>","session_id":"<disposable-session>"}'
   ```

   A machine name the edge does not configure, or any other key, stops startup with a
   message that names the variable.
2. **Send.** Send one reply to the disposable session from the installed client.
3. **Expect.** The reply may briefly show as refused. Once History shows the user turn,
   exactly one delivered bubble remains, with no Resend or Discard row, and the provider
   received the text once. Do not press Resend: it would send the text a second time.
4. **Check the log.** Since the restart in step 1, the edge log has this line exactly once:

   ```json
   {"code":"test-refused-after-delivery","count":1}
   ```

   Without the line the setting never converted a send, so the run proves nothing about
   reconciliation.
5. **Send again.** Without restarting the edge, send a second, different reply to the same
   session. It is delivered normally, never shows as refused, and the provider receives it
   once. The edge log still has the line from step 4 only once.
6. **Disable.** Unset the variable, restart the edge and delete the disposable session.

## Notes

- The server row stays `refused`. Each device hides it after its own History view shows
  the bound turn, so another device of the same owner may show the row until it also
  loads that turn.
- Leaving the variable set refuses the first send to that session after every restart.
