export type MobileDevice = {
  id: string;
  name: string;
  pairedAt: string;
  offline: boolean;
};

export type MobileLibraryState = {
  enabled: boolean;
  phase: "stopped" | "starting" | "login" | "approval" | "running" | "failed";
  loginAvailable: boolean;
  devices: MobileDevice[];
  qr?: { png: string; expires: number };
  notice?: "in-use" | "startup" | "qr" | "remove";
  networkIssue?: "timeout" | "fake-ip" | "dns";
};

export type MobileLibraryDesktop = {
  status: () => Promise<MobileLibraryState | null>;
  setEnabled: (enabled: boolean) => Promise<MobileLibraryState>;
  login: () => Promise<void>;
  pairOffline: () => Promise<void>;
  cancelPair: () => Promise<void>;
  remove: (id: string) => Promise<void>;
};
