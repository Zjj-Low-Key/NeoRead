import { createPublicKey, verify } from "node:crypto";
import workspace from "../workspace-product.json" with { type: "json" };

export type WorkspaceArch = "arm64" | "x64";
export const workspaceUpdate = workspace.update;
export const workspaceBundle = `${workspace.productName}.app`;
export const maxWorkspaceArchiveBytes = 1024 * 1024 * 1024;
export const maxWorkspaceEnvelopeBytes = 32 * 1024;
export const workspaceManifestName = (arch: WorkspaceArch) =>
  `neoread-workspace-macos-${arch}.json`;
export const workspaceArchiveName = (arch: WorkspaceArch, build: number) =>
  `NeoRead-Workspace-macos-${arch}-build-${build}.zip`;

export interface WorkspaceBuild {
  arch: WorkspaceArch;
  version: string;
  build: number;
}

export interface WorkspaceManifest extends WorkspaceBuild {
  schema: 1;
  repository: string;
  product: string;
  platform: "darwin";
  tag: string;
  notes: string;
  archive: { name: string; size: number; sha256: string };
}

const updateMessages = {
  no_auth: "请先运行 gh auth login，或在钥匙串为 Zjj-Low-Key 添加“NeoRead Companion GitHub Releases”凭据（仅此仓库，Contents 只读）。",
  auth_rejected: "GitHub 拒绝了身份验证，或当前令牌没有读取私有发布的权限。",
  repo_not_found: "未找到私有发布仓库，或当前 GitHub 账号无权读取。",
  not_found: "未找到当前 Mac 架构的个人桌面更新附件。",
  missing_asset: "个人桌面发布缺少完整的签名清单或更新 ZIP。",
  api: "GitHub 返回错误，请稍后手动重试。",
  network: "无法完成 GitHub 请求，请检查网络或代理后重试。",
  redirect: "更新附件不在允许的 GitHub 下载地址，已停止更新。",
  manifest: "更新清单的格式、签名或发布身份无效，已停止更新。",
  conflicting_build: "私有发布重复使用了个人桌面构建号，已停止更新。",
  rollback: "当前已有更高构建等待安装，未替换为旧构建。",
  integrity: "更新 ZIP 的大小或 SHA-256 不匹配，已停止更新。",
  bundle: "更新应用的签名、应用标识、架构或构建号不匹配，已停止更新。",
  installed_bundle: "无法就地更新当前应用。请确认它是使用原个人证书签名的版本，并位于可写的“应用程序”文件夹。",
  stage: "无法准备安装。请检查可用磁盘空间和应用程序目录权限后重试。",
  install: "系统未能完成更新，请重新打开 NeoRead 并手动检查。",
} as const;

export class WorkspaceUpdateError extends Error {
  readonly code: keyof typeof updateMessages;
  constructor(code: keyof typeof updateMessages, status?: number) {
    super(`${updateMessages[code]}${status === undefined ? "" : ` (HTTP ${status})`}`);
    this.code = code;
  }
}

const publicKey = createPublicKey({
  key: Buffer.from(workspaceUpdate.publicKey, "base64"),
  format: "der",
  type: "spki",
});

function fromBase64(value: unknown, limit: number): Buffer {
  if (
    typeof value !== "string" || !value.length || value.length > limit ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  ) throw new Error();
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) throw new Error();
  return bytes;
}

export function verifyWorkspaceManifest(
  envelope: unknown,
  target: { tag: string; arch: WorkspaceArch },
  key = publicKey,
): WorkspaceManifest {
  try {
    const { payload: data, signature } = envelope as Record<string, unknown>;
    const payload = fromBase64(data, 24 * 1024);
    if (!verify("sha256", payload, key, fromBase64(signature, 1024))) throw new Error();
    const m: WorkspaceManifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload));
    if (
      m.schema !== 1 || m.repository !== workspaceUpdate.repository ||
      m.product !== workspace.appId || m.platform !== "darwin" ||
      m.arch !== target.arch || m.tag !== target.tag ||
      typeof m.tag !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(m.tag) ||
      typeof m.version !== "string" || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(m.version) ||
      !Number.isSafeInteger(m.build) || m.build < 1 || m.build > 99_999_999 ||
      typeof m.notes !== "string" || !m.notes.trim() || m.notes.length > 2400 ||
      /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(m.notes) ||
      m.archive.name !== workspaceArchiveName(m.arch, m.build) ||
      !Number.isSafeInteger(m.archive.size) || m.archive.size < 1 ||
      m.archive.size > maxWorkspaceArchiveBytes ||
      typeof m.archive.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(m.archive.sha256)
    ) throw new Error();
    return m;
  } catch {
    throw new WorkspaceUpdateError("manifest");
  }
}
