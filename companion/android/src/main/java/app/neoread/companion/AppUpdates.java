package app.neoread.companion;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.os.Build;
import androidx.core.content.FileProvider;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.spec.X509EncodedKeySpec;
import java.util.Arrays;
import java.util.Base64;
import okhttp3.Response;
import org.json.JSONObject;

public final class AppUpdates {
    public static final class InstallerFiles extends FileProvider {}
    private static final String KEY = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEthuh6sUVsHaYhqw49WfmbK86eX027PxSmtxrMFUF9lfWGgYtlwJ1yKzNllOMjxv3oA3xK+lTjTFcKVyOavZJJA==";
    private static final String APK = "application/vnd.android.package-archive";
    private static final int LIMIT = 8192;
    private static final int MAX_BYTES = 200 * 1024 * 1024;

    record Offer(String version, int build, int size, byte[] sha256) {}
    record Check(Offer offer, String state, String installed) {
        JSONObject view() throws Exception {
            return new JSONObject().put("installed", installed).put("state", state)
                    .put("version", offer == null ? JSONObject.NULL : offer.version())
                    .put("build", offer == null ? 0 : offer.build());
        }
    }

    private static long build(PackageInfo info) {
        return Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
    }

    static Check check(Context ctx, Response response) throws Exception {
        PackageInfo self = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
        if (response.code() == 404) return new Check(null, "unsupported", self.versionName);
        if (response.code() != 200 || response.body() == null) throw new IOException("更新检查失败，请确认已连接 Mac。");
        JSONObject reply = new JSONObject(new String(Connection.read(response.body().byteStream(), LIMIT), StandardCharsets.UTF_8));
        String state = reply.optString("state", "unavailable");
        JSONObject envelope = reply.optJSONObject("envelope");
        if (envelope == null) return new Check(null, state, self.versionName);
        try {
            Offer offer = verify(envelope);
            return new Check(offer.build() > build(self) ? offer : null, state, self.versionName);
        } catch (Exception e) { throw new IOException("更新签名校验失败，已忽略此版本。", e); }
    }

    private static Offer verify(JSONObject envelope) throws Exception {
        byte[] payload = Base64.getDecoder().decode(envelope.getString("payload"));
        byte[] signature = Base64.getDecoder().decode(envelope.getString("signature"));
        var key = KeyFactory.getInstance("EC").generatePublic(new X509EncodedKeySpec(Base64.getDecoder().decode(KEY)));
        var verifier = java.security.Signature.getInstance("SHA256withECDSA");
        verifier.initVerify(key);
        verifier.update(payload);
        if (!verifier.verify(signature)) throw new IOException("Signed metadata required");
        JSONObject info = new JSONObject(new String(payload, StandardCharsets.UTF_8));
        String version = info.getString("version");
        int build = info.getInt("build");
        JSONObject item = info.getJSONObject("assets").getJSONObject("android");
        int size = item.getInt("size");
        String hash = item.getString("sha256");
        if (info.getInt("schema") != 1 || !version.matches("[0-9]{1,5}\\.[0-9]{1,5}\\.[0-9]{1,5}") || build < 1 || build > 99_999_999
                || !item.getString("name").equals("NeoRead-Companion-" + version + "-test.apk") || size <= 0 || size > MAX_BYTES || !hash.matches("[0-9a-f]{64}")) {
            throw new IOException("Invalid signed metadata");
        }
        byte[] digest = new byte[32];
        for (int i = 0; i < digest.length; i++) digest[i] = (byte) Integer.parseInt(hash.substring(i * 2, i * 2 + 2), 16);
        return new Offer(version, build, size, digest);
    }

    static File save(Context ctx, Response response, Offer offer) throws Exception {
        if (response.code() != 200 || response.body() == null) {
            throw new IOException(response.code() == 409 ? "发布版本已变化，请重新检查更新。" : "Mac 暂时无法下载更新。请稍后重试。");
        }
        if (!APK.equals(response.header("Content-Type")) || response.body().contentLength() != offer.size()) {
            throw new IOException("安装包大小不匹配，已停止下载。");
        }
        var dir = new File(ctx.getCacheDir(), "verified-update");
        if (!dir.mkdirs() && !dir.isDirectory()) throw new IOException("无法创建更新缓存。");
        var temporary = File.createTempFile("incoming-", ".part", ctx.getCacheDir());
        try {
            MessageDigest hash = MessageDigest.getInstance("SHA-256");
            try (InputStream input = response.body().byteStream(); FileOutputStream output = new FileOutputStream(temporary)) {
                byte[] buffer = new byte[64 * 1024];
                long total = 0;
                for (int count; (count = input.read(buffer)) != -1;) {
                    if (Thread.currentThread().isInterrupted()) throw new IOException("下载已停止。");
                    if ((total += count) > offer.size()) throw new IOException("安装包大小不匹配。");
                    hash.update(buffer, 0, count);
                    output.write(buffer, 0, count);
                }
                if (total != offer.size() || !MessageDigest.isEqual(hash.digest(), offer.sha256())) {
                    throw new IOException("安装包校验失败，未安装。");
                }
            }
            // PackageManager treats only .apk paths as package archives. Keep it in private storage.
            File apk = new File(dir, "NeoRead-update.apk");
            if (!temporary.renameTo(apk)) throw new IOException("无法保存已验证的安装包。");
            try { requireSameApp(ctx, apk, offer); }
            catch (Exception e) { apk.delete(); throw e; }
            return apk;
        } finally { temporary.delete(); }
    }

    private static void requireSameApp(Context ctx, File apk, Offer offer) throws Exception {
        PackageManager pm = ctx.getPackageManager();
        int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo self = pm.getPackageInfo(ctx.getPackageName(), flags);
        PackageInfo next = pm.getPackageArchiveInfo(apk.getPath(), flags);
        if (next == null || !self.packageName.equals(next.packageName) || build(next) != offer.build() || build(next) <= build(self)
                || !offer.version().equals(next.versionName)) throw new IOException("安装包不是此应用的更新。");
        Signature[] current = signers(self), candidate = signers(next);
        if (current == null || current.length != 1 || !Arrays.equals(current, candidate)) {
            throw new IOException("安装包签名和已安装版本不一致，请保留当前应用，不要卸载。");
        }
    }

    private static Signature[] signers(PackageInfo info) {
        if (Build.VERSION.SDK_INT < 28) return info.signatures;
        return info.signingInfo == null ? null : info.signingInfo.getApkContentsSigners();
    }

    static void launch(Activity activity, File apk) {
        var uri = FileProvider.getUriForFile(activity, activity.getPackageName() + ".update-files", apk);
        activity.startActivity(new Intent(Intent.ACTION_VIEW).setDataAndType(uri, APK)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION));
    }
}
