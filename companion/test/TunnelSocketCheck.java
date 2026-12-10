package app.neoread.companion;

import java.io.EOFException;
import java.io.IOException;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.util.Arrays;
import java.util.List;
import okio.ByteString;

/** Run with TunnelSocket.java and the app's OkHttp/Okio/Kotlin jars on the classpath. */
public final class TunnelSocketCheck {
    private static TunnelSocket socket() throws IOException {
        return (TunnelSocket) TunnelSocket.factory("unused.trycloudflare.com").createSocket();
    }

    public static void main(String[] args) throws IOException {
        byte[] response = ByteString.encodeUtf8("response bytes already received").toByteArray();
        try (TunnelSocket socket = socket()) {
            socket.listener.onOpen(null, null);
            socket.listener.onMessage(null, ByteString.of(response));
            socket.listener.onFailure(null, new EOFException(), null);
            if (!Arrays.equals(response, socket.getInputStream().readAllBytes())) {
                throw new AssertionError("Closing the relay discarded received bytes");
            }
        }
        try (TunnelSocket socket = socket()) {
            socket.listener.onMessage(null, ByteString.of(response));
            socket.close();
            try {
                socket.getInputStream().read();
                throw new AssertionError("Local cancellation did not stop the read");
            } catch (IOException expected) { }
        }
        try (ServerSocket server = new ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))) {
            InetAddress dead = InetAddress.getByAddress("blackhole.local", new byte[]{(byte) 169, (byte) 254, (byte) 254, (byte) 254});
            InetAddress live = InetAddress.getByName("127.0.0.1");
            long start = System.currentTimeMillis();
            List<InetAddress> ordered = TunnelSocket.selectReachable(Arrays.asList(dead, live), server.getLocalPort(), 1500);
            long elapsed = System.currentTimeMillis() - start;
            if (!live.equals(ordered.get(0)) || ordered.size() != 2 || elapsed >= 1000) {
                throw new AssertionError("Expected fast fallback to live IP, got " + ordered + " in " + elapsed + "ms");
            }
        }
    }
}
