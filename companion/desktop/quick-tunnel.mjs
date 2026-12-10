import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const quickHost = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/;
export const isQuickHost = host => typeof host === 'string' && quickHost.test(host);
export const quickPort = 18430;
export const quickAdminPort = 18431;

export function serveQuickTunnel(port, opened, failed, spawnTunnel = spawn) {
  // Only expose this one TLS socket. TCP over WebSocket keeps the inner TLS
  // (including credentials and streaming responses) opaque to the relay.
  // Use HTTP/2 over TLS because local proxy/TUN setups often drop long-lived QUIC UDP sessions.
  const args = ['tunnel', '--config=', '--no-autoupdate', '--grace-period', '0s', '--protocol', 'http2',
    '--metrics', '127.0.0.1:0', '--management-diagnostics=false', '--url', `tcp://127.0.0.1:${port}`];
  let current, retryTimer, ready = false, settled = false;
  const finishError = err => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    clearTimeout(retryTimer);
    failed(err);
  };
  const timer = setTimeout(() => {
    current?.kill();
    finishError(new Error('Cloudflare 临时隧道启动超时。请检查 Mac 网络后重试。'));
  }, 45_000);
  process.once('exit', () => { clearTimeout(retryTimer); current?.kill(); });

  let attempts = 0;
  function launch() {
    if (settled) return;
    attempts += 1;
    const child = spawnTunnel('cloudflared', args, {
      env: { PATH: process.env.PATH, HOME: '/var/empty' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    current = child;
    let host, registered;
    const readers = [child.stdout, child.stderr].map(input => createInterface({ input, crlfDelay: Infinity }));
    child.once('error', e => finishError(new Error(e.code === 'ENOENT'
      ? '未找到 cloudflared。请在 Mac 安装它后重试（不需要注册或配置域名）。' : '无法启动 Cloudflare 临时隧道。')));
    child.once('exit', () => {
      for (const r of readers) r.close();
      if (settled) return;
      if (!ready && attempts < 3) {
        retryTimer = setTimeout(launch, 1500);
        return;
      }
      finishError(new Error('Cloudflare 临时隧道已停止。请重新打开跨网配对。'));
    });
    for (const reader of readers) reader.on('line', line => {
      if (ready || settled) return;
      const candidate = /\|\s+https:\/\/([^\s|]+)\s+\|/.exec(line)?.[1];
      if (isQuickHost(candidate)) host = candidate;
      if (line.includes('Registered tunnel connection')) registered = true;
      if (host && registered) {
        ready = true;
        clearTimeout(timer);
        opened(host);
      }
    });
  }
  launch();
}
