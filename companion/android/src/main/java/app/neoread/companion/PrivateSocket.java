package app.neoread.companion;

import android.content.Context;
import app.neoread.privatewire.mobile.Stream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.SocketAddress;
import java.net.SocketException;
import java.net.SocketTimeoutException;
import java.util.Arrays;
import javax.net.SocketFactory;

/** Conscrypt and OkHttp keep their pinned HTTPS stack; only the TCP stream is replaced. */
final class PrivateSocket extends Socket {
    static final int PORT = 18429;
    private final Context app;
    private final String host;
    private volatile Stream stream;
    private volatile boolean closed;
    private volatile int readTimeout;
    private InetSocketAddress peer;
    private boolean used;

    private final InputStream input = new InputStream() {
        @Override public int read() throws IOException {
            byte[] b = new byte[1];
            return read(b, 0, 1) == -1 ? -1 : b[0] & 255;
        }
        @Override public int read(byte[] bytes, int off, int len) throws IOException {
            if (off < 0 || len < 0 || off > bytes.length - len) throw new IndexOutOfBoundsException();
            if (len == 0) return 0;
            // gomobile passes byte arrays by reference during this call. Limit
            // copying when Java supplies only a portion of a larger buffer.
            byte[] target = off == 0 && len == bytes.length ? bytes : new byte[Math.min(len, 32_768)];
            int n;
            try { n = (int) connected().read(target, readTimeout); }
            catch (Exception e) { throw new IOException("Tailnet stream read failed", e); }
            if (n == -2) throw new SocketTimeoutException("Tailnet stream read timed out");
            if (n > 0 && target != bytes) System.arraycopy(target, 0, bytes, off, n);
            return n;
        }
        @Override public void close() { PrivateSocket.this.close(); }
    };
    private final OutputStream output = new OutputStream() {
        @Override public void write(int value) throws IOException { write(new byte[]{(byte) value}); }
        @Override public void write(byte[] bytes, int off, int len) throws IOException {
            if (off < 0 || len < 0 || off > bytes.length - len) throw new IndexOutOfBoundsException();
            if (len == 0) return;
            try { connected().write(off == 0 && len == bytes.length ? bytes : Arrays.copyOfRange(bytes, off, off + len)); }
            catch (Exception e) { throw new IOException("Tailnet stream write failed", e); }
        }
        @Override public void close() { PrivateSocket.this.close(); }
    };

    private PrivateSocket(Context app, String host) { this.app = app; this.host = host; }

    static SocketFactory factory(Context context, String host) {
        Context app = context.getApplicationContext();
        return new SocketFactory() {
            @Override public Socket createSocket() { return new PrivateSocket(app, host); }
            @Override public Socket createSocket(String h, int p) throws IOException { throw new SocketException("Use connect"); }
            @Override public Socket createSocket(InetAddress h, int p) throws IOException { throw new SocketException("Use connect"); }
            @Override public Socket createSocket(String h, int p, InetAddress local, int q) throws IOException { throw new SocketException("Use connect"); }
            @Override public Socket createSocket(InetAddress h, int p, InetAddress local, int q) throws IOException { throw new SocketException("Use connect"); }
        };
    }

    private Stream connected() throws SocketException {
        Stream current = stream;
        if (current == null || closed) throw new SocketException("Tailnet stream is closed");
        return current;
    }

    @Override public void connect(SocketAddress address, int timeout) throws IOException {
        if (!(address instanceof InetSocketAddress target) || target.getAddress() == null ||
                !host.equals(target.getAddress().getHostAddress()) || target.getPort() != PORT)
            throw new SocketException("Invalid Tailnet destination");
        synchronized (this) {
            if (used || closed) throw new SocketException("Tailnet socket already used");
            used = true;
            peer = target;
        }
        Stream opened;
        try { opened = PrivateWire.get(app).dial(host, timeout > 0 ? timeout : 15_000); }
        catch (Exception e) { close(); throw new IOException("Tailnet connection failed", e); }
        synchronized (this) {
            if (closed) { opened.close(); throw new SocketException("Tailnet socket closed"); }
            stream = opened;
        }
    }

    @Override public void connect(SocketAddress address) throws IOException { connect(address, 0); }
    @Override public boolean isConnected() { return stream != null; }
    @Override public boolean isClosed() { return closed; }
    @Override public InetAddress getInetAddress() { return peer == null ? null : peer.getAddress(); }
    @Override public int getPort() { return PORT; }
    @Override public SocketAddress getRemoteSocketAddress() { return peer; }
    @Override public InputStream getInputStream() throws IOException { connected(); return input; }
    @Override public OutputStream getOutputStream() throws IOException { connected(); return output; }
    @Override public int getSoTimeout() { return readTimeout; }
    @Override public void setSoTimeout(int timeout) { readTimeout = timeout; }
    @Override public void setTcpNoDelay(boolean enabled) { /* Managed by the userspace stack. */ }
    @Override public synchronized void close() {
        if (closed) return;
        closed = true;
        if (stream != null) { stream.close(); stream = null; }
    }
}
