import { execFile } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { lstat, mkdtemp, open, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import workspace from "../workspace-product.json" with { type: "json" };
import { workspaceBundle, workspaceUpdate, type WorkspaceBuild } from "./workspace-update-channel.ts";

const run = promisify(execFile);

// A workspace build is thin and native. Read its Mach-O header rather than
// using lipo, whose stub requires the Command Line Tools on a user's Mac.
async function verifyArchitecture(path: string, arch: WorkspaceBuild["arch"]) {
  const file = await open(path, "r");
  try {
    const header = Buffer.alloc(8);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    const cpu = arch === "arm64" ? 0x0100000c : 0x01000007;
    if (bytesRead !== header.length || header.readUInt32LE(0) !== 0xfeedfacf ||
        header.readUInt32LE(4) !== cpu) throw new Error("Unexpected Mach-O architecture");
  } finally {
    await file.close();
  }
}

export async function verifyWorkspaceBundle(bundle: string, expected: WorkspaceBuild, signal?: AbortSignal) {
  if (!(await lstat(bundle)).isDirectory()) throw new Error("Expected a regular app bundle");
  const options = { timeout: 120_000, maxBuffer: 64 * 1024, signal };
  const scratch = await mkdtemp(join(tmpdir(), "neoread-workspace-cert-"));
  try {
    const prefix = join(scratch, "leaf");
    await run("/usr/bin/codesign", ["-d", `--extract-certificates=${prefix}`, bundle], options);
    const leaf = new X509Certificate(await readFile(`${prefix}0`));
    const now = Date.now();
    if (leaf.fingerprint256.replaceAll(":", "").toLowerCase() !== workspaceUpdate.certificateSHA256 ||
        now < Date.parse(leaf.validFrom) || now > Date.parse(leaf.validTo))
      throw new Error("Unexpected or expired personal signing certificate");
    await run("/usr/bin/codesign", [
      "--verify", "--strict", "--deep", "--all-architectures",
      "-R", `=identifier "${workspace.appId}" and certificate leaf = H"${leaf.fingerprint.replaceAll(":", "")}"`,
      bundle,
    ], options);
    for (const [key, value] of [
      ["CFBundleIdentifier", workspace.appId],
      ["CFBundleVersion", String(expected.build)],
      ["CFBundleShortVersionString", expected.version],
      ["CFBundleExecutable", workspace.productName],
    ]) {
      const { stdout } = await run("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", join(bundle, "Contents/Info.plist")], options);
      if (stdout.trimEnd() !== value) throw new Error(`Invalid ${key}`);
    }
    await verifyArchitecture(join(bundle, "Contents", "MacOS", workspace.productName), expected.arch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function verifyWorkspaceArchive(archive: string, expected: WorkspaceBuild, scratch: string, signal: AbortSignal) {
  const destination = await mkdtemp(join(scratch, "bundle-"));
  try {
    // The ZIP's exact bytes have already been authenticated. Verify the resulting
    // app before giving that same ZIP (not an arbitrary URL) to Squirrel.Mac.
    await run("/usr/bin/ditto", ["-x", "-k", archive, destination], { timeout: 5 * 60_000, signal });
    const entries = await readdir(destination);
    if (entries.length !== 1 || entries[0] !== workspaceBundle) throw new Error("Unexpected archive layout");
    await verifyWorkspaceBundle(join(destination, workspaceBundle), expected, signal);
  } finally {
    // Electron's patched fs treats *.asar as directories during recursive rm.
    // Remove this private mkdtemp tree as physical files, even after an abort.
    await run("/bin/rm", ["-rf", "--", destination]);
  }
}
