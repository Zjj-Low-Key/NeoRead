package app.neoread.companion;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.Proxy;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.Collections;
import java.util.Locale;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;
import okhttp3.Call;
import okhttp3.ConnectionPool;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Protocol;
import okhttp3.Request;
import okhttp3.RequestBody;
import org.json.JSONObject;

final class Connection {
    private static final String ALIAS = "neoread-phone-pairing";
    private static final String QUICK_HOST = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.trycloudflare\\.com";
    private static final Pattern QUICK_ADDRESS = Pattern.compile("(?:https://)?(" + QUICK_HOST + ")/?");
    private static final MediaType JSON = MediaType.get("application/json");
    private final String host, pin, token;
    private final int port;
    private final int version;
    final boolean quick, embedded;
    final OfflineLibrary.Owner offlineOwner;
    private final OkHttpClient client, offlineClient, manifestClient;
    private final HttpUrl endpoint;

    Connection(Context context, JSONObject json, boolean invitation) throws Exception {
        version = json.optInt("v", 1);
        if ((version < 1 || version > 3) || (invitation &&
                (!"neoread-companion".equals(json.optString("n")) || !json.has("v")))) {
            throw new IOException("请扫描 NeoRead 伴侣生成的二维码");
        }
        quick = version == 2;
        embedded = version == 3;
        host = json.getString("host");
        port = json.getInt("port");
        pin = json.getString("pin");
        token = invitation ? "" : json.getString("token");
        boolean destination = quick ? port == 443 && host.matches(QUICK_HOST)
                : embedded ? port == PrivateSocket.PORT && localAddress(host) && tailnetAddress(host)
                : localAddress(host) && port >= 1 && port <= 65535;
        if (!destination ||
                !pin.matches("[0-9a-f]{64}") || (!invitation && !token.matches("[0-9a-f]{64}"))) throw new IOException("无效的配对信息");
        offlineOwner = embedded && !invitation ? new OfflineLibrary.Owner(pin, OfflineLibrary.hex(
                OfflineLibrary.digest().digest(token.getBytes(java.nio.charset.StandardCharsets.US_ASCII)))) : null;
        byte[] expected = new byte[32];
        for (int i = 0; i < expected.length; i++) expected[i] = (byte) Integer.parseInt(pin.substring(i * 2, i * 2 + 2), 16);
        SSLContext tls = SSLContext.getInstance("TLS");
        // The QR authenticates the computer's exact certificate. This TLS layer
        // sees the companion, not Cloudflare, even when the public domain changes.
        X509TrustManager trust = new X509TrustManager() {
            @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
            @Override public void checkClientTrusted(X509Certificate[] c, String t) throws CertificateException { throw new CertificateException(); }
            @Override public void checkServerTrusted(X509Certificate[] c, String t) throws CertificateException {
                if (c == null || c.length == 0) throw new CertificateException("Missing certificate");
                c[0].checkValidity();
                try {
                    byte[] actual = MessageDigest.getInstance("SHA-256").digest(c[0].getEncoded());
                    if (!MessageDigest.isEqual(expected, actual)) throw new CertificateException("Computer identity changed");
                } catch (java.security.NoSuchAlgorithmException e) { throw new CertificateException(e); }
            }
        };
        tls.init(null, new TrustManager[]{trust}, null);
        String originHost = quick ? TunnelSocket.ORIGIN : host;
        endpoint = new HttpUrl.Builder().scheme("https").host(originHost).port(quick ? TunnelSocket.PORT : port).build();
        OkHttpClient.Builder http = new OkHttpClient.Builder().sslSocketFactory(tls.getSocketFactory(), trust)
                .hostnameVerifier((name, session) -> originHost.equals(name) && originHost.equals(session.getPeerHost()))
                .protocols(Collections.singletonList(Protocol.HTTP_1_1)).proxy(Proxy.NO_PROXY)
                .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
                .connectTimeout(quick ? 18_000 : embedded ? 15_000 : 6500, TimeUnit.MILLISECONDS).readTimeout(45, TimeUnit.SECONDS);
        if (quick) http.socketFactory(TunnelSocket.factory(host));
        if (embedded) http.socketFactory(PrivateSocket.factory(context, host));
        client = http.build();
        // Reuse pinned HTTP/1.1 sockets for these read-only requests. Only
        // manifest preparation can involve a cold scan of the whole Mac library.
        offlineClient = offlineOwner == null ? client : client.newBuilder()
                .connectionPool(new ConnectionPool(4, 20, TimeUnit.SECONDS))
                .retryOnConnectionFailure(true).build();
        manifestClient = offlineClient.newBuilder().readTimeout(16, TimeUnit.MINUTES).build();
    }

