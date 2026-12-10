import http from 'node:http';
import https from 'node:https';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import QR from 'qrcode';
import { bytes, neoRead } from './neoread.mjs';
import { createBridge, isLAN, loadState } from './bridge.mjs';
import { serveTailnet, tailnetHost, tailnetPort } from './tailnet.mjs';
import { isQuickHost, quickAdminPort, quickPort, serveQuickTunnel } from './quick-tunnel.mjs';
import { updateService } from '../updates/service.mjs';

if (process.argv[2] === '--address') {
  try {
    const result = await fetch(`http://127.0.0.1:${quickAdminPort}/quick-address`, { redirect: 'error', signal: AbortSignal.timeout(2000) });
    const address = await bytes(result.body, 128);
    if (!result.ok || !isQuickHost(address.toString())) throw new Error();
    writeSync(1, `https://${address}\n`);
  } catch { writeSync(2, '当前没有可用的临时地址。请在 Mac 打开「打开跨网配对」。\n'); process.exitCode = 1; }
  process.exit();
}

const remote = process.argv[2] === '--remote';
const quick = process.argv[2] === '--quick';
const interfaces = Object.entries(networkInterfaces()).sort(([a], [b]) => (a === 'en0' ? -1 : b === 'en0' ? 1 : 0));
const ips = interfaces.filter(([name]) => name.startsWith('en')).flatMap(([, rows]) => rows || [])
  .filter(row => !row.internal && row.family === 'IPv4' && isLAN(row.address)).map(row => row.address);
const port = quick ? quickPort : remote ? tailnetPort : 18427;
let host;
try {
  host = quick ? '127.0.0.1' : remote ? tailnetHost() : process.argv[2] || ips[0];
  if (!quick && !remote && !ips.includes(host)) throw new Error('未找到局域网地址。跨网请使用「打开跨网配对」。');
} catch (e) { console.error(e.message); process.exit(1); }
const dir = join(homedir(), 'Library', 'Application Support', 'NeoRead Companion');
mkdirSync(dir, { mode: 0o700, recursive: true });
chmodSync(dir, 0o700);
const identity = join(dir, 'identity');
if (!existsSync(identity)) {
  const temp = mkdtempSync(join(dir, 'identity-'));
  // macOS LibreSSL defaults to explicit EC parameters; Android Conscrypt requires a named curve.
  execFileSync('/usr/bin/openssl', ['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-pkeyopt', 'ec_param_enc:named_curve', '-nodes', '-x509', '-sha256', '-days', '3650', '-subj', '/CN=NeoRead Companion', '-keyout', join(temp, 'key.pem'), '-out', join(temp, 'cert.pem')], { stdio: 'ignore' });
  chmodSync(join(temp, 'key.pem'), 0o600);
  renameSync(temp, identity);
}
const key = readFileSync(join(identity, 'key.pem'));
const cert = readFileSync(join(identity, 'cert.pem'));
const fingerprint = createHash('sha256').update(new X509Certificate(cert).raw).digest('hex');
const bridge = createBridge({ host, port, fingerprint, state: loadState(join(dir, quick ? 'quick-devices.json' : remote ? 'remote-devices.json' : 'devices.json')), neo: neoRead(), updates: updateService() });
const introduction = quick
  ? '跨网配对 · 手机不用安装 Tailscale。首次在 NeoRead 安卓伴侣里扫码；重启后若地址变了，可在已配对手机里输入下方新地址，不必再扫码。请保持 Mac、NeoRead 和本次终端窗口运行。'
  : remote
    ? 'Tailscale 配对 · 两端先加入同一个 Tailscale 私网，再打开安卓端扫码。'
    : '局域网配对 · 保持 NeoRead 和伴侣运行。在同一 Wi-Fi 上打开安卓端并扫码。需要外出阅读，请使用「打开跨网配对」。';
