package phone.polaris.app;

import android.net.ssl.SSLSockets;
import android.os.Build;

import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.lang.reflect.Method;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;

import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocket;

/**
 * Android 11+ 无线调试 6 位码配对客户端（纯 Java 零第三方依赖）：
 * 1. 建立 127.0.0.1:<pairingPort> TLSv1.3 连接；
 * 2. 经 Android 内置 Conscrypt.exportKeyingMaterial(sslSocket, "adb-label\0", null, 64) 导出 64 字节材料；
 * 3. 用 pairingCode || exportedMaterial 作为密码执行 Ed25519 SPAKE2 握手（Type=0）；
 * 4. 用协商出的 AES-128-GCM 密钥双向交换 8192 字节 PeerInfo（Type=1，包含 ADB RSA 公钥）。
 */
final class AdbPairingClient {
    private static final byte VERSION = 1;
    private static final byte TYPE_SPAKE2_MSG = 0;
    private static final byte TYPE_PEER_INFO = 1;
    private static final int MAX_PAYLOAD = 16384;
    private static final int PEER_INFO_SIZE = 8192;
    private static final byte PEER_TYPE_RSA_PUB_KEY = 0;
    private static final String EXPORT_LABEL = "adb-label\0";

    private AdbPairingClient() {}

    static void pair(String host, int port, String pairingCode, AdbKeyStore keyStore) throws Exception {
        String code = pairingCode == null ? "" : pairingCode.trim();
        if (!code.matches("^\\d{6}$")) {
            throw new IllegalArgumentException("配对码必须是 6 位数字");
        }
        SSLContext sslCtx = keyStore.createSslContext();
        Socket raw = new Socket();
        raw.setTcpNoDelay(true);
        raw.connect(new InetSocketAddress(host, port), 5000);
        SSLSocket ssl = (SSLSocket) sslCtx.getSocketFactory().createSocket(raw, host, port, true);
        ssl.setSoTimeout(8000);
        try {
            // 优先强制启用 TLSv1.3（AOSP 无线调试配对要求 TLSv1.3）
            for (String p : ssl.getSupportedProtocols()) {
                if ("TLSv1.3".equals(p)) {
                    ssl.setEnabledProtocols(new String[]{"TLSv1.3"});
                    break;
                }
            }
            ssl.startHandshake();
            byte[] exported = exportKeyingMaterial(ssl, EXPORT_LABEL, 64);
            byte[] codeBytes = code.getBytes(StandardCharsets.UTF_8);
            byte[] pswd = new byte[codeBytes.length + exported.length];
            System.arraycopy(codeBytes, 0, pswd, 0, codeBytes.length);
            System.arraycopy(exported, 0, pswd, codeBytes.length, exported.length);

            Ed25519Spake2 spake = new Ed25519Spake2(true, pswd);
            DataInputStream in = new DataInputStream(ssl.getInputStream());
            DataOutputStream out = new DataOutputStream(ssl.getOutputStream());

            // 1. 交换 SPAKE2_MSG
            byte[] myMsg = spake.getMessage();
            writePacket(out, TYPE_SPAKE2_MSG, myMsg);
            byte[] peerMsg = readPacket(in, TYPE_SPAKE2_MSG);
            spake.processPeerMessage(peerMsg);

            // 2. 构造并加密发送 8192 字节 PeerInfo（含本机 ADB RSA 公钥）
            byte[] peerInfoPlain = new byte[PEER_INFO_SIZE];
            peerInfoPlain[0] = PEER_TYPE_RSA_PUB_KEY;
            byte[] pub = keyStore.getAdbPublicKey();
            System.arraycopy(pub, 0, peerInfoPlain, 1, Math.min(pub.length, PEER_INFO_SIZE - 1));

            byte[] encInfo = spake.encrypt(peerInfoPlain);
            writePacket(out, TYPE_PEER_INFO, encInfo);

            // 3. 接收并解密服务端 PeerInfo（若配对码错误，GCM Tag 校验会立即抛 AEADBadTagException）
            byte[] peerEnc = readPacket(in, TYPE_PEER_INFO);
            byte[] peerDec;
            try {
                peerDec = spake.decrypt(peerEnc);
            } catch (Exception e) {
                throw new IllegalStateException("配对码不正确或已过期，请核对最新 6 位配对码后重试", e);
            }
            if (peerDec.length != PEER_INFO_SIZE) {
                throw new IOException("服务端返回 PeerInfo 长度异常：" + peerDec.length);
            }
        } finally {
            try { ssl.close(); } catch (Exception ignored) {}
            try { raw.close(); } catch (Exception ignored) {}
        }
    }

