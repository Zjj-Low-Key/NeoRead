import { Agent, request } from 'node:https';
import { manifestName, manifestLimit, repository } from './channel.mjs';
import { rangeDownload } from './range-download.mjs';

const api = new URL(`https://api.github.com/repos/${repository}/`);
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
  async function get(path, signal, binary = false, assetSize) {
    const headers = { 'User-Agent': 'NeoRead-Companion', Accept: binary ? 'application/octet-stream' : 'application/vnd.github+json' };
    let response = await transport(new URL(path, api), signal, {
      ...headers, 'X-GitHub-Api-Version': '2022-11-28',
    });
    if (binary && [301, 302, 303, 307, 308].includes(response.statusCode)) {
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
      const info = await json(await get('releases/latest', signal), 128 * 1024);
      if (info.draft !== false || info.prerelease !== false || !Array.isArray(info.assets)) throw new Error('Invalid stable release');
      const asset = name => {
        const a = info.assets.find(x => x.name === name && x.state === 'uploaded');
        if (!Number.isSafeInteger(a?.id) || a.id < 1) throw new Error('Missing release asset');
        return a;
      };
      const metadata = asset(manifestName);
      const envelope = await json(await get(`releases/assets/${metadata.id}`, signal, true), manifestLimit);
      return {
        tag: info.tag_name, envelope,
        async download(expected, downloadSignal = AbortSignal.timeout(15 * 60_000)) {
          const a = asset(expected.name);
          if (a.size !== expected.size || (a.digest && a.digest !== `sha256:${expected.sha256}`)) throw new Error('Release asset does not match signed manifest');
          return get(`releases/assets/${a.id}`, downloadSignal, true, expected.size);
        },
      };
    },
  };
}
