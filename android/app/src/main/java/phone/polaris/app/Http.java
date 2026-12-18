package phone.polaris.app;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * 极简 HTTP/1.1，只服务于「应用内的 WebView ↔ 本地服务」这一条链路：
 * 解析 WebView 发来的请求，写回它读得懂的响应。除此之外的用法不在考虑范围内。
 */
final class Http {
    private Http() {}

    static final int MAX_HEADER_BYTES = 32 * 1024;
    static final int MAX_BODY_BYTES = 64 * 1024 * 1024;

    private static final byte[] CRLF = {'\r', '\n'};
    private static final byte[] LAST_CHUNK = {'0', '\r', '\n', '\r', '\n'};

    /** 一条解析好的请求。头部字段名一律小写。 */
    static final class Request {
        String method = "";
        /** 已做百分号解码、不含查询串的路径，以 / 开头 */
        String path = "/";
        /** 原始查询串（不含问号），没有则为空串 */
        String query = "";
        final Map<String, String> headers = new HashMap<>();
        byte[] body = new byte[0];

        String header(String name) {
            return headers.get(name.toLowerCase(Locale.ROOT));
        }

        boolean keepAlive() {
            String c = header("connection");
            return c == null || !c.toLowerCase(Locale.ROOT).contains("close");
        }

        boolean is(String verb) {
            return method.equalsIgnoreCase(verb);
        }

        /** 查询参数（已解码），没有则返回 null。 */
        String param(String name) {
            if (query.isEmpty()) return null;
            for (String pair : query.split("&")) {
                int i = pair.indexOf('=');
                String key = i < 0 ? pair : pair.substring(0, i);
                if (percentDecode(key, true).equals(name)) return i < 0 ? "" : percentDecode(pair.substring(i + 1), true);
            }
            return null;
        }

        String cookie(String name) {
            String c = header("cookie");
            if (c == null) return null;
            for (String part : c.split(";")) {
                String p = part.trim();
                int i = p.indexOf('=');
                if (i > 0 && p.substring(0, i).trim().equals(name)) return p.substring(i + 1).trim();
            }
            return null;
        }
    }

    /**
     * 一条待写出的响应：要么带一段完整的字节，要么带一个流。
     * 流的长度未知时用分块传输编码——正常结束有结束标记；万一中途断开，浏览器会报「连接中断」，
     * 而不是把半截内容当成完整结果交给页面。
     */
    static final class Response {
        int status = 200;
        byte[] body = new byte[0];
        InputStream stream;
        /** 流的长度；未知时为 -1 */
        long length = -1;
        private final List<String> names = new ArrayList<>();
        private final List<String> values = new ArrayList<>();

        Response status(int status) {
            this.status = status;
            return this;
        }

        Response header(String name, String value) {
            names.add(name);
            values.add(value);
            return this;
        }

        Response body(byte[] bytes) {
            body = bytes;
            return this;
        }

        Response stream(InputStream in) {
            stream = in;
            length = -1;
            return this;
        }

        Response stream(InputStream in, long knownLength) {
            stream = in;
            length = knownLength;
            return this;
        }

        boolean isChunked() {
            return stream != null && length < 0;
        }

        static Response json(int status, String json) {
            return new Response()
                    .status(status)
                    .header("Content-Type", "application/json; charset=utf-8")
                    .header("Cache-Control", "no-store")
                    .body(json.getBytes(StandardCharsets.UTF_8));
        }

        /** 内部接口的成功形状：{ ok: true, data: … } */
        static Response ok(String dataJson) {
            return json(200, "{\"ok\":true,\"data\":" + dataJson + "}");
        }

        /** 内部接口的失败形状：{ ok: false, error: 机器可读的代码, message: 给人看的话 } */
        static Response fail(String code, String message) {
            return json(200, "{\"ok\":false,\"error\":" + quote(code) + ",\"message\":" + quote(message) + "}");
        }

        static Response error(int status, String message) {
            return json(status, "{\"ok\":false,\"error\":\"http\",\"message\":" + quote(message) + "}");
        }
    }

