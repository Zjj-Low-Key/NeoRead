package app.neoread.companion;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import app.neoread.privatewire.mobile.Mobile;
import app.neoread.privatewire.mobile.Node;
import java.io.File;
import java.io.IOException;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Process-local node, shared by the reader, camera and authorization handoff. */
final class PrivateWire {
    private static final Object ROUTES = new Object();
    private static volatile Node node;
    private static boolean watchingNetwork;

    static synchronized Node get(Context app) throws IOException {
        if (node != null) return node;
        try {
            ConnectivityManager manager = app.getSystemService(ConnectivityManager.class);
            if (manager != null) {
                update(manager);
                if (!watchingNetwork) {
                    manager.registerDefaultNetworkCallback(new ConnectivityManager.NetworkCallback() {
                        @Override public void onAvailable(Network network) { update(manager); }
                        @Override public void onLost(Network network) { update(manager); }
                        @Override public void onLinkPropertiesChanged(Network network, LinkProperties link) { update(manager); }
                    });
                    watchingNetwork = true;
                }
            }
            node = Mobile.open(new File(app.getNoBackupFilesDir(), "neoread-tailnet").getPath());
            if (manager != null) update(manager);
            return node;
        } catch (Exception | LinkageError e) {
            throw new IOException("内置 Tailscale 无法启动", e);
        }
    }

    private static void update(ConnectivityManager manager) {
        synchronized (ROUTES) {
            try {
                Network active = manager.getActiveNetwork();
                LinkProperties current = active == null ? null : manager.getLinkProperties(active);
                JSONArray links = new JSONArray();
                String name = current == null ? null : current.getInterfaceName();
                if (name != null && !name.isEmpty()) {
                    JSONArray ips = new JSONArray();
                    for (LinkAddress addr : current.getLinkAddresses()) {
                        String address = addr.getAddress().getHostAddress();
                        int zone = address.indexOf('%');
                        ips.put((zone == -1 ? address : address.substring(0, zone)) + "/" + addr.getPrefixLength());
                    }
                    links.put(new JSONObject().put("Name", name).put("MTU", current.getMtu()).put("IPs", ips));
                }
                Mobile.updateRoutes(name == null ? "" : name, links.toString());
                Node running = node;
                if (running != null) running.refreshRoutes();
            } catch (RuntimeException | JSONException ignored) { /* A later network callback can refresh. */ }
        }
    }

    private PrivateWire() {}
}
