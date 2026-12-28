const { accessSync, constants, statSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const { dirname, isAbsolute, join } = require("node:path");
const base = require("./builder.config.cjs");
const workspace = require("./workspace-product.json");

if (process.platform !== "darwin")
  throw new Error("Build the local workspace app on macOS.");

// Never stage the optional private payload in the shared installer staging
// directory. Only this explicitly opted-in personal target can package it.
const mobileDirectory = process.env.NEOREAD_PRIVATE_MOBILE_RESOURCES;
const mobileResources = [];
if (mobileDirectory) {
  if (!isAbsolute(mobileDirectory))
    throw new Error("NEOREAD_PRIVATE_MOBILE_RESOURCES must be an absolute directory.");
  const bridge = join(mobileDirectory, "bridge.cjs");
  const helper = join(mobileDirectory, "neoread-tailnet");
  if (!statSync(bridge).isFile() || !statSync(helper).isFile() ||
      !statSync(join(mobileDirectory, "licenses", "tailnet")).isDirectory() ||
      !statSync(join(mobileDirectory, "licenses", "bridge")).isDirectory())
    throw new Error("Incomplete private mobile companion payload.");
  accessSync(helper, constants.X_OK);
  execFileSync("/usr/bin/lipo", ["-verify_arch", process.arch === "x64" ? "x86_64" : process.arch, helper]);
  mobileResources.push({
    from: mobileDirectory,
    to: "mobile-companion",
    filter: ["bridge.cjs", "bridge.cjs.LEGAL.txt", "neoread-tailnet", "licenses/**/*", "!licenses/**/*.go"],
  });
}

module.exports = {
  ...base,
  appId: workspace.appId,
  productName: workspace.productName,
  buildVersion: String(workspace.update.build),
  directories: { output: "../../release/workspace" },
  extraMetadata: { productName: workspace.productName, neoreadWorkspace: true },
  extraResources: [...base.extraResources, ...mobileResources],
  electronDist: join(dirname(require.resolve("electron/package.json")), "dist"),
  forceCodeSigning: true,
  mac: {
    ...base.mac,
    extendInfo: {
      ...base.mac.extendInfo,
      NSLocalNetworkUsageDescription: "允许已配对的平板在同一局域网内直接同步 NeoRead 书库。",
      NSBonjourServices: ["_neoread._tcp"],
    },
    target: ["dmg"],
    sign: (options) => require("./mac-sign.cjs").workspace(options),
  },
};
