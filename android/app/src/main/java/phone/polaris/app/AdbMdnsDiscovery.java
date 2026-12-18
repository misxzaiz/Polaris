package phone.polaris.app;

import android.content.Context;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.os.Build;

import java.net.InetAddress;
import java.net.NetworkInterface;
import java.util.ArrayDeque;
import java.util.Collections;
import java.util.Enumeration;
import java.util.HashSet;
import java.util.Queue;
import java.util.Set;

/**
 * 基于 Android NsdManager 的本机无线调试端口自动发现器：
 * 同时监听 `_adb-tls-pairing._tcp.`（6位码配对端口）与 `_adb-tls-connect._tcp.`（TLS连接端口），
 * 使用串行解析队列避免系统 `FAILURE_ALREADY_ACTIVE` 丢端口，并过滤仅匹配本机地址。
 */
final class AdbMdnsDiscovery {
    static final String TYPE_PAIRING = "_adb-tls-pairing._tcp.";
    static final String TYPE_CONNECT = "_adb-tls-connect._tcp.";

    interface Listener {
        void onPairingPort(int port);
        void onConnectPort(int port);
    }

    private static final class ResolveTask {
        final NsdServiceInfo info;
        final boolean isPairing;

        ResolveTask(NsdServiceInfo info, boolean isPairing) {
            this.info = info;
            this.isPairing = isPairing;
        }
    }

    private final Context context;
    private final NsdManager nsd;
    private final Listener listener;
    private final Queue<ResolveTask> resolveQueue = new ArrayDeque<>();
    private boolean resolving = false;
    private volatile boolean started = false;
    private volatile String lastPairingHost = "127.0.0.1";
    private volatile int lastPairingPort = -1;
    private volatile String lastConnectHost = "127.0.0.1";
    private volatile int lastConnectPort = -1;
    private NsdManager.DiscoveryListener pairingListener;
    private NsdManager.DiscoveryListener connectListener;

    AdbMdnsDiscovery(Context ctx, Listener listener) {
        this.context = ctx.getApplicationContext();
        this.nsd = (NsdManager) this.context.getSystemService(Context.NSD_SERVICE);
        this.listener = listener;
    }

    String getLastPairingHost() {
        return lastPairingHost;
    }

    int getLastPairingPort() {
        return lastPairingPort;
    }

    String getLastConnectHost() {
        return lastConnectHost;
    }

    int getLastConnectPort() {
        return lastConnectPort;
    }

    synchronized void start() {
        if (started || nsd == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return;
        started = true;
        pairingListener = makeListener(true);
        connectListener = makeListener(false);
        try {
            nsd.discoverServices(TYPE_PAIRING, NsdManager.PROTOCOL_DNS_SD, pairingListener);
        } catch (Exception ignored) {
        }
        try {
            nsd.discoverServices(TYPE_CONNECT, NsdManager.PROTOCOL_DNS_SD, connectListener);
        } catch (Exception ignored) {
        }
    }

    synchronized void stop() {
        if (!started || nsd == null) return;
        started = false;
        if (pairingListener != null) {
            try { nsd.stopServiceDiscovery(pairingListener); } catch (Exception ignored) {}
            pairingListener = null;
        }
        if (connectListener != null) {
            try { nsd.stopServiceDiscovery(connectListener); } catch (Exception ignored) {}
            connectListener = null;
        }
    }

    private NsdManager.DiscoveryListener makeListener(boolean isPairing) {
        return new NsdManager.DiscoveryListener() {
            @Override public void onStartDiscoveryFailed(String serviceType, int errorCode) {}
            @Override public void onStopDiscoveryFailed(String serviceType, int errorCode) {}
            @Override public void onDiscoveryStarted(String serviceType) {}
            @Override public void onDiscoveryStopped(String serviceType) {}

            @Override
            public void onServiceFound(NsdServiceInfo serviceInfo) {
                if (nsd == null || serviceInfo == null) return;
                enqueueResolve(new ResolveTask(serviceInfo, isPairing));
            }

            @Override
            public void onServiceLost(NsdServiceInfo serviceInfo) {
                if (isPairing) lastPairingPort = -1;
                else lastConnectPort = -1;
            }
        };
    }

    private synchronized void enqueueResolve(ResolveTask task) {
        if (resolveQueue.size() > 16) resolveQueue.clear();
        resolveQueue.add(task);
        if (!resolving) drainResolveLocked();
    }

    private synchronized void drainResolveLocked() {
        ResolveTask next = resolveQueue.poll();
        if (next == null || nsd == null) {
            resolving = false;
            return;
        }
        resolving = true;
        try {
            nsd.resolveService(next.info, new NsdManager.ResolveListener() {
                @Override
                public void onResolveFailed(NsdServiceInfo si, int errorCode) {
                    synchronized (AdbMdnsDiscovery.this) {
                        drainResolveLocked();
                    }
                }

                @Override
                public void onServiceResolved(NsdServiceInfo resolved) {
                    try {
                        if (resolved != null) {
                            int port = resolved.getPort();
                            InetAddress host = resolved.getHost();
                            if (port > 0 && isLocalHost(host)) {
                                String ip = (host != null && host.getHostAddress() != null && !host.getHostAddress().contains(":"))
                                        ? host.getHostAddress()
                                        : "127.0.0.1";
                                if (next.isPairing) {
                                    lastPairingHost = ip;
                                    lastPairingPort = port;
                                    if (listener != null) listener.onPairingPort(port);
                                } else {
                                    lastConnectHost = ip;
                                    lastConnectPort = port;
                                    if (listener != null) listener.onConnectPort(port);
                                }
                            }
                        }
                    } finally {
                        synchronized (AdbMdnsDiscovery.this) {
                            drainResolveLocked();
                        }
                    }
                }
            });
        } catch (Exception e) {
            drainResolveLocked();
        }
    }

    private static boolean isLocalHost(InetAddress addr) {
        if (addr == null) return true;
        if (addr.isLoopbackAddress()) return true;
        String ip = addr.getHostAddress();
        if ("127.0.0.1".equals(ip) || "::1".equals(ip)) return true;
        try {
            Set<String> locals = new HashSet<>();
            Enumeration<NetworkInterface> nis = NetworkInterface.getNetworkInterfaces();
            if (nis != null) {
                for (NetworkInterface ni : Collections.list(nis)) {
                    for (InetAddress a : Collections.list(ni.getInetAddresses())) {
                        if (a.getHostAddress() != null) locals.add(a.getHostAddress());
                    }
                }
            }
            return locals.contains(ip);
        } catch (Exception e) {
            return true;
        }
    }
}
