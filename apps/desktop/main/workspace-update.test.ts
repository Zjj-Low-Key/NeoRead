import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import workspace from "../workspace-product.json";
import { verifyWorkspaceManifest, workspaceArchiveName, workspaceManifestName, type WorkspaceManifest } from "./workspace-update-channel";
import { saveWorkspaceArchive } from "./workspace-update-download";
import { checkWorkspaceRelease } from "./workspace-update-github";
import { requestWorkspaceUpdate } from "./workspace-update-network";

const native = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("electron", () => ({ net: { request: native.request } }));

const signer = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const otherSigner = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const tag = "v0.9.0";
const blob = "fixture ZIP bytes";
const candidate: WorkspaceManifest = {
  schema: 1, repository: workspace.update.repository, product: workspace.appId,
  platform: "darwin", arch: "arm64", version: "0.14.1", build: 2, tag,
  notes: "支持离线下载书库。",
  archive: {
    name: workspaceArchiveName("arm64", 2), size: Buffer.byteLength(blob),
    sha256: createHash("sha256").update(blob).digest("hex"),
  },
};
const target = { arch: "arm64", tag } as const;
const releases = `https://github.com/${workspace.update.repository}/releases`;
const list = `${releases}/latest/download/${workspaceManifestName(target.arch)}`;
const manifestURL = `${releases}/download/${tag}/${workspaceManifestName(target.arch)}`;
const zipURL = `${releases}/download/${tag}/${candidate.archive.name}`;
const cdnURL = "https://release-assets.githubusercontent.com/private-zip?temporary=asset-credential";

function envelope(manifest: WorkspaceManifest, privateKey = signer.privateKey) {
  const raw = Buffer.from(JSON.stringify(manifest));
  return { payload: raw.toString("base64"), signature: sign("sha256", raw, privateKey).toString("base64") };
}

function check(request: Parameters<typeof checkWorkspaceRelease>[0]["request"], currentBuild = 1) {
  return checkWorkspaceRelease({
    ...target, request, currentBuild, signal: new AbortController().signal,
    verifyManifest: (data, expected) => verifyWorkspaceManifest(data, expected, signer.publicKey),
  });
}

it("rejects a different release signer even when all signed fields are well formed", () => {
  expect(() => verifyWorkspaceManifest(envelope(candidate, otherSigner.privateKey), target, signer.publicKey))
    .toThrow(expect.objectContaining({ code: "manifest" }));
});

it.each([
  { repository: "cynicalight/NeoRead" }, { product: "io.github.cynicalight.neoread" },
  { arch: "x64" }, { platform: "win32" }, { tag: "v0.9.1" }, { build: 0 },
  { archive: { ...candidate.archive, name: "NeoRead-0.14.1-arm64.dmg" } },
])("rejects valid signatures for different or unsafe targets: %o", (patch) => {
  expect(() => verifyWorkspaceManifest(envelope({ ...candidate, ...patch } as WorkspaceManifest), target, signer.publicKey))
    .toThrow(expect.objectContaining({ code: "manifest" }));
});

it("offers only newer signed builds and never downgrades", async () => {
  const request = async (url: string) => url === list ? Response.redirect(manifestURL) : Response.json(envelope(candidate));
  await expect(check(request)).resolves.toMatchObject({status:"available", manifest:{build:2}});
  for (const installed of [2,3]) await expect(check(request, installed)).resolves.toEqual({status:"latest"});
});

it("does not trust another repository, release file, or tag", async () => {
  for (const url of [manifestURL.replace(workspace.update.repository, "other/repo"), manifestURL + "?x", manifestURL.replace(tag, "nightly")])
    await expect(check(async () => Response.redirect(url))).rejects.toMatchObject({code:"redirect"});
  await expect(check(async url => url === list ? Response.redirect(manifestURL) : Response.json(envelope({...candidate, tag:"v9.9.9"})))).rejects.toMatchObject({code:"manifest"});
});

