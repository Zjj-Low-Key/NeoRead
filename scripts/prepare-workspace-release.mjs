import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, sign } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, join, resolve } from "node:path";
import desktop from "../apps/desktop/package.json" with { type: "json" };
import workspace from "../apps/desktop/workspace-product.json" with { type: "json" };
import {
  maxWorkspaceArchiveBytes,
  verifyWorkspaceManifest,
  workspaceArchiveName,
  workspaceBundle,
  workspaceManifestName,
} from "../apps/desktop/main/workspace-update-channel.ts";
import { verifyWorkspaceBundle } from "../apps/desktop/main/workspace-update-mac.ts";

const [, , tag, bundlePath, outputPath, notesPath, extra] = process.argv;
const { arch, platform } = process;
if (!tag || !bundlePath || !outputPath || !notesPath || extra ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(tag))
  throw new Error("Usage: node scripts/prepare-workspace-release.mjs <release-tag> <NeoRead.app> <new-output-directory> <release-notes.txt>");
if (platform !== "darwin" || (arch !== "arm64" && arch !== "x64"))
  throw new Error("Run with native Node.js on the Mac that built the workspace app.");
const bundle = resolve(bundlePath);
const output = resolve(outputPath);
if (basename(bundle) !== workspaceBundle) throw new Error(`Expected ${workspaceBundle}`);
const notesFile = await lstat(notesPath);
if (!notesFile.isFile() || notesFile.size > 12 * 1024) throw new Error("Expected a short plain-text release notes file.");
const notes = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(notesPath)).replaceAll("\r\n", "\n").trim();
if (!notes || notes.length > 2400) throw new Error("Expected 1–2400 characters of plain-text release notes.");
const manifest = {
  schema: 1,
  product: workspace.appId,
  repository: workspace.update.repository,
  platform,
  arch,
  tag,
  build: workspace.update.build,
  version: desktop.version,
  notes,
};
await verifyWorkspaceBundle(bundle, manifest);

function publisherSignature(payload) {
  const directory = join(homedir(), "Library", "Application Support", "NeoRead Workspace Signing");
  const options = { stdio: ["pipe", "pipe", "pipe"], timeout: 10_000, maxBuffer: 32 * 1024 };
  let password;
  let pem;
  try {
    password = execFileSync("/usr/bin/security", [
      "find-generic-password", "-s", "io.github.zjj-low-key.neoread-workspace.signing",
      "-a", userInfo().username, "-w",
    ], options);
    // Use the existing workspace identity, never the legacy Companion publisher key.
    // Password is provided on stdin and decrypted key is read only into memory.
    pem = execFileSync("/usr/bin/openssl", [
      "pkcs12", "-in", join(directory, "neoread-sign.p12"), "-passin", "stdin", "-nocerts", "-nodes",
    ], { ...options, input: password });
    const start = pem.indexOf("-----BEGIN ");
    if (start < 0) throw new Error();
    return sign("sha256", payload, createPrivateKey(pem.subarray(start)));
  } catch {
    // No subprocess output, command environment, passwords or key data in errors.
    throw new Error("Cannot use the existing workspace signer. Check the local signing identity and unlocked Keychain.");
  } finally {
    password?.fill(0);
    pem?.fill(0);
  }
}

// Never replace files from a previous release attempt or another product.
await mkdir(output, { mode: 0o700 });
try {
  const name = workspaceArchiveName(arch, manifest.build);
  const archive = join(output, name);
  execFileSync("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", bundle, archive], { stdio: "inherit" });
  const { size } = await lstat(archive);
  if (size < 1 || size > maxWorkspaceArchiveBytes) throw new Error("Workspace ZIP size outside supported bounds.");
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(archive)) {
    bytes += chunk.length;
    hash.update(chunk);
  }
  if (bytes !== size) throw new Error("Workspace ZIP changed while preparing release.");
  const payload = Buffer.from(JSON.stringify({ ...manifest, archive: { name, size, sha256: hash.digest("hex") } }));
  const envelope = { payload: payload.toString("base64"), signature: publisherSignature(payload).toString("base64") };
  verifyWorkspaceManifest(envelope, { arch, tag });
  const metadata = workspaceManifestName(arch);
  await writeFile(join(output, metadata), `${JSON.stringify(envelope)}\n`, { flag: "wx", mode: 0o600 });
  console.log(`Prepared ${tag}, personal desktop build ${manifest.build}: ${name}, ${metadata}`);
} catch (error) {
  await rm(output, { recursive: true, force: true });
  throw error;
}
