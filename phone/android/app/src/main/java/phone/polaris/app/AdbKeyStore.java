package phone.polaris.app;

import android.content.Context;
import android.util.Base64;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.math.BigInteger;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.security.interfaces.RSAPublicKey;
import java.security.spec.PKCS8EncodedKeySpec;
import java.security.spec.X509EncodedKeySpec;
import java.net.Socket;
import java.security.Principal;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;

import javax.crypto.Cipher;
import javax.net.ssl.KeyManager;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLEngine;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509ExtendedKeyManager;
import javax.net.ssl.X509TrustManager;

/**
 * 纯原生零依赖 ADB RSA-2048 密钥与自签 X.509 证书管理：
 * - 持久化私有密钥，首次配对后系统永久记住本机公钥，手机重启无需重输 6 位码；
 * - 纯 Java ASN.1 DER 编码器生成合法 X.509 自签证书（零 BouncyCastle 依赖）；
 * - 构造 AOSP 标准 524 字节小端 ADB 公钥结构及 PKCS#1 v1.5 SHA-1 签名。
 */
final class AdbKeyStore {
    private static final int KEY_BITS = 2048;
    private static final int ANDROID_PUBKEY_MODULUS_SIZE = 256; // 2048 / 8
    private static final int ANDROID_PUBKEY_WORDS = 64;         // 256 / 4

    // ADB A_AUTH_SIGNATURE 专有 PKCS#1 v1.5 SHA-1 前缀填充（236 字节 = 256 - 20）
    private static final byte[] ADB_SIGN_PADDING = buildAdbSignPadding();

    private final PrivateKey privateKey;
    private final RSAPublicKey publicKey;
    private final X509Certificate certificate;
    private final byte[] adbPublicKeyBytes;

    private AdbKeyStore(PrivateKey priv, RSAPublicKey pub, X509Certificate cert) {
        this.privateKey = priv;
        this.publicKey = pub;
        this.certificate = cert;
        this.adbPublicKeyBytes = encodeAdbPublicKey(pub, "polaris@phone");
    }

    static synchronized AdbKeyStore loadOrCreate(Context ctx) throws Exception {
        File dir = new File(ctx.getFilesDir(), "adb_local");
        if (!dir.exists()) dir.mkdirs();
        File privFile = new File(dir, "adbkey.pk8");
        File pubFile = new File(dir, "adbkey.pub");

        PrivateKey priv;
        RSAPublicKey pub;
        if (privFile.isFile() && pubFile.isFile()) {
            KeyFactory kf = KeyFactory.getInstance("RSA");
            priv = kf.generatePrivate(new PKCS8EncodedKeySpec(readAll(privFile)));
            PublicKey pk = kf.generatePublic(new X509EncodedKeySpec(readAll(pubFile)));
            pub = (RSAPublicKey) pk;
        } else {
            KeyPairGenerator kpg = KeyPairGenerator.getInstance("RSA");
            kpg.initialize(KEY_BITS, new SecureRandom());
            KeyPair kp = kpg.generateKeyPair();
            priv = kp.getPrivate();
            pub = (RSAPublicKey) kp.getPublic();
            writeAll(privFile, priv.getEncoded());
            writeAll(pubFile, pub.getEncoded());
        }
        X509Certificate cert = buildSelfSignedX509(priv, pub);
        return new AdbKeyStore(priv, pub, cert);
    }

    byte[] getAdbPublicKey() {
        return adbPublicKeyBytes;
    }

    X509Certificate getCertificate() {
        return certificate;
    }

    /** 兼容传统 ADB A_AUTH（RSA/ECB/NoPadding + 固定 SHA-1 ASN.1 填充） */
    byte[] signToken(byte[] token) throws Exception {
        Cipher c = Cipher.getInstance("RSA/ECB/NoPadding");
        c.init(Cipher.ENCRYPT_MODE, privateKey);
        c.update(ADB_SIGN_PADDING);
        return c.doFinal(token);
    }

