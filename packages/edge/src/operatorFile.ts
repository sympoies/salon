import { lstatSync, writeFileSync } from "node:fs";

// Files an operator command reads or writes. They can hold session identities,
// so only their owner may access them and a symbolic link is never followed.
export function requirePrivateFile(path: string): void {
  const file = lstatSync(path);
  if (!file.isFile() || file.isSymbolicLink() || file.uid !== process.getuid?.() || (file.mode & 0o077) !== 0) {
    throw new Error("input must be a private regular file owned by the current Unix user");
  }
}

/** Creates a private file and refuses an existing path. */
export function createPrivateFile(path: string, content: string): void {
  writeFileSync(path, content, { flag: "wx", mode: 0o600 });
}
