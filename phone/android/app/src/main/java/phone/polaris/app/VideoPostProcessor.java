package phone.polaris.app;

import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.media.MediaMetadataRetriever;
import android.media.MediaMuxer;

import java.io.File;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.HashMap;
import java.util.Map;

/**
 * 纯 Android Framework 无损视频后处理器（零第三方库）：
 * - 基于 MediaExtractor + MediaMuxer 按关键帧无损裁剪 MP4（毫秒级完成，不重编码、不掉画质）；
 * - 用于：自动裁掉停止录屏末尾 0.8s 穿帮画面、以及演播台双滑块掐头去尾裁剪。
 */
final class VideoPostProcessor {
    private static final int BUFFER_SIZE = 1024 * 1024; // 1MB 单帧安全缓冲（足够 1080p60 关键帧）

    static final class TrimResult {
        final long actualStartMs;
        final long actualDurationMs;

        TrimResult(long actualStartMs, long actualDurationMs) {
            this.actualStartMs = actualStartMs;
            this.actualDurationMs = actualDurationMs;
        }
    }

    /** 读取视频真实时长（毫秒）；异常时返回 0。 */
    static long probeDurationMs(File mp4) {
        if (mp4 == null || !mp4.isFile()) return 0;
        MediaMetadataRetriever mmr = new MediaMetadataRetriever();
        try {
            mmr.setDataSource(mp4.getAbsolutePath());
            String d = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);
            return d != null ? Math.max(0L, Long.parseLong(d)) : 0L;
        } catch (Exception ignored) {
            return 0L;
        } finally {
            try {
                mmr.release();
            } catch (Exception ignored) {
            }
        }
    }

    /**
     * 无损裁剪 MP4：[startMs, endMs]。
     * 起点自动向前对齐最近视频关键帧（SEEK_TO_PREVIOUS_SYNC），确保首帧清晰无花屏。
     */
    static TrimResult trimMp4(File src, File dst, long startMs, long endMs) throws IOException {
        if (src == null || !src.isFile()) throw new IOException("源视频文件不存在");
        long safeStartUs = Math.max(0L, startMs) * 1000L;
        long safeEndUs = endMs > 0 ? endMs * 1000L : Long.MAX_VALUE;
        if (safeEndUs <= safeStartUs + 200_000L) {
            throw new IOException("裁剪区间过短（至少保留 0.3 秒）");
        }

        int rotation = 0;
        MediaMetadataRetriever mmr = new MediaMetadataRetriever();
        try {
            mmr.setDataSource(src.getAbsolutePath());
            String rot = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION);
            if (rot != null) rotation = Integer.parseInt(rot);
        } catch (Exception ignored) {
        } finally {
            try {
                mmr.release();
            } catch (Exception ignored) {
            }
        }

        MediaExtractor extractor = new MediaExtractor();
        MediaMuxer muxer = null;
        boolean muxerStarted = false;
        try {
            extractor.setDataSource(src.getAbsolutePath());
            int trackCount = extractor.getTrackCount();
            muxer = new MediaMuxer(dst.getAbsolutePath(), MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
            if (rotation == 90 || rotation == 180 || rotation == 270) {
                muxer.setOrientationHint(rotation);
            }

            Map<Integer, Integer> trackMap = new HashMap<>();
            int videoTrackIdx = -1;
            int maxInputSize = BUFFER_SIZE;
            for (int i = 0; i < trackCount; i++) {
                MediaFormat fmt = extractor.getTrackFormat(i);
                String mime = fmt.getString(MediaFormat.KEY_MIME);
                if (mime == null) continue;
                if (mime.startsWith("video/") || mime.startsWith("audio/")) {
                    extractor.selectTrack(i);
                    int dstIdx = muxer.addTrack(fmt);
                    trackMap.put(i, dstIdx);
                    if (mime.startsWith("video/") && videoTrackIdx < 0) videoTrackIdx = i;
                    if (fmt.containsKey(MediaFormat.KEY_MAX_INPUT_SIZE)) {
                        maxInputSize = Math.max(maxInputSize, fmt.getInteger(MediaFormat.KEY_MAX_INPUT_SIZE));
                    }
                }
            }
            if (trackMap.isEmpty()) throw new IOException("视频中未找到有效音视频轨道");

            if (safeStartUs > 0) {
                extractor.seekTo(safeStartUs, MediaExtractor.SEEK_TO_PREVIOUS_SYNC);
            }

            ByteBuffer buf = ByteBuffer.allocate(Math.min(4 * 1024 * 1024, Math.max(BUFFER_SIZE, maxInputSize)));
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            muxer.start();
            muxerStarted = true;

            long basePtsUs = -1L;
            long lastPtsUs = 0L;
            Map<Integer, Long> lastTrackPts = new HashMap<>();

            while (true) {
                info.offset = 0;
                int size = extractor.readSampleData(buf, 0);
                if (size < 0) break;
                int srcTrack = extractor.getSampleTrackIndex();
                Integer dstTrack = trackMap.get(srcTrack);
                if (dstTrack == null) {
                    extractor.advance();
                    continue;
                }
                long pts = extractor.getSampleTime();
                if (pts < 0) {
                    extractor.advance();
                    continue;
                }
                if (pts > safeEndUs) {
                    if (srcTrack == videoTrackIdx || videoTrackIdx < 0) break;
                    extractor.advance();
                    continue;
                }
                if (basePtsUs < 0) {
                    // 等到第一帧同步关键帧（若存在视频轨）再开始写，彻底防首帧绿屏
                    int sampleFlags = extractor.getSampleFlags();
                    if (videoTrackIdx >= 0 && srcTrack != videoTrackIdx) {
                        extractor.advance();
                        continue;
                    }
                    if (videoTrackIdx >= 0 && (sampleFlags & MediaExtractor.SAMPLE_FLAG_SYNC) == 0 && safeStartUs > 0) {
                        extractor.advance();
                        continue;
                    }
                    basePtsUs = pts;
                }
                long shifted = Math.max(0L, pts - basePtsUs);
                Long prev = lastTrackPts.get(dstTrack);
                if (prev != null && shifted <= prev) {
                    shifted = prev + 1L;
                }
                lastTrackPts.put(dstTrack, shifted);
                if (shifted > lastPtsUs) lastPtsUs = shifted;

                info.size = size;
                info.presentationTimeUs = shifted;
                int exFlags = extractor.getSampleFlags();
                int mcFlags = 0;
                if ((exFlags & MediaExtractor.SAMPLE_FLAG_SYNC) != 0) {
                    mcFlags |= MediaCodec.BUFFER_FLAG_KEY_FRAME;
                }
                info.flags = mcFlags;
                muxer.writeSampleData(dstTrack, buf, info);
                extractor.advance();
            }

            if (basePtsUs < 0 || lastPtsUs < 100_000L) {
                throw new IOException("裁剪后没有有效画面帧，请调整起止区间");
            }
            return new TrimResult(basePtsUs / 1000L, lastPtsUs / 1000L);
        } catch (IOException e) {
            if (dst.exists()) //noinspection ResultOfMethodCallIgnored
                dst.delete();
            throw e;
        } catch (Exception e) {
            if (dst.exists()) //noinspection ResultOfMethodCallIgnored
                dst.delete();
            throw new IOException("裁剪失败：" + e.getMessage(), e);
        } finally {
            try {
                extractor.release();
            } catch (Exception ignored) {
            }
            if (muxer != null) {
                try {
                    if (muxerStarted) muxer.stop();
                } catch (Exception ignored) {
                }
                try {
                    muxer.release();
                } catch (Exception ignored) {
                }
            }
        }
    }
}
