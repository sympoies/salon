import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const checker = fileURLToPath(new URL("../check-source-manifest.ts", import.meta.url));
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const historical = sha256("upstream\n");
const current = "export const a = 1;\n";

function baseManifest() {
  return {
    initialImport: { excludedFiles: { "src/not-imported.ts": "Not part of the core" } },
    excludedFiles: { "src/also-not-imported.ts": "Not part of the core" },
    files: { "src/a.ts": historical } as Record<string, string>,
    addedLicenseNotices: {} as Record<string, string>,
    normalizedEofFiles: [] as string[],
    adaptedFiles: { "src/a.ts": { upstreamSha256: historical, importedSha256: sha256(current) } } as Record<string, unknown>,
    acceptedChangeFiles: [] as string[],
    implementationInput: { files: {} as Record<string, unknown> },
  };
}

function check(edit: (manifest: ReturnType<typeof baseManifest>) => void = () => {}, source = current) {
  const root = mkdtempSync(join(tmpdir(), "source-manifest-"));
  try {
    const manifest = baseManifest();
    edit(manifest);
    mkdirSync(join(root, "docs"));
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "docs/core-source-manifest.json"), JSON.stringify(manifest));
    writeFileSync(join(root, "src/a.ts"), source);
    return spawnSync(process.execPath, [checker], { cwd: root, encoding: "utf8" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a matching manifest passes, with historical digests and excluded files left alone", () => {
  const result = check();
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("a changed adapted file or digest fails and prints the current digest", () => {
  const changed = "export const a = 2;\n";
  const cases = [
    [check(undefined, changed), sha256(changed)],
    [check((manifest) => { manifest.adaptedFiles["src/a.ts"] = { upstreamSha256: historical, importedSha256: historical }; }), sha256(current)],
  ] as const;
  for (const [result, digest] of cases) {
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, new RegExp(`src/a\\.ts: importedSha256 is [0-9a-f]{64}, current file is ${digest}`));
  }
});

test("a missing file fails from every manifest list", async (t) => {
  const gone = "src/gone.ts";
  const edits: Record<string, Parameters<typeof check>[0]> = {
    files: (manifest) => { manifest.files[gone] = historical; },
    addedLicenseNotices: (manifest) => { manifest.addedLicenseNotices[gone] = historical; },
    normalizedEofFiles: (manifest) => { manifest.normalizedEofFiles.push(gone); },
    adaptedFiles: (manifest) => { manifest.adaptedFiles[gone] = { upstreamSha256: historical, importedSha256: historical }; },
    acceptedChangeFiles: (manifest) => { manifest.acceptedChangeFiles.push(gone); },
    implementationInput: (manifest) => { manifest.implementationInput.files[gone] = {}; },
  };
  for (const [list, edit] of Object.entries(edits)) {
    await t.test(list, () => {
      const result = check(edit);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stderr, /src\/gone\.ts: file does not exist/);
    });
  }
});