    SSLContext createSslContext() throws Exception {
        SSLContext ctx;
        try {
            ctx = SSLContext.getInstance("TLSv1.3");
        } catch (Exception e) {
            ctx = SSLContext.getInstance("TLS");
        }
        X509ExtendedKeyManager km = new X509ExtendedKeyManager() {
            private static final String ALIAS = "polaris-adb";
            @Override
            public String[] getClientAliases(String keyType, Principal[] issuers) {
                return "RSA".equalsIgnoreCase(keyType) ? new String[]{ALIAS} : null;
            }
            @Override
            public String chooseClientAlias(String[] keyType, Principal[] issuers, Socket socket) {
                if (keyType == null) return ALIAS;
                for (String t : keyType) {
                    if ("RSA".equalsIgnoreCase(t)) return ALIAS;
                }
                return ALIAS;
            }
            @Override
            public String chooseEngineClientAlias(String[] keyType, Principal[] issuers, SSLEngine engine) {
                if (keyType == null) return ALIAS;
                for (String t : keyType) {
                    if ("RSA".equalsIgnoreCase(t)) return ALIAS;
                }
                return ALIAS;
            }
            @Override
            public String[] getServerAliases(String keyType, Principal[] issuers) {
                return null;
            }
            @Override
            public String chooseServerAlias(String keyType, Principal[] issuers, Socket socket) {
                return null;
            }
            @Override
            public X509Certificate[] getCertificateChain(String alias) {
                return new X509Certificate[]{certificate};
            }
            @Override
            public PrivateKey getPrivateKey(String alias) {
                return privateKey;
            }
        };
        TrustManager[] tm = new TrustManager[]{
                new X509TrustManager() {
                    @Override public void checkClientTrusted(X509Certificate[] c, String a) {}
                    @Override public void checkServerTrusted(X509Certificate[] c, String a) {}
                    @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
                }
        };
        ctx.init(new KeyManager[]{km}, tm, new SecureRandom());
        return ctx;
    }

    /**
     * 编码 AOSP libcrypto_utils android_pubkey 格式（524 字节小端）并转 Base64 + " name\0"：
     * struct RSAPublicKey { uint32 len=64; uint32 n0inv; uint32 n[64]; uint32 rr[64]; uint32 exponent; }
     */
    static byte[] encodeAdbPublicKey(RSAPublicKey pub, String name) {
        BigInteger r32 = BigInteger.ONE.shiftLeft(32);
        BigInteger n = pub.getModulus();
        BigInteger rr = BigInteger.ONE.shiftLeft(KEY_BITS * 2).mod(n);
        BigInteger n0inv = r32.subtract(n.modInverse(r32));

        ByteBuffer buf = ByteBuffer.allocate(524).order(ByteOrder.LITTLE_ENDIAN);
        buf.putInt(ANDROID_PUBKEY_WORDS);
        buf.putInt(n0inv.intValue());

        BigInteger remN = n;
        for (int i = 0; i < ANDROID_PUBKEY_WORDS; i++) {
            buf.putInt(remN.and(BigInteger.valueOf(0xFFFFFFFFL)).intValue());
            remN = remN.shiftRight(32);
        }
        BigInteger remRR = rr;
        for (int i = 0; i < ANDROID_PUBKEY_WORDS; i++) {
            buf.putInt(remRR.and(BigInteger.valueOf(0xFFFFFFFFL)).intValue());
            remRR = remRR.shiftRight(32);
        }
        buf.putInt(pub.getPublicExponent().intValue());

        String b64 = Base64.encodeToString(buf.array(), Base64.NO_WRAP);
        byte[] text = (b64 + " " + name + "\0").getBytes(StandardCharsets.UTF_8);
        return text;
    }

