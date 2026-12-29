import { common } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { http } from '@kit.NetworkKit';

// Only the reader can be replaced. Never accept paths, URLs or a public key from the network.
const assets = ['index.html', 'pad.js', 'pad.css', 'reader.css', 'note-editor.css'];
const base = 'https://github.com/Zjj-Low-Key/NeoRead/releases/download/';
const maxHeader = 4096;
const maxBytes = 8 * 1024 * 1024;
const decoder = util.TextDecoder.create('utf-8');
const b64 = new util.Base64Helper();

interface Builtin {
  version: string;
  build: number;
  shell: number;
  publicKey: string;
}
interface Envelope {
  payload: string;
  signature: string;
}
interface Manifest {
  target: string;
  schema: number;
  shell: number;
  version: string;
  build: number;
  tag: string;
  sizes: number[];
  sha256: string;
}

async function download(path: string, limit: number): Promise<ArrayBuffer> {
  const request = http.createHttp();
  try {
    const response = await request.request(base + path, {
      usingCache: false, expectDataType: http.HttpDataType.ARRAY_BUFFER,
      maxLimit: limit, connectTimeout: 10000, readTimeout: 45000
    });
    if (response.responseCode !== 200 || !(response.result instanceof ArrayBuffer) ||
        response.result.byteLength > limit) throw new Error('Invalid response');
    return response.result;
  } catch {
    throw new Error('无法从 GitHub 下载更新，请检查网络后重试。');
  } finally { request.destroy(); }
}

export class ReaderUpdate {
  private path: string;
  private builtin: Builtin;
  private current?: Manifest;
  private files: Map<string, ArrayBuffer> = new Map();
  private header?: ArrayBuffer;

  constructor(context: common.UIAbilityContext) {
    this.path = context.filesDir + '/reader.bundle';
    this.builtin = JSON.parse(decoder.decodeToString(context.resourceManager.getRawFileContentSync('reader-version.json'))) as Builtin;
  }

  version(): string { return this.current?.version ?? this.builtin.version; }
  installed(): boolean { return !!this.current; }
  resource(path: string): ArrayBuffer | undefined { return this.files.get(path); }

  private verify(header: ArrayBuffer): Manifest {
    try {
      const envelope = JSON.parse(decoder.decodeToString(new Uint8Array(header))) as Envelope;
      const payload = b64.decodeSync(envelope.payload);
      const key = cryptoFramework.createAsyKeyGenerator('ECC256').convertKeySync({data: b64.decodeSync(this.builtin.publicKey)}, null);
      const verifier = cryptoFramework.createVerify('ECC256|SHA256');
      verifier.initSync(key.pubKey);
      if (!verifier.verifySync({data: payload}, {data: b64.decodeSync(envelope.signature)})) throw new Error('signature');
      const m = JSON.parse(decoder.decodeToString(payload)) as Manifest;
      if (m.target !== 'app.neoread.matepad' || m.schema !== 1 || !Number.isSafeInteger(m.build) || m.build < 1 ||
          !Number.isSafeInteger(m.shell) || m.shell < 1 || !/^\d+\.\d+\.\d+$/.test(m.version) ||
          !/^(harmony-)?v\d+\.\d+\.\d+$/.test(m.tag) || !/^[a-f0-9]{64}$/.test(m.sha256) ||
          !Array.isArray(m.sizes) || m.sizes.length !== assets.length ||
          !m.sizes.every((n: number) => Number.isInteger(n) && n > 0) || this.size(m) > maxBytes) throw new Error('format');
      return m;
    } catch { throw new Error('更新签名或版本信息无效，已停止更新。'); }
  }

  private size(m: Manifest): number { return m.sizes.reduce((a: number, b: number) => a + b, 0); }

  private unpack(m: Manifest, bytes: ArrayBuffer): Map<string, ArrayBuffer> {
    const md = cryptoFramework.createMd('SHA256');
    md.updateSync({ data: new Uint8Array(bytes) });
    const hash = Array.from(md.digestSync().data).map(n => n.toString(16).padStart(2, '0')).join('');
    if (bytes.byteLength !== this.size(m) || m.sha256 !== hash) throw new Error('更新包不完整，已保留当前版本。');
    const files = new Map<string, ArrayBuffer>();
    let offset = 0;
    for (let i = 0; i < assets.length; ++i) {
      files.set(assets[i], bytes.slice(offset, offset + m.sizes[i]));
      offset += m.sizes[i];
    }
    return files;
  }

  // One atomic file: a length-prefixed signed header followed by its exact payload.
  restore(): void {
    if (!fs.accessSync(this.path)) return;
    try {
      const file = fs.openSync(this.path, fs.OpenMode.READ_ONLY);
      try {
        const length = new ArrayBuffer(4);
        if (fs.readSync(file.fd, length) !== 4) return;
        const n = new DataView(length).getUint32(0);
        if (!n || n > maxHeader) return;
        const header = new ArrayBuffer(n);
        if (fs.readSync(file.fd, header) !== n) return;
        const m = this.verify(header);
        if (m.shell !== this.builtin.shell || m.build <= this.builtin.build) return;
        const bytes = new ArrayBuffer(this.size(m));
        if (fs.readSync(file.fd, bytes) !== bytes.byteLength) return;
        this.files = this.unpack(m, bytes);
        this.current = m;
      } finally { fs.closeSync(file); }
    } catch { /* A corrupt or obsolete update must never block the built-in reader. */ }
  }

  async check(): Promise<string> {
    this.header = undefined;
    const header = await download('matepad-updates/neoread-matepad.json', maxHeader);
    const m = this.verify(header);
    if (m.build <= (this.current?.build ?? this.builtin.build)) return '';
    if (m.shell !== this.builtin.shell) throw new Error(`版本 ${m.version} 需要更新鸿蒙原生应用，请连接 Mac 安装签名整包。`);
    this.header = header;
    return `${m.version} · ${(this.size(m) / 1048576).toFixed(1)} MB`;
  }

  async install(): Promise<void> {
    const header = this.header;
    if (!header) throw new Error('请重新检查更新。');
    this.header = undefined;
    const m = this.verify(header);
    const bytes = await download(m.tag + '/neoread-matepad.bin', maxBytes);
    const files = this.unpack(m, bytes);
    const length = new ArrayBuffer(4);
    new DataView(length).setUint32(0, header.byteLength);
    const temp = this.path + '.part';
    try {
      const file = fs.openSync(temp, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
      try {
        for (const part of [length, header, bytes]) {
          if (fs.writeSync(file.fd, part) !== part.byteLength) throw new Error('short write');
        }
        fs.fsyncSync(file.fd);
      } finally { fs.closeSync(file); }
      fs.renameSync(temp, this.path);
    } catch { throw new Error('无法保存更新，请检查平板的可用空间。'); }
    this.files = files;
    this.current = m;
  }

  rollback(): void {
    fs.unlinkSync(this.path);
    this.files.clear();
    this.current = undefined;
  }
}
