import { Agent, request } from 'node:https';
import { manifestName, manifestLimit, repository } from './channel.mjs';
import { rangeDownload } from './range-download.mjs';

const releases = `https://github.com/${repository}/releases`;
const assetHosts = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com']);
const direct = new Agent({ keepAlive: false }); // Never read system proxy settings or proxy env vars.
export function permittedAssetRedirect(raw) {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || !assetHosts.has(url.hostname) || url.port || url.username || url.password || url.hash) {
    throw new Error('Untrusted release asset location');
  }
  return url;
}

const open = (url, signal, headers) => new Promise((resolve, reject) => {
  const req = request(url, { agent: direct, signal, headers }, resolve);
  req.once('error', reject);
  req.setTimeout(20_000, () => req.destroy(new Error('GitHub transfer stalled')));
  req.end();
});

async function json(response, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of response) {
    if ((size += chunk.length) > limit) throw new Error('GitHub response exceeds limit');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks));
}

export function githubReleases({ transport = open } = {}) {
  const headers = { 'User-Agent': 'NeoRead-Companion', 'Cache-Control': 'no-cache' };
  const redirects = [301, 302, 303, 307, 308];
  async function get(path, signal, assetSize) {
    let response = await transport(new URL(path), signal, headers);
    if (redirects.includes(response.statusCode)) {
      const target = response.headers.location;
      response.destroy();
      const url = permittedAssetRedirect(target);
      if (assetSize) return rangeDownload(url, assetSize, signal, headers, transport);
      response = await transport(url, signal, headers);
    }
    if (response.statusCode !== 200) {
      response.destroy();
      throw new Error(response.statusCode === 401 || response.statusCode === 403 || response.statusCode === 404 ? 'access' : 'unavailable');
    }
    return response;
  }
  return {
    async latest(signal) {
      const latest = `${releases}/latest/download/${manifestName}`;
      const response = await transport(new URL(latest), signal, headers);
      response.destroy();
      if (!redirects.includes(response.statusCode) || !response.headers.location) throw new Error('access');
      const to = new URL(response.headers.location, latest);
      const tag = to.pathname.split('/').at(-2);
      if (!/^v\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(tag) || to.href !== `${releases}/download/${tag}/${manifestName}`) throw new Error('Untrusted release tag');
      const envelope = await json(await get(to.href, signal), manifestLimit);
      return {
        tag, envelope,
        async download(expected, downloadSignal = AbortSignal.timeout(15 * 60_000)) {
          return get(`${releases}/download/${tag}/${encodeURIComponent(expected.name)}`, downloadSignal, expected.size);
        },
      };
    },
  };
}
