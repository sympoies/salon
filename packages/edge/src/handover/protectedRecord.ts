import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type Stats } from "node:fs";
import { join, sep } from "node:path";
import { uniqueKeys } from "../resumeMove.ts";
import { HandoverError, identity, oneOf, shape, type Identity } from "./events.ts";

// Records that only the host operator writes, in the fixed system directory of domain-handover-v1.
// Nothing is cached: every read opens the path again, so a replacement or an unlink applies at once.

const SYSTEM_DIRECTORY = process.platform === "darwin" ? ["private", "etc", "agent-session"] : ["etc", "agent-session"];
const MAX_DESIGNATION_BYTES = 4096;

const designation = shape({ schema_version: oneOf("agent-session.current-coordinator.v1"), coordinator: identity });

export type ProtectedRead = { readonly value: unknown } | { readonly failure: "missing" | "invalid" };

export class ProtectedRecords {
  readonly #root: string;
  readonly #ownerUid: number;

  /** Only tests pass arguments. No configuration, environment value or request reaches them. */
  constructor(root: string = sep, ownerUid = 0) { this.#root = root; this.#ownerUid = ownerUid; }

  #trusted(file: Stats): boolean { return file.uid === this.#ownerUid && (file.mode & 0o022) === 0; }

  /** Reads one JSON file through the descriptor that was checked. */
  read(name: string, maxBytes: number): ProtectedRead {
    let descriptor: number | undefined;
    try {
      // Every directory above the file belongs to the owner and is closed to other writers, so nobody
      // else can exchange a component between this check and the open.
      let path = this.#root;
      for (const component of ["", ...SYSTEM_DIRECTORY]) {
        path = join(path, component);
        const directory = lstatSync(path);
        if (!directory.isDirectory() || !this.#trusted(directory)) return { failure: "invalid" };
      }
      // O_NONBLOCK: opening a FIFO must not hang before the file type is known.
      descriptor = openSync(join(path, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const file = fstatSync(descriptor);
      if (!file.isFile() || !this.#trusted(file)) return { failure: "invalid" };
      const bytes = Buffer.alloc(maxBytes + 1);
      let length = 0;
      for (let read = -1; read !== 0 && length < bytes.length; length += read) read = readSync(descriptor, bytes, length, bytes.length - length, null);
      if (length > maxBytes) return { failure: "invalid" };
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
      const value: unknown = JSON.parse(text);
      return uniqueKeys(text) ? { value } : { failure: "invalid" };
    } catch (error) {
      return { failure: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "invalid" };
    } finally { if (descriptor !== undefined) closeSync(descriptor); }
  }

  /** The coordinator that the operator designates now. */
  currentCoordinator(): Identity {
    const record = this.read("current-coordinator.json", MAX_DESIGNATION_BYTES);
    if ("failure" in record) throw new HandoverError(`coordinator-record-${record.failure}`);
    try { return designation(record.value).coordinator; }
    catch { throw new HandoverError("coordinator-record-invalid"); }
  }
}
