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
const token = "ghp_private_token_for_test";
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
const api = `https://api.github.com/repos/${workspace.update.repository}`;
const list = `${api}/releases?per_page=30&page=1`;
const manifestURL = `${api}/releases/assets/42`;
const zipURL = `${api}/releases/assets/43`;
const cdnURL = "https://release-assets.githubusercontent.com/private-zip?temporary=asset-credential";

function envelope(manifest: WorkspaceManifest, privateKey = signer.privateKey) {
  const raw = Buffer.from(JSON.stringify(manifest));
  return { payload: raw.toString("base64"), signature: sign("sha256", raw, privateKey).toString("base64") };
}

function release(manifest = candidate, id = 42) {
  return {
    tag_name: manifest.tag, draft: false, prerelease: false,
    assets: [
      { state: "uploaded", id, name: workspaceManifestName(manifest.arch) },
      { state: "uploaded", id: id + 1, name: manifest.archive.name,
        size: manifest.archive.size, digest: `sha256:${manifest.archive.sha256}` },
    ],
  };
}

function check(request: Parameters<typeof checkWorkspaceRelease>[0]["request"], currentBuild = 1, credential = async (): Promise<string | undefined> => token) {
  return checkWorkspaceRelease({
    ...target, request, currentBuild, credential, signal: new AbortController().signal,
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

it("chooses the highest signed desktop build independently of release order and public version", async () => {
  const olderDesktop: WorkspaceManifest = {
    ...candidate, tag: "v0.10.0", build: 1, version: "0.15.0",
    archive: { ...candidate.archive, name: workspaceArchiveName("arm64", 1) },
  };
  const request = vi.fn(async (url: string) => {
    if (url === list) return Response.json([
      { ...release(), tag_name: "v0.11.0", assets: [{ name: "neoread-update.json" }] },
      release(olderDesktop, 44), release(),
    ]);
    if (url === manifestURL) return Response.json(envelope(candidate));
    if (url === `${api}/releases/assets/44`) return Response.json(envelope(olderDesktop));
    throw new Error("Unexpected URL");
  });
  await expect(check(request)).resolves.toMatchObject({ status: "available", manifest: { build: 2, notes: candidate.notes } });
  for (const installed of [2, 3]) await expect(check(request, installed)).resolves.toEqual({ status: "latest" });
  expect(request.mock.calls.filter(([url]) => url === list)).toHaveLength(3);
});

it("stops when two published releases reuse a personal build number", async () => {
  const conflicting = { ...candidate, tag: "v0.9.1" };
  const request = vi.fn(async (url: string) => url === list
    ? Response.json([release(), release(conflicting, 44)])
    : Response.json(envelope(url === manifestURL ? candidate : conflicting)));
  await expect(check(request)).rejects.toMatchObject({ code: "conflicting_build" });
});

it("distinguishes missing credentials, missing desktop assets, repo access, and GitHub errors", async () => {
  const request = vi.fn(async () => Response.json([]));
  await expect(check(request, 1, async () => undefined)).rejects.toMatchObject({ code: "no_auth" });
  expect(request).not.toHaveBeenCalled();
  await expect(check(request)).rejects.toMatchObject({ code: "not_found" });
  for (const [status, code] of [[401, "auth_rejected"], [404, "repo_not_found"], [503, "api"]] as const) {
    await expect(check(async () => new Response(null, { status }))).rejects.toMatchObject({ code });
  }
  await expect(check(async () => { throw new Error("private request data"); }))
    .rejects.toMatchObject({ code: "network", message: expect.not.stringContaining("private request data") });
  await expect(check(async (url) => url === list ? Response.json([release()]) : new Response(null, { status: 404 })))
    .rejects.toMatchObject({ code: "missing_asset" });
});

it("sends auth only to the pinned repo's API, not the GitHub asset host", async () => {
  const request = vi.fn(async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe("manual");
    expect(init.cache).toBe("no-store");
    expect(init.credentials).toBe("omit");
    expect(new Headers(init.headers).get("authorization")).toBe(url === cdnURL ? null : `Bearer ${token}`);
    if (url === list) return Response.json([release()]);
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

it("does not fall back to a different release when the newest signed ZIP is absent or has a different digest", async () => {
  const newer: WorkspaceManifest = {
    ...candidate, build: 3, tag: "v0.10.0",
    archive: { ...candidate.archive, name: workspaceArchiveName("arm64", 3) },
  };
  for (const errorCode of ["missing_asset", "integrity"]) {
    const listed = release(newer, 44);
    if (errorCode === "missing_asset") listed.assets.pop();
    else listed.assets[1].digest = `sha256:${"0".repeat(64)}`;
    const request = vi.fn(async (url: string) => url === list
      ? Response.json([listed, release()])
      : Response.json(envelope(url === manifestURL ? candidate : newer)));
    await expect(check(request)).rejects.toMatchObject({ code: errorCode });
    expect(request.mock.calls.map(([url]) => url)).not.toContain(zipURL);
  }
});

it("returns the native redirect as a response instead of following it with API credentials", async () => {
  const request = new EventEmitter();
  const followRedirect = vi.fn();
  const abort = vi.fn();
  native.request.mockReturnValueOnce(Object.assign(request, {
    abort,
    followRedirect,
    end: () => request.emit("redirect", 302, "GET", cdnURL),
  }));
  const response = await requestWorkspaceUpdate(zipURL, { headers: { Authorization: `Bearer ${token}` } });
  expect(response.status).toBe(302);
  expect(response.headers.get("location")).toBe(cdnURL);
  expect(abort).toHaveBeenCalledOnce();
  expect(followRedirect).not.toHaveBeenCalled();
});

it("rejects an untrusted or second redirect without leaking the URL", async () => {
  const untrusted = "https://release-assets.githubusercontent.com.evil.example/private?presigned=abc";
  for (const url of [untrusted, cdnURL]) {
    const request = vi.fn(async (location: string) => {
      if (location === list) return Response.json([release()]);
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