it("distinguishes missing releases, missing assets, HTTP and network errors", async () => {
  for (const [status, code] of [[403,"api"],[404,"not_found"],[503,"api"]] as const)
    await expect(check(async () => new Response(null,{status}))).rejects.toMatchObject({code});
  await expect(check(async url => url === list ? Response.redirect(manifestURL) : new Response(null,{status:404}))).rejects.toMatchObject({code:"missing_asset"});
  await expect(check(async () => {throw Error("private URL")})).rejects.toMatchObject({code:"network",message:expect.not.stringContaining("private URL")});
});

it("checks and downloads from the public release without credentials", async () => {
  const request = vi.fn(async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe("manual");
    expect(init.cache).toBe("no-store");
    expect(init.credentials).toBe("omit");
    expect(new Headers(init.headers).has("authorization")).toBe(false);
    if (url === list) return Response.redirect(manifestURL);
    if (url === manifestURL) return Response.json(envelope(candidate));
    if (url === zipURL) return Response.redirect(cdnURL);
    if (url === cdnURL) return new Response(blob);
    throw new Error("Unexpected URL");
  });
  const result = await check(request);
  if (result.status !== "available") throw new Error("Expected update");
  expect(await (await result.download(new AbortController().signal)).text()).toBe(blob);
  expect(request.mock.calls.map(([url]) => url)).toEqual([list, manifestURL, zipURL, cdnURL]);
});

it("pins the ZIP even if the latest release changes during download", async () => {
  const fetch = vi.fn(async (url:string) => url === list ? Response.redirect(manifestURL) : url === manifestURL ? Response.json(envelope(candidate)) : new Response(null,{status:404}));
  const result = await check(fetch);
  if (result.status !== "available") throw Error("Expected update");
  await expect(result.download(new AbortController().signal)).rejects.toMatchObject({code:"missing_asset"});
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([list,manifestURL,zipURL]);
});

it("returns the native redirect for host validation rather than following it", async () => {
  const request = new EventEmitter();
  const followRedirect = vi.fn();
  const abort = vi.fn();
  native.request.mockReturnValueOnce(Object.assign(request, {
    abort,
    followRedirect,
    end: () => request.emit("redirect", 302, "GET", cdnURL),
  }));
  const response = await requestWorkspaceUpdate(zipURL, {});
  expect(response.status).toBe(302);
  expect(response.headers.get("location")).toBe(cdnURL);
  expect(abort).toHaveBeenCalledOnce();
  expect(followRedirect).not.toHaveBeenCalled();
});

it("rejects an untrusted or second redirect without leaking the URL", async () => {
  const untrusted = "https://release-assets.githubusercontent.com.evil.example/private?presigned=abc";
  for (const url of [untrusted, cdnURL]) {
    const request = vi.fn(async (location: string) => {
      if (location === list) return Response.redirect(manifestURL);
      if (location === manifestURL) return Response.json(envelope(candidate));
      if (location === zipURL) return Response.redirect(url);
      if (location === cdnURL) return Response.redirect(untrusted);
      throw new Error("Unexpected redirect");
    });
    const result = await check(request);
    if (result.status !== "available") throw new Error("Expected update");
    await expect(result.download(new AbortController().signal)).rejects.toMatchObject({
      code: "redirect", message: expect.not.stringContaining(untrusted),
    });
    expect(request.mock.calls.map(([location]) => location)).not.toContain(untrusted);
  }
});

it("requires exact signed ZIP size and hash even when the server omits Content-Length", async () => {
  const directory = await mkdtemp(join(tmpdir(), "workspace-update-test-"));
  try {
    const valid = join(directory, "valid.zip");
    await saveWorkspaceArchive(new Response(blob), candidate.archive, valid, () => {});
    expect(await readFile(valid, "utf8")).toBe(blob);
    for (const [i, data] of [blob.slice(1), `${blob}!`, blob.replace("Z", "z")].entries())
      await expect(saveWorkspaceArchive(new Response(data), candidate.archive, join(directory, `${i}.zip`), () => {}))
        .rejects.toMatchObject({ code: "integrity" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