    /** JSON 字符串字面量。 */
    static String quote(String s) {
        StringBuilder sb = new StringBuilder(s.length() + 2).append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"': sb.append("\\\""); break;
                case '\\': sb.append("\\\\"); break;
                case '\n': sb.append("\\n"); break;
                case '\r': sb.append("\\r"); break;
                case '\t': sb.append("\\t"); break;
                case '<': sb.append("\\u003c"); break; // 不让 </script> 之类出现在 JSON 文本里
                default:
                    if (c < 0x20) sb.append(String.format(Locale.ROOT, "\\u%04x", (int) c));
                    else sb.append(c);
            }
        }
        return sb.append('"').toString();
    }

    /**
     * 从连接里读出一条请求。连接空闲关闭时返回 null；
     * 请求不完整或不合法时抛 IOException（调用方直接断开连接）。
     */
    static Request readRequest(InputStream in) throws IOException {
        byte[] head = readHead(in);
        if (head == null) return null;
        String[] lines = new String(head, StandardCharsets.UTF_8).split("\r\n");
        String[] first = lines[0].split(" ");
        if (first.length != 3 || !first[2].startsWith("HTTP/1.") || first[1].isEmpty()) throw new IOException("请求行不合法");

        Request r = new Request();
        r.method = first[0];
        String target = first[1];
        int q = target.indexOf('?');
        r.query = q < 0 ? "" : target.substring(q + 1);
        r.path = percentDecode(q < 0 ? target : target.substring(0, q), false);
        if (r.path.isEmpty()) r.path = "/";
        for (int i = 1; i < lines.length; i++) {
            int c = lines[i].indexOf(':');
            if (c <= 0) continue;
            r.headers.put(lines[i].substring(0, c).trim().toLowerCase(Locale.ROOT), lines[i].substring(c + 1).trim());
        }

        String te = r.header("transfer-encoding");
        if (te != null && te.toLowerCase(Locale.ROOT).contains("chunked")) {
            r.body = readChunked(in);
        } else {
            String len = r.header("content-length");
            if (len != null) {
                long n;
                try {
                    n = Long.parseLong(len.trim());
                } catch (NumberFormatException e) {
                    throw new IOException("Content-Length 不合法");
                }
                if (n < 0 || n > MAX_BODY_BYTES) throw new IOException("请求体过大");
                r.body = n == 0 ? new byte[0] : readFixed(in, (int) n);
            }
        }
        return r;
    }

    /** 读到空行为止，返回不含结尾空行的请求头；一开头就是 EOF 则返回 null。 */
    private static byte[] readHead(InputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        int matched = 0; // 末尾已连续出现的 \r\n\r\n 字节数
        while (true) {
            int b = in.read();
            if (b < 0) {
                if (buf.size() == 0) return null;
                throw new IOException("请求头不完整");
            }
            buf.write(b);
            int want = matched == 0 || matched == 2 ? '\r' : '\n';
            if (b == want) {
                if (++matched == 4) break;
            } else {
                matched = b == '\r' ? 1 : 0;
            }
            if (buf.size() > MAX_HEADER_BYTES) throw new IOException("请求头过大");
        }
        byte[] all = buf.toByteArray();
        byte[] head = new byte[all.length - 4];
        System.arraycopy(all, 0, head, 0, head.length);
        return head;
    }

    private static byte[] readFixed(InputStream in, int n) throws IOException {
        byte[] buf = new byte[n];
        int off = 0;
        while (off < n) {
            int r = in.read(buf, off, n - off);
            if (r < 0) throw new IOException("请求体不完整");
            off += r;
        }
        return buf;
    }

    private static byte[] readChunked(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        while (true) {
            String line = readLine(in);
            int semi = line.indexOf(';');
            int size = Integer.parseInt((semi < 0 ? line : line.substring(0, semi)).trim(), 16);
            if (size == 0) {
                readLine(in); // 结尾的空行
                break;
            }
            if (out.size() + size > MAX_BODY_BYTES) throw new IOException("请求体过大");
            out.write(readFixed(in, size));
            readFixed(in, 2); // 每块数据后面的 CRLF
        }
        return out.toByteArray();
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream(32);
        while (true) {
            int b = in.read();
            if (b < 0) throw new IOException("请求体不完整");
            if (b == '\n') break;
            if (b != '\r') buf.write(b);
            if (buf.size() > 1024) throw new IOException("块长度行过长");
        }
        return new String(buf.toByteArray(), StandardCharsets.UTF_8);
    }

    /** 百分号解码（按 UTF-8）。解码不了的原样保留，所以永远不会抛异常。 */
    static String percentDecode(String s, boolean plusAsSpace) {
        if (!s.contains("%") && !(plusAsSpace && s.contains("+"))) return s;
        ByteArrayOutputStream out = new ByteArrayOutputStream(s.length());
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '%' && i + 2 < s.length()) {
                int hi = Character.digit(s.charAt(i + 1), 16);
                int lo = Character.digit(s.charAt(i + 2), 16);
                if (hi >= 0 && lo >= 0) {
                    out.write((hi << 4) | lo);
                    i += 2;
                    continue;
                }
            }
            if (plusAsSpace && c == '+') {
                out.write(' ');
            } else if (c < 0x80) {
                out.write(c);
            } else {
                byte[] utf8 = String.valueOf(c).getBytes(StandardCharsets.UTF_8);
                out.write(utf8, 0, utf8.length);
            }
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    /** 写出整条响应；带流的响应会把流读完并关闭。 */
    static void write(OutputStream out, Response r, boolean headOnly) throws IOException {
        boolean chunked = r.isChunked();
        StringBuilder sb = new StringBuilder(320);
        sb.append("HTTP/1.1 ").append(r.status).append(' ').append(reason(r.status)).append("\r\n");
        for (int i = 0; i < r.names.size(); i++) {
            sb.append(r.names.get(i)).append(": ").append(oneLine(r.values.get(i))).append("\r\n");
        }
        if (r.stream == null) sb.append("Content-Length: ").append(r.body.length).append("\r\n");
        else if (chunked) sb.append("Transfer-Encoding: chunked\r\n");
        else sb.append("Content-Length: ").append(r.length).append("\r\n");
        // 分块流结束后不复用这条连接：留着它没有收益，还多一种出错的可能
        sb.append("Connection: ").append(chunked ? "close" : "keep-alive").append("\r\n\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.UTF_8));

        if (headOnly) {
            if (r.stream != null) r.stream.close();
        } else if (r.stream == null) {
            out.write(r.body);
        } else if (chunked) {
            try (InputStream in = r.stream) {
                copyChunked(in, out);
            }
            out.write(LAST_CHUNK);
        } else {
            try (InputStream in = r.stream) {
                copy(in, out);
            }
        }
        out.flush();
    }

    private static void copy(InputStream in, OutputStream out) throws IOException {
        byte[] buf = new byte[16 * 1024];
        int n;
        while ((n = in.read(buf)) >= 0) {
            if (n == 0) continue;
            out.write(buf, 0, n);
            out.flush(); // 流式内容要尽快送到页面，不在缓冲里攒着
        }
    }

    /** 小块内容把「长度行 + 数据 + 换行」拼成一次写出，免得一片内容拆成三个包。 */
    private static void copyChunked(InputStream in, OutputStream out) throws IOException {
        byte[] buf = new byte[64 * 1024];
        byte[] small = new byte[8 * 1024 + 32];
        int n;
        while ((n = in.read(buf)) >= 0) {
            if (n == 0) continue;
            if (n <= 8 * 1024) {
                byte[] size = (Integer.toHexString(n) + "\r\n").getBytes(StandardCharsets.US_ASCII);
                System.arraycopy(size, 0, small, 0, size.length);
                System.arraycopy(buf, 0, small, size.length, n);
                small[size.length + n] = '\r';
                small[size.length + n + 1] = '\n';
                out.write(small, 0, size.length + n + 2);
            } else {
                out.write((Integer.toHexString(n) + "\r\n").getBytes(StandardCharsets.US_ASCII));
                out.write(buf, 0, n);
                out.write(CRLF);
            }
            out.flush();
        }
    }

    /** 响应头里不能有换行：来自上游的头部值一律压成一行。 */
    private static String oneLine(String value) {
        StringBuilder sb = new StringBuilder(value.length());
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c == '\t') sb.append(' ');
            else if (c >= 0x20 && c != 0x7f) sb.append(c);
        }
        return sb.toString();
    }

    private static String reason(int status) {
        switch (status) {
            case 200: return "OK";
            case 204: return "No Content";
            case 206: return "Partial Content";
            case 302: return "Found";
            case 400: return "Bad Request";
            case 403: return "Forbidden";
            case 416: return "Range Not Satisfiable";
            case 404: return "Not Found";
            case 405: return "Method Not Allowed";
            case 408: return "Request Timeout";
            case 413: return "Payload Too Large";
            case 414: return "URI Too Long";
            case 431: return "Request Header Fields Too Large";
            case 500: return "Internal Server Error";
            case 501: return "Not Implemented";
            case 502: return "Bad Gateway";
            case 504: return "Gateway Timeout";
            default: return "Status";
        }
    }
}
