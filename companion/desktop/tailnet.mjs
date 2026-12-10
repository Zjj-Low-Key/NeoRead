import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const macCLI = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
const cli = existsSync(macCLI) ? macCLI : 'tailscale';
const env = { ...process.env, TAILSCALE_BE_CLI: '1' };
export const tailnetPort = 18429;
export const isTailnet = host => typeof host === 'string' && /^100\.(6[4-9]|[789]\d|1[01]\d|12[0-7])\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.test(host) &&
  host.split('.').slice(2).every(n => Number(n) < 256) && host !== '100.100.100.100';

export function tailnetHost() {
  try {
    const host = execFileSync(cli, ['ip', '-4'], { env, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    if (isTailnet(host)) return host;
  } catch { /* A missing client is optional in LAN mode. */ }
  throw new Error('未找到已连接的 Tailscale。请先在 Mac 安装 Tailscale 并登录，再打开跨网配对。');
}

export function serveTailnet(localPort, opened, failed) {
  // Never replace another service or attach to a public Funnel on this port.
  const check = config => config && (Object.hasOwn(config.TCP || {}, tailnetPort) ||
    Object.entries(config.AllowFunnel || {}).some(([host, on]) => on && host.endsWith(`:${tailnetPort}`)) ||
    Object.values(config.Foreground || {}).some(check));
  const status = execFileSync(cli, ['serve', 'status', '--json'], { env, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] });
  if (check(JSON.parse(status))) throw new Error(`Tailscale 的 ${tailnetPort} 端口已有服务，未更改它。`);
  const child = spawn(cli, ['serve', `--tcp=${tailnetPort}`, `tcp://127.0.0.1:${localPort}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const timer = setTimeout(() => failed(new Error('Tailscale 未能建立私有转发，请确认已连接并支持 Serve。')), 10_000);
  process.once('exit', () => child.kill());
  child.once('error', () => failed(new Error('无法启动 Tailscale 私有转发。')));
  child.once('exit', () => failed(new Error('Tailscale 私有转发已停止或启动失败，请检查连接。')));
  let output = '';
  child.stderr.resume();
  child.stdout.on('data', data => {
    output = (output + data.toString()).slice(-4096);
    if (output.includes('Available within your tailnet:') && output.includes(`127.0.0.1:${localPort}`)) {
      clearTimeout(timer);
      child.stdout.removeAllListeners('data');
      child.stdout.resume();
      opened();
    }
  });
}
