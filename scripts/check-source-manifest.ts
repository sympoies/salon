import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

const MANIFEST = "docs/core-source-manifest.json";

type SourceManifest = {
  files: Record<string, string>;
  addedLicenseNotices: Record<string, string>;
  normalizedEofFiles: string[];
  adaptedFiles: Record<string, { upstreamSha256: string; importedSha256: string }>;
  acceptedChangeFiles: string[];
  implementationInput: { files: Record<string, unknown> };
};

const manifest = JSON.parse(readFileSync(MANIFEST, "utf8")) as SourceManifest;
// `excludedFiles` and `excludedTestCases` are left out: they name files that were not imported.
const named = new Set([
  ...Object.keys(manifest.files),
  ...Object.keys(manifest.addedLicenseNotices),
  ...manifest.normalizedEofFiles,
  ...Object.keys(manifest.adaptedFiles),
  ...manifest.acceptedChangeFiles,
  ...Object.keys(manifest.implementationInput.files),
]);

const violations = [...named].filter((path) => !existsSync(path)).map((path) => `${path}: file does not exist`);
// Only `importedSha256` describes the current file; every other digest is a historical identity.
for (const [path, { importedSha256 }] of Object.entries(manifest.adaptedFiles)) {
  if (!existsSync(path)) continue;
  const current = createHash("sha256").update(readFileSync(path)).digest("hex");
  if (current !== importedSha256) violations.push(`${path}: importedSha256 is ${importedSha256}, current file is ${current}`);
}

if (violations.length) {
  console.error(`${MANIFEST} does not match the repository:\n${violations.join("\n")}`);
  process.exit(1);
}
console.log("source manifest: ok");
