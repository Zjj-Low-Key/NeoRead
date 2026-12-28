import https from 'node:https';
import { createHash, X509Certificate } from 'node:crypto';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { promisify } from 'node:util';
import QR from 'qrcode';
import { createBridge, loadState } from './bridge.mjs';
import { neoRead } from './neoread.mjs';
import { isTailnet } from './tailnet.mjs';
import { updateService } from '../updates/service.mjs';
import { studyExport } from './studies.mjs';

import { localNetwork } from './local-network.mjs';

// Administration stays on private pipes to the owning app.
const helper = process.argv[2], owned = process.argv[3] === '--owner';
const stateDir = join(homedir(), 'Library', 'Application Support', 'NeoRead Companion', 'Embedded');
// Current launchers share this loopback-only listener as a kernel-backed lease.
// Keep it bound until the tsnet helper has finished writing its state.
const bridgePort = 18430;
const run = promisify(execFile);
let child, server, input, monitor, handle, lan, stopped = false;
const send = payload => { if (!stopped) process.stdout.write(JSON.stringify(payload) + '\n'); };
function stop(code = 0) {
  if (stopped) return;
  stopped = true;
  clearTimeout(monitor);
  lan?.close();
  child?.stdin.end();
  server?.closeAllConnections();
  input?.close();
  const finish = () => { server?.close(); process.exitCode = code; };
  if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) { finish(); return; }
  child.once('exit', finish);
  const term = setTimeout(() => child.kill('SIGTERM'), 3000).unref();
  const kill = setTimeout(() => child.kill('SIGKILL'), 6500).unref();
  child.once('exit', () => { clearTimeout(term); clearTimeout(kill); });
}
const fatal = (error) => { send({ type: 'failure', reason: error?.code === 'EADDRINUSE' || error?.code === 'legacy_owner' ? 'in-use' : 'startup' }); stop(1); };
process.stdout.on('error', () => stop());
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(sig, () => stop());

async function checkLegacyOwner() {
  // Already deployed standalone builds did not take the loopback lease. Catch
  // their bridge during launch as well as any still-running helper after EOF.
  const { stdout } = await run('/bin/ps', ['-ww', '-U', String(process.getuid()), '-o', 'pid=,command='], { timeout: 2000 });
  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match || +match[1] === process.pid || +match[1] === child?.pid) continue;
    const command = match[2];
    if (/^.+\/runtime\/node .+\/bridge\.cjs .+\/runtime\/neoread-tailnet(?: |$)/.test(command) ||
        /^.+\/neoread-tailnet /.test(command) && command.includes(`--state ${join(stateDir, 'tailnet')} --bridge-port `)) {
      throw Object.assign(new Error('Another owner is active'), { code: 'legacy_owner' });
    }
  }
}
async function watchLegacyOwner() {
  if (stopped) return;
  try { await checkLegacyOwner(); }
  catch (error) { fatal(error); return; }
  if (!stopped) lan?.refresh();
  if (!stopped) monitor = setTimeout(watchLegacyOwner, 2000).unref();
}

// The owning desktop pins this process to its actual authenticated Go server,
// not another desktop or a library selected during a previous run.
let studies;
async function approveImport(title, bytes, signal, folder) {
  const script = `on run argv
    set choice to display dialog (item 1 of argv) with title "NeoRead · MatePad" buttons {"取消", "导入并翻译"} default button 1 giving up after 75
    return button returned of choice
  end run`;
  const source = bytes ? `${title}.pdf（${(bytes / 1048576).toFixed(1)} MB）` : `下载：${title}\n分类：${folder || '未分类'}`;
  const message = `已配对设备请求加入论文库，并使用 Mac 的翻译 Agent 处理。\n\n${source}\n\n仅接受你刚刚在平板上发起的请求。`;
  const { stdout } = await run('/usr/bin/osascript', ['-e', script, message], { signal, timeout:80000 });
  return stdout.trim() === '导入并翻译';
}

async function approveReading(name, signal, status = false) {
  const script = `on run argv
    set choice to display dialog (item 1 of argv) with title "NeoRead · 论文库" buttons {"取消", "允许同步"} default button 1 giving up after 75
    return button returned of choice
  end run`;
  const action = status ? '修改当前论文库的星标和未读、在读、已读状态' : '向当前论文库同步阅读页码';
  const message = `允许已配对设备「${name}」${action}？\n仅在你刚刚从平板发起此操作时允许。移除配对可撤销权限。`;
  const { stdout } = await run('/usr/bin/osascript', ['-e', script, message], { signal, timeout:80000 });
  return stdout.trim() === '允许同步';
}

async function ownerClient() {
  if (!owned) return neoRead();
  const [line] = await once(input, 'line');
  const { port, token, library, studyArchive } = JSON.parse(line);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535 || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) ||
      typeof library !== 'string' || !isAbsolute(library)) throw new Error('Invalid private owner');
  if (typeof studyArchive === 'string' && isAbsolute(studyArchive)) studies = studyExport(studyArchive);
  return neoRead(() => ({ port, token }), undefined, library);
}

