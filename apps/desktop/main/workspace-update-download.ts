import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { WorkspaceUpdateError, type WorkspaceManifest } from "./workspace-update-channel";

export async function saveWorkspaceArchive(
  response: Response,
  expected: WorkspaceManifest["archive"],
  path: string,
  progress: (received: number) => void,
) {
  const reader = response.body?.getReader();
  if (!reader) throw new WorkspaceUpdateError("network");
  const digest = createHash("sha256");
  let received = 0;
  try {
    const length = response.headers.get("content-length");
    if (length !== null && Number(length) !== expected.size)
      throw new WorkspaceUpdateError("integrity");
    const file = await open(path, "wx", 0o600);
    try {
      progress(0);
      for (;;) {
        const { done, value } = await reader.read().catch(() => {
          throw new WorkspaceUpdateError("network");
        });
        if (done) break;
        received += value.byteLength;
        if (received > expected.size) throw new WorkspaceUpdateError("integrity");
        digest.update(value);
        await file.writeFile(value);
        progress(received);
      }
      if (received !== expected.size || digest.digest("hex") !== expected.sha256)
        throw new WorkspaceUpdateError("integrity");
    } finally {
      await file.close();
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
