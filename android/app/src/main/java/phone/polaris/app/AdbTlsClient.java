package phone.polaris.app;

import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;

import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocket;

/**
 * 纯原生零依赖本机 ADB 客户端：
 * - 支持 Android 11+ 无线调试 `A_STLS` 原地升级 TLSv1.3 认证；
 * - 兼容传统 `adb tcpip` `A_AUTH` RSA 签名认证；
 * - 支持单次或复用的 `shell:<cmd>` 执行并流式读取完整输出。
 */
final class AdbTlsClient implements AutoCloseable {
    static final int A_CNXN = 0x4E584E43;
    static final int A_AUTH = 0x48545541;
    static final int A_OPEN = 0x4E45504F;
    static final int A_OKAY = 0x59414B4F;
    static final int A_WRTE = 0x45545257;
    static final int A_CLSE = 0x45534C43;
    static final int A_STLS = 0x534C5453;

    private static final int A_VERSION = 0x01000001;
    private static final int A_MAXDATA = 1024 * 1024;
    private static final int A_STLS_VERSION = 0x01000000;
    private static final int ADB_AUTH_TOKEN = 1;
    private static final int ADB_AUTH_SIGNATURE = 2;
    private static final int ADB_AUTH_RSAPUBLICKEY = 3;

    private Socket rawSocket;
    private Socket activeSocket;
    private DataInputStream in;
    private DataOutputStream out;
    private boolean tlsActive = false;
    private int streamIdSeq = 1;

    static final class Frame {
        final int cmd;
        final int arg0;
        final int arg1;
        final byte[] data;

        Frame(int cmd, int arg0, int arg1, byte[] data) {
            this.cmd = cmd;
            this.arg0 = arg0;
            this.arg1 = arg1;
            this.data = data;
        }
    }

    static AdbTlsClient connect(String host, int port, AdbKeyStore keyStore, int timeoutMs) throws Exception {
        AdbTlsClient client = new AdbTlsClient();
        client.openConnection(host, port, keyStore, timeoutMs);
        return client;
    }

    private void openConnection(String host, int port, AdbKeyStore keyStore, int timeoutMs) throws Exception {
        rawSocket = new Socket();
        rawSocket.setTcpNoDelay(true);
        rawSocket.connect(new InetSocketAddress(host, port), Math.max(1500, timeoutMs));
        rawSocket.setSoTimeout(Math.max(4000, timeoutMs));
        activeSocket = rawSocket;
        in = new DataInputStream(activeSocket.getInputStream());
        out = new DataOutputStream(activeSocket.getOutputStream());

        writeFrame(A_CNXN, A_VERSION, A_MAXDATA, "host::\0".getBytes(StandardCharsets.UTF_8));
        Frame resp = readFrame();

        if (resp.cmd == A_STLS) {
            // Android 11+ 无线调试：回复 A_STLS 后在同一 TCP 上原地升级 TLSv1.3
            writeFrame(A_STLS, A_STLS_VERSION, 0, null);
            SSLContext sslCtx = keyStore.createSslContext();
            SSLSocket ssl = (SSLSocket) sslCtx.getSocketFactory().createSocket(rawSocket, host, port, true);
            ssl.setSoTimeout(Math.max(4000, timeoutMs));
            for (String p : ssl.getSupportedProtocols()) {
                if ("TLSv1.3".equals(p)) {
                    ssl.setEnabledProtocols(new String[]{"TLSv1.3"});
                    break;
                }
            }
            ssl.startHandshake();
            activeSocket = ssl;
            tlsActive = true;
            in = new DataInputStream(ssl.getInputStream());
            out = new DataOutputStream(ssl.getOutputStream());
            resp = readFrame();
        } else if (resp.cmd == A_AUTH && resp.arg0 == ADB_AUTH_TOKEN) {
            // 兼容旧式 adb tcpip：先发 RSA 签名，若不认识再发公钥
            writeFrame(A_AUTH, ADB_AUTH_SIGNATURE, 0, keyStore.signToken(resp.data));
            resp = readFrame();
            if (resp.cmd == A_AUTH) {
                writeFrame(A_AUTH, ADB_AUTH_RSAPUBLICKEY, 0, keyStore.getAdbPublicKey());
                resp = readFrame();
            }
        }

        if (resp.cmd != A_CNXN) {
            close();
            throw new IOException("ADB 握手被拒绝（请确认已完成 6 位码配对且无线调试已打开），返回 cmd=0x" + Integer.toHexString(resp.cmd));
        }
    }

