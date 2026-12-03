import { expect, it } from "vitest";
import { devIsolation } from "./dev-isolation";
import workspace from "../workspace-product.json";

it("keeps packaged behavior regardless of development opt-ins", () => {
  for (const env of [
    {},
    { NEOREAD_DEV_PROTOCOL: "0", NEOREAD_DEV_CONNECTOR: "0" },
    { NEOREAD_SHARE_OFFICIAL: "1" },
  ]) {
    expect(devIsolation({ isPackaged: true, appName: "NeoRead", env })).toEqual(
      {
        sharedOfficial: false,
        userDataDirectory: null,
        registerProtocol: true,
        enableConnector: true,
      },
    );
  }
});

it("isolates unpackaged runs by default", () => {
  expect(devIsolation({ isPackaged: false, env: {} })).toEqual({
    sharedOfficial: false,
    userDataDirectory: "NeoRead Dev",
    registerProtocol: false,
    enableConnector: false,
  });
});

it("enables only explicitly opted-in development integrations", () => {
  expect(
    devIsolation({ isPackaged: false, env: { NEOREAD_DEV_PROTOCOL: "1" } }),
  ).toEqual({
    sharedOfficial: false,
    userDataDirectory: "NeoRead Dev",
    registerProtocol: true,
    enableConnector: false,
  });
  expect(
    devIsolation({ isPackaged: false, env: { NEOREAD_DEV_CONNECTOR: "1" } }),
  ).toEqual({
    sharedOfficial: false,
    userDataDirectory: "NeoRead Dev",
    registerProtocol: false,
    enableConnector: true,
  });
});

it("does not claim the official profile, links or connector in a shared workspace", () => {
  expect(
    devIsolation({
      isPackaged: false,
      env: {
        NEOREAD_SHARE_OFFICIAL: "1",
        NEOREAD_DEV_PROTOCOL: "1",
        NEOREAD_DEV_CONNECTOR: "1",
      },
    }),
  ).toEqual({
    sharedOfficial: true,
    userDataDirectory: "NeoRead Workspace",
    registerProtocol: false,
    enableConnector: false,
  });
});

it("keeps a Finder-launched workspace on the existing shared profile without taking official integrations", () => {
  const result = devIsolation({
    isPackaged: true,
    appName: workspace.productName,
    env: {},
  });
  expect(result).toEqual(
    devIsolation({ isPackaged: false, env: { NEOREAD_SHARE_OFFICIAL: "1" } }),
  );
  expect(result.userDataDirectory).toBe("NeoRead Workspace");
});
