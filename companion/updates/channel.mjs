import { createPublicKey, verify } from 'node:crypto';

export const repository = 'Zjj-Low-Key/NeoRead-Companion';
export const releaseKey = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEthuh6sUVsHaYhqw49WfmbK86eX027PxSmtxrMFUF9lfWGgYtlwJ1yKzNllOMjxv3oA3xK+lTjTFcKVyOavZJJA==';
export const manifestName = 'neoread-update.json';
export const manifestLimit = 8192;
export const maxAssetSize = 200 * 1024 * 1024;
export const platforms = ['mac', 'android'];
export const assetName = (platform, version) => `NeoRead-Companion-${version}-${{ mac: 'arm64.dmg', android: 'test.apk' }[platform]}`;
const key = createPublicKey({ key: Buffer.from(releaseKey, 'base64'), format: 'der', type: 'spki' });

export function verifyEnvelope(envelope, publicKey = key) {
  const decode = (s, limit) => {
    if (typeof s !== 'string' || s.length > limit || !/^[A-Za-z0-9+/]+={0,2}$/.test(s)) throw new Error('Invalid update encoding');
    return Buffer.from(s, 'base64');
  };
  const payload = decode(envelope?.payload, manifestLimit);
  if (!verify('sha256', payload, publicKey, decode(envelope?.signature, 104))) throw new Error('Invalid update signature');
  const m = JSON.parse(payload);
  if (m?.schema !== 1 || typeof m.version !== 'string' || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(m.version) || !Number.isInteger(m.build) ||
      m.build < 1 || m.build > 99_999_999) throw new Error('Invalid update version');
  for (const platform of platforms) {
    const a = m.assets?.[platform];
    if (!a || a.name !== assetName(platform, m.version) || !Number.isInteger(a.size) || a.size < 1 ||
        a.size > maxAssetSize || !/^[0-9a-f]{64}$/.test(a.sha256)) throw new Error('Invalid update asset');
  }
  return m;
}
