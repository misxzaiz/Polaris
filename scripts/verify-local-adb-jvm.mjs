/**
 * 使用本机 JDK 17 对 Polaris 内置免 Shizuku 提权引擎核心 Java 协议栈做真实 TCP/TLSv1.3 全链路仿真验证：
 * 1. Ed25519Spake2：BoringSSL M/N 常量点往返、Alice<->Bob 密钥一致、8192B PeerInfo AES-GCM 加解密、错码拒绝；
 * 2. AdbKeyStore：纯 Java DER X.509 v3 证书签发与验签、AOSP 524B 小端公钥编码与 RSA 签名；
 * 3. AdbTlsClient：真实本地 TCP -> A_CNXN -> A_STLS 原地升级 TLSv1.3（服务端强制 needClientAuth=true 验客户端证书）-> A_OPEN -> A_WRTE -> stopMarker 提前返回。
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const JAVA_SRC = path.join(ROOT, 'android', 'app', 'src', 'main', 'java', 'phone', 'polaris', 'app');
const JAVA_HOME = process.env.JAVA_HOME || '';
const IS_WIN = process.platform === 'win32';
const JAVAC = JAVA_HOME ? path.join(JAVA_HOME, 'bin', IS_WIN ? 'javac.exe' : 'javac') : (IS_WIN ? 'javac.exe' : 'javac');
const JAVA = JAVA_HOME ? path.join(JAVA_HOME, 'bin', IS_WIN ? 'java.exe' : 'java') : (IS_WIN ? 'java.exe' : 'java');

const tmp = mkdtempSync(path.join(tmpdir(), 'polaris-adb-jvm-'));
try {
  const pkgDir = path.join(tmp, 'phone', 'polaris', 'app');
  mkdirSync(pkgDir, { recursive: true });

  // 适配 AdbKeyStore.java 去除 android.content.Context / android.util.Base64 以便在标准 JDK 17 实跑
  let ksCode = readFileSync(path.join(JAVA_SRC, 'AdbKeyStore.java'), 'utf8');
  ksCode = ksCode
    .replace('import android.content.Context;\n', '')
    .replace('import android.util.Base64;\n', 'import java.util.Base64;\n')
    .replace('Base64.encodeToString(buf.array(), Base64.NO_WRAP)', 'Base64.getEncoder().encodeToString(buf.array())')
    .replace(
      /static synchronized AdbKeyStore loadOrCreate\(Context ctx\)[\s\S]*?return new AdbKeyStore\(priv, pub, cert\);\s*\}/,
      'static AdbKeyStore createInMemory() throws Exception { KeyPairGenerator kpg = KeyPairGenerator.getInstance("RSA"); kpg.initialize(2048); KeyPair kp = kpg.generateKeyPair(); RSAPublicKey pub = (RSAPublicKey) kp.getPublic(); return new AdbKeyStore(kp.getPrivate(), pub, buildSelfSignedX509(kp.getPrivate(), pub)); }',
    );
  writeFileSync(path.join(pkgDir, 'AdbKeyStore.java'), ksCode, 'utf8');
  writeFileSync(path.join(pkgDir, 'AdbTlsClient.java'), readFileSync(path.join(JAVA_SRC, 'AdbTlsClient.java'), 'utf8'), 'utf8');
  writeFileSync(path.join(pkgDir, 'Ed25519Spake2.java'), readFileSync(path.join(JAVA_SRC, 'Ed25519Spake2.java'), 'utf8'), 'utf8');

  const harness = `package phone.polaris.app;
import java.io.*;
import java.net.*;
import java.nio.*;
import java.nio.charset.StandardCharsets;
import java.security.*;
import java.security.cert.Certificate;
import java.security.cert.X509Certificate;
import java.security.interfaces.RSAPublicKey;
import java.util.Arrays;
import java.util.concurrent.atomic.AtomicReference;
import javax.net.ssl.*;

public class LocalAdbJvmVerify {
    static void writeFrame(DataOutputStream out, int cmd, int a0, int a1, byte[] data, boolean tls) throws IOException {
        int len = data == null ? 0 : data.length;
        int sum = 0;
        if (!tls && data != null) for (byte b : data) sum += (b & 0xFF);
        ByteBuffer buf = ByteBuffer.allocate(24 + len).order(ByteOrder.LITTLE_ENDIAN);
        buf.putInt(cmd).putInt(a0).putInt(a1).putInt(len).putInt(sum).putInt(cmd ^ 0xFFFFFFFF);
        if (len > 0) buf.put(data);
        out.write(buf.array());
        out.flush();
    }

    static int[] readHdr(DataInputStream in) throws IOException {
        byte[] h = new byte[24];
        in.readFully(h);
        ByteBuffer b = ByteBuffer.wrap(h).order(ByteOrder.LITTLE_ENDIAN);
        return new int[]{b.getInt(), b.getInt(), b.getInt(), b.getInt(), b.getInt(), b.getInt()};
    }

    static SSLContext makeServerSsl() throws Exception {
        KeyPairGenerator kpg = KeyPairGenerator.getInstance("RSA");
        kpg.initialize(2048);
        KeyPair kp = kpg.generateKeyPair();
        X509Certificate cert = AdbKeyStore.buildSelfSignedX509(kp.getPrivate(), (RSAPublicKey) kp.getPublic());
        SSLContext ctx = SSLContext.getInstance("TLSv1.3");
        X509ExtendedKeyManager km = new X509ExtendedKeyManager() {
            @Override public String[] getClientAliases(String k, Principal[] i) { return null; }
            @Override public String chooseClientAlias(String[] k, Principal[] i, Socket s) { return null; }
            @Override public String[] getServerAliases(String k, Principal[] i) { return new String[]{"srv"}; }
            @Override public String chooseServerAlias(String k, Principal[] i, Socket s) { return "srv"; }
            @Override public String chooseEngineServerAlias(String k, Principal[] i, SSLEngine e) { return "srv"; }
            @Override public X509Certificate[] getCertificateChain(String a) { return new X509Certificate[]{cert}; }
            @Override public PrivateKey getPrivateKey(String a) { return kp.getPrivate(); }
        };
        TrustManager[] tm = new TrustManager[]{new X509TrustManager() {
            @Override public void checkClientTrusted(X509Certificate[] c, String a) {}
            @Override public void checkServerTrusted(X509Certificate[] c, String a) {}
            @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
        }};
        ctx.init(new KeyManager[]{km}, tm, new SecureRandom());
        return ctx;
    }

    public static void main(String[] args) throws Exception {
        // 1. SPAKE2 + Ed25519 + HKDF + AES-128-GCM 校验
        if (!Arrays.equals(Ed25519Spake2.decodePoint(Ed25519Spake2.M_BYTES).encode(), Ed25519Spake2.M_BYTES))
            throw new AssertionError("M point mismatch");
        if (!Arrays.equals(Ed25519Spake2.decodePoint(Ed25519Spake2.N_BYTES).encode(), Ed25519Spake2.N_BYTES))
            throw new AssertionError("N point mismatch");
        byte[] exported = new byte[64];
        new SecureRandom().nextBytes(exported);
        byte[] codeOk = "654321".getBytes(StandardCharsets.UTF_8);
        byte[] pwdOk = new byte[70];
        System.arraycopy(codeOk, 0, pwdOk, 0, 6);
        System.arraycopy(exported, 0, pwdOk, 6, 64);
        Ed25519Spake2 alice = new Ed25519Spake2(true, pwdOk);
        Ed25519Spake2 bob = new Ed25519Spake2(false, pwdOk);
        if (!Arrays.equals(alice.processPeerMessage(bob.getMessage()), bob.processPeerMessage(alice.getMessage())))
            throw new AssertionError("SPAKE2 shared key mismatch");
        byte[] peerInfo = new byte[8192];
        new SecureRandom().nextBytes(peerInfo);
        if (!Arrays.equals(peerInfo, bob.decrypt(alice.encrypt(peerInfo))))
            throw new AssertionError("AES-GCM PeerInfo mismatch");
        byte[] pwdBad = Arrays.copyOf(pwdOk, 70);
        pwdBad[0] = '0';
        Ed25519Spake2 aBad = new Ed25519Spake2(true, pwdBad);
        Ed25519Spake2 bGood = new Ed25519Spake2(false, pwdOk);
        aBad.processPeerMessage(bGood.getMessage());
        bGood.processPeerMessage(aBad.getMessage());
        boolean rejected = false;
        try { bGood.decrypt(aBad.encrypt(peerInfo)); } catch (Exception ok) { rejected = true; }
        if (!rejected) throw new AssertionError("Wrong pairing code not rejected");
        System.out.println("✔ [1/3] Ed25519 + BoringSSL SPAKE2 + HKDF + AES-128-GCM 校验通过");

        // 2. X.509 DER 证书 + ADB 公钥 + 传统 RSA 签名校验
        AdbKeyStore clientKs = AdbKeyStore.createInMemory();
        clientKs.getCertificate().verify(clientKs.getCertificate().getPublicKey());
        clientKs.getCertificate().checkValidity();
        if (clientKs.getAdbPublicKey().length < 700 || clientKs.getAdbPublicKey()[clientKs.getAdbPublicKey().length - 1] != 0)
            throw new AssertionError("Invalid ADB public key");
        byte[] sig = clientKs.signToken(new byte[20]);
        if (sig.length != 256) throw new AssertionError("Invalid RSA-2048 signature length");
        System.out.println("✔ [2/3] 纯 Java DER X.509 证书验签 & AOSP ADB 公钥/签名校验通过");

        // 3. 真实本地 TCP -> A_CNXN -> A_STLS 原地 TLSv1.3 双向证书认证 -> A_OPEN -> A_WRTE -> stopMarker
        SSLContext serverSslCtx = makeServerSsl();
        ServerSocket ss = new ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"));
        int port = ss.getLocalPort();
        AtomicReference<Throwable> srvErr = new AtomicReference<>();
        AtomicReference<String> gotShellCmd = new AtomicReference<>();
        Thread srv = new Thread(() -> {
            try (Socket raw = ss.accept()) {
                DataInputStream in = new DataInputStream(raw.getInputStream());
                DataOutputStream out = new DataOutputStream(raw.getOutputStream());
                int[] h = readHdr(in);
                byte[] body = new byte[h[3]];
                if (h[3] > 0) in.readFully(body);
                if (h[0] != AdbTlsClient.A_CNXN) throw new AssertionError("Expected A_CNXN");
                writeFrame(out, AdbTlsClient.A_STLS, 0x01000000, 0, null, false);
                int[] h2 = readHdr(in);
                if (h2[0] != AdbTlsClient.A_STLS) throw new AssertionError("Expected client A_STLS");

                SSLSocket ssl = (SSLSocket) serverSslCtx.getSocketFactory().createSocket(raw, "127.0.0.1", raw.getPort(), true);
                ssl.setUseClientMode(false);
                ssl.setNeedClientAuth(true);
                ssl.startHandshake();
                Certificate[] peerCerts = ssl.getSession().getPeerCertificates();
                if (peerCerts == null || peerCerts.length == 0) throw new AssertionError("Client cert missing!");

                DataInputStream tin = new DataInputStream(ssl.getInputStream());
                DataOutputStream tout = new DataOutputStream(ssl.getOutputStream());
                writeFrame(tout, AdbTlsClient.A_CNXN, 0x01000001, 1048576, "device::\\0".getBytes(StandardCharsets.UTF_8), true);

                int[] oh = readHdr(tin);
                byte[] ob = new byte[oh[3]];
                if (oh[3] > 0) tin.readFully(ob);
                if (oh[0] != AdbTlsClient.A_OPEN) throw new AssertionError("Expected A_OPEN");
                gotShellCmd.set(new String(ob, StandardCharsets.UTF_8).replace("\\0", ""));
                writeFrame(tout, AdbTlsClient.A_OKAY, 77, oh[1], null, true);
                writeFrame(tout, AdbTlsClient.A_WRTE, 77, oh[1], "booting...\\nPOLARIS_LAUNCHED\\n".getBytes(StandardCharsets.UTF_8), true);
                int[] ack = readHdr(tin);
                if (ack[0] != AdbTlsClient.A_OKAY) throw new AssertionError("Expected A_OKAY");
            } catch (Throwable t) {
                srvErr.set(t);
            } finally {
                try { ss.close(); } catch (Exception ignored) {}
            }
        });
        srv.start();
        try (AdbTlsClient client = AdbTlsClient.connect("127.0.0.1", port, clientKs, 5000)) {
            String out = client.execShellUntil("echo POLARIS_LAUNCHED", 4000, "POLARIS_LAUNCHED");
            if (!out.contains("POLARIS_LAUNCHED")) throw new AssertionError("Missing marker: " + out);
        }
        srv.join(4000);
        if (srvErr.get() != null) throw new RuntimeException("Simulated adbd error", srvErr.get());
        if (!"shell:echo POLARIS_LAUNCHED".equals(gotShellCmd.get()))
            throw new AssertionError("Unexpected shell cmd: " + gotShellCmd.get());
        System.out.println("✔ [3/3] 模拟 adbd 全链路 A_CNXN -> A_STLS -> TLSv1.3 双向证书认证 -> A_OPEN -> stopMarker 校验通过");
    }
}
`;
  writeFileSync(path.join(pkgDir, 'LocalAdbJvmVerify.java'), harness, 'utf8');

  const comp = spawnSync(
    JAVAC,
    [
      '-encoding', 'UTF-8',
      path.join(pkgDir, 'AdbKeyStore.java'),
      path.join(pkgDir, 'AdbTlsClient.java'),
      path.join(pkgDir, 'Ed25519Spake2.java'),
      path.join(pkgDir, 'LocalAdbJvmVerify.java'),
    ],
    { stdio: 'inherit' },
  );
  if (comp.status !== 0) process.exit(comp.status || 1);

  const run = spawnSync(JAVA, ['-cp', tmp, 'phone.polaris.app.LocalAdbJvmVerify'], { stdio: 'inherit' });
  if (run.status !== 0) process.exit(run.status || 1);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