    private static void writePacket(DataOutputStream out, byte type, byte[] payload) throws IOException {
        ByteBuffer hdr = ByteBuffer.allocate(6).order(ByteOrder.BIG_ENDIAN);
        hdr.put(VERSION);
        hdr.put(type);
        hdr.putInt(payload.length);
        out.write(hdr.array());
        out.write(payload);
        out.flush();
    }

    private static byte[] readPacket(DataInputStream in, byte expectedType) throws IOException {
        byte[] hdrBytes = new byte[6];
        in.readFully(hdrBytes);
        ByteBuffer hdr = ByteBuffer.wrap(hdrBytes).order(ByteOrder.BIG_ENDIAN);
        byte ver = hdr.get();
        byte type = hdr.get();
        int len = hdr.getInt();
        if (ver != VERSION) throw new IOException("不支持的配对协议版本：" + ver);
        if (type != expectedType) throw new IOException("意外的配对包类型：" + type);
        if (len <= 0 || len > MAX_PAYLOAD) throw new IOException("非法配对包长度：" + len);
        byte[] payload = new byte[len];
        in.readFully(payload);
        return payload;
    }

    /**
     * 导出 TLS Keying Material（RFC 5705 / RFC 8446）：
     * 1. Android 14+ (API 34+) 直接走官方公开 SDK API `android.net.ssl.SSLSockets.exportKeyingMaterial`，不受 Hidden API 拦截；
     * 2. Android 11–13 (API 30–33) 依次尝试 SSLSockets 反射、Conscrypt 反射、以及遍历 SSLSocket 类层次上的 declaredMethod。
     */
    private static byte[] exportKeyingMaterial(SSLSocket ssl, String label, int length) throws Exception {
        Throwable lastErr = null;
        // 1. 优先官方公开 SDK API（Android 14+ 直接可用，无反射风险）
        if (Build.VERSION.SDK_INT >= 34) {
            try {
                byte[] res = SSLSockets.exportKeyingMaterial(ssl, label, null, length);
                if (res != null && res.length == length) return res;
            } catch (Throwable t) {
                lastErr = t;
            }
        }
        // 2. 尝试反射 android.net.ssl.SSLSockets（部分 Android 11–13 ROM 已内置该方法）
        try {
            Method m = SSLSockets.class.getMethod("exportKeyingMaterial", SSLSocket.class, String.class, byte[].class, int.class);
            Object res = m.invoke(null, ssl, label, null, length);
            if (res instanceof byte[] && ((byte[]) res).length == length) return (byte[]) res;
        } catch (Throwable t) {
            lastErr = t;
        }
        // 3. 尝试 Conscrypt 静态工具类
        String[] candidates = new String[]{
                "com.android.org.conscrypt.Conscrypt",
                "org.conscrypt.Conscrypt"
        };
        for (String clsName : candidates) {
            try {
                Class<?> cls = Class.forName(clsName);
                Method m = cls.getDeclaredMethod("exportKeyingMaterial", SSLSocket.class, String.class, byte[].class, int.class);
                m.setAccessible(true);
                Object res = m.invoke(null, ssl, label, null, length);
                if (res instanceof byte[] && ((byte[]) res).length == length) return (byte[]) res;
            } catch (Throwable t) {
                lastErr = t;
            }
        }
        // 4. 遍历 SSLSocket 实例及其所有父类（如 AbstractConscryptSocket / ConscryptEngineSocket）
        for (Class<?> c = ssl.getClass(); c != null && c != Object.class; c = c.getSuperclass()) {
            try {
                Method m = c.getDeclaredMethod("exportKeyingMaterial", String.class, byte[].class, int.class);
                m.setAccessible(true);
                Object res = m.invoke(ssl, label, null, length);
                if (res instanceof byte[] && ((byte[]) res).length == length) return (byte[]) res;
            } catch (Throwable t) {
                lastErr = t;
            }
        }
        throw new IllegalStateException(
                "当前系统（Android " + Build.VERSION.RELEASE + " / API " + Build.VERSION.SDK_INT
                        + "）拦截了内置 TLS Key Exporter（" + (lastErr == null ? "unsupported" : lastErr.getClass().getSimpleName() + ": " + lastErr.getMessage())
                        + "）。Android 11–13 部分机型受系统隐藏 API 限制，建议改用 Shizuku 兼容模式或升级 Android 14+。");
    }
}