    /** 纯 Java ASN.1 DER 构造 X.509 v3 自签证书（CN=00，SHA256withRSA） */
    static X509Certificate buildSelfSignedX509(PrivateKey priv, RSAPublicKey pub) throws Exception {
        byte[] version = derExplicit(0, derInt(BigInteger.valueOf(2))); // v3 = 2
        byte[] serial = derInt(BigInteger.ONE);
        // sha256WithRSAEncryption OID: 1.2.840.113549.1.1.11
        byte[] sigAlg = derSeq(derOid(new byte[]{0x2A, (byte) 0x86, 0x48, (byte) 0x86, (byte) 0xF7, 0x0D, 0x01, 0x01, 0x0B}), derNull());
        // Issuer & Subject: CN=00 (OID 2.5.4.3 = 55 04 03)
        byte[] cnAttr = derSeq(derOid(new byte[]{0x55, 0x04, 0x03}), derUtf8("00"));
        byte[] dn = derSeq(derSet(cnAttr));
        // Validity: 2020-01-01 ~ 2048-01-01
        SimpleDateFormat fmt = new SimpleDateFormat("yyMMddHHmmss'Z'", Locale.US);
        fmt.setTimeZone(TimeZone.getTimeZone("UTC"));
        byte[] notBefore = derUtcTime(fmt.format(new Date(1577836800000L)));
        byte[] notAfter = derUtcTime(fmt.format(new Date(2461449600000L)));
        byte[] validity = derSeq(notBefore, notAfter);
        byte[] spki = pub.getEncoded(); // JDK 已给出标准 SubjectPublicKeyInfo DER

        byte[] tbs = derSeq(version, serial, sigAlg, dn, validity, dn, spki);

        Signature sig = Signature.getInstance("SHA256withRSA");
        sig.initSign(priv);
        sig.update(tbs);
        byte[] sigBytes = sig.sign();

        byte[] certDer = derSeq(tbs, sigAlg, derBitString(sigBytes));
        CertificateFactory cf = CertificateFactory.getInstance("X.509");
        return (X509Certificate) cf.generateCertificate(new ByteArrayInputStream(certDer));
    }

    private static byte[] buildAdbSignPadding() {
        byte[] digestInfo = new byte[]{
                0x00, 0x30, 0x21, 0x30, 0x09, 0x06, 0x05, 0x2B,
                0x0E, 0x03, 0x02, 0x1A, 0x05, 0x00, 0x04, 0x14
        };
        int total = ANDROID_PUBKEY_MODULUS_SIZE - 20;
        byte[] out = new byte[total];
        out[0] = 0x00;
        out[1] = 0x01;
        int ffLen = total - 2 - digestInfo.length;
        for (int i = 0; i < ffLen; i++) out[2 + i] = (byte) 0xFF;
        System.arraycopy(digestInfo, 0, out, 2 + ffLen, digestInfo.length);
        return out;
    }

    private static byte[] derTag(int tag, byte[] content) {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        bos.write(tag);
        int len = content.length;
        if (len < 128) {
            bos.write(len);
        } else if (len < 256) {
            bos.write(0x81);
            bos.write(len);
        } else {
            bos.write(0x82);
            bos.write((len >> 8) & 0xFF);
            bos.write(len & 0xFF);
        }
        bos.write(content, 0, content.length);
        return bos.toByteArray();
    }

    private static byte[] derSeq(byte[]... items) {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        for (byte[] it : items) bos.write(it, 0, it.length);
        return derTag(0x30, bos.toByteArray());
    }

    private static byte[] derSet(byte[]... items) {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        for (byte[] it : items) bos.write(it, 0, it.length);
        return derTag(0x31, bos.toByteArray());
    }

    private static byte[] derExplicit(int tagNo, byte[] inner) {
        return derTag(0xA0 | tagNo, inner);
    }

    private static byte[] derInt(BigInteger v) {
        return derTag(0x02, v.toByteArray());
    }

    private static byte[] derOid(byte[] oidBytes) {
        return derTag(0x06, oidBytes);
    }

    private static byte[] derNull() {
        return new byte[]{0x05, 0x00};
    }

    private static byte[] derUtf8(String s) {
        return derTag(0x0C, s.getBytes(StandardCharsets.UTF_8));
    }

    private static byte[] derUtcTime(String s) {
        return derTag(0x17, s.getBytes(StandardCharsets.US_ASCII));
    }

    private static byte[] derBitString(byte[] data) {
        byte[] content = new byte[data.length + 1];
        content[0] = 0x00;
        System.arraycopy(data, 0, content, 1, data.length);
        return derTag(0x03, content);
    }

    private static byte[] readAll(File f) throws Exception {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        try (FileInputStream in = new FileInputStream(f)) {
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
        }
        return bos.toByteArray();
    }

    private static void writeAll(File f, byte[] data) throws Exception {
        try (FileOutputStream out = new FileOutputStream(f)) {
            out.write(data);
        }
    }
}
