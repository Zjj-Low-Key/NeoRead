import { neoreadWorkspace } from "../package.json";

export function devIsolation({
  isPackaged,
  workspaceBuild = neoreadWorkspace,
  env,
}: {
  isPackaged: boolean;
  workspaceBuild?: boolean;
  env: NodeJS.ProcessEnv;
}) {
  // The upstream and personal builds share a display name, not an update channel.
  const localWorkspace = isPackaged
    ? workspaceBuild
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
