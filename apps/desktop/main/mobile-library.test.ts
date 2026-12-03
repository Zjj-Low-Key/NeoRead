import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { MobileLibraryHost } from "./mobile-library";

const bridge = `
const { createInterface } = require('node:readline');
const id = 'a'.repeat(64);
const send = event => process.stdout.write(JSON.stringify(event) + '\\n');
const app = createInterface({ input: process.stdin });
let initialized = false;
app.on('line', line => {
  if (!initialized) {
    const { port, token, library } = JSON.parse(line);
    if (port !== 18433 || token !== '1'.repeat(64) || !library.endsWith('/synthetic')) process.exit(1);
    initialized = true;
    send({ type: 'ready' });
    send({ type: 'network', state: 'NeedsLogin', login: 'https://login.tailscale.com.evil.test/a/exfiltrate' });
  } else if (line === 'login') {
    send({ type: 'network', state: 'NeedsLogin', login: 'https://login.tailscale.com/a/0123456789' });
  } else if (line === 'pair-offline') {
    send({ type: 'qr', image: 'iVBORw0KGgoAAAA=', expires: Date.now() + 60_000 });
    send({ type: 'devices', devices: [{ id, name: 'Synthetic phone', pairedAt: '2026-01-01T00:00:00.000Z', offline: true }] });
  } else if (line === 'cancel-pair') {
    send({ type: 'qr' });
    send({ type: 'network', state: 'Running', host: '100.90.1.2' });
  } else if (line === 'remove ' + id) {
    send({ type: 'devices', devices: [] });
  } else if (line === 'stop') app.close();
  else process.exit(2);
});
`;

test("only the actual Tailnet login page opens; stop and restore honor the saved choice", async () => {
  const directory = await mkdtemp(join(tmpdir(), "neoread-mobile-host-"));
  await writeFile(join(directory, "bridge.cjs"), bridge);
  const opened: string[] = [];
  const options = {
    directory, profile: directory, executable: process.execPath,
    endpoint: { port: 18433, token: "1".repeat(64), library: join(directory, "synthetic") },
    openLogin: async (url: string) => { opened.push(url); },
    record: vi.fn(),
  };
  let host = new MobileLibraryHost(options);
  try {
    expect(host.status().enabled).toBe(false);
    await host.setEnabled(true);
    await vi.waitFor(() => expect(host.status().phase).toBe("login"));
    expect(host.status()).toMatchObject({ loginAvailable: false });
    expect(() => host.pairOffline()).toThrow(/Tailscale/);
    await host.login();
    expect(opened).toEqual([]);
    await vi.waitFor(() => expect(host.status().loginAvailable).toBe(true));
    await host.login();
    expect(opened).toEqual(["https://login.tailscale.com/a/0123456789"]);
    expect(JSON.stringify(host.status())).not.toContain("tailscale.com/a/");
    host.cancelPair();
    await vi.waitFor(() => expect(host.status().phase).toBe("running"));
    host.pairOffline();
    await vi.waitFor(() => expect(host.status().qr?.png).toBe("iVBORw0KGgoAAAA="));
    await vi.waitFor(() => expect(host.status().devices[0]?.offline).toBe(true));
    expect(() => host.remove(`bad\nstop`)).toThrow(/设备/);
    host.remove("a".repeat(64));
    host.cancelPair();
    await vi.waitFor(() => expect(host.status().devices).toEqual([]));
    expect(host.status().qr).toBeUndefined();
    expect(JSON.stringify(options.record.mock.calls)).not.toMatch(/iVBORw0KGgo|0123456789|Synthetic phone/);
    await host.shutdown();
    host = new MobileLibraryHost(options);
    await vi.waitFor(() => expect(host.status().phase).toBe("login"));
    await host.setEnabled(false);
    expect(host.status()).toMatchObject({ enabled: false, phase: "stopped" });
    host = new MobileLibraryHost(options);
    expect(host.status()).toMatchObject({ enabled: false, phase: "stopped" });
  } finally {
    await host.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});
