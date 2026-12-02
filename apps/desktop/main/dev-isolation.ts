export function devIsolation({
  isPackaged,
  env,
}: {
  isPackaged: boolean;
  env: NodeJS.ProcessEnv;
}) {
  const sharedOfficial = !isPackaged && env.NEOREAD_SHARE_OFFICIAL === "1";
  return {
    sharedOfficial,
    userDataDirectory: isPackaged
      ? null
      : sharedOfficial
        ? "NeoRead Workspace"
        : "NeoRead Dev",
    registerProtocol:
      isPackaged || (!sharedOfficial && env.NEOREAD_DEV_PROTOCOL === "1"),
    enableConnector:
      isPackaged || (!sharedOfficial && env.NEOREAD_DEV_CONNECTOR === "1"),
  };
}
