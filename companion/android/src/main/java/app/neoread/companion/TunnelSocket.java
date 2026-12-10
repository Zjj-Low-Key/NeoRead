package app.neoread.companion;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.SocketAddress;
import java.net.SocketException;
import java.net.SocketTimeoutException;
import java.nio.channels.SelectionKey;
import java.nio.channels.Selector;
import java.nio.channels.SocketChannel;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import javax.net.SocketFactory;
import okhttp3.Dns;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.Buffer;
import okio.ByteString;
import okio.Okio;
import okio.Pipe;

/** The relay forwards a byte stream; the app's regular pinned TLS runs inside it. */
final class TunnelSocket extends Socket {
    static final String ORIGIN = "127.0.0.1";
    static final int PORT = 18430;
    private static final long CACHE_TTL_MS = 60_000L;
    private static final int PROBE_TIMEOUT_MS = 3500;
    private static final Map<String, CachedAddress> REACHABLE_CACHE = new ConcurrentHashMap<>();

    private record CachedAddress(InetAddress address, long expiresAt) {}

    private static final OkHttpClient EDGE = new OkHttpClient.Builder()
            .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(true)
            .dns(hostname -> {
                List<InetAddress> resolved = Dns.SYSTEM.lookup(hostname);
                if (resolved.size() <= 1) return resolved;
                CachedAddress cached = REACHABLE_CACHE.get(hostname);
                long now = System.currentTimeMillis();
                if (cached != null && cached.expiresAt > now && resolved.contains(cached.address)) {
                    return prioritize(resolved, cached.address);
                }
                List<InetAddress> ordered = selectReachable(resolved, 443, PROBE_TIMEOUT_MS);
                if (!ordered.isEmpty()) {
                    REACHABLE_CACHE.put(hostname, new CachedAddress(ordered.get(0), now + CACHE_TTL_MS));
                }
                return ordered;
            })
            .connectTimeout(5, TimeUnit.SECONDS).readTimeout(15, TimeUnit.SECONDS)
            .pingInterval(20, TimeUnit.SECONDS).build();
    private final Request request;
    private final Pipe inbound = new Pipe(128 * 1024);
    private final InputStream input = Okio.buffer(inbound.source()).inputStream();
    private final CountDownLatch handshake = new CountDownLatch(1);
    private volatile WebSocket tunnel;
    private volatile boolean opened, closed, inputEnded;
    private volatile Throwable failure;
    private InetSocketAddress peer;
    private int readTimeout;

    private static List<InetAddress> prioritize(List<InetAddress> all, InetAddress winner) {
        List<InetAddress> v4 = new ArrayList<>(all.size());
        List<InetAddress> v6 = new ArrayList<>(all.size());
        if (winner != null) v4.add(winner);
        for (InetAddress addr : all) {
            if (addr.equals(winner)) continue;
            if (addr instanceof Inet4Address) v4.add(addr);
            else v6.add(addr);
        }
        v4.addAll(v6);
        return v4;
    }

    /** Race TCP connect across all resolved IPs so one blackholed edge IP does not stall the handshake. */
    static List<InetAddress> selectReachable(List<InetAddress> candidates, int port, int timeoutMs) {
        if (candidates.size() <= 1) return candidates;
        List<SocketChannel> channels = new ArrayList<>(candidates.size());
        Selector selector = null;
        InetAddress winner = null;
        int pending = 0;
        try {
            selector = Selector.open();
            int limit = Math.min(candidates.size(), 8);
            for (int i = 0; i < limit; i++) {
                InetAddress addr = candidates.get(i);
                SocketChannel ch = null;
                try {
                    ch = SocketChannel.open();
                    ch.configureBlocking(false);
                    if (ch.connect(new InetSocketAddress(addr, port))) {
                        winner = addr;
                        ch.close();
                        break;
                    }
                    ch.register(selector, SelectionKey.OP_CONNECT, addr);
                    channels.add(ch);
                    pending++;
                } catch (IOException | RuntimeException e) {
                    if (ch != null) try { ch.close(); } catch (IOException ignored) { }
                }
            }
            long deadline = System.currentTimeMillis() + timeoutMs;
            while (winner == null && pending > 0) {
                long remain = deadline - System.currentTimeMillis();
                if (remain <= 0) break;
                selector.select(remain);
                Iterator<SelectionKey> it = selector.selectedKeys().iterator();
                while (it.hasNext()) {
                    SelectionKey key = it.next();
                    it.remove();
                    if (!key.isValid() || !key.isConnectable()) continue;
                    SocketChannel ch = (SocketChannel) key.channel();
                    try {
                        if (ch.finishConnect()) {
                            winner = (InetAddress) key.attachment();
                            break;
                        }
                    } catch (IOException | RuntimeException e) {
                        key.cancel();
                        pending--;
                        try { ch.close(); } catch (IOException ignored) { }
                    }
                }
            }
        } catch (IOException ignored) {
        } finally {
            for (SocketChannel ch : channels) {
                try { ch.close(); } catch (IOException ignored) { }
            }
            if (selector != null) try { selector.close(); } catch (IOException ignored) { }
        }
        return prioritize(candidates, winner);
    }