let publicHost;
const cap = `/${randomBytes(24).toString('hex')}/`;
const html = value => String(value).replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]);
let qr = '';
const admin = http.createServer({ requestTimeout: 10_000 }, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  // A same-origin form POST must keep its Origin; never send a referrer cross-origin.
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.headers.host !== `127.0.0.1:${admin.address()?.port}` || (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`)) { res.writeHead(404); res.end(); return; }
  if (quick && publicHost && req.method === 'GET' && req.url === '/quick-address' && !req.headers.origin) {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(publicHost);
    return;
  }
  if (req.url !== cap) { res.writeHead(404); res.end(); return; }
  try {
    if (req.method === 'POST') {
      const form = new URLSearchParams((await bytes(req, 1024)).toString('utf8'));
      const action = form.get('action');
      if (action === 'pair') qr = await QR.toString(bridge.invite(publicHost), { type: 'svg', margin: 3, errorCorrectionLevel: 'M' });
      else if (/^[a-f0-9]{64}$/.test(action || '')) bridge.revoke(action);
    } else if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
    const activeQR = bridge.pairAvailable() ? qr : '';
    const devices = bridge.devices().map(([id, d]) => `<li><span>${html(d.name)} <small>${html(d.pairedAt.slice(0, 10))}</small></span><button name="action" value="${id}">移除</button></li>`).join('');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    const address = quick ? `<p><label>当前公网地址（可复制给已配对的手机）<input aria-label="当前公网地址" readonly value="https://${html(publicHost)}"/></label></p>` : '';
    res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>NeoRead 手机配对</title><style>
      :root{color-scheme:light;font:16px -apple-system,BlinkMacSystemFont,sans-serif;background:#e5ede2;color:#202e26}body{max-width:36rem;margin:9vh auto;padding:0 1.5rem}main{background:#f8faf6;padding:2rem;border-radius:24px;box-shadow:0 10px 44px #21342613}h1{letter-spacing:-.045em;margin:.2rem 0 .8rem}p{line-height:1.65;color:#48584e}h2{margin-top:2rem;font-size:1rem}button{font:inherit;border:1px solid #c4d3c7;background:#f3f7f1;color:#244131;border-radius:12px;padding:.65rem 1.05rem;cursor:pointer}button[value=pair]{background:#315841;color:white;border:0}figure{margin:1.3rem 0 0;width:min(100%,290px);background:white;border-radius:8px;overflow:hidden}svg{display:block;width:100%}li{display:flex;align-items:center;justify-content:space-between;gap:1rem;padding:.65rem 0;border-bottom:1px solid #e0e9e0}ul{padding:0}small{color:#54645a}input{box-sizing:border-box;display:block;width:100%;margin-top:.35rem;padding:.55rem;border:1px solid #c4d3c7;border-radius:9px;background:white;color:inherit;font:13px ui-monospace,monospace}
      </style><main><h1>连接手机</h1><p>${introduction}</p>${address}<form method="post"><button name="action" value="pair">${activeQR ? '重新生成二维码' : '生成二维码'}</button>${activeQR ? `<figure aria-label="NeoRead 一次性安卓配对二维码">${activeQR}</figure><p>二维码两分钟内有效，只能用一次。请勿转发。</p>` : ''}<h2>已配对设备</h2>${devices ? `<ul>${devices}</ul>` : '<p>暂无设备。配对后刷新本页查看。</p>'}</form></main></html>`);
  } catch { res.writeHead(500); res.end('配对设置暂不可用，请检查伴侣目录权限。'); }
});
const server = https.createServer({ key, cert, minVersion: 'TLSv1.2', headersTimeout: 10_000, requestTimeout: 20_000 }, bridge.handle);
server.maxConnections = 96;
server.setTimeout(85_000, socket => socket.destroy());
function bootFailed(err) {
  console.error('无法启动伴侣：', quick && err.code === 'EADDRINUSE' ? '跨网端口已被占用，请先关闭原来的跨网配对窗口。' : err.code || err.message);
  process.exit(1);
}
server.on('error', bootFailed);
admin.on('error', bootFailed);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => process.exit(0));
function openPairing() {
  admin.listen(quick ? quickAdminPort : 0, '127.0.0.1', () => {
    console.log(`NeoRead ${quick ? '公网' : remote ? 'Tailscale' : '局域网'}伴侣已启动，请在弹出的电脑浏览器中配对。按 Ctrl+C 关闭桥接。`);
    if (quick) console.log(`当前临时地址：https://${publicHost}`);
    const opener = spawn('/usr/bin/open', [`http://127.0.0.1:${admin.address().port}${cap}`], { stdio: 'ignore' });
    opener.on('error', () => bootFailed(new Error('无法打开电脑端配对页')));
    opener.on('exit', code => { if (code !== 0) bootFailed(new Error('无法打开电脑端配对页')); });
  });
}
server.listen(remote ? 0 : port, remote ? '127.0.0.1' : host, () => {
  try {
    if (quick) {
      console.log('正在申请 Cloudflare 临时公网地址…');
      serveQuickTunnel(port, name => { publicHost = name; openPairing(); }, bootFailed);
    } else if (remote) serveTailnet(server.address().port, openPairing, bootFailed);
    else openPairing();
  } catch (e) { bootFailed(e); }
});
