const { dirname, join } = require("node:path");
const base = require("./builder.config.cjs");
const workspace = require("./workspace-product.json");

if (process.platform !== "darwin")
  throw new Error("Build the local workspace app on macOS.");

module.exports = {
  ...base,
  ...workspace,
  directories: { output: "../../release/workspace" },
  extraMetadata: { productName: workspace.productName },
  electronDist: join(dirname(require.resolve("electron/package.json")), "dist"),
  forceCodeSigning: true,
  protocols: [],
  // The official owner handles OCR, AI and all database writes. No separate
  // model, processor or copy of the official application belongs in this app.
  extraResources: [
    { from: "../web/dist", to: "web" },
    { from: "bin", to: "bin", filter: ["neoread-server", "neoread"] },
    {
      from: "../cite-plugins/wps",
      to: "cite-plugins/wps",
      filter: ["**/*", "!**/*.test.*"],
    },
    {
      from: "../cite-plugins/word",
      to: "cite-plugins/word",
      filter: ["NeoRead.dotm", "NeoReadCite.applescript"],
    },
  ],
  mac: {
    ...base.mac,
    target: ["dir"],
    sign: (options) => require("./mac-sign.cjs").workspace(options),
  },
};
