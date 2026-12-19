package phone.polaris.app;

import java.math.BigInteger;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Arrays;

import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * 纯 Java 零依赖 Ed25519 + BoringSSL SPAKE2 + HKDF-SHA256 + AES-128-GCM 引擎。
 * 严格字节级对齐 Android AOSP `packages/modules/adb/pairing_auth` 与 BoringSSL `spake25519.cc`：
 * - Ed25519 曲线：-x^2 + y^2 = 1 + d*x^2*y^2 (mod 2^255 - 19)
 * - 常量点 M / N 与 BoringSSL 完全一致
 * - 密码标量归一化：SHA512(password) mod L 后若末 3 bit 非 0 分别加 L / 2L / 4L 使之为 8 的倍数
 * - 私钥归一化：(rand64 mod L) * 8，自动消除对端消息中的 8 阶扭转分量
 * - 最终会话密钥：SHA512(len64LE(aliceName)||aliceName || len64LE(bobName)||bobName ||
 *                        len64LE(aliceMsg)||aliceMsg || len64LE(bobMsg)||bobMsg ||
 *                        len64LE(K)||K || len64LE(pwdHash)||pwdHash)
 * - HKDF-SHA256(ikm=spake2Key, salt="", info="adb pairing_auth aes-128-gcm key", len=16)
 * - AES-128-GCM 12 字节 nonce = uint64LE(sequence) || 0x00000000（每次加/解密递增对应序号）
 */
final class Ed25519Spake2 {
    static final byte[] CLIENT_NAME = "adb pair client\0".getBytes(StandardCharsets.US_ASCII);
    static final byte[] SERVER_NAME = "adb pair server\0".getBytes(StandardCharsets.US_ASCII);
    private static final byte[] HKDF_INFO = "adb pairing_auth aes-128-gcm key".getBytes(StandardCharsets.US_ASCII);

    // Ed25519 参数
    private static final BigInteger P = BigInteger.ONE.shiftLeft(255).subtract(BigInteger.valueOf(19));
    private static final BigInteger L = BigInteger.ONE.shiftLeft(252)
            .add(new BigInteger("27742317777372353535851937790883648493"));
    private static final BigInteger D = BigInteger.valueOf(-121665)
            .multiply(BigInteger.valueOf(121666).modInverse(P)).mod(P);
    private static final BigInteger TWO = BigInteger.valueOf(2);
    private static final BigInteger SQRT_M1 = TWO.modPow(P.subtract(BigInteger.ONE).shiftRight(2), P);
    private static final BigInteger P_PLUS_3_DIV_8 = P.add(BigInteger.valueOf(3)).shiftRight(3);

    // Ed25519 基点 B
    private static final Point B = new Point(
            new BigInteger("15112221349535400772501151409588531511454012693041857206046113283949847762202"),
            new BigInteger("46316835694926478169428394003475163141307993866256225615783033603165251855960"));

    // BoringSSL spake25519.cc 硬编码的常量点 M & N（压缩 32 字节）
    static final byte[] M_BYTES = hex("5ada7e4bf6ddd9adb6626d32131c6b5c51a1e347a3478f53cfcf441b88eed12e");
    static final byte[] N_BYTES = hex("10e3df0ae37d8e7a99b5fe74b44672103dbddcbd06af680d71329a11693bc778");

    private static final Point M = decodePoint(M_BYTES);
    private static final Point N = decodePoint(N_BYTES);

    static final class Point {
        final BigInteger x;
        final BigInteger y;

        Point(BigInteger x, BigInteger y) {
            this.x = x.mod(P);
            this.y = y.mod(P);
        }

        static final Point IDENTITY = new Point(BigInteger.ZERO, BigInteger.ONE);

        Point negate() {
            return new Point(P.subtract(x).mod(P), y);
        }

        Point add(Point o) {
            // Twisted Edwards 完整加法公式（对所有点包括自身与无穷远点均成立）
            BigInteger x1y2 = x.multiply(o.y).mod(P);
            BigInteger y1x2 = y.multiply(o.x).mod(P);
            BigInteger y1y2 = y.multiply(o.y).mod(P);
            BigInteger x1x2 = x.multiply(o.x).mod(P);
            BigInteger dx1x2y1y2 = D.multiply(x1x2).mod(P).multiply(y1y2).mod(P);

            BigInteger xNum = x1y2.add(y1x2).mod(P);
            BigInteger xDen = BigInteger.ONE.add(dx1x2y1y2).mod(P);
            BigInteger yNum = y1y2.add(x1x2).mod(P);
            BigInteger yDen = BigInteger.ONE.subtract(dx1x2y1y2).mod(P);

            return new Point(
                    xNum.multiply(xDen.modInverse(P)).mod(P),
                    yNum.multiply(yDen.modInverse(P)).mod(P));
        }

