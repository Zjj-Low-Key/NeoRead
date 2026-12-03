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
  const localWorkspace = isPackaged
    ? appName === workspace.productName
    : env.NEOREAD_WORKSPACE === "1";
  return {
    workspace: localWorkspace,
    userDataDirectory: localWorkspace
      ? "NeoRead Workspace"
      : isPackaged
        ? null
        : "NeoRead Dev",
    registerProtocol: isPackaged || env.NEOREAD_DEV_PROTOCOL === "1",
    enableConnector:
      isPackaged || localWorkspace || env.NEOREAD_DEV_CONNECTOR === "1",
  };
}
