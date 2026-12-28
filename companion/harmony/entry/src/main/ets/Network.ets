import { common } from '@kit.AbilityKit';
import { connection, mdns } from '@kit.NetworkKit';
import { NativeTsnetBridge } from '@tsnet/ohos';

class Settings {
  dns: string[] = [];
  host: string = '';
  port: number = 0;
  exclude: string[] = [];
}

export class NetworkBridge extends NativeTsnetBridge {
  settings: Settings = new Settings();
  start(json: string): Promise<string> {
    const config = JSON.parse(json) as Record<string, Object>;
    config['harmonyNetwork'] = this.settings;
    return super.start(JSON.stringify(config));
  }
}

function privateIP(host: string): boolean {
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) &&
    /^(0|[1-9]\d{0,2})(\.(0|[1-9]\d{0,2})){3}$/.test(host) && host.split('.').every(n => Number(n) < 256);
}

function ipv4(host: string): number {
  return host.split('.').reduce((value: number, octet: string) => (value << 8) | Number(octet), 0);
}

export class Network {
  netId: number = 0;
  links: connection.LinkAddress[] = [];
  settings: Settings = new Settings();

  static async current(): Promise<Network> {
    const net = new Network();
    try {
      const handle = connection.getDefaultNetSync();
      const properties = connection.getConnectionPropertiesSync(handle);
      net.netId = handle.netId;
      net.settings.dns = properties.dnses.map(addr => addr.address);
      // ArkClash can make a VPN the default route. Its virtual subnet is not
      // the Wi-Fi on which the Mac advertises the offline library.
      const routes = await connection.getAllNets();
      for (const route of routes) {
        try {
          const types = connection.getNetCapabilitiesSync(route).bearerTypes;
          if (!types.includes(connection.NetBearType.BEARER_WIFI) && !types.includes(connection.NetBearType.BEARER_ETHERNET)) continue;
          for (const link of connection.getConnectionPropertiesSync(route).linkAddresses) {
            if (privateIP(link.address.address) && link.prefixLength > 0 && link.prefixLength <= 32) net.links.push(link);
          }
        } catch { /* an individual network may have just disappeared */ }
      }
    } catch {
      // A lost default route must not reuse DNS or addresses from the old Wi-Fi.
      return net;
    }
    try {
      const proxy = await connection.getDefaultHttpProxy();
      net.settings.host = proxy.host;
      net.settings.port = proxy.port;
      net.settings.exclude = proxy.exclusionList;
    } catch {
      // No system HTTP proxy available. A system VPN still handles normal sockets.
    }
    return net;
  }

  discover(context: common.UIAbilityContext, pin: string, lastHost: string, probe: (host: string) => Promise<boolean>): Promise<string> {
    if (!this.links.length) return Promise.resolve('');
    return new Promise<string>((resolve) => {
      const prefix = `NeoRead-${pin.slice(0, 16)}-`;
      const seen = new Set<string>();
      let service: mdns.DiscoveryService | undefined = undefined;
      let done = false;
      const finish = (host: string): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          if (service) {
            service.off('serviceFound');
            service.stopSearchingMDNS();
          }
        } catch { /* discovery already stopped on network loss */ }
        resolve(host);
      };
      const timer = setTimeout(() => finish(''), 1700);
      const candidate = (host: string): void => {
        if (done || seen.size >= 6 || seen.has(host) || !privateIP(host)) return;
        if (!this.links.some(link => ((ipv4(host) ^ ipv4(link.address.address)) >>> (32 - link.prefixLength)) === 0)) return;
        seen.add(host);
        probe(host).then(ok => { if (ok) finish(host); }).catch(() => {});
      };
      candidate(lastHost);
      try {
        service = mdns.createDiscoveryService(context, '_neoread._tcp');
        service.on('serviceFound', (item: mdns.LocalServiceInfo) => {
          if (item.serviceName.startsWith(prefix)) candidate(item.serviceName.slice(prefix.length));
        });
        service.startSearchingMDNS();
      } catch {
        if (!seen.size) finish('');
      }
    });
  }
}
