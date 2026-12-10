package app.neoread.companion;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.ParcelFileDescriptor;
import android.util.Base64;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.TextView;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebViewAssetLoader;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.google.zxing.integration.android.IntentIntegrator;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.net.ssl.SSLHandshakeException;
import javax.net.ssl.SSLPeerUnverifiedException;
import okhttp3.Call;
import okhttp3.Response;
import org.json.JSONObject;
import org.json.JSONException;

public final class MainActivity extends Activity {
    private static final String ASSET_HOST = "appassets.androidplatform.net";
    private static final String ORIGIN = "https://" + ASSET_HOST;
    private static final String PAPER = "/v1/papers/" + OfflineLibrary.ID;
    private static final String RUN = PAPER + "/assistant/[a-f0-9]{32}";
    private static final java.util.regex.Pattern CACHED_PAPER = java.util.regex.Pattern.compile(
            "/offline/(" + OfflineLibrary.HASH + ")/papers/(" + OfflineLibrary.ID + ")(?:/images/(" + OfflineLibrary.BLOCK + "))?");
    private static final java.util.regex.Pattern CACHED_STUDY = java.util.regex.Pattern.compile(
            "/offline/(" + OfflineLibrary.HASH + ")/study/(" + OfflineLibrary.HASH + ")");
    private static final Map<String, String> NO_STORE = Collections.singletonMap("Cache-Control", "no-store");
    // Serialize pairing changes and snapshot writes even across Activity recreation.
    private static final ExecutorService actions = Executors.newSingleThreadExecutor();
    private static OfflineLibrary offlineLibrary;
    private final ExecutorService eventReader = Executors.newFixedThreadPool(2);
    private final Map<Integer, EventStream> eventStreams = new HashMap<>();