async function start() {
  if (!helper || !isAbsolute(helper)) throw new Error('embedded helper path missing');
  input = createInterface({ input: process.stdin });
  input.once('close', () => stop());
  const neo = await ownerClient();
  if (stopped) return;
  // Offline downloads reuse authenticated TLS connections across small files.
  server = https.createServer({ minVersion: 'TLSv1.2', headersTimeout: 10_000, requestTimeout: 20_000, keepAliveTimeout: 30_000 },
    (req, res) => { if (handle && !stopped) void handle(req, res); else res.destroy(); });
  server.maxConnections = 96;
  server.setTimeout(85_000, socket => socket.destroy());
  server.listen(bridgePort, '127.0.0.1');
  await once(server, 'listening');
  server.on('error', fatal);
  await checkLegacyOwner();
  if (stopped) return;
  const dir = stateDir;
  process.umask(0o077);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const identity = join(dir, 'identity');
  if (!existsSync(identity)) {
    const temp = mkdtempSync(join(dir, 'identity-'));
    execFileSync('/usr/bin/openssl', ['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-pkeyopt', 'ec_param_enc:named_curve', '-nodes', '-x509', '-sha256', '-days', '3650', '-subj', '/CN=NeoRead Companion', '-keyout', join(temp, 'key.pem'), '-out', join(temp, 'cert.pem')], { stdio: 'ignore' });
    renameSync(temp, identity);
  }
  const key = readFileSync(join(identity, 'key.pem')), cert = readFileSync(join(identity, 'cert.pem'));
  const fingerprint = createHash('sha256').update(new X509Certificate(cert).raw).digest('hex');
  let host, qrEpoch = 0, expiry;
  const clearQR = () => { ++qrEpoch; clearTimeout(expiry); bridge.cancelInvite(); send({ type: 'qr' }); };
  const devices = () => send({ type: 'devices', devices: bridge.devices().map(([id, d]) =>
    ({ id, name: d.name, pairedAt: d.pairedAt, offline: d.offline === true })) });
  const updates = updateService();
  const bridge = createBridge({ fingerprint, embeddedHost: () => host, state: loadState(join(dir, 'devices.json')), neo, updates, studies,
    approveImport: owned ? approveImport : undefined,
    approvePositions: owned ? approveReading : undefined,
    approveStatus: owned ? (name, signal) => approveReading(name, signal, true) : undefined,
    onDevicesChanged: () => { if (!bridge.pairAvailable()) clearQR(); devices(); lan?.refresh(); } });
  if (owned) {
    lan = localNetwork({ key, cert }, fingerprint, bridge);
    lan.refresh();
  }
  server.setSecureContext({ key, cert, minVersion: 'TLSv1.2' });
  handle = bridge.handle;
  child = spawn(helper, ['--state', join(dir, 'tailnet'), '--bridge-port', String(server.address().port)], { stdio: ['pipe', 'pipe', 'ignore'] });
  child.once('error', fatal);
  child.once('exit', () => { if (!stopped) fatal(); });
  child.stdin.on('error', e => { if (e.code !== 'EPIPE') fatal(); });
  monitor = setTimeout(watchLegacyOwner, 2000).unref();
  createInterface({ input: child.stdout }).on('line', line => {
    try {
      const value = JSON.parse(line);
      const next = value.state === 'Running' && isTailnet(value.host) ? value.host : undefined;
      if (host !== next) clearQR();
      host = next;
      send({ type: 'network', state: value.state, host, login: value.login });
    } catch { fatal(); }
  });
  if (owned) send({ type: 'ready' });
  input.on('line', line => {
    if (line === 'login') { child.stdin.write('login\n'); return; }
    if (line === 'stop') { input.close(); return; }
    if (line === 'update-check' || line === 'update-refresh') {
      void updates.latest(line === 'update-refresh').then(({ state, entry }) => send({ type: 'update', updateState: state,
        version: entry?.manifest.version, build: entry?.manifest.build })).catch(() => send({ type: 'update', updateState: 'unavailable' }));
      return;
    }
    if (/^update-download [1-9]\d{0,7}$/.test(line)) {
      void updates.acquire('mac', Number(line.slice(16))).then(({ path, manifest }) => send({
        type: 'update-file', path, version: manifest.version, build: manifest.build,
      })).catch(e => send({ type: 'update-error', text: e.message === 'changed' ? '发布版本已变化，请重新检查更新。' : '暂时无法取得通过校验的安装包。请稍后重试。' }));
      return;
    }
    if (line === 'cancel-pair') { clearQR(); return; }
    if ((line === 'pair-offline' || (!owned && line === 'pair')) && host) {
      clearQR();
      const epoch = qrEpoch, expires = Date.now() + 120_000;
      const invite = bridge.invite(undefined, line === 'pair-offline');
      QR.toDataURL(invite, { margin: 4, scale: 7, errorCorrectionLevel: 'M' }).then(url => {
        if (epoch === qrEpoch && bridge.pairAvailable()) send({ type: 'qr', image: url.split(',')[1], expires });
      }).catch(() => {
        if (epoch !== qrEpoch) return;
        clearQR();
        send({ type: 'notice', reason: 'qr', text: '无法生成二维码。请重试。' });
      });
      expiry = setTimeout(clearQR, 120_000).unref();
      return;
    }
    if (/^remove [0-9a-f]{64}$/.test(line)) {
      try { bridge.revoke(line.slice(7)); } catch { send({ type: 'notice', reason: 'remove', text: '未能移除设备，请重试。' }); }
    }
  });
  devices();
}
start().catch(fatal);
