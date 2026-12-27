package phone.polaris.app;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;

/**
 * 终端会话的输出缓冲：按到达顺序保存已解码的文本，用全局递增的字符序号做增量读取。
 *
 * 页面记住读到了哪个序号（next），下次从这里接着取，所以刷新页面、同一个会话开多个视图
 * （停靠区、工作台、对话内嵌卡片）都不会重复或漏掉输出。超过上限时丢最旧的文本并把序号
 * 前移，读取方通过 trimmed 知道中间缺了一段。
 */
final class TermBuffer {
    static final class Chunk {
        /** 这次读到的文本 */
        final String data;
        /** 下一次读取应该给的 since */
        final long next;
        /** since 已经落在被丢弃的区间里，中间有缺 */
        final boolean trimmed;

        Chunk(String data, long next, boolean trimmed) {
            this.data = data;
            this.next = next;
            this.trimmed = trimmed;
        }
    }

    private final int capChars;
    private final StringBuilder text = new StringBuilder();
    /** text 里第一个字符对应的全局序号 */
    private long startSeq = 0;
    /** 上一次追加时尾部不完整的 UTF-8 字节（多字节字符被读包切断时先攒着，等下一包） */
    private byte[] pending = new byte[0];

    TermBuffer(int capChars) {
        this.capChars = Math.max(1024, capChars);
    }

    /** 追加一段字节流（标准输出与标准错误合并后的顺序流） */
    synchronized void append(byte[] b, int off, int len) {
        if (len <= 0) return;
        byte[] all = pending.length == 0
                ? Arrays.copyOfRange(b, off, off + len)
                : concat(pending, b, off, len);
        int complete = completePrefix(all);
        pending = Arrays.copyOfRange(all, complete, all.length);
        if (complete > 0) appendText(new String(all, 0, complete, StandardCharsets.UTF_8));
    }

    /** 流结束时把残留的不完整字节按替换字符补上 */
    synchronized void flush() {
        if (pending.length == 0) return;
        byte[] rest = pending;
        pending = new byte[0];
        appendText(new String(rest, StandardCharsets.UTF_8));
    }

    private void appendText(String s) {
        text.append(s);
        if (text.length() > capChars) {
            int drop = text.length() - capChars;
            text.delete(0, drop);
            startSeq += drop;
        }
    }

    /** 当前末尾序号 */
    synchronized long endSeq() {
        return startSeq + text.length();
    }

    /** 读取 since 之后的文本（最多 maxChars 个字符，且不超过 limitSeq） */
    synchronized Chunk read(long since, int maxChars, long limitSeq) {
        long from = Math.max(since, startSeq);
        int begin = (int) (from - startSeq);
        long limit = Math.min(limitSeq, startSeq + text.length());
        if (limit < from) limit = from;
        int end = (int) Math.min((long) Math.min(text.length(), begin + Math.max(1, maxChars)), limit - startSeq);
        return new Chunk(text.substring(begin, end), startSeq + end, since < startSeq);
    }

    Chunk read(long since, int maxChars) {
        return read(since, maxChars, Long.MAX_VALUE);
    }

    private static byte[] concat(byte[] a, byte[] b, int off, int len) {
        byte[] out = Arrays.copyOf(a, a.length + len);
        System.arraycopy(b, off, out, a.length, len);
        return out;
    }

    /**
     * all 开头有多少字节是完整的 UTF-8：不含尾部被截断的多字节字符。
     * 首字节不合法时按完整处理，交给解码器换成替换字符。
     */
    static int completePrefix(byte[] all) {
        int n = all.length;
        int i = n - 1;
        int cont = 0;
        while (i >= 0 && (all[i] & 0xC0) == 0x80 && cont < 3) {
            i--;
            cont++;
        }
        if (i < 0) return n;
        int lead = all[i] & 0xFF;
        int need;
        if ((lead & 0xE0) == 0xC0) need = 2;
        else if ((lead & 0xF0) == 0xE0) need = 3;
        else if ((lead & 0xF8) == 0xF0) need = 4;
        else return n;
        return n - i >= need ? n : i;
    }
}