    private static final class EventStream {
        final int id;
        volatile Call call;
        volatile boolean stopped;
        EventStream(int id) { this.id = id; }
    }
    private final ExecutorService privateStatus = Executors.newSingleThreadExecutor();
    private final ExecutorService updateWorker = Executors.newSingleThreadExecutor();
    private volatile Call updateCall;
    private volatile boolean updateStopped;
    private boolean updateBusy;
    private AppUpdates.Offer updateOffer;
    private Connection updateSource;
    private volatile Connection computer;
    private OfflineSync sync;
    private Replacement replacement;
    private OfflinePdfView pdf;
    private record Replacement(Connection from, String libraryId, String confirmation) {}
    private FrameLayout frame;
    private WebView web;
    private JavaScriptReplyProxy scannerReply;
    private int scannerId;

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        if (Build.VERSION.SDK_INT >= 33) setRecentsScreenshotEnabled(false);
        else getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE);
        try { computer = Connection.load(this); }
        catch (Exception ignored) { /* A lost Keystore key requires a new scan. */ }
        // PrivateWire is started by a deliberate connection action, never by opening the local shelf.
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            TextView message = new TextView(this);
            message.setText("请先更新 Android System WebView，再打开 NeoRead 伴侣。");
            message.setPadding(32, 64, 32, 32);
            setContentView(message);
            return;
        }
        frame = new FrameLayout(this);
        WebView.setWebContentsDebuggingEnabled(false);
        web = new WebView(this);
        frame.addView(web, new FrameLayout.LayoutParams(-1, -1));
        setContentView(frame);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            frame.setOnApplyWindowInsetsListener((view, insets) -> {
                android.graphics.Insets safe = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                android.graphics.Insets ime = insets.getInsets(WindowInsets.Type.ime());
                view.setPadding(safe.left, safe.top, safe.right, Math.max(safe.bottom, ime.bottom));
                return WindowInsets.CONSUMED;
            });
        }
        chrome("mint");
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setDomStorageEnabled(true); // Presentation preferences only.
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);
        web.getSettings().setCacheMode(android.webkit.WebSettings.LOAD_NO_CACHE);
        web.getSettings().setMixedContentMode(android.webkit.WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        web.getSettings().setSupportMultipleWindows(false);
        web.getSettings().setTextZoom(100);
        WebViewAssetLoader loader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this)).build();
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) { return true; }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (!local(url) || !"GET".equals(request.getMethod()) || url.getEncodedQuery() != null) return error(403, "此地址不受支持");
                String path = url.getEncodedPath();
                if (path == null) return error(404, "资源不存在");
                if (path.startsWith("/assets/")) {
                    WebResourceResponse response = loader.shouldInterceptRequest(url);
                    return response == null ? error(404, "资源不存在") : response;
                }
                if (path.startsWith("/offline/")) return cachedGet(path);
                boolean image = path.matches(PAPER + "/images/p[1-9][0-9]{0,6}-b[1-9][0-9]{0,6}");
                if (!image && !path.equals("/v1/library") && !path.matches(PAPER + "(/assistant|/edition)?")) return error(404, "不支持此操作");
                return remoteGet(path, image ? "image/png" : "application/json");
            }
        });
        WebViewCompat.addWebMessageListener(web, "companion", Collections.singleton(ORIGIN), (view, message, source, mainFrame, reply) -> {
            if (!mainFrame || !local(source)) return;
            try {
                String raw = message.getData();
                if (raw == null || raw.length() > 25_000) return;
                onMessage(new JSONObject(raw), reply);
            } catch (Exception ignored) { /* Ignore malformed messages from the page. */ }
        });
        web.loadUrl(ORIGIN + "/assets/index.html");
    }

    private static boolean local(Uri uri) {
        return "https".equals(uri.getScheme()) && ASSET_HOST.equals(uri.getEncodedAuthority());
    }

    private static WebResourceResponse error(int status, String msg) {
        String body = "{\"error\":" + JSONObject.quote(msg) + "}";
        return new WebResourceResponse("application/json", "UTF-8", status, "Request failed", NO_STORE,
                new ByteArrayInputStream(body.getBytes(StandardCharsets.UTF_8)));
    }

    private OfflineLibrary offline() {
        synchronized (MainActivity.class) {
            if (offlineLibrary == null) offlineLibrary = new OfflineLibrary(new File(getNoBackupFilesDir(), "offline-library"));
            return offlineLibrary;
        }
    }

    private WebResourceResponse cachedGet(String path) {
        Connection current = computer;
        if (current == null || current.offlineOwner == null) return error(404, "本机没有已下载的论文库");
        try {
            OfflineLibrary store = offline();
            InputStream input;
            var study = CACHED_STUDY.matcher(path);
            String mime = "application/json";
            if (path.equals("/offline/library")) {
                OfflineLibrary.Manifest manifest = store.visible(current.offlineOwner);
                if (manifest == null) return store.unreadable()
                        ? error(500, "无法读取本机下载，请从 Mac 重新同步。") : error(404, "本机没有已下载的论文库");
                input = new ByteArrayInputStream(manifest.shelf().toString().getBytes(StandardCharsets.UTF_8));
            } else if (study.matches()) {
                input = store.openStudy(current.offlineOwner, study.group(1), study.group(2));
                if (input == null) return error(404, "研习笔记不在当前离线书库中");
            } else {
                var paper = CACHED_PAPER.matcher(path);
                if (!paper.matches()) return error(404, "不支持此操作");
                String figure = paper.group(3);
                if (figure != null) mime = "image/png";
                input = store.open(current.offlineOwner, paper.group(1), paper.group(2), figure, false);
                if (input == null) return error(404, "论文资源不在当前离线书库中");
            }
            if (computer != current) { input.close(); return error(404, "配对已变化"); }
            return new WebResourceResponse(mime, mime.equals("application/json") ? "UTF-8" : null,
                    200, "OK", NO_STORE, input);
        } catch (IOException | JSONException e) { return error(500, "无法读取本机下载，请从 Mac 重新同步。"); }
    }

    private void startSync(int id, JavaScriptReplyProxy reply, String confirmation) {
        if (sync != null) { replyError(reply, id, 409, "已有同步正在进行。"); return; }
        Connection source = computer;
        if (source == null) { replyError(reply, id, 401, "请先扫码配对 Mac。"); return; }
        if (source.offlineOwner == null) { replyError(reply, id, 403, OfflineSync.missingScope().getMessage()); return; }
        OfflineSync operation = new OfflineSync(source);
        sync = operation;
        actions.execute(() -> {
            try {
                operation.check();
                if (source != computer) throw new OfflineSync.Failure(409, "配对已变化，请重试。");
                OfflineLibrary.Manifest next = operation.manifest();
                OfflineLibrary store = offline();
                if (store.replacement(source.offlineOwner, next) && (replacement == null || replacement.from != source
                        || !replacement.libraryId.equals(next.libraryId) || !replacement.confirmation.equals(confirmation))) {
                    operation.finish();
                    replacement = new Replacement(source, next.libraryId, UUID.randomUUID().toString());
                    finishSync(operation, id, reply, 200, new JSONObject().put("replace", replacement.confirmation));
                    return;
                }
                long[] last = {0};
                OfflineLibrary.Delta delta = store.sync(source.offlineOwner, next, operation, operation::download, (done, bytes, count, total) -> {
                    long now = android.os.SystemClock.elapsedRealtime();
                    if (last[0] != 0 && now - last[0] < 150 && count != total) return;
                    last[0] = now;
                    String message = "{\"id\":" + id + ",\"progress\":{\"done\":" + done + ",\"bytes\":"
                            + bytes + ",\"files\":" + count + ",\"total\":" + total + "}}";
                    runOnUiThread(() -> { if (!isDestroyed() && sync == operation) reply.postMessage(message); });
                });
                replacement = null;
                finishSync(operation, id, reply, 200, delta.view().put("studyCount", next.studies.size()));
            } catch (Exception e) {
                int status = e instanceof OfflineSync.Failure f ? f.status : 503;
                String detail = offlineError(e, source);
                try { operation.check(); }
                catch (OfflineLibrary.Stopped stopped) { status = 499; detail = "已取消同步，原离线书库未改变。"; }
                finishSync(operation, id, reply, status, detail);
            }
        });
    }

    private void finishSync(OfflineSync operation, int id, JavaScriptReplyProxy reply, int status, Object body) {
        runOnUiThread(() -> {
            if (isDestroyed() || sync != operation) return;
            sync = null;
            if (body instanceof String message) replyError(reply, id, status, message);
            else reply(reply, id, status, body.toString());
        });
    }

    private static String offlineError(Exception e, Connection source) {
        if (e instanceof OfflineSync.Failure) return e.getMessage();
        if (e instanceof OfflineLibrary.Storage) return "无法保存离线下载。请释放手机存储空间后重试；原书库未改变。";
        if (e instanceof OfflineLibrary.InvalidAsset) return "文件大小或校验结果不符。请重新同步；原书库未改变。";
        if (e instanceof JSONException) return "Mac 返回的离线数据格式无效，请确认两端均已更新。";
        return connectionError(e, source);
    }

    private void verifyOnlinePaper(Connection source, JSONObject in, int id, JavaScriptReplyProxy reply) {
        try {
            OfflineLibrary.Manifest saved = offline().visible(source.offlineOwner);
            if (source != computer || saved == null || !saved.revision.equals(in.getString("revision"))
                    || !saved.papers.containsKey(in.getString("paper"))
                    || !saved.libraryId.equals(new OfflineSync(source).identity())) {
                replyError(reply, id, 409, "Mac 当前书库与已下载书库不同，请先在论文库同步。");
                return;
            }
            reply(reply, id, 200, "{}");
        } catch (Exception e) {
            replyError(reply, id, e instanceof OfflineSync.Failure f ? f.status : 503, offlineError(e, source));
        }
    }

    private void showFigure(JSONObject in, int id, JavaScriptReplyProxy reply) throws JSONException {
        Connection source = computer;
        if (source == null || source.offlineOwner == null || pdf != null) {
            replyError(reply, id, 409, "请先打开已下载的论文。");
            return;
        }
        String revision = in.getString("revision"), paper = in.getString("paper");
        int page = in.optInt("page");
        JSONObject bounds = in.optJSONObject("bounds");
        String layoutHash = in.optString("layoutPdfSha256");
        if (page < 1 || bounds == null || layoutHash.isEmpty()) {
            replyError(reply, id, 409, "未能确认高清图表的位置。");
            return;
        }
        var crop = new OfflinePdfView.Crop(bounds.optDouble("x"), bounds.optDouble("y"),
                bounds.optDouble("width"), bounds.optDouble("height"));
        pdf = new OfflinePdfView(this, this::closePdf, page, crop, () -> {
            if (computer != source) return null;
            OfflineLibrary store = offline();
            OfflineLibrary.Manifest saved = store.visible(source.offlineOwner);
            OfflineLibrary.Paper downloaded = saved != null && saved.revision.equals(revision) ? saved.papers.get(paper) : null;
            if (downloaded == null || !downloaded.pdf().hash().equals(layoutHash)) return null;
            try (FileInputStream file = store.open(source.offlineOwner, revision, paper, null, true)) {
                return file == null || computer != source ? null : ParcelFileDescriptor.dup(file.getFD());
            }
        }, error -> {
            if (error == null) reply(reply, id, 200, "{}");
            else {
                closePdf();
                replyError(reply, id, 409, error);
            }
        });
        frame.addView(pdf, new FrameLayout.LayoutParams(-1, -1));
        web.setVisibility(View.INVISIBLE);
        pdf.requestFocus();
    }

    private void closePdf() {
        if (pdf == null) return;
        pdf.close();
        frame.removeView(pdf);
        pdf = null;
        web.setVisibility(View.VISIBLE);
        web.requestFocus();
    }

    private WebResourceResponse remoteGet(String path, String mime) {
        Connection current = computer;
        if (current == null) return error(401, "请先扫码连接电脑");
        Response response = null;
        try {
            response = current.request(path, null).execute();
            int code = response.code();
            if (code != 200) return error(code >= 400 && code <= 599 ? code : 502, readError(response));
            if (!hasType(response, mime)) return error(502, "电脑端返回了无法识别的数据");
            // WebView owns this stream and closes it after consuming the response.
            WebResourceResponse result = new WebResourceResponse(mime, mime.startsWith("image/") ? null : "UTF-8",
                    200, "OK", NO_STORE, response.body().byteStream());
            response = null;
            return result;
        } catch (Exception e) {
            return error(503, connectionError(e, current));
        } finally { if (response != null) response.close(); }
    }

    private void stopEvents(int id) {
        EventStream stream = eventStreams.remove(id);
        if (stream != null) {
            stream.stopped = true;
            Call call = stream.call;
            if (call != null) call.cancel();
        }
    }

    // WebView interception may buffer short HTTP chunks until EOF. Deliver native
    // reads to the app's local page as bytes, preserving UTF-8 across read boundaries.
    private void readEvents(Connection current, String path, EventStream stream, JavaScriptReplyProxy reply) {
        Call call = current.request(path, null);
        stream.call = call;
        if (stream.stopped) { call.cancel(); return; }
        try (Response response = call.execute()) {
            int status = response.code();
            if (status != 200) {
                finishEvents(stream, reply, status, readError(response));
                return;
            }
            if (!hasType(response, "text/event-stream")) {
                finishEvents(stream, reply, 502, "电脑端返回了无法识别的数据流");
                return;
            }
            InputStream input = response.body().byteStream();
            byte[] buffer = new byte[8192];
            for (int count; !stream.stopped && (count = input.read(buffer)) != -1;) {
                String chunk = Base64.encodeToString(buffer, 0, count, Base64.NO_WRAP);
                runOnUiThread(() -> {
                    if (eventStreams.get(stream.id) == stream && !isDestroyed()) {
                        reply.postMessage("{\"id\":" + stream.id + ",\"chunk\":\"" + chunk + "\"}");
                    }
                });
            }
            finishEvents(stream, reply, 200, null);
        } catch (Exception e) {
            finishEvents(stream, reply, 503, connectionError(e, current));
        }
    }

    private void finishEvents(EventStream stream, JavaScriptReplyProxy reply, int status, String error) {
        runOnUiThread(() -> {
            if (eventStreams.get(stream.id) != stream || isDestroyed()) return;
            eventStreams.remove(stream.id);
            if (error == null) reply(reply, stream.id, status, "{}");
            else replyError(reply, stream.id, status, error);
        });
    }

    private void onMessage(JSONObject in, JavaScriptReplyProxy reply) throws Exception {
        int id = in.getInt("id");
        switch (in.getString("op")) {
            case "state" -> reply(reply, id, 200, connectionState());
            case "sync" -> startSync(id, reply, in.optString("confirmation"));
            case "cancelSync" -> reply(reply, id, 200, "{\"cancelled\":" + (sync != null && sync.cancel()) + "}");
            case "openFigure" -> showFigure(in, id, reply);
            case "onlinePaper" -> {
                Connection source = computer;
                if (source == null || source.offlineOwner == null) { replyError(reply, id, 401, "请先扫码配对 Mac。"); return; }
                actions.execute(() -> verifyOnlinePaper(source, in, id, reply));
            }
            case "checkUpdate" -> checkUpdate(id, reply, in.optBoolean("manual"));
            case "installUpdate" -> installUpdate(id, reply);
            case "tailnetState" -> {
                int revision = Math.max(0, in.optInt("revision"));
                privateStatus.execute(() -> {
                    try {
                        JSONObject node = new JSONObject(PrivateWire.get(getApplicationContext()).status(revision, revision == 0 ? 0 : 20_000));
                        boolean canLogin = officialTailnetLogin(node.optString("login"));
                        node.remove("login");
                        node.remove("host");
                        reply(reply, id, 200, node.put("canLogin", canLogin).toString());
                    } catch (Exception e) { replyError(reply, id, 503, "无法启动内置 Tailscale，请重试"); }
                });
            }
            case "tailnetLogin" -> actions.execute(() -> openTailnetLogin(id, reply));
            case "theme" -> { chrome(in.optString("value")); reply(reply, id, 200, "{}"); }
            case "scan" -> {
                if (sync != null) { replyError(reply, id, 409, "请先结束下载再重新配对。"); return; }
                if (scannerReply != null) { replyError(reply, id, 409, "相机已打开"); return; }
                scannerReply = reply;
                scannerId = id;
                try {
                    new IntentIntegrator(this).setDesiredBarcodeFormats(IntentIntegrator.QR_CODE)
                            .setPrompt("扫描电脑端 NeoRead 伴侣的二维码").setBeepEnabled(false).initiateScan();
                } catch (RuntimeException e) { scannerReply = null; replyError(reply, id, 400, "无法打开相机"); }
            }
            case "address" -> {
                String value = in.getString("address");
                if (value.length() > 160) { replyError(reply, id, 400, "临时地址过长"); return; }
                actions.execute(() -> updateAddress(value, id, reply));
            }
            case "forget" -> {
                if (sync != null) sync.cancel();
                for (int stream : new ArrayList<>(eventStreams.keySet())) stopEvents(stream);
                Call checking = updateCall;
                if (checking != null) checking.cancel();
                closePdf();
                actions.execute(() -> {
                    try {
                        offline().forget();
                        Connection.forget(this);
                        computer = null;
                        replacement = null;
                        reply(reply, id, 200, "{}");
                    } catch (Exception e) { replyError(reply, id, 500, "未能清除所有本机下载或配对，请重试。"); }
                });
            }
            case "events" -> {
                String path = in.getString("path");
                if (!path.matches(RUN + "/events") && !path.matches(PAPER + "/processing/events")) { replyError(reply, id, 404, "不支持此操作"); return; }
                Connection current = computer;
                if (current == null) { replyError(reply, id, 401, "请先扫码连接电脑"); return; }
                if (eventStreams.size() >= 2 || eventStreams.containsKey(id)) { replyError(reply, id, 409, "已有连接正在同步"); return; }
                EventStream stream = new EventStream(id);
                eventStreams.put(id, stream);
                eventReader.execute(() -> readEvents(current, path, stream, reply));
            }
            case "stopEvents" -> {
                stopEvents(in.optInt("stream"));
                reply(reply, id, 200, "{}");
            }
            case "post" -> {
                String path = in.getString("path");
                if (!path.matches(PAPER + "/(assistant|processing)") && !path.matches(RUN + "/cancel")) {
                    replyError(reply, id, 404, "不支持此操作"); return;
                }
                JSONObject body = in.optJSONObject("body");
                if (body == null) { replyError(reply, id, 400, "请求格式不正确"); return; }
                actions.execute(() -> {
                    Connection current = computer;
                    if (current == null) { replyError(reply, id, 401, "请先扫码连接电脑"); return; }
                    try {
                        Reply r = post(current, path, body);
                        reply(reply, id, r.status, r.body);
                    } catch (Exception e) { replyError(reply, id, 503, connectionError(e, current)); }
                });
            }
            default -> replyError(reply, id, 404, "不支持此操作");
        }
    }

    private void checkUpdate(int id, JavaScriptReplyProxy reply, boolean manual) {
        Connection source = computer;
        if (source == null) { replyError(reply, id, 401, "请先连接已配对的 Mac。"); return; }
        if (updateBusy) { replyError(reply, id, 409, "更新操作正在进行。"); return; }
        updateBusy = true; updateOffer = null;
        updateWorker.execute(() -> {
            var call = source.request(manual ? "/v1/update/check" : "/v1/update/latest", null);
            updateCall = call;
            try (Response response = updateResponse(call)) {
                AppUpdates.Check result = AppUpdates.check(this, response);
                String body = result.view().toString();
                runOnUiThread(() -> {
                    updateBusy = false;
                    if (isDestroyed()) return;
                    updateOffer = null;
                    if (computer != source) { replyError(reply, id, 409, "配对已变化，请重新检查更新。"); return; }
                    updateOffer = result.offer(); updateSource = source;
                    reply(reply, id, 200, body);
                });
            } catch (Exception e) {
                finishUpdateError(reply, id, e, "无法检查更新，请确认已连接 Mac。");
            } finally { updateCall = null; }
        });
    }

    private void installUpdate(int id, JavaScriptReplyProxy reply) {
        Connection source = computer;
        AppUpdates.Offer offer = updateOffer;
        if (updateBusy) { replyError(reply, id, 409, "更新操作正在进行。"); return; }
        if (source == null || source != updateSource || offer == null) {
            replyError(reply, id, 409, "请先检查是否有新版本。"); return;
        }
        if (!getPackageManager().canRequestPackageInstalls()) {
            try {
                startActivity(new Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getPackageName())));
                reply(reply, id, 200, "{\"permission\":true}");
            } catch (RuntimeException e) { replyError(reply, id, 403, "请在系统设置中允许 NeoRead 伴侣安装应用，然后重试。"); }
            return;
        }
        updateBusy = true;
        updateWorker.execute(() -> {
            var call = source.request("/v1/update/android/" + offer.build(), null);
            updateCall = call;
            try (Response response = updateResponse(call)) {
                var apk = AppUpdates.save(this, response, offer);
                runOnUiThread(() -> {
                    updateBusy = false;
                    if (isDestroyed()) return;
                    if (computer != source) { replyError(reply, id, 409, "配对已变化，请重新检查更新。"); return; }
                    try { AppUpdates.launch(this, apk); reply(reply, id, 200, "{}"); }
                    catch (RuntimeException e) { replyError(reply, id, 503, "无法打开系统安装界面。"); }
                });
            } catch (Exception e) {
                finishUpdateError(reply, id, e, "更新下载或校验未完成，请稍后重试。");
            } finally { updateCall = null; }
        });
    }

    private Response updateResponse(Call call) throws IOException {
        if (updateStopped) call.cancel();
        return call.execute();
    }

    private void finishUpdateError(JavaScriptReplyProxy reply, int id, Exception e, String fallback) {
        String detail = e.getMessage();
        runOnUiThread(() -> {
            updateBusy = false;
            replyError(reply, id, 503, detail != null && detail.matches("^[\\u4e00-\\u9fff].{0,79}$") ? detail : fallback);
        });
    }

    @Override protected void onActivityResult(int request, int result, Intent intent) {
        super.onActivityResult(request, result, intent);
        var scan = IntentIntegrator.parseActivityResult(request, result, intent);
        JavaScriptReplyProxy reply = scannerReply;
        if (scan == null || reply == null) return;
        int id = scannerId;
        scannerReply = null;
        String raw = scan.getContents();
        if (raw == null) { reply(reply, id, 200, "{\"cancelled\":true}"); return; }
        actions.execute(() -> {
            try {
                if (raw.length() > 600) throw new IOException();
                JSONObject qr = new JSONObject(raw);
                Connection first = new Connection(this, qr, true);
                String code = qr.getString("code");
                if (!code.matches("[a-f0-9]{48}")) throw new IOException();
                if (first.embedded) {
                    // The camera is an explicit attempt to connect; initialize the private node only now.
                    JSONObject state = new JSONObject(PrivateWire.get(getApplicationContext()).status(0, 0));
                    if (!"Running".equals(state.optString("state"))) {
                        replyError(reply, id, 428, "请先加入与 Mac 相同的 Tailscale 私网，再扫描电脑上仍有效的二维码。");
                        return;
                    }
                }
                Reply r;
                try { r = post(first, "/v1/pair", new JSONObject().put("code", code).put("name", Build.MODEL)); }
                catch (Exception e) { replyError(reply, id, 503, connectionError(e, first)); return; }
                if (r.status != 201) { reply(reply, id, r.status, r.body); return; }
                JSONObject record = first.record(new JSONObject(r.body).getString("token"));
                Connection saved = new Connection(this, record, false);
                try { Connection.save(this, record); }
                catch (Exception e) { replyError(reply, id, 500, "无法保存配对；请在电脑端移除此设备后重试"); return; }
                computer = saved;
                replacement = null;
                reply(reply, id, 200, connectionState());
            } catch (Exception e) { replyError(reply, id, 400, "二维码无效，请扫描电脑端生成的新二维码"); }
        });
    }

    private String connectionState() {
        Connection current = computer;
        return "{\"paired\":" + (current != null) + ",\"quick\":" + (current != null && current.quick)
                + ",\"embedded\":" + (current != null && current.embedded) + "}";
    }

    private void updateAddress(String value, int id, JavaScriptReplyProxy reply) {
        Connection current = computer;
        if (current == null || !current.quick) { replyError(reply, id, 409, "首次跨网连接请先扫码"); return; }
        final JSONObject record;
        final Connection next;
        try {
            record = current.updatedAddress(value);
            next = new Connection(this, record, false);
        } catch (Exception e) { replyError(reply, id, 400, "请输入电脑显示的 trycloudflare.com 临时地址，不要附加路径或参数"); return; }
        try (Response response = next.request("/v1/connection", null).execute()) {
            int status = response.code();
            if (status != 200) { replyError(reply, id, status >= 400 ? status : 502, readError(response)); return; }
            if (!hasType(response, "application/json") || !new JSONObject(new String(
                    Connection.read(response.body().byteStream(), 1024), StandardCharsets.UTF_8)).optBoolean("ok")) {
                replyError(reply, id, 502, "新地址未通过电脑连接验证"); return;
            }
        } catch (Exception e) { replyError(reply, id, 503, connectionError(e, next)); return; }
        try { Connection.save(this, record); }
        catch (Exception e) { replyError(reply, id, 500, "未能保存新地址，原配对未更改"); return; }
        computer = next;
        reply(reply, id, 200, connectionState());
    }

    private record Reply(int status, String body) {}

    private static Reply post(Connection to, String path, JSONObject data) throws Exception {
        try (Response response = to.request(path, data).execute()) {
            int status = response.code();
            if (!response.isSuccessful()) return new Reply(status, new JSONObject().put("error", readError(response)).toString());
            if (!hasType(response, "application/json")) throw new IOException("Unexpected response type");
            return new Reply(status, new String(Connection.read(response.body().byteStream(), 65_536), StandardCharsets.UTF_8));
        }
    }

    private static boolean hasType(Response response, String expected) {
        String type = response.header("Content-Type", "");
        return response.body() != null && expected.equals(type.split(";", 2)[0]);
    }

    private static String readError(Response response) {
        if (hasType(response, "application/json")) try {
            String message = new JSONObject(new String(Connection.read(response.body().byteStream(), 4096), StandardCharsets.UTF_8)).optString("error");
            if (!message.isEmpty()) return message;
        } catch (Exception ignored) { }
        return "电脑端暂时无法处理请求（" + response.code() + "）";
    }

    private static boolean officialTailnetLogin(String url) {
        Uri uri = Uri.parse(url);
        String path = uri.getEncodedPath();
        return url.length() <= 2048 && "https".equals(uri.getScheme()) && "login.tailscale.com".equals(uri.getEncodedAuthority())
                && path != null && path.startsWith("/a/") && path.length() > 3;
    }

    private void openTailnetLogin(int id, JavaScriptReplyProxy reply) {
        try {
            var node = PrivateWire.get(getApplicationContext());
            String url = new JSONObject(node.status(0, 0)).optString("login");
            if (!officialTailnetLogin(url)) {
                node.login();
                reply(reply, id, 200, "{}");
                return;
            }
            runOnUiThread(() -> {
                if (isDestroyed()) return;
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE));
                    reply(reply, id, 200, "{}");
                } catch (RuntimeException e) { replyError(reply, id, 503, "无法打开浏览器，请先安装或启用浏览器"); }
            });
        } catch (Exception e) { replyError(reply, id, 503, "无法获取 Tailscale 授权页面，请检查网络后重试"); }
    }

    private static String connectionError(Exception e, Connection to) {
        if (e instanceof SSLHandshakeException || e instanceof SSLPeerUnverifiedException) return "电脑身份或证书校验失败。请确认地址来自自己的电脑。";
        if (to.quick) return quickError(e);
        if (to.embedded) return "未连上 Mac。请确认两端加入同一个 Tailscale 私网，且 Mac 上的 NeoRead 伴侣在运行、未休眠。无需重新扫码，可直接重连。";
        return to.isTailnet() ? "无法连接电脑。请确认两端的 Tailscale 已连接，Mac 没有休眠，且跨网伴侣仍在运行。"
                : "无法连接电脑。请确认两端在同一 Wi-Fi，Mac 没有休眠，且伴侣仍在运行；外出请使用跨网配对。";
    }

    private static String quickError(Exception e) {
        for (Throwable t = e; t != null; t = t.getCause()) {
            String message = String.valueOf(t.getMessage());
            if (t instanceof java.net.UnknownHostException) return "手机解析不到这个临时地址。当前手机网络可能屏蔽了 trycloudflare.com；请换一个网络（或打开手机的代理）后重新扫码。";
            if (t instanceof java.net.SocketTimeoutException) return "手机连接 Cloudflare 超时。当前网络到 trycloudflare.com 很慢或被屏蔽；请换一个网络（或打开手机的代理）后重新扫码。";
            if (message.contains("Expected HTTP 101 response but was")) return "Cloudflare 已收到请求但没有转到 Mac（" + message.replaceAll(".*was '(\\d+).*", "$1") + "）。临时隧道可能已失效，请重新打开 Mac 上的跨网配对并扫新二维码。";
            if (t instanceof java.net.ConnectException || t instanceof java.net.NoRouteToHostException) return "手机连不上 Cloudflare。请检查手机网络，或换一个网络（或打开手机的代理）后重新扫码。";
        }
        return "无法连接电脑。请确认 Mac 和跨网配对窗口仍在运行；如果临时地址已变化，请更新公网地址。";
    }

    private void replyError(JavaScriptReplyProxy reply, int id, int status, String error) {
        reply(reply, id, status, "{\"error\":" + JSONObject.quote(error) + "}");
    }

    private void reply(JavaScriptReplyProxy reply, int id, int status, String body) {
        runOnUiThread(() -> { if (!isDestroyed()) reply.postMessage("{\"id\":" + id + ",\"status\":" + status + ",\"body\":" + body + "}"); });
    }

    private void chrome(String theme) {
        boolean dark = theme.equals("dark");
        int color = Color.parseColor(switch (theme) { case "dark" -> "#19241F"; case "warm" -> "#F6EDDD"; case "light" -> "#F8F8F3"; default -> "#E5EDE2"; });
        frame.setBackgroundColor(color);
        web.setBackgroundColor(color);
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController c = getWindow().getInsetsController();
            int flags = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            if (c != null) c.setSystemBarsAppearance(dark ? 0 : flags, flags);
        } else {
            getWindow().setStatusBarColor(color);
            getWindow().setNavigationBarColor(color);
            getWindow().getDecorView().setSystemUiVisibility(dark ? 0 : View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        }
    }

    @Override public void onBackPressed() {
        if (pdf != null) { closePdf(); return; }
        if (web == null) super.onBackPressed();
        else web.evaluateJavascript("typeof window.neoBack === 'function' && window.neoBack()", handled -> { if (!"true".equals(handled)) super.onBackPressed(); });
    }

    @Override protected void onDestroy() {
        if (sync != null) sync.cancel();
        closePdf();
        for (int id : new ArrayList<>(eventStreams.keySet())) stopEvents(id);
        eventReader.shutdownNow();
        privateStatus.shutdownNow();
        updateStopped = true;
        Call checking = updateCall;
        if (checking != null) checking.cancel();
        updateWorker.shutdownNow();
        if (web != null) { frame.removeView(web); web.destroy(); }
        super.onDestroy();
    }
}
