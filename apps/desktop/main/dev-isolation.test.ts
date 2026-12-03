import { expect, it } from "vitest";
import { devIsolation } from "./dev-isolation";
import workspace from "../workspace-product.json";

it("keeps packaged behavior regardless of development opt-ins", () => {
  for (const env of [
    {},
    { NEOREAD_DEV_PROTOCOL: "0", NEOREAD_DEV_CONNECTOR: "0" },
    { NEOREAD_WORKSPACE: "1" },
  ]) {
    expect(devIsolation({ isPackaged: true, appName: "NeoRead", env })).toEqual(
      {
        workspace: false,
        userDataDirectory: null,
        registerProtocol: true,
        enableConnector: true,
      },
    );
  }
});

it("isolates unpackaged runs by default", () => {
  expect(devIsolation({ isPackaged: false, env: {} })).toEqual({
    workspace: false,
    userDataDirectory: "NeoRead Dev",
    registerProtocol: false,
    enableConnector: false,
  });
});

it("enables only explicitly opted-in development integrations", () => {
  expect(
    devIsolation({ isPackaged: false, env: { NEOREAD_DEV_PROTOCOL: "1" } }),
  ).toEqual({
    workspace: false,
    userDataDirectory: "NeoRead Dev",
    registerProtocol: true,
    enableConnector: false,
  });
  expect(
    devIsolation({ isPackaged: false, env: { NEOREAD_DEV_CONNECTOR: "1" } }),
  ).toEqual({
    workspace: false,
    userDataDirectory: "NeoRead Dev",
    registerProtocol: false,
    enableConnector: true,
  });
});

it("serves the existing browser connector when the source workspace is opened alone", () => {
  expect(
    devIsolation({ isPackaged: false, env: { NEOREAD_WORKSPACE: "1" } }),
  ).toEqual({
    workspace: true,
    userDataDirectory: "NeoRead Workspace",
    registerProtocol: false,
    enableConnector: true,
  });
});

it("preserves the Finder profile and enables the connector and paper links without a launcher", () => {
  expect(
    devIsolation({ isPackaged: true, appName: workspace.productName, env: {} }),
  ).toEqual({
    workspace: true,
    userDataDirectory: "NeoRead Workspace",
    registerProtocol: true,
    enableConnector: true,
  });
});
