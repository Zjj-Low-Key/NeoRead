import { useEffect, useState } from "react";
import { Button } from "@neoread/ui/components/button";
import type { MobileLibraryState } from "../../../packages/neoread-core/src/mobile-library";

const phaseText = {
  stopped: "已停止",
  starting: "正在连接 Tailscale…",
  login: "需要登录 Tailscale",
  approval: "等待 Tailnet 管理员批准设备",
  running: "已连接 Tailscale",
  failed: "服务未能运行",
} satisfies Record<MobileLibraryState["phase"], string>;
const networkText = {
  timeout: "连接 Tailscale 已超过 20 秒。请检查网络及代理能否访问 controlplane.tailscale.com。",
  "fake-ip": "Tailscale 控制域名解析到了代理虚拟地址。请检查 TUN 路由，或将 *.tailscale.com 加入代理的 Fake-IP 排除列表。",
  dns: "无法解析 controlplane.tailscale.com，请检查 DNS 和代理设置。",
} satisfies Record<NonNullable<MobileLibraryState["networkIssue"]>, string>;
const noticeText = {
  "in-use": "另一实例正在使用手机书库。请先退出独立版 NeoRead 伴侣或其他正在使用此功能的会话，再重试。",
  startup: "手机书库服务已停止，请重试。",
  qr: "无法生成二维码，请重试。",
  remove: "未能移除设备，请重试。",
  permission: "未能保存设备的直接导入权限，请重试。",
} satisfies Record<NonNullable<MobileLibraryState["notice"]>, string>;

export function MobileLibrarySettings({ open }: { open: boolean }) {
  const desktop = window.neoreadDesktop?.mobileLibrary;
  const [state, setState] = useState<MobileLibraryState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open || !desktop) return;
    let active = true;
    let timer: number | undefined;
    const refresh = async () => {
      try {
        const status = await desktop.status();
        if (!active) return;
        setState(status);
        if (status) timer = window.setTimeout(refresh, 1000);
      } catch { if (active) setError("无法读取手机书库状态"); }
    };
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [open, desktop]);
  if (!open || !desktop || !state) return null;

  const act = async (run: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await run();
      setState(await desktop.status());
    } catch (error) {
      setError(error instanceof Error ? error.message : "操作未完成，请重试");
    } finally { setBusy(false); }
  };
  const qr = state.qr && state.qr.expires > Date.now() ? state.qr : undefined;
  return (
    <section id="settings-mobile-library" data-settings-block>
      <h3 className="mb-2 text-sm font-medium">手机离线书库</h3>
      <p className="mb-3 text-xs leading-5 text-muted-foreground">
        首次配对请在两端登录同一 Tailnet。已配对的鸿蒙平板优先通过局域网加密同步，跨网时使用 Tailscale。停止服务会同时关闭两种连接，不影响离线阅读。
      </p>
      <div className="flex flex-wrap items-center gap-2 [-webkit-app-region:no-drag]">
        <span role="status" className="mr-2 text-sm">{state.networkIssue ? "连接超时，正在自动重连…" : phaseText[state.phase]}</span>
        {state.networkIssue && <Button variant="outline" disabled={busy} onClick={() => void act(() => desktop.setEnabled(true))}>立即重连</Button>}
        {!state.enabled && <Button variant="outline" disabled={busy} onClick={() => void act(() => desktop.setEnabled(true))}>启动</Button>}
        {state.enabled && state.phase === "failed" && <Button variant="outline" disabled={busy} onClick={() => void act(() => desktop.setEnabled(true))}>重试</Button>}
        {state.enabled && <Button variant="outline" disabled={busy} onClick={() => void act(() => desktop.setEnabled(false))}>停止</Button>}
        {state.phase === "login" && <Button variant="outline" disabled={busy} onClick={() => void act(desktop.login)}>{state.loginAvailable ? "打开 Tailscale 登录页" : "发起 Tailscale 登录"}</Button>}
      </div>
      {state.networkIssue && <p className="mt-2 text-xs leading-5 text-muted-foreground">{networkText[state.networkIssue]}</p>}
      {(error || state.notice) && <p role="status" className="mt-2 text-xs text-destructive">{error || (state.notice && noticeText[state.notice])}</p>}
      {state.phase === "running" && (
        <div className="mt-4 space-y-2">
          <p className="text-xs leading-5 text-muted-foreground">
            扫码将允许这台手机下载论文原始 PDF、重排正文、已有译文和图片、已保存的论文笔记和批注，以及数学知识与经典论文的研习笔记。二维码仅可使用一次，2 分钟后失效，请勿转发。
            手机也可以主动向电脑请求处理论文或问答。
            移除设备只会阻止今后访问，无法撤回已下载的副本；请在手机上选择「忘记配对」清除本地书库。
          </p>
          {qr ? (
            <div className="space-y-2">
              <img src={`data:image/png;base64,${qr.png}`} alt="Android 离线书库配对二维码" className="size-48 rounded-sm bg-white" width={192} height={192} />
              <div className="flex items-center gap-3">
                <Button variant="outline" disabled={busy} onClick={() => void act(desktop.cancelPair)}>取消配对</Button>
                <span className="text-xs text-muted-foreground">约 {Math.ceil((qr.expires - Date.now()) / 1000)} 秒后失效</span>
              </div>
            </div>
          ) : (
            <Button variant="outline" disabled={busy || state.devices.length >= 16} onClick={() => void act(desktop.pairOffline)}>允许离线下载并生成配对码</Button>
          )}
          {state.devices.length >= 16 && <p className="text-xs text-muted-foreground">设备已达上限，请先移除旧设备。</p>}
        </div>
      )}
      {state.enabled && state.phase !== "failed" && (
        <div className="mt-4">
          <h4 className="mb-1 text-sm font-medium">已配对设备</h4>
          {state.devices.some(device => device.offline) && (
            <p className="mb-2 text-xs leading-5 text-muted-foreground">
              仅为信任的设备开启「直接导入」。它可将 PDF 和在线论文加入当前书库并调用 Mac 解析和翻译，无需逐篇确认，可能消耗模型额度。
            </p>
          )}
          {state.devices.length ? (
            <ul className="divide-y">
              {state.devices.map(device => (
                <li key={device.id} className="flex flex-wrap items-center gap-3 py-2 text-sm">
                  <span className="min-w-0 flex-1 break-all">
                    {device.name}
                    <span className="block text-xs text-muted-foreground">
                      {device.offline ? "可离线下载" : "无离线权限，需重新配对"} · {new Date(device.pairedAt).toLocaleString()}
                    </span>
                  </span>
                  {device.offline && (
                    <label className="flex cursor-pointer items-center gap-2 whitespace-nowrap">
                      <input type="checkbox" checked={device.directImport} disabled={busy}
                        aria-label={`允许 ${device.name} 直接导入`}
                        onChange={event => {
                          const enabled = event.currentTarget.checked;
                          void act(() => desktop.setDirectImport(device.id, enabled));
                        }} />
                      直接导入
                    </label>
                  )}
                  <Button size="sm" variant="outline" aria-label={`移除 ${device.name}`} disabled={busy} onClick={() => void act(() => desktop.remove(device.id))}>移除</Button>
                </li>
              ))}
            </ul>
          ) : <p className="text-xs text-muted-foreground">暂无配对设备。</p>}
        </div>
      )}
    </section>
  );
}
