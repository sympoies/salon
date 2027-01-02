# Coordinator handover acceptance

This recipe checks a coordinator handover between real hosts, in both directions. It covers the
[cross-machine acceptance list][contract] of the domain handover contract. Read
[Handover evidence](../handover-evidence.md) first. It explains each answer and each setting.

[contract]: https://github.com/sympoies/nils-cli/blob/main/crates/agent-session/docs/specs/domain-handover-v1.md#cross-machine-acceptance

## Rules

- Use only disposable sessions and a separate test relay with its own storage, credentials and one test owner.
- Never send test traffic through a relay that other people use, and never switch its handover on for this test.
- Give each test daemon its own state directory and port. A daemon that is in use stays as it is.
- Stop at the first result that differs from the expected one. Keep the journal, the witness and the sessions.

## What you need

| Part | Where |
| --- | --- |
| Test relay | One host, with root access for the two protected files |
| `host-a` | A daemon for the predecessor P and one child |
| `host-b` | A daemon for the successor S and one child |
| `host-c` | A daemon for the coordinator C in the third-host run |
| `host-d` | A daemon for a child only. You disconnect it during a run. |
| `host-x` | A configured machine that stays offline for the whole test |

Every `agent-session` must have the handover. `agent-session message transfer --help` then lists `--handover-id`.
For the rollback, every host and the relay must support the stage `reversible`.

Plan about four hours for the forward run with two hosts, and six to eight hours for the rollback, the retries and the
change of the coordinator. Plan the third-host run separately.

Write down the exact version of every daemon and the commit of the relay before you start.

## Prepare the relay

Run these steps in a clean checkout of Salon on the relay host, as the user that runs the test relay. Use a shell
without the settings of another relay, because a variable of the shell wins over the file. This prints nothing then:

```bash
env | cut -d= -f1 | grep '^AGENT_CONSOLE_'
```

1. Create the folders and the credentials:

   ```bash
   export T="$HOME/handover-test"
   mkdir -m 700 "$T" "$T/journal" "$T/witness"
   umask 077
   for name in owner host-a host-b host-c host-d host-x; do
     openssl rand -hex 32 > "$T/$name.token"
     openssl rand -hex 32 > "$T/$name.origin"
     openssl rand -hex 32 > "$T/$name.ingress"
   done
   ```

2. Write the settings. Put the address of each test daemon, as the relay reaches it, in `urls`:

   ```bash
   cat > "$T/settings.mjs" <<'SETTINGS'
   import { readFileSync, writeFileSync } from "node:fs";
   const root = process.env.T, read = name => readFileSync(`${root}/${name}`, "utf8").trim();
   const urls = {
     "host-a": "http://127.0.0.1:18781", "host-b": "http://127.0.0.1:18782", "host-c": "http://127.0.0.1:18783",
     "host-d": "http://127.0.0.1:18784", "host-x": "http://127.0.0.1:18785",
   };
   const names = Object.keys(urls);
   const settings = {
     AGENT_CONSOLE_MACHINES: JSON.stringify(names.map(name => ({ name, url: urls[name], token: read(`${name}.token`) }))),
     AGENT_CONSOLE_PRINCIPALS: JSON.stringify([{ id: "test-owner", token: read("owner.token"), permissions: [],
       machines: names.filter(name => name !== "host-x") }]),
     AGENT_CONSOLE_COORDINATION_RELAYS: JSON.stringify(names.map(machine =>
       ({ machine, token: read(`${machine}.origin`), ingress_token: read(`${machine}.ingress`) }))),
     AGENT_CONSOLE_STATE_DB: `${root}/state.sqlite`, AGENT_CONSOLE_EDGE_PORT: "18780",
     AGENT_CONSOLE_HANDOVER: "1", AGENT_CONSOLE_HANDOVER_STAGE: process.argv[2],
     AGENT_CONSOLE_HANDOVER_JOURNAL_DIR: `${root}/journal`, AGENT_CONSOLE_HANDOVER_WITNESS_DIR: `${root}/witness`,
     AGENT_CONSOLE_HANDOVER_AUTHORITY_KEY: "test-relay",
   };
   writeFileSync(`${root}/edge.env`, Object.entries(settings).map(([key, value]) => `${key}='${value}'\n`).join(""), { mode: 0o600 });
   SETTINGS
   node "$T/settings.mjs" forward
   ```

