import { Agent, request } from 'node:https';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access } from 'node:fs/promises';
import { manifestName, manifestLimit, repository } from './channel.mjs';
import { rangeDownload } from './range-download.mjs';

const api = new URL(`https://api.github.com/repos/${repository}/`);
const assetHosts = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com']);
const direct = new Agent({ keepAlive: false }); // Never read system proxy settings or proxy env vars.
const exec = promisify(execFile);
const [owner] = repository.split('/');

async function readCredential() {
  // Optional fine-grained token (repository Contents: Read-only) in the login Keychain.
  const env = { HOME: process.env.HOME || '', PATH: '/usr/bin:/bin' };
  const valid = token => /^[A-Za-z0-9_]{20,512}$/.test(token);
  try {
    const { stdout } = await exec('/usr/bin/security', ['find-generic-password', '-s', 'NeoRead Companion GitHub Releases', '-a', owner, '-w'],
      { timeout: 8_000, maxBuffer: 4096, env });
    if (valid(stdout.trim())) return stdout.trim();
  } catch { /* fall back to the existing local gh login */ }
  for (const cli of ['/opt/homebrew/bin/gh', '/usr/local/bin/gh']) {
    try {
      await access(cli);
      const { stdout } = await exec(cli, ['auth', 'token', '--hostname', 'github.com', '--user', owner], {
        timeout: 5_000, maxBuffer: 4096, env,
      });
      const token = stdout.trim();
      if (valid(token)) return token;
    } catch { /* never log credential-helper output */ }
  }
  throw new Error('credentials');
}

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

export function githubReleases({ credential = readCredential, transport = open } = {}) {
  async function get(path, token, signal, binary = false, assetSize) {
    const headers = { 'User-Agent': 'NeoRead-Companion', Accept: binary ? 'application/octet-stream' : 'application/vnd.github+json' };
    let response = await transport(new URL(path, api), signal, {
      ...headers, Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28',
    });
    if (binary && [301, 302, 303, 307, 308].includes(response.statusCode)) {
      const target = response.headers.location;
      response.destroy();
      // Never send the GitHub token to the CDN, even if GitHub supplied the URL.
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
      const token = await credential();
      const info = await json(await get('releases/latest', token, signal), 128 * 1024);
      if (info.draft !== false || info.prerelease !== false || !Array.isArray(info.assets)) throw new Error('Invalid stable release');
      const asset = name => {
        const a = info.assets.find(x => x.name === name && x.state === 'uploaded');
        if (!Number.isSafeInteger(a?.id) || a.id < 1) throw new Error('Missing release asset');
        return a;
      };
      const metadata = asset(manifestName);
      const envelope = await json(await get(`releases/assets/${metadata.id}`, token, signal, true), manifestLimit);
      return {
        tag: info.tag_name, envelope,
        async download(expected, downloadSignal = AbortSignal.timeout(15 * 60_000)) {
          const a = asset(expected.name);
          if (a.size !== expected.size || (a.digest && a.digest !== `sha256:${expected.sha256}`)) throw new Error('Release asset does not match signed manifest');
          return get(`releases/assets/${a.id}`, token, downloadSignal, true, expected.size);
        },
      };
    },
  };
}
