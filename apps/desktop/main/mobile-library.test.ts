import type { LookupAddress, LookupAllOptions } from "node:dns";
import dns from "node:dns/promises";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { MobileLibraryHost } from "./mobile-library";

const bridge = (starting: boolean) => `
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
    if (${starting}) {
      send({ type: 'network', state: 'Starting' });
      send({ type: 'devices', devices: [{ id, name: 'Synthetic phone', pairedAt: '2026-01-01T00:00:00.000Z', offline: true }] });
    } else send({ type: 'network', state: 'NeedsLogin', login: 'https://login.tailscale.com.evil.test/a/exfiltrate' });
  } else if (line === 'login') {
    send({ type: 'network', state: 'NeedsLogin', login: 'https://login.tailscale.com/a/0123456789' });
  } else if (line === 'pair-offline') {
    send({ type: 'qr', image: 'iVBORw0KGgoAAAA=', expires: Date.now() + 60_000 });
    send({ type: 'devices', devices: [{ id, name: 'Synthetic phone', pairedAt: '2026-01-01T00:00:00.000Z', offline: true }] });
  } else if (line === 'cancel-pair') {
    send({ type: 'qr' });
    send({ type: 'network', state: 'Running', host: '100.90.1.2' });
  } else if (line === 'direct-import ' + id + ' on' || line === 'direct-import ' + id + ' off') {
    send({ type: 'devices', devices: [{ id, name: 'Synthetic phone', pairedAt: '2026-01-01T00:00:00.000Z', offline: true, directImport: line.endsWith(' on') }] });
  } else if (line === 'remove ' + id) {
    send({ type: 'devices', devices: [] });
  } else if (line === 'stop') app.close();
  else process.exit(2);
});
`;

test("a stalled Tailnet can recover in place or be restarted without losing the saved connection", async () => {
  const directory = await mkdtemp(join(tmpdir(), "neoread-mobile-wait-"));
  await writeFile(join(directory, "bridge.cjs"), bridge(true));
  const resolver: { lookup(host: string, opts: LookupAllOptions): Promise<LookupAddress[]> } = dns;
  const lookup = vi.spyOn(resolver, "lookup")
    .mockResolvedValueOnce([{ address: "198.18.0.138", family: 4 }])
    .mockRejectedValueOnce(new Error("ENOTFOUND"));
  const host = new MobileLibraryHost({
    directory, profile: directory, executable: process.execPath,
    endpoint: { port: 18433, token: "1".repeat(64), library: join(directory, "synthetic") },
    openLogin: async () => {}, record: vi.fn(),
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await host.setEnabled(true);
    const stall = async (networkIssue: string) => {
      await vi.waitFor(() => expect(host.status().devices[0]?.offline).toBe(true));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(host.status()).toMatchObject({ enabled: true, phase: "starting", networkIssue });
    };
    await stall("fake-ip");
    await host.setEnabled(true);
    expect(host.status().networkIssue).toBeUndefined();
    await stall("dns");
    host.cancelPair();
    await vi.waitFor(() => expect(host.status().phase).toBe("running"));
    expect(host.status().networkIssue).toBeUndefined();
    await host.setEnabled(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(host.status()).toMatchObject({ enabled: false, phase: "stopped" });
  } finally {
    vi.useRealTimers();
    lookup.mockRestore();
    await host.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("only the actual Tailnet login page opens; stop and restore honor the saved choice", async () => {
  const directory = await mkdtemp(join(tmpdir(), "neoread-mobile-host-"));
  await writeFile(join(directory, "bridge.cjs"), bridge(false));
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
    expect(host.status().devices[0]?.directImport).toBe(false);
    expect(() => host.setDirectImport("b".repeat(64), true)).toThrow(/设备/);
    expect(() => host.setDirectImport("a".repeat(64), "off")).toThrow(/设备/);
    host.setDirectImport("a".repeat(64), true);
    await vi.waitFor(() => expect(host.status().devices[0]?.directImport).toBe(true));
    host.setDirectImport("a".repeat(64), false);
    await vi.waitFor(() => expect(host.status().devices[0]?.directImport).toBe(false));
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