        Point sub(Point o) {
            return add(o.negate());
        }

        Point mul(BigInteger k) {
            Point res = IDENTITY;
            Point base = this;
            int bits = k.bitLength();
            for (int i = 0; i < bits; i++) {
                if (k.testBit(i)) res = res.add(base);
                base = base.add(base);
            }
            return res;
        }

        byte[] encode() {
            byte[] out = toLittleEndian32(y);
            if (x.testBit(0)) out[31] |= (byte) 0x80;
            return out;
        }
    }

    static Point decodePoint(byte[] enc) {
        if (enc == null || enc.length != 32) throw new IllegalArgumentException("Ed25519 点长度必须为 32 字节");
        byte[] copy = Arrays.copyOf(enc, 32);
        int signBit = (copy[31] >>> 7) & 1;
        copy[31] &= 0x7F;
        BigInteger y = fromLittleEndian(copy);
        if (y.compareTo(P) >= 0) throw new IllegalArgumentException("Ed25519 y 坐标越界");

        // x^2 = (y^2 - 1) / (d*y^2 + 1) mod p
        BigInteger y2 = y.multiply(y).mod(P);
        BigInteger u = y2.subtract(BigInteger.ONE).mod(P);
        BigInteger v = D.multiply(y2).add(BigInteger.ONE).mod(P);
        BigInteger vInv = v.modInverse(P);
        BigInteger x2 = u.multiply(vInv).mod(P);

        BigInteger x = x2.modPow(P_PLUS_3_DIV_8, P);
        if (!x.multiply(x).mod(P).equals(x2)) {
            x = x.multiply(SQRT_M1).mod(P);
            if (!x.multiply(x).mod(P).equals(x2)) {
                throw new IllegalArgumentException("非法 Ed25519 点（无平方根）");
            }
        }
        if (x.equals(BigInteger.ZERO) && signBit == 1) {
            throw new IllegalArgumentException("非法 Ed25519 零点符号位");
        }
        if ((x.testBit(0) ? 1 : 0) != signBit) {
            x = P.subtract(x).mod(P);
        }
        return new Point(x, y);
    }

    private final boolean isAlice;
    private final byte[] myName;
    private final byte[] theirName;
    private final byte[] passwordHash;
    private final BigInteger passwordScalar;
    private final BigInteger privateKey;
    private final byte[] myMsg;

    private byte[] aesKey = null;
    private long encSeq = 0L;
    private long decSeq = 0L;

    /** 构造 SPAKE2 上下文并生成首条 32 字节握手消息 */
    Ed25519Spake2(boolean isAlice, byte[] password) throws Exception {
        this(isAlice, password, random64());
    }

    /** 可注入 64 字节随机数的测试构造器 */
    Ed25519Spake2(boolean isAlice, byte[] password, byte[] rand64) throws Exception {
        this.isAlice = isAlice;
        this.myName = isAlice ? CLIENT_NAME : SERVER_NAME;
        this.theirName = isAlice ? SERVER_NAME : CLIENT_NAME;

        // 1. ephemeral private_key = (rand64 mod L) * 8
        BigInteger rScalar = fromLittleEndian(rand64).mod(L);
        this.privateKey = rScalar.shiftLeft(3);
        Point P_ephem = B.mul(this.privateKey);

        // 2. password_scalar: SHA-512(password) mod L，再执行 BoringSSL 末 3 bit 清零归一化
        MessageDigest sha512 = MessageDigest.getInstance("SHA-512");
        this.passwordHash = sha512.digest(password);
        BigInteger w = fromLittleEndian(this.passwordHash).mod(L);
        if (w.testBit(0)) w = w.add(L);
        if (w.testBit(1)) w = w.add(L.shiftLeft(1));
        if (w.testBit(2)) w = w.add(L.shiftLeft(2));
        this.passwordScalar = w;

        // 3. P* = x*B + w*(M or N)
        Point mask = (isAlice ? M : N).mul(this.passwordScalar);
        this.myMsg = P_ephem.add(mask).encode();
    }

    byte[] getMessage() {
        return Arrays.copyOf(myMsg, myMsg.length);
    }

