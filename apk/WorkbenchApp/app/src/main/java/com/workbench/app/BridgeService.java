package com.workbench.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;

/**
 * 文件桥常驻服务（执行规格 §7）。
 *
 * 为什么需要它：文件桥的 HTTP 服务以前挂在投屏前台的 CastService 上，投屏删掉之后
 * 就没有东西在跑了。而电脑端要能随时读 /sdcard/Workbench，所以必须有一个
 * 不依赖界面的常驻服务。
 *
 * 两种拉起方式：
 *  1. 用户打开 App（MainActivity.onCreate 直接 startBridge）；
 *  2. 电脑端连上后健康检查不通 → adb shell am start-foreground-service -n com.workbench.app/.BridgeService。
 *
 * 为什么必须是前台服务（真机实测结论，HONOR MagicOS / Android 17）：
 *  普通后台服务在 App 界面退到后台几秒后，进程被系统放进 cached 组
 *  （oom_score_adj=200）并直接冻结（/sys/fs/cgroup/apps/uid_10435/pid_N/cgroup.freeze=1）。
 *  冻结状态下 TCP 端口仍处于 LISTEN、连接能建立，但服务端线程完全不调度 →
 *  电脑端表现为「连得上、永远收不到响应」。加电池优化白名单
 *  （dumpsys deviceidle whitelist + RUN_IN_BACKGROUND appops allow）也压不住，
 *  退出前台组就冻。只有 startForeground 能把进程留在前台组，服务才真的可用。
 */
public class BridgeService extends Service {

    private static final String TAG = "WbBridgeSvc";
    private static final String ACTION_START = "com.workbench.app.START_BRIDGE";
    private static final String ACTION_STOP = "com.workbench.app.STOP_BRIDGE";

    /** 前台服务通知的 channel / id。必须是常驻低优先级通知，用户不该被它打扰 */
    private static final String CHANNEL_ID = "wb-bridge";
    private static final int NOTIFICATION_ID = 7788;

    /** 同一个进程只留一个实例；MainActivity 用它显示状态、发心跳信息 */
    private static volatile WsServer server;

    static WsServer server() {
        return server;
    }

    static boolean isRunning() {
        WsServer s = server;
        return s != null && s.isRunning();
    }

    /** 幂等：重复调用不会重复建端口 */
    static void startBridge(Context ctx) {
        WsServer s = server;
        if (s != null && s.isRunning()) return;
        synchronized (BridgeService.class) {
            if (server != null && server.isRunning()) return;
            try {
                WsServer ns = new WsServer(ctx, WsServer.DEFAULT_PORT);
                ns.start();
                server = ns;
                Log.i(TAG, "bridge started on port " + ns.port());
            } catch (Exception e) {
                // EADDRINUSE：端口被自己上一次没清掉的实例占着，或另一份 App 在跑
                Log.w(TAG, "bridge start failed", e);
                server = null;
            }
        }
    }

    static void stopBridge() {
        synchronized (BridgeService.class) {
            if (server != null) {
                server.stop();
                server = null;
            }
        }
    }

    /** 让 MainActivity / 文件抽屉可以主动停（设置里的「开关服务」） */
    static Intent startIntent(Context ctx) {
        Intent i = new Intent(ctx, BridgeService.class);
        i.setAction(ACTION_START);
        return i;
    }

    static Intent stopIntent(Context ctx) {
        Intent i = new Intent(ctx, BridgeService.class);
        i.setAction(ACTION_STOP);
        return i;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();
    }

    /** Android 8+ 前台服务必须先有 channel，否则 startForeground 直接抛 */
    private void createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel ch = new NotificationChannel(
                CHANNEL_ID, "文件桥", NotificationManager.IMPORTANCE_MIN);
        ch.setDescription("电脑端访问手机文件时保持连接");
        ch.setShowBadge(false);
        ch.setSound(null, null);
        ch.enableVibration(false);
        ch.setLockscreenVisibility(Notification.VISIBILITY_SECRET);
        nm.createNotificationChannel(ch);
    }

    /**
     * 把服务提到前台。没有这一步，进程会在界面退到后台后被 MagicOS 冻结，
     * 端口能连但没人应答（见类注释）。
     */
    private void goForeground() {
        try {
            Intent open = new Intent(this, MainActivity.class);
            open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            int piFlags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.M
                    ? PendingIntent.FLAG_IMMUTABLE : 0;
            PendingIntent pi = PendingIntent.getActivity(this, 0, open, piFlags);

            Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    ? new Notification.Builder(this, CHANNEL_ID)
                    : new Notification.Builder(this);
            b.setContentTitle("手机工作台")
             .setContentText("文件桥在运行，电脑可以访问手机文件")
             .setSmallIcon(android.R.drawable.stat_sys_upload_done)
             .setContentIntent(pi)
             .setOngoing(true)
             .setPriority(Notification.PRIORITY_MIN);
            startForeground(NOTIFICATION_ID, b.build());
        } catch (Throwable t) {
            // 通知权限被拒之类不该让文件桥整个不可用，退化成普通服务继续跑
            Log.w(TAG, "startForeground failed, fall back to background service", t);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? null : intent.getAction();
        if (ACTION_STOP.equals(action)) {
            stopBridge();
            stopForegroundCompat();
            stopSelf();
            return START_NOT_STICKY;
        }
        // 先转前台再起端口：顺序反过来的话，端口建好到转前台之间那段时间
        // 进程还可能在后台组，第一波健康检查会打空
        goForeground();
        startBridge(this);
        // 被系统杀掉后自动重启：文件桥是后台能力，不该因为内存回收就消失
        return START_STICKY;
    }

    private void stopForegroundCompat() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(Service.STOP_FOREGROUND_REMOVE);
            } else {
                stopForeground(true);
            }
        } catch (Throwable ignored) {
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        stopBridge();
        super.onDestroy();
    }
}