3. Create the evidence and check it. `continuity` must be `proved`:

   ```bash
   handover() { node --env-file="$T/edge.env" --conditions=source packages/edge/scripts/handover.ts "$@"; }
   handover init --journal-dir "$T/journal" --witness-dir "$T/witness"
   handover status --journal-dir "$T/journal" --witness-dir "$T/witness"
   ```

4. Start the relay in its own terminal:

   ```bash
   node --env-file="$T/edge.env" --conditions=source packages/edge/src/index.ts
   ```

5. Check that the route is on and refuses a caller without a credential. The answer is 403 with
   `handover-owner-mismatch`:

   ```bash
   curl -s -X POST http://127.0.0.1:18780/api/coordination/handover/transfer/v1
   ```

6. As root, install `handover-placement.json` with `host-a` to `host-d` as `participants` of `test-owner`. See
   [Write the two protected files](../handover-evidence.md#write-the-two-protected-files). Do not install a designation
   yet.

If the host already has one of these two files, it belongs to another relay. Use another host.

## Prepare the daemons

Each host needs its own three credentials. With the daemon token, anyone can write to the sessions of that daemon and
attach to their terminals. Copy only the files of that host, over SSH, into a private folder. On the relay host:

```bash
ssh <host> 'mkdir -m 700 handover-test-credentials'
scp -p "$T/host-a.token" "$T/host-a.origin" "$T/host-a.ingress" <host>:handover-test-credentials/
```

`-p` keeps the mode `0600`. Then start a daemon on a new state directory, in its own shell on that host:

```bash
cd "$HOME/handover-test-credentials"
ls -l
export AGENT_SESSION_STATE_DIR="$HOME/handover-test-state"
export AGENT_SESSION_RELAY_URL="<origin of the test relay>"
export AGENT_SESSION_RELAY_TOKEN="$(cat host-a.origin)" AGENT_SESSION_RELAY_INGRESS_TOKEN="$(cat host-a.ingress)"
agent-session serve --machine host-a --bind 127.0.0.1:18781 --token-stdin < host-a.token
```

The daemon accepts a relay address with plain HTTP only on loopback. Between hosts, use HTTPS or an SSH tunnel to a
loopback port. Set the handover stage of the daemon as its release describes.

## Prepare the sessions

1. Start P and S as domain coordinators without a parent, C as a coordinator, and the children with P or S as their
   parent. Give every session a title that says that it is a test. Turn automatic resume off for P and S.
2. Write down the identity of each session. `agent-session list --format json` has `id`, `created_at` and
   `session_incarnation`.
3. Give each session to the test owner. Run this on the relay host, in the same shell as `handover`:

   ```bash
   # claim <machine> <id> <incarnation>
   claim() {
     node --env-file="$T/edge.env" --conditions=source packages/edge/scripts/import-owner.ts \
       --principal test-owner --machine "$1" --claim-session "$2" --expected-incarnation "$3"
   }
   ```

4. As root, install the designation of C.

**After every start of a session**, look up its identity again and run `claim` with the new incarnation while the session
still runs. The handover needs a grant for exactly this launch. Without it, the answer is 403 with
`handover-owner-mismatch`, and a stopped session cannot be claimed any more. After a start of C, also replace the
designation.

Run the commands of the next sections inside C. They need its capability. Set `H` once for the whole pair, and a new
request key for each new request. Both are UUIDv7:

```bash
uuid7() { node -e 'const b=crypto.getRandomValues(Buffer.alloc(16));b.writeUIntBE(Date.now(),0,6);b[6]=b[6]&15|112;b[8]=b[8]&63|128;console.log(b.toString("hex").replace(/(.{8})(.{4})(.{4})(.{4})/,"$1-$2-$3-$4-"))'; }
H="$(uuid7)"

P=(<id> <machine> <created-at> <incarnation>)
S=(<id> <machine> <created-at> <incarnation>)

# transfer <request key> [--apply] [--final]
transfer() {
  agent-session message transfer --handover-id "$H" --request-id "$1" --format json \
    --from "${P[0]}" --from-machine "${P[1]}" --from-created-at "${P[2]}" --from-incarnation "${P[3]}" \
    --to "${S[0]}" --to-machine "${S[1]}" --to-created-at "${S[2]}" --to-incarnation "${S[3]}" "${@:2}"
}

# rollback <request key> [--apply]
rollback() {
  agent-session message transfer --rollback --handover-id "$H" --request-id "$1" --format json \
    --from "${S[0]}" --from-machine "${S[1]}" --from-created-at "${S[2]}" --from-incarnation "${S[3]}" \
    --to "${P[0]}" --to-machine "${P[1]}" --to-created-at "${P[2]}" --to-incarnation "${P[3]}" "${@:2}"
}
```

The arrays need Bash. Move a child with `agent-session lineage set-parent`, as the contract shows it. Take its
generation and revision from `children`.

## Run 1: switched off and mixed stages

| Step | Expected |
| --- | --- |
| Start the relay without `AGENT_CONSOLE_HANDOVER`, and send a preview. | Refused. No daemon gets a handover call. |
| Switch it on, without a designation. | `coordinator-record-missing` |
| Install the designation. Set one endpoint host to another stage. | `handover-evidence-unavailable`, `stage-mismatch` and that host |
| Set it back, and send a preview. | The unread messages of P. The journal has no new row. |

## Run 2: forward, with C on `host-a` and then on `host-b`

Use new sessions and a new handover ID for each place of C.

1. Send P three messages, and stop P.
2. Run `transfer "$K1" --apply`. Every message is `delivered`. Run the same command again: the receipts are the same,
   and S has each message once.
3. Run `transfer "$K2" --final`. `children` lists every child of P on all hosts.
4. Disconnect `host-d`. Send P one more message, and apply it with a new key and `--final`. The message is delivered,
   `children` is `null`, and `scan_error` has `unreachable` and `host-d`.
5. Move the child on `host-a`. It works, because `host-d` is not needed for it.
6. Connect `host-d` again and repeat the request of step 4. It makes no second copy and now lists the child there.
7. Move the remaining children. Apply a last pass with a new key and `--final`. `complete` is `true`.
8. Restore a child of P on `host-d`, and apply one more final pass with a new key. It finds the child.

Check the request log of `host-x`, or a listener on its port. It got no handover call in the whole run.

## Run 3: an earlier carry

1. Forward a message from another host to P. Resume P while this message is unread. Run `claim` for its new launch, and
   stop P again.
2. Apply a transfer to a new S on another host.
3. S has one copy. In the copy, the earlier hop has the resume in `recipient_transfers`, and the new hop has an empty
   list.

## Run 4: interruptions and the operator

1. Stop the relay directly after an apply was sent. Resume, delete or change the role of P on its host. Each command is
   refused with `handover-reconcile-required`, also after a restart of the daemon.
2. Start the relay. Nothing changes on the hosts. Repeat the request: it finishes, and every message has one copy.
3. On the relay host, make the backup for step 4. Then interrupt an apply again, disconnect `host-b` and revoke the
   designation:

   ```bash
   handover backup --journal-dir "$T/journal" --output "$T/journal-before.sqlite"
   ```

   After that, run on the relay host:

   ```bash
   handover reconcile
   ```

   The command exits 1 and names `host-b`. Connect the host and repeat the command. `unresolved` is empty, and it exits
   0. A third run changes no row of the journal. Compare `last_sequence` in `handover status`.
4. Stop the relay. Put the backup of step 3 in place of the journal as in
   [Restore the journal](../handover-evidence.md#restore-the-journal). `handover reconcile` is refused with
   `handover-evidence-unavailable`, and every reservation stays. Put the original files back.
5. Replace and remove the designation while the relay runs. The next request sees each change.

## Run 5: rollback

1. Finish a forward run with the stage `forward` and keep its journal. Leave at least one copy unread at S, and let S
   handle another one.
2. Revoke the designation and run `handover reconcile`. Then upgrade the same installation. Set every daemon to
   `reversible`, write the relay settings again with `node "$T/settings.mjs" reversible`, and start the relay.
3. Designate C again. Send S one message of its own. Stop S. Resume P and run `claim` for its new launch.
4. Run `rollback "$R1"` without `--apply`. It lists the unread copy, the own message and the children to return. It does
   not list the handled copy.
5. Run `rollback "$R2" --apply` with a new key. Both messages are `delivered` at P, each once.
6. Return the listed children except one with `--rollback` and a new key each. The revision goes up by one. Repeat one of
   these requests: the answer and the revision stay the same.
7. Change the parent of the last child as the operator. It is no longer listed, and a return is refused with
   `handover-rollback-forbidden`.
8. Restart P in the middle of the rollback, and run `claim` for its new launch. The old key is refused. A new key with the
   current launch of P continues, and no message arrives twice.
9. Apply the rollback until `complete` is `true`. Repeat the last request: the answer is the same. Then hand over S as
   the predecessor of a new handover: nothing of the old one blocks it.

Do steps 3 to 9 once more with a new coordinator. Designate it after step 6, and use new request keys.

### A host that misses the release

The last request of a rollback tells every host to release both sessions. Here `host-d` agrees to it and then misses the
decision. Use a new handover that has moved a child on `host-d`, and do this twice: once with each change of step 4.

1. Write a filter for the calls from the relay to `host-d`, and start it in its own terminal. While the file
   `miss-release` exists, it drops the decision:

   ```bash
   cat > "$T/filter.mjs" <<'FILTER'
   import { existsSync } from "node:fs";
   import { createServer, request } from "node:http";
   const [port, target] = process.argv.slice(2), marker = `${process.env.T}/miss-release`;
   const dropped = body => {
     try { const { close, step } = JSON.parse(body); return close !== undefined && step !== "prepare" && existsSync(marker); }
     catch { return false; }
   };
   createServer(async (req, res) => {
     const chunks = [];
     for await (const chunk of req) chunks.push(chunk);
     const body = Buffer.concat(chunks);
     if (dropped(body)) return res.destroy();
     request(new URL(req.url, target), { method: req.method, headers: req.headers }, answer => {
       res.writeHead(answer.statusCode, answer.headers);
       answer.pipe(res);
     }).on("error", () => res.destroy()).end(body);
   }).listen(Number(port), "127.0.0.1");
   FILTER
   node "$T/filter.mjs" 18794 http://127.0.0.1:18784
   ```

2. Put `http://127.0.0.1:18794` as the address of `host-d` in `settings.mjs`. Write the settings again and restart the
   relay.
3. Do steps 3 to 8 of this run. Then run `touch "$T/miss-release"`, and apply the rollback until `complete` is `true`. A
   new handover of S is refused with `handover-binding-conflict`.
4. Restart P and run `claim` for its new launch, or designate another coordinator. Then run `rm "$T/miss-release"`.
5. Run `rollback "$R9" --apply` with a new key and the current launches. It is refused with
   `handover-rollback-forbidden`, but the relay sends the decision first.
6. `handover_audit_effects` now has the row with the target `close`. The new handover of S works.

## Run 6: C on a third host

Repeat runs 2 and 5 with C on `host-c`. Neither endpoint is then on the host of C.

Do one forward run with the lifecycle enforcement of the daemons on, and one with it off. A mixed setting refuses a
child with `policy-mismatch`.

## Run 7: end after the predecessor was deleted

Use a forward run with a new handover ID that has moved every message. Leave one child of P on `host-d` where it is.

1. Delete P with the guarded delete of its host. Move nothing else.
2. Run `transfer "$K9" --apply` with a new key. It is refused with `missing-evidence` and the host of P.
3. Run `transfer "$K10" --apply --final` with a new key, and keep the answer. `children` lists the child on `host-d`, and
   `complete` is `false`.
4. Move that child as the operator. Restart the relay and repeat step 3 with the same key. The answer is the same.
5. Hand over S as the predecessor of a new handover. Nothing of the old one blocks it.

## Record the result

For each run, write down:

- the versions, the place of C and the stage;
- each handover ID and request key, with the answer as JSON;
- the output of `handover status` before and after;
- the rows of `handover_audit` and `handover_audit_effects` in `$T/state.sqlite`.

Compare the unread messages and the revision of each child on the hosts with the answers. Do not copy message text,
credentials or real host names into a public record.

## Clean up

1. End every handover that is still open: complete its rollback, or delete P and send one more final transfer as in run 7.
   Until then S stays bound, and its host refuses to delete it. This needs the designation, so do it first.
2. As root, remove both protected files.
3. Run `handover reconcile` until `unresolved` is empty.
4. Delete the test sessions on every host, stop the daemons and remove their state directories.
5. On every host, remove `handover-test-credentials` and close the shell that started the daemon. It still has the
   credentials in its environment.
6. Stop the relay and the filter, and remove `$T`. This deletes its journal, so do it only after the record is complete.
