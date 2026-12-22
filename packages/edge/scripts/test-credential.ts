#!/usr/bin/env node
import { constants, closeSync, fstatSync, openSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { AccessStore } from "../src/accessStore.ts";
import { TestCredentialStore, validManagedId } from "../src/testCredentials.ts";

const GRANT_ACTIONS = ["grant", "ungrant"];

export function runTestCredential(args: string[]): void {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    db: { type: "string" }, principal: { type: "string" }, "out-file": { type: "string" },
    machine: { type: "string" }, session: { type: "string" }, history: { type: "boolean" },
  } });
  const [action] = positionals;
  const grantAction = GRANT_ACTIONS.includes(action ?? "");
  if (positionals.length !== 1 || !["create", "revoke", "audit", "grants", ...GRANT_ACTIONS].includes(action ?? "")
    || !values.db || !isAbsolute(values.db)
    || (values.principal !== undefined && !validManagedId(values.principal))
    || (!["audit", "grants"].includes(action!) && !values.principal)
    || (grantAction !== Boolean(values.machine && values.session))
    || (!grantAction && (values.machine !== undefined || values.session !== undefined))
    || (values.history !== undefined && (action !== "grant" || !values.principal!.startsWith("tester-")))
    || (action === "create" && (!values["out-file"] || !isAbsolute(values["out-file"])))
    || (action !== "create" && values["out-file"])) {
    throw new Error("invalid arguments");
  }
  const store = new TestCredentialStore(values.db);
  let outputCreated = false;
  try {
    if (action === "create") {
      store.issue(values.principal!, token => {
        const fd = openSync(values["out-file"]!, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        outputCreated = true;
        try {
          const stat = fstatSync(fd);
          if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error("unsafe credential output");
          writeFileSync(fd, token + "\n");
        } finally { closeSync(fd); }
      });
      console.log(JSON.stringify({ ok: true, action, principal: values.principal }));
    } else if (action === "revoke") {
      const revoked = store.revoke(values.principal!);
      console.log(JSON.stringify({ ok: true, action, principal: values.principal, revoked }));
    } else if (action === "grants") {
      console.log(JSON.stringify({ ok: true, grants: withAccess(values.db, access => access.managedGrants(values.principal)) }));
    } else if (grantAction) {
      const target = { principal: values.principal!, machine: values.machine!, session: values.session! };
      const result = action === "grant"
        ? { owner: withAccess(values.db, access => access.addManagedGrant(target.principal, target.machine, target.session, values.history)) }
        : { removed: withAccess(values.db, access => access.removeManagedGrant(target.principal, target.machine, target.session)) };
      if (action === "grant" || result.removed) store.recordGrantChange(target.principal, values.history ? "grant-history" : action as "grant" | "ungrant");
      console.log(JSON.stringify({ ok: true, action, ...target, ...(values.history ? { history: true } : {}), ...result }));
    } else {
      console.log(JSON.stringify({ ok: true, audit: store.audit(values.principal) }));
    }
  } catch (error) {
    if (outputCreated) {
      try { unlinkSync(values["out-file"]!); } catch { /* unusable file, never echo it */ }
    }
    throw error;
  } finally { store.close(); }
}

function withAccess<T>(path: string, use: (access: AccessStore) => T): T {
  const access = new AccessStore(path);
  try { return use(access); } finally { access.close(); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try { runTestCredential(process.argv.slice(2)); }
  catch {
    // SQLite/OS/argument errors can include paths or user input. Fixed output
    // deliberately excludes raw errors, credentials, token hashes and argv.
    console.error("test-credential: operation failed; check action, managed principal, database, grant target and private output path");
    process.exitCode = 1;
  }
}
