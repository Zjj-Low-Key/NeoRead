import {
  maxWorkspaceEnvelopeBytes,
  verifyWorkspaceManifest,
  workspaceManifestName,
  WorkspaceUpdateError,
  workspaceUpdate,
  type WorkspaceArch,
  type WorkspaceManifest,
} from "./workspace-update-channel";

const api = `https://api.github.com/repos/${workspaceUpdate.repository}`;
const assetHosts: Record<string, true> = {
  "release-assets.githubusercontent.com": true,
  "objects.githubusercontent.com": true,
  "github-releases.githubusercontent.com": true,
};

type Request = (url: string, init: RequestInit) => Promise<Response>;
interface ReleaseAsset {
  id: number;
  name: string;
  state: string;
  size: number;
  digest?: string | null;
}
interface Release {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  assets: ReleaseAsset[];
}

function assetRedirect(response: Response): URL {
  try {
    const url = new URL(response.headers.get("location") ?? "");
    if (url.protocol === "https:" && Object.hasOwn(assetHosts, url.hostname) &&
        !url.port && !url.username && !url.password && !url.hash) return url;
  } catch { /* Treat malformed and unpinned locations alike. */ }
  throw new WorkspaceUpdateError("redirect");
}

function isRedirect(status: number) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function json(response: Response, limit: number, failure: WorkspaceUpdateError["code"]): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new WorkspaceUpdateError(failure);
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new WorkspaceUpdateError(failure);
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes)));
  } catch (error) {
    throw error instanceof WorkspaceUpdateError ? error : new WorkspaceUpdateError(failure);
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function releaseAsset(release: Release, name: string): ReleaseAsset | undefined {
  const matches = release.assets.filter((asset) => asset?.name === name);
  if (!matches.length) return undefined;
  const [asset] = matches;
  if (matches.length !== 1 || asset.state !== "uploaded" ||
      !Number.isSafeInteger(asset.id) || asset.id < 1) throw new WorkspaceUpdateError("missing_asset");
  return asset;
}

export async function checkWorkspaceRelease({
  arch,
  currentBuild,
  signal,
  request,
  verifyManifest = verifyWorkspaceManifest,
}: {
  arch: WorkspaceArch;
  currentBuild: number;
  signal: AbortSignal;
  request: Request;
  verifyManifest?: typeof verifyWorkspaceManifest;
}): Promise<
  { status: "latest" } |
  { status: "available"; manifest: WorkspaceManifest; download: (signal: AbortSignal) => Promise<Response> }
> {
  const metadataSignal = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  async function get(path: string, signal: AbortSignal, asset = false) {
    const init: RequestInit = {
      signal, cache: "no-store", redirect: "manual", credentials: "omit",
    };
    const headers = {
      Accept: asset ? "application/octet-stream" : "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Cache-Control": "no-cache",
    };
    const open = async (url: string, options: RequestInit) => {
      try {
        return await request(url, options);
      } catch {
        // Raw fetch errors can include presigned URLs or proxy information.
        throw new WorkspaceUpdateError("network");
      }
    };
    let response = await open(`${api}/${path}`, { ...init, headers });
    if (isRedirect(response.status)) {
      void response.body?.cancel().catch(() => {});
      if (!asset) throw new WorkspaceUpdateError("redirect");
      const target = assetRedirect(response);
      response = await open(target.href, { ...init, headers: { "Cache-Control": "no-cache" } });
    }
    if (response.status === 200) return response;
    void response.body?.cancel().catch(() => {});
    if (isRedirect(response.status) || response.type === "opaqueredirect")
      throw new WorkspaceUpdateError("redirect");
    if (response.status === 404) throw new WorkspaceUpdateError(asset ? "missing_asset" : "repo_not_found");
    throw new WorkspaceUpdateError("api", response.status);
  }

  const perPage = 30;
  const builds = new Set<number>();
  let highest: { release: Release; manifest: WorkspaceManifest } | undefined;
  // /releases/latest follows the Companion release policy, not the desktop build order.
  // Scan published releases by namespace, compare signed build numbers (not public versions or tags).
  for (let page = 1; ; page++) {
    const response = await get(`releases?per_page=${perPage}&page=${page}`, metadataSignal);
    const releases = await json(response, 5 * 1024 * 1024, "api");
    if (!Array.isArray(releases) || releases.length > perPage) throw new WorkspaceUpdateError("api");
    for (const release of releases as Release[]) {
      if (release?.draft === true || release?.prerelease === true) continue;
      if (release?.draft !== false || release?.prerelease !== false ||
          typeof release.tag_name !== "string" || !Array.isArray(release.assets))
        throw new WorkspaceUpdateError("api");
      const asset = releaseAsset(release, workspaceManifestName(arch));
      if (!asset) continue;
      const envelope = await json(await get(`releases/assets/${asset.id}`, metadataSignal, true), maxWorkspaceEnvelopeBytes, "manifest");
      const manifest = verifyManifest(envelope, { tag: release.tag_name, arch });
      if (builds.has(manifest.build)) throw new WorkspaceUpdateError("conflicting_build");
      builds.add(manifest.build);
      if (!highest || highest.manifest.build < manifest.build) highest = { release, manifest };
    }
    if (releases.length < perPage) break;
  }

  if (!highest) throw new WorkspaceUpdateError("not_found");
  const { release, manifest } = highest;
  if (manifest.build <= currentBuild) return { status: "latest" };
  const asset = releaseAsset(release, manifest.archive.name);
  if (!asset) throw new WorkspaceUpdateError("missing_asset");
  if (asset.size !== manifest.archive.size ||
      (asset.digest != null && asset.digest !== `sha256:${manifest.archive.sha256}`))
    throw new WorkspaceUpdateError("integrity");
  return {
    status: "available", manifest,
    download: (signal) => get(`releases/assets/${asset.id}`, signal, true),
  };
}