    private static boolean localAddress(String value) {
        if (!value.matches("(0|[1-9][0-9]{0,2})(\\.(0|[1-9][0-9]{0,2})){3}")) return false;
        String[] parts = value.split("\\.");
        for (String part : parts) if (Integer.parseInt(part) > 255) return false;
        int a = Integer.parseInt(parts[0]), b = Integer.parseInt(parts[1]);
        return a == 10 || (a == 192 && b == 168) || (a == 172 && b >= 16 && b <= 31) || tailnetAddress(value);
    }

    private static boolean tailnetAddress(String value) {
        return value.matches("100\\.(6[4-9]|[789][0-9]|1[01][0-9]|12[0-7])\\.[0-9]{1,3}\\.[0-9]{1,3}") && !"100.100.100.100".equals(value);
    }

    boolean isTailnet() { return tailnetAddress(host); }

    private Request.Builder requestBuilder(String path) {
        Request.Builder request = new Request.Builder().url(endpoint.newBuilder().encodedPath(path).build())
                .header("Cache-Control", "no-store");
        if (!token.isEmpty()) request.header("Authorization", "Bearer " + token);
        return request;
    }

    Call offlineRequest(String path, long offset) {
        Request.Builder request = requestBuilder(path).header("Accept-Encoding", "identity");
        if (offset > 0) request.header("Range", "bytes=" + offset + "-");
        return (path.equals("/v1/offline/manifest") ? manifestClient : offlineClient).newCall(request.build());
    }

    Call request(String path, JSONObject data) {
        // Do not replay ordinary requests, including writes, on a stale socket.
        Request.Builder request = requestBuilder(path).header("Connection", "close");
        if (data != null) request.post(RequestBody.create(data.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8), JSON));
        OkHttpClient selected = client;
        if (path.matches("/v1/update/android/[1-9]\\d{0,7}")) {
            selected = client.newBuilder().readTimeout(17, TimeUnit.MINUTES).callTimeout(24, TimeUnit.MINUTES).build();
        }
        return selected.newCall(request.build());
    }

    JSONObject record(String value) throws Exception {
        return new JSONObject().put("v", version).put("host", host).put("port", port).put("pin", pin).put("token", value);
    }

    JSONObject updatedAddress(String value) throws Exception {
        if (!quick) throw new IOException("首次跨网连接请先扫描电脑生成的二维码");
        var address = QUICK_ADDRESS.matcher(value.trim().toLowerCase(Locale.ROOT));
        if (!address.matches()) throw new IOException("请输入电脑显示的 trycloudflare.com 临时地址，不要附加路径或参数");
        return record(token).put("host", address.group(1));
    }

    static byte[] read(InputStream stream, int max) throws IOException {
        try (InputStream in = stream; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[8192];
            for (int n; (n = in.read(buf)) != -1;) {
                if (out.size() + n > max) throw new IOException("数据过大");
                out.write(buf, 0, n);
            }
            return out.toByteArray();
        }
    }

    private static SharedPreferences store(Context context) {
        return context.getSharedPreferences("computer", Context.MODE_PRIVATE);
    }

    static Connection load(Context context) throws Exception {
        SharedPreferences prefs = store(context);
        if (!prefs.contains("record")) return null;
        KeyStore keys = keyStore();
        SecretKey key = (SecretKey) keys.getKey(ALIAS, null);
        if (key == null) throw new IOException("配对凭据已失效");
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, Base64.decode(prefs.getString("iv", ""), Base64.NO_WRAP)));
        return new Connection(context, new JSONObject(new String(cipher.doFinal(Base64.decode(prefs.getString("record", ""), Base64.NO_WRAP)), java.nio.charset.StandardCharsets.UTF_8)), false);
    }

    static void save(Context context, JSONObject record) throws Exception {
        KeyStore keys = keyStore();
        SecretKey key = (SecretKey) keys.getKey(ALIAS, null);
        if (key == null) {
            KeyGenerator gen = KeyGenerator.getInstance("AES", "AndroidKeyStore");
            gen.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
            key = gen.generateKey();
        }
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.ENCRYPT_MODE, key);
        byte[] encrypted = c.doFinal(record.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8));
        if (!store(context).edit().putString("iv", Base64.encodeToString(c.getIV(), Base64.NO_WRAP))
                .putString("record", Base64.encodeToString(encrypted, Base64.NO_WRAP)).commit()) throw new IOException("不能保存配对");
    }

    static void forget(Context context) throws Exception {
        if (!store(context).edit().clear().commit()) throw new IOException("未能移除本机配对");
        keyStore().deleteEntry(ALIAS);
    }

    private static KeyStore keyStore() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        return ks;
    }
}
