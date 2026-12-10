import { maxWorkspaceEnvelopeBytes, verifyWorkspaceManifest, workspaceManifestName, WorkspaceUpdateError, workspaceUpdate, type WorkspaceArch, type WorkspaceManifest } from './workspace-update-channel';

const releases = `https://github.com/${workspaceUpdate.repository}/releases`;
const cdn = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com']);
const redirected = (s: number) => [301, 302, 303, 307, 308].includes(s);

async function location(response: Response, base: string) {
  await response.body?.cancel();
  try {
    const raw = response.headers.get('location');
    if (raw) return new URL(raw, base);
  } catch { /* Do not put presigned URLs in errors. */ }
  throw new WorkspaceUpdateError('redirect');
}

async function envelope(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new WorkspaceUpdateError('manifest');
  const chunks: Uint8Array[] = []; let bytes = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      if ((bytes += value.byteLength) > maxWorkspaceEnvelopeBytes) throw new WorkspaceUpdateError('manifest');
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(chunks, bytes)));
  } catch { throw new WorkspaceUpdateError('manifest'); }
  finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export async function checkWorkspaceRelease({arch, currentBuild, signal, request, verifyManifest = verifyWorkspaceManifest}: {
  arch: WorkspaceArch; currentBuild: number; signal: AbortSignal;
  request: (url: string, init: RequestInit) => Promise<Response>; verifyManifest?: typeof verifyWorkspaceManifest;
}): Promise<{status:'latest'} | {status:'available'; manifest: WorkspaceManifest; download:(signal:AbortSignal)=>Promise<Response>}> {
  async function open(url: string, signal: AbortSignal) {
    try { return await request(url, {signal, cache:'no-store', redirect:'manual', credentials:'omit'}); }
    catch { throw new WorkspaceUpdateError('network'); }
  }
  async function failure(res: Response, missing: 'missing_asset'|'not_found') : Promise<never> {
    await res.body?.cancel();
    throw new WorkspaceUpdateError(res.status === 404 ? missing : redirected(res.status) ? 'redirect' : 'api', res.status);
  }
  async function asset(url: string, signal: AbortSignal) {
    let res = await open(url, signal);
    if (redirected(res.status)) {
      const to = await location(res, url);
      if (to.protocol !== 'https:' || !cdn.has(to.hostname) || to.username || to.password || to.port || to.hash) throw new WorkspaceUpdateError('redirect');
      res = await open(to.href, signal);
    }
    return res.status === 200 ? res : failure(res, 'missing_asset');
  }
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  const name = workspaceManifestName(arch), latest = `${releases}/latest/download/${name}`;
  const res = await open(latest, deadline);
  if (!redirected(res.status)) return failure(res, 'not_found');
  const to = await location(res, latest), tag = to.pathname.split('/').at(-2);
  if (!tag || !/^v\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(tag) || to.href !== `${releases}/download/${tag}/${name}`) throw new WorkspaceUpdateError('redirect');
  const manifest = verifyManifest(await envelope(await asset(to.href, deadline)), {tag, arch});
  if (manifest.build <= currentBuild) return {status:'latest'};
  return {status:'available', manifest, download: signal => asset(`${releases}/download/${tag}/${manifest.archive.name}`, signal)};
}
