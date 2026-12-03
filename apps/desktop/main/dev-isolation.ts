import workspace from "../workspace-product.json";

export function devIsolation({
  isPackaged,
  appName,
  env,
}: {
  isPackaged: boolean;
  appName?: string;
  env: NodeJS.ProcessEnv;
}) {
  // A signed package identifies its channel from app metadata, never the shell.
  const sharedOfficial = isPackaged
    ? appName === workspace.productName
    : env.NEOREAD_SHARE_OFFICIAL === "1";
  return {
    sharedOfficial,
    userDataDirectory: sharedOfficial
      ? "NeoRead Workspace"
      : isPackaged
        ? null
        : "NeoRead Dev",
    registerProtocol:
      !sharedOfficial && (isPackaged || env.NEOREAD_DEV_PROTOCOL === "1"),
    enableConnector:
      !sharedOfficial && (isPackaged || env.NEOREAD_DEV_CONNECTOR === "1"),
  };
}
