package phone.polaris.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;

import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.nio.charset.StandardCharsets;

/**
 * 手机重启后自动恢复聊天室主动巡检 AlarmManager 闹钟，保证重开机不断档。
 */
public final class ProactiveBootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null) return;
        String act = intent.getAction();
        if (!Intent.ACTION_BOOT_COMPLETED.equals(act) && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(act)) return;

        SharedPreferences sp = context.getSharedPreferences(ProactiveAlarmReceiver.PREFS, Context.MODE_PRIVATE);
        long savedNext = sp.getLong(ProactiveAlarmReceiver.KEY_NEXT_AT, 0L);
        long now = System.currentTimeMillis();

        // 若存在原生快照且开关打开，按快照重算或恢复闹钟
        try {
            File f = new File(context.getFilesDir(), ProactiveWorkerService.SNAPSHOT_FILE);
            if (f.exists()) {
                byte[] buf = new byte[(int) Math.min(f.length(), 1_000_000L)];
                try (FileInputStream fis = new FileInputStream(f)) {
                    int n = fis.read(buf);
                    if (n > 0) {
                        JSONObject snap = new JSONObject(new String(buf, 0, n, StandardCharsets.UTF_8));
                        JSONObject sched = snap.optJSONObject("schedule");
                        if (sched != null && sched.optBoolean("enabled", false)) {
                            long triggerAt = savedNext > now + 60_000L
                                    ? savedNext
                                    : ProactiveWorkerService.computeNextAlarmMs(sched, now);
                            ProactiveAlarmReceiver.scheduleNext(context, triggerAt, "boot-restore");
                            return;
                        }
                    }
                }
            }
        } catch (Exception ignored) {
        }

        if (savedNext > now + 60_000L) {
            ProactiveAlarmReceiver.scheduleNext(context, savedNext, "boot-restore");
        }
    }
}
