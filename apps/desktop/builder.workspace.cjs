const { dirname, join } = require("node:path");
const base = require("./builder.config.cjs");
const workspace = require("./workspace-product.json");

if (process.platform !== "darwin")
  throw new Error("Build the local workspace app on macOS.");

module.exports = {
  ...base,
  ...workspace,
  directories: { output: "../../release/workspace" },
  extraMetadata: { productName: workspace.productName, neoreadWorkspace: true },
  electronDist: join(dirname(require.resolve("electron/package.json")), "dist"),
  forceCodeSigning: true,
  mac: {
    ...base.mac,
    target: ["dir"],
    sign: (options) => require("./mac-sign.cjs").workspace(options),
  },
};
