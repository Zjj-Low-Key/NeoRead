package app.neoread.companion;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;
import okhttp3.Call;
import okhttp3.Response;
import org.json.JSONException;
import org.json.JSONObject;

/** Offline requests always use the saved pairing's authenticated transport, never WebView fetch. */
final class OfflineSync extends OfflineLibrary.Transfer {
    private final Connection connection;
    private final Set<Call> inFlight = new HashSet<>();

    static final class Failure extends IOException {
        final int status;
        Failure(int status, String detail) { super(detail); this.status = status; }
    }

    OfflineSync(Connection connection) { this.connection = connection; }

    @Override synchronized void stopRequests() {
        for (Call call : inFlight) call.cancel();
    }

    OfflineLibrary.Manifest manifest() throws IOException, JSONException {
        return new OfflineLibrary.Manifest(json("/v1/offline/manifest", OfflineLibrary.MANIFEST_LIMIT));
    }

    String identity() throws IOException, JSONException {
        String library = new JSONObject(new String(json("/v1/offline/identity", 1024), StandardCharsets.UTF_8)).getString("libraryId");
        if (!library.matches(OfflineLibrary.ID)) throw new JSONException("Invalid library identity");
        return library;
    }

    private byte[] json(String path, int limit) throws IOException {
        Call call = track(path, 0);
        try (Response response = call.execute()) {
            checkResponse(response, "application/json", false);
            if (response.body().contentLength() > limit) throw new Failure(502, "Mac 返回的数据超过下载限制。");
            return Connection.read(response.body().byteStream(), limit);
        } finally { release(call); }
    }

    void download(OfflineLibrary.Asset asset, OfflineLibrary.Receiver receiver) throws IOException {
        long offset = receiver.offset();
        Call call = track(asset.path(), offset);
        try (Response response = call.execute()) {
            checkResponse(response, asset.mime(), offset > 0);
            long start = response.code() == 206 ? offset : 0;
            if (start > 0) {
                String range = "bytes " + start + "-" + (asset.bytes() - 1) + "/" + asset.bytes();
                if (!response.headers("Content-Range").equals(Collections.singletonList(range)) ||
                        !response.headers("ETag").equals(Collections.singletonList("\"" + asset.hash() + "\""))) {
                    throw new OfflineLibrary.InvalidAsset();
                }
            } else if (response.header("Content-Range") != null) {
                throw new OfflineLibrary.InvalidAsset();
            }
            if (response.header("Content-Encoding") != null || response.body().contentLength() != asset.bytes() - start) {
                throw new OfflineLibrary.InvalidAsset();
            }
            // Older bridges ignore Range and reply 200. The receiver truncates
            // only after validating that this really is a full response.
            receiver.save(start, response.body().byteStream());
        } finally { release(call); }
    }

    private synchronized Call track(String path, long offset) throws IOException {
        if (connection.offlineOwner == null) throw missingScope();
        checkWork();
        Call call = connection.offlineRequest(path, offset);
        inFlight.add(call);
        return call;
    }

    private synchronized void release(Call call) { inFlight.remove(call); }

    private static void checkResponse(Response response, String mime, boolean ranged) throws IOException {
        String type = response.header("Content-Type", "").split(";", 2)[0];
        if ((response.code() == 200 || (ranged && response.code() == 206)) &&
                response.body() != null && mime.equals(type)) return;
        throw switch (response.code()) {
            case 401 -> new Failure(401, "这台手机的配对已失效。请在 Mac 重新生成允许离线下载的二维码。");
            case 403 -> missingScope();
            case 404 -> new Failure(404, "Mac 不支持离线下载或资源已变化。请打开新版 Mac 伴侣并重试。");
            case 409, 416 -> new Failure(409, "Mac 书库在同步时发生变化。请重新同步，不会替换已经下载的书库。");
            case 413 -> new Failure(413, "Mac 书库中的文件超过离线下载大小限制。");
            default -> new Failure(502, "Mac 暂时无法提供有效的离线数据，请稍后重试。");
        };
    }

    static Failure missingScope() { return new Failure(403, "这次配对未授权离线下载。请使用 Mac 的 Tailscale 私网，并重新扫描允许离线下载的二维码。"); }
}