    private final OutputStream output = new OutputStream() {
        @Override public void write(int value) throws IOException { write(new byte[]{(byte) value}); }
        @Override public void write(byte[] bytes, int offset, int length) throws IOException {
            WebSocket ws = tunnel;
            if (closed || inputEnded || ws == null || !ws.send(ByteString.of(bytes, offset, length))) throw new SocketException("Tunnel closed");
        }
        @Override public void close() { TunnelSocket.this.close(); }
    };

    final WebSocketListener listener = new WebSocketListener() {
        @Override public void onOpen(WebSocket ws, Response response) { opened = true; handshake.countDown(); }
        @Override public void onMessage(WebSocket ws, ByteString bytes) {
            try { inbound.sink().write(new Buffer().write(bytes), bytes.size()); }
            catch (IOException e) { close(); }
        }
        @Override public void onMessage(WebSocket ws, String text) { close(); }
        @Override public void onClosing(WebSocket ws, int code, String reason) {
            endInput();
            ws.close(1000, null);
        }
        @Override public void onFailure(WebSocket ws, Throwable error, Response response) {
            failure = error;
            if (!opened) REACHABLE_CACHE.remove(request.url().host());
            if (opened) endInput();
            else close();
        }
    };

    private void endInput() {
        // The relay can end without a close frame after forwarding the last TLS record.
        // Let the reader drain it; TLS and HTTP still reject incomplete records or bodies.
        inputEnded = true;
        try { inbound.sink().close(); } catch (IOException e) { close(); }
    }

    private TunnelSocket(Request request) {
        this.request = request;
        inbound.sink().timeout().timeout(45, TimeUnit.SECONDS);
    }

    static SocketFactory factory(String host) {
        Request request = new Request.Builder().url("wss://" + host + "/").build();
        return new SocketFactory() {
            @Override public Socket createSocket() { return new TunnelSocket(request); }
            @Override public Socket createSocket(String host, int port) throws IOException { throw new SocketException("Use connect"); }
            @Override public Socket createSocket(InetAddress host, int port) throws IOException { throw new SocketException("Use connect"); }
            @Override public Socket createSocket(String host, int port, InetAddress local, int localPort) throws IOException { throw new SocketException("Use connect"); }
            @Override public Socket createSocket(InetAddress host, int port, InetAddress local, int localPort) throws IOException { throw new SocketException("Use connect"); }
        };
    }

    @Override public void connect(SocketAddress address, int timeout) throws IOException {
        if (!(address instanceof InetSocketAddress target) || !ORIGIN.equals(target.getHostString()) || target.getPort() != PORT)
            throw new SocketException("Invalid tunnel destination");
        synchronized (this) {
            if (tunnel != null || closed) throw new SocketException("Tunnel already used");
            peer = target;
            tunnel = EDGE.newWebSocket(request, listener);
        }
        try {
            if (!handshake.await(timeout > 0 ? timeout : 18_000, TimeUnit.MILLISECONDS)) throw new SocketTimeoutException("Tunnel handshake timed out");
            if (!opened || closed) {
                SocketException unavailable = new SocketException("Tunnel unavailable");
                if (failure != null) unavailable.initCause(failure);
                throw unavailable;
            }
        } catch (InterruptedException e) {
            close();
            Thread.currentThread().interrupt();
            throw new IOException(e);
        } catch (IOException e) { close(); throw e; }
    }
    @Override public boolean isConnected() { return opened; }
    @Override public boolean isClosed() { return closed; }
    @Override public InetAddress getInetAddress() { return peer == null ? null : peer.getAddress(); }
    @Override public int getPort() { return PORT; }
    @Override public SocketAddress getRemoteSocketAddress() { return peer; }
    @Override public InputStream getInputStream() { return input; }
    @Override public OutputStream getOutputStream() { return output; }
    @Override public int getSoTimeout() { return readTimeout; }
    @Override public void setSoTimeout(int timeout) {
        readTimeout = timeout;
        inbound.source().timeout().timeout(timeout, TimeUnit.MILLISECONDS);
    }
    @Override public void setTcpNoDelay(boolean enabled) { /* Managed by the WebSocket client. */ }
    @Override public synchronized void close() {
        if (closed) return;
        closed = true;
        inbound.cancel();
        if (tunnel != null) tunnel.cancel();
        handshake.countDown();
    }
}