    synchronized String execShell(String command, int timeoutMs) throws IOException {
        return execShellUntil(command, timeoutMs, null);
    }

    synchronized String execShellUntil(String command, int timeoutMs, String stopMarker) throws IOException {
        if (activeSocket == null || activeSocket.isClosed()) {
            throw new IOException("ADB 连接已关闭");
        }
        activeSocket.setSoTimeout(Math.max(2000, timeoutMs));
        int localId = streamIdSeq++;
        byte[] dest = ("shell:" + command + "\0").getBytes(StandardCharsets.UTF_8);
        writeFrame(A_OPEN, localId, 0, dest);

        ByteArrayOutputStream output = new ByteArrayOutputStream();
        int remoteId = -1;
        while (true) {
            Frame f = readFrame();
            if (f.cmd == A_OKAY) {
                remoteId = f.arg0;
                continue;
            }
            if (f.cmd == A_WRTE) {
                remoteId = f.arg0;
                if (f.data != null && f.data.length > 0 && output.size() < 2 * 1024 * 1024) {
                    output.write(f.data);
                }
                writeFrame(A_OKAY, localId, remoteId, null);
                if (stopMarker != null && output.toString(StandardCharsets.UTF_8.name()).contains(stopMarker)) {
                    try { writeFrame(A_CLSE, localId, remoteId, null); } catch (Exception ignored) {}
                    break;
                }
                continue;
            }
            if (f.cmd == A_CLSE) {
                remoteId = f.arg0;
                try { writeFrame(A_CLSE, localId, remoteId, null); } catch (Exception ignored) {}
                break;
            }
        }
        return output.toString(StandardCharsets.UTF_8.name());
    }

    private void writeFrame(int cmd, int arg0, int arg1, byte[] data) throws IOException {
        int len = data == null ? 0 : data.length;
        int sum = tlsActive ? 0 : checksum(data);
        int magic = cmd ^ 0xFFFFFFFF;
        ByteBuffer buf = ByteBuffer.allocate(24 + len).order(ByteOrder.LITTLE_ENDIAN);
        buf.putInt(cmd);
        buf.putInt(arg0);
        buf.putInt(arg1);
        buf.putInt(len);
        buf.putInt(sum);
        buf.putInt(magic);
        if (len > 0) buf.put(data);
        out.write(buf.array());
        out.flush();
    }

    private Frame readFrame() throws IOException {
        byte[] hdrBytes = new byte[24];
        in.readFully(hdrBytes);
        ByteBuffer hdr = ByteBuffer.wrap(hdrBytes).order(ByteOrder.LITTLE_ENDIAN);
        int cmd = hdr.getInt();
        int arg0 = hdr.getInt();
        int arg1 = hdr.getInt();
        int len = hdr.getInt();
        int sum = hdr.getInt();
        int magic = hdr.getInt();
        if (magic != (cmd ^ 0xFFFFFFFF)) {
            throw new IOException("ADB 帧校验失败（magic 不匹配）");
        }
        if (len < 0 || len > 4 * 1024 * 1024) {
            throw new IOException("ADB 帧长度越界：" + len);
        }
        byte[] data = new byte[len];
        if (len > 0) in.readFully(data);
        if (!tlsActive && len > 0 && sum != 0 && checksum(data) != sum) {
            throw new IOException("ADB 帧校验和不一致");
        }
        return new Frame(cmd, arg0, arg1, data);
    }

    private static int checksum(byte[] data) {
        if (data == null) return 0;
        int sum = 0;
        for (byte b : data) sum += (b & 0xFF);
        return sum;
    }

    @Override
    public void close() {
        if (activeSocket != null) {
            try { activeSocket.close(); } catch (Exception ignored) {}
            activeSocket = null;
        }
        if (rawSocket != null) {
            try { rawSocket.close(); } catch (Exception ignored) {}
            rawSocket = null;
        }
    }
}