    /** 处理对端 32 字节 SPAKE2 消息并派生 AES-128-GCM 会话密钥 */
    byte[] processPeerMessage(byte[] theirMsg) throws Exception {
        if (theirMsg == null || theirMsg.length != 32) {
            throw new IllegalArgumentException("对端 SPAKE2 消息长度必须为 32 字节");
        }
        Point Qstar = decodePoint(theirMsg);
        Point peerMask = (isAlice ? N : M).mul(this.passwordScalar);
        Point Q = Qstar.sub(peerMask);
        byte[] dhShared = Q.mul(this.privateKey).encode();

        byte[] aliceName = isAlice ? myName : theirName;
        byte[] bobName = isAlice ? theirName : myName;
        byte[] aliceMsg = isAlice ? myMsg : theirMsg;
        byte[] bobMsg = isAlice ? theirMsg : myMsg;

        MessageDigest sha512 = MessageDigest.getInstance("SHA-512");
        updateWithLen64(sha512, aliceName);
        updateWithLen64(sha512, bobName);
        updateWithLen64(sha512, aliceMsg);
        updateWithLen64(sha512, bobMsg);
        updateWithLen64(sha512, dhShared);
        updateWithLen64(sha512, passwordHash);
        byte[] sharedKey = sha512.digest();

        this.aesKey = hkdfSha256(sharedKey, new byte[0], HKDF_INFO, 16);
        return sharedKey;
    }

    byte[] encrypt(byte[] plaintext) throws Exception {
        if (aesKey == null) throw new IllegalStateException("尚未完成 SPAKE2 密钥协商");
        byte[] nonce = seqNonce(encSeq);
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(aesKey, "AES"), new GCMParameterSpec(128, nonce));
        byte[] ct = c.doFinal(plaintext);
        encSeq++;
        return ct;
    }

    byte[] decrypt(byte[] ciphertext) throws Exception {
        if (aesKey == null) throw new IllegalStateException("尚未完成 SPAKE2 密钥协商");
        byte[] nonce = seqNonce(decSeq);
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.DECRYPT_MODE, new SecretKeySpec(aesKey, "AES"), new GCMParameterSpec(128, nonce));
        byte[] pt = c.doFinal(ciphertext);
        decSeq++;
        return pt;
    }

    private static byte[] seqNonce(long seq) {
        byte[] nonce = new byte[12];
        ByteBuffer.wrap(nonce).order(ByteOrder.LITTLE_ENDIAN).putLong(seq);
        return nonce;
    }

    private static void updateWithLen64(MessageDigest md, byte[] data) {
        byte[] len = new byte[8];
        ByteBuffer.wrap(len).order(ByteOrder.LITTLE_ENDIAN).putLong(data.length);
        md.update(len);
        md.update(data);
    }

    static byte[] hkdfSha256(byte[] ikm, byte[] salt, byte[] info, int outLen) throws Exception {
        byte[] actualSalt = (salt == null || salt.length == 0) ? new byte[32] : salt;
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(actualSalt, "HmacSHA256"));
        byte[] prk = mac.doFinal(ikm);

        byte[] okm = new byte[outLen];
        byte[] t = new byte[0];
        int offset = 0;
        byte counter = 1;
        while (offset < outLen) {
            mac.init(new SecretKeySpec(prk, "HmacSHA256"));
            mac.update(t);
            if (info != null) mac.update(info);
            mac.update(counter);
            t = mac.doFinal();
            int take = Math.min(t.length, outLen - offset);
            System.arraycopy(t, 0, okm, offset, take);
            offset += take;
            counter++;
        }
        return okm;
    }

    private static BigInteger fromLittleEndian(byte[] le) {
        byte[] be = new byte[le.length];
        for (int i = 0; i < le.length; i++) be[le.length - 1 - i] = le[i];
        return new BigInteger(1, be);
    }

    private static byte[] toLittleEndian32(BigInteger v) {
        byte[] be = v.toByteArray();
        byte[] le = new byte[32];
        int srcStart = be.length > 32 ? be.length - 32 : 0;
        int len = Math.min(32, be.length);
        for (int i = 0; i < len; i++) {
            le[i] = be[srcStart + len - 1 - i];
        }
        return le;
    }

    private static byte[] random64() {
        byte[] b = new byte[64];
        new SecureRandom().nextBytes(b);
        return b;
    }

    private static byte[] hex(String s) {
        byte[] out = new byte[s.length() / 2];
        for (int i = 0; i < out.length; i++) {
            out[i] = (byte) Integer.parseInt(s.substring(i * 2, i * 2 + 2), 16);
        }
        return out;
    }
}
