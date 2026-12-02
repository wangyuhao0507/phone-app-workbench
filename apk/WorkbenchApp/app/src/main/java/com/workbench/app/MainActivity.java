package com.workbench.app;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.io.File;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.util.Collections;
import java.util.List;
import java.util.Locale;

/**
 * 手机端设置向导（执行规格 §7）。
 *
 * 改造前这里是一个 WebView 壳：装 7777 工作台页面、输口令、调 Termux 启动服务、
 * 申请录屏授权推 H.264 给浏览器。投屏改由电脑端 scrcpy 直接连手机之后，
 * 这些能力全部不需要了，手机上只剩三件正经事：
 *   1. 帮用户把「开发者选项 + USB 调试 + 无线调试」打开（配对指引）；
 *   2. 让文件桥服务常驻，电脑端能读写 /sdcard/Workbench；
 *   3. 告诉用户电脑到底连上没有。
 *
 * 所以整屏就是一个纵向的设置清单，六个块，纯系统控件，不引第三方库。
 */
public class MainActivity extends Activity {

    private static final int REQ_BATTERY = 2001;
    private static final int REQ_STORAGE = 2002;
    /** 状态卡 2 秒刷一次；太快没必要，太慢用户觉得没反应 */
    private static final long POLL_MS = 2000L;

    private final Handler ui = new Handler(Looper.getMainLooper());

    // 状态卡
    private TextView stPc;
    private TextView stPcDesc;
    private TextView stIp;
    private TextView stBattery;

    // 调试开关那块
    private LinearLayout dbgBox;

    // 文件桥那块
    private TextView fbDesc;
    private TextView fbUsage;
    private Button fbToggle;

    private final Runnable poll = new Runnable() {
        @Override public void run() {
            refreshStatus();
            ui.postDelayed(this, POLL_MS);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // FileBridge 的工作目录存在 SharedPreferences 里，读它得有 Context。
        // 放在 startService 之前：万一服务还没起来，界面上的「工作目录」也要显示对。
        FileBridge.init(this);
        // 打开 App 就把文件桥拉起来：用户开过一次之后电脑端就不用 am startservice 兜底了
        try {
            startService(BridgeService.startIntent(this));
        } catch (Exception ignored) {
        }
        setContentView(build());
    }

    @Override
    protected void onResume() {
        super.onResume();
        ui.removeCallbacks(poll);
        ui.post(poll);
    }

    @Override
    protected void onPause() {
        ui.removeCallbacks(poll);
        super.onPause();
    }

    // ---------------- 界面 ----------------

    private View build() {
        ScrollView sc = new ScrollView(this);
        sc.setFillViewport(true);
        sc.setBackgroundColor(0xFF0B1220);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        int pad = dp(18);
        root.setPadding(pad, dp(28), pad, dp(32));
        sc.addView(root, new ScrollView.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        TextView title = new TextView(this);
        title.setText("手机工作台");
        title.setTextSize(25);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setTextColor(0xFFFFFFFF);
        root.addView(title);

        TextView sub = new TextView(this);
        sub.setText("手机留在手里，App 开在电脑上");
        sub.setTextSize(13);
        sub.setTextColor(0xFF8FA6C2);
        LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        subLp.topMargin = dp(6);
        subLp.bottomMargin = dp(18);
        root.addView(sub, subLp);

        // 1. 状态卡
        LinearLayout statusCard = card();
        stPc = line(statusCard, "电脑", "…", true);
        stPcDesc = note(statusCard, "");
        stIp = line(statusCard, "本机 IP", localIp(), false);
        stBattery = line(statusCard, "电量", batteryText(), false);
        root.addView(statusCard);

        // 2. USB 调试与无线调试
        LinearLayout dbg = card();
        header(dbg, "调试开关");
        dbgBox = new LinearLayout(this);
        dbgBox.setOrientation(LinearLayout.VERTICAL);
        dbg.addView(dbgBox);
        Button openDev = button(dbg, "打开开发者选项", new View.OnClickListener() {
            @Override public void onClick(View v) { openDeveloperOptions(); }
        });
        note(dbg, "打开后往下找：USB 调试、无线调试。无线调试要点进去，选「使用配对码配对设备」。");
        root.addView(dbg, cardLp());

        // 3. 配对指引（先做荣耀和华为，配图自己截，不抄 CarPlus）
        LinearLayout pair = card();
        header(pair, "配对指引");
        String brand = brandKey();
        TextView steps = new TextView(this);
        steps.setText(pairSteps(brand));
        steps.setTextSize(13);
        steps.setTextColor(0xFFCBD8E8);
        steps.setLineSpacing(dp(4), 1f);
        pair.addView(steps);
        Button jump = button(pair, "跳到「无线调试」", new View.OnClickListener() {
            @Override public void onClick(View v) { openWirelessDebugging(); }
        });
        note(pair, "认出来的机型：" + brandLabel(brand) + "。跳不过去就照上面的步骤手动找。");
        root.addView(pair, cardLp());

        // 4. 电池
        LinearLayout batt = card();
        header(batt, "电池");
        battDesc = note(batt, "");
        button(batt, "允许后台常驻", new View.OnClickListener() {
            @Override public void onClick(View v) { requestIgnoreBattery(); }
        });
        root.addView(batt, cardLp());

        // 5. 文件桥
        LinearLayout files = card();
        header(files, "文件桥");
        fbDesc = line(files, "服务", "…", true);
        fbUsage = line(files, "工作目录", "…", false);
        fbToggle = button(files, "…", new View.OnClickListener() {
            @Override public void onClick(View v) { toggleBridge(); }
        });
        button(files, "申请所有文件访问权限", new View.OnClickListener() {
            @Override public void onClick(View v) { requestAllFiles(); }
        });
        note(files, "电脑端读写 " + FileBridge.root().getAbsolutePath()
                + "。没有这个权限，文件抽屉会用不了。");
        root.addView(files, cardLp());

        // 6. 关于
        LinearLayout about = card();
        header(about, "关于");
        line(about, "版本", versionName(), false);
        line(about, "端口", WsServer.DEFAULT_PORT + "（只监听 127.0.0.1）", false);
        line(about, "机型", Build.MANUFACTURER + " " + Build.MODEL + " · Android " + Build.VERSION.RELEASE, false);
        button(about, "打开文件目录", new View.OnClickListener() {
            @Override public void onClick(View v) { openWorkdir(); }
        });
        root.addView(about, cardLp());

        return sc;
    }

    private LinearLayout card() {
        LinearLayout c = new LinearLayout(this);
        c.setOrientation(LinearLayout.VERTICAL);
        int p = dp(16);
        c.setPadding(p, p, p, p);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(0xFF141E2E);
        bg.setCornerRadius(dp(14));
        bg.setStroke(dp(1), 0xFF23334A);
        c.setBackground(bg);
        return c;
    }

    private LinearLayout.LayoutParams cardLp() {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(12);
        return lp;
    }

    private void header(LinearLayout parent, String text) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextSize(15);
        t.setTypeface(Typeface.DEFAULT_BOLD);
        t.setTextColor(0xFFE8F1FA);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(10);
        parent.addView(t, lp);
    }

    /** 左边标签、右边值的行；bold 时值用青色强调 */
    private TextView line(LinearLayout parent, String label, String value, boolean accent) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams rowLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        rowLp.bottomMargin = dp(6);

        TextView l = new TextView(this);
        l.setText(label);
        l.setTextSize(13);
        l.setTextColor(0xFF8FA6C2);
        row.addView(l, new LinearLayout.LayoutParams(dp(76), ViewGroup.LayoutParams.WRAP_CONTENT));

        TextView v = new TextView(this);
        v.setText(value);
        v.setTextSize(accent ? 15 : 13);
        if (accent) v.setTypeface(Typeface.DEFAULT_BOLD);
        v.setTextColor(accent ? 0xFF2FD3BE : 0xFFCBD8E8);
        row.addView(v, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        parent.addView(row, rowLp);
        return v;
    }

    private TextView note(LinearLayout parent, String text) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextSize(12);
        t.setTextColor(0xFF6C82A0);
        t.setLineSpacing(dp(3), 1f);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(8);
        parent.addView(t, lp);
        return t;
    }

    private Button button(LinearLayout parent, String text, View.OnClickListener l) {
        Button b = new Button(this);
        b.setText(text);
        b.setAllCaps(false);
        b.setTextSize(13);
        b.setTextColor(0xFFBFE9E3);
        b.setBackgroundResource(R.drawable.btn_outline);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(42));
        lp.topMargin = dp(10);
        b.setLayoutParams(lp);
        b.setOnClickListener(l);
        parent.addView(b);
        return b;
    }

    private int dp(float v) {
        return (int) (v * getResources().getDisplayMetrics().density + 0.5f);
    }

    // ---------------- 状态刷新 ----------------

    private void refreshStatus() {
        WsServer srv = BridgeService.server();
        boolean up = BridgeService.isRunning();
        boolean online = srv != null && srv.pcOnline();
        String pcName = srv == null ? null : srv.pcNameOrNull();

        if (stPc != null) {
            if (online) {
                stPc.setText(pcName == null ? "已连上" : pcName);
                stPc.setTextColor(0xFF2FD3BE);
            } else {
                stPc.setText("未连上");
                stPc.setTextColor(0xFFE0A34A);
            }
        }
        if (stPcDesc != null) {
            if (online) {
                long ago = Math.max(0, (System.currentTimeMillis() - srv.lastPcSeen()) / 1000);
                stPcDesc.setText("电脑端每 5 秒发一次心跳，最近一次 " + ago + " 秒前。");
            } else if (up) {
                stPcDesc.setText("文件桥在跑，等电脑端连过来。电脑上打开「投屏工作台」，用配对码或数据线连。");
            } else {
                stPcDesc.setText("文件桥没在跑。点下面「文件桥」里的按钮启动。");
            }
        }
        if (fbDesc != null) {
            fbDesc.setText(up ? "运行中 · " + WsServer.DEFAULT_PORT + " 端口" : "未启动");
            fbDesc.setTextColor(up ? 0xFF2FD3BE : 0xFFE0A34A);
        }
        if (fbToggle != null) {
            fbToggle.setText(up ? "停止文件桥" : "启动文件桥");
        }
        if (fbUsage != null) {
            File r = FileBridge.root();
            long total = r.getTotalSpace();
            long free = r.getUsableSpace();
            fbUsage.setText(FileBridge.hasAccess()
                    ? human(total - free) + " / " + human(total) + "（" + r.getAbsolutePath() + "）"
                    : "没有访问权限（" + r.getAbsolutePath() + "）");
            fbUsage.setTextColor(FileBridge.hasAccess() ? 0xFFCBD8E8 : 0xFFE0A34A);
        }
        if (stBattery != null) stBattery.setText(batteryText());

        // 电池块描述：忽略优化状态是会变的（用户可能在系统设置里改回去）
        if (battDesc != null) {
            boolean ok = isIgnoringBattery();
            battDesc.setText(ok
                    ? "已允许后台常驻，锁屏后不容易被杀。"
                    : "还没允许。系统可能在锁屏后冻结 App，文件桥会断。");
            battDesc.setTextColor(ok ? 0xFF6C82A0 : 0xFFE0A34A);
        }
        rebuildDebugRows();
    }

    private TextView battDesc;

    /** 调试开关那两行要每次重读（用户从系统设置回来可能已经变了） */
    private void rebuildDebugRows() {
        if (dbgBox == null) return;
        String usb = globalSetting("adb_enabled");
        String wifi = globalSetting("adb_wifi_enabled");
        // 规格 §7：读不到就不显示
        dbgBox.removeAllViews();
        if (usb != null) row(dbgBox, "USB 调试", "1".equals(usb) ? "已开启" : "未开启", "1".equals(usb));
        if (wifi != null) row(dbgBox, "无线调试", "1".equals(wifi) ? "已开启" : "未开启", "1".equals(wifi));
        if (usb == null && wifi == null) {
            row(dbgBox, "调试状态", "这个系统不让读，照下面步骤手动看", false);
        }
    }

    private void row(LinearLayout parent, String label, String value, boolean ok) {
        LinearLayout r = new LinearLayout(this);
        r.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(6);

        TextView l = new TextView(this);
        l.setText(label);
        l.setTextSize(13);
        l.setTextColor(0xFF8FA6C2);
        r.addView(l, new LinearLayout.LayoutParams(dp(76), ViewGroup.LayoutParams.WRAP_CONTENT));

        TextView v = new TextView(this);
        v.setText(value);
        v.setTextSize(13);
        v.setTextColor(ok ? 0xFF2FD3BE : 0xFFE0A34A);
        r.addView(v, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        parent.addView(r, lp);
    }

    private String globalSetting(String key) {
        try {
            String v = Settings.Global.getString(getContentResolver(), key);
            return TextUtils.isEmpty(v) ? null : v;
        } catch (Throwable t) {
            return null;
        }
    }

    private boolean isIgnoringBattery() {
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            return pm != null && pm.isIgnoringBatteryOptimizations(getPackageName());
        } catch (Throwable t) {
            return false;
        }
    }

    private String batteryText() {
        try {
            android.content.Intent b = registerReceiver(null,
                    new android.content.IntentFilter(Intent.ACTION_BATTERY_CHANGED));
            if (b == null) return "读不到";
            int lv = b.getIntExtra(android.os.BatteryManager.EXTRA_LEVEL, -1);
            int scale = b.getIntExtra(android.os.BatteryManager.EXTRA_SCALE, -1);
            int st = b.getIntExtra(android.os.BatteryManager.EXTRA_STATUS, -1);
            int pct = (lv >= 0 && scale > 0) ? Math.round(lv * 100f / scale) : -1;
            boolean charging = st == android.os.BatteryManager.BATTERY_STATUS_CHARGING
                    || st == android.os.BatteryManager.BATTERY_STATUS_FULL;
            if (pct < 0) return charging ? "充电中" : "读不到";
            return pct + "%" + (charging ? " · 充电中" : "");
        } catch (Throwable t) {
            return "读不到";
        }
    }

    private String versionName() {
        try {
            PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
            return pi.versionName == null ? "" : pi.versionName;
        } catch (Exception e) {
            return "";
        }
    }

    /** 本机 WiFi 地址。只用 NetworkInterface 枚举，不问系统要定位/网络状态权限 */
    private String localIp() {
        try {
            List<NetworkInterface> all = Collections.list(NetworkInterface.getNetworkInterfaces());
            for (NetworkInterface ni : all) {
                if (!ni.isUp() || ni.isLoopback()) continue;
                String n = ni.getName();
                if (n == null || !n.startsWith("wlan")) continue;
                for (InetAddress a : Collections.list(ni.getInetAddresses())) {
                    if (a instanceof Inet4Address && !a.isLoopbackAddress()) {
                        return a.getHostAddress();
                    }
                }
            }
        } catch (Throwable ignored) {
        }
        // 没有 WiFi 时退回「有没有连上网」的粗判，避免卡片空白
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            Network n = cm == null ? null : cm.getActiveNetwork();
            NetworkCapabilities c = n == null ? null : cm.getNetworkCapabilities(n);
            if (c != null && c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return "已连 WiFi（读不到地址）";
        } catch (Throwable ignored) {
        }
        return "未连 WiFi";
    }

    // ---------------- 动作 ----------------

    private void openDeveloperOptions() {
        try {
            startActivity(new Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS));
        } catch (ActivityNotFoundException e) {
            toast("这个系统没有开发者选项页面");
        }
    }

    /**
     * 直接跳到「无线调试」。Android 11+ 才有这个页面，且各 ROM 的 Action 不一定实现，
     * 所以失败时退回开发者选项，再失败就提示手点。
     */
    private void openWirelessDebugging() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            try {
                startActivity(new Intent("android.settings.WIRELESS_DEBUGGING_SETTINGS")
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                return;
            } catch (Throwable ignored) {
            }
        }
        openDeveloperOptions();
    }

    private void requestIgnoreBattery() {
        try {
            Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
            i.setData(Uri.parse("package:" + getPackageName()));
            startActivityForResult(i, REQ_BATTERY);
        } catch (Throwable t) {
            // 有些 ROM 砍了这个 Action，退回到电池优化列表让用户自己找
            try {
                startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
            } catch (Throwable t2) {
                toast("请在系统设置 → 电池 里把本 App 设为「不限制」");
            }
        }
    }

    private void requestAllFiles() {
        if (FileBridge.hasAccess()) {
            toast("已经有权限了");
            return;
        }
        if (Build.VERSION.SDK_INT >= 30) {
            try {
                Intent i = new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION);
                i.setData(Uri.parse("package:" + getPackageName()));
                startActivityForResult(i, REQ_STORAGE);
                return;
            } catch (Throwable ignored) {
            }
            try {
                startActivity(new Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION));
                return;
            } catch (Throwable ignored2) {
            }
        }
        toast("请在系统设置 → 应用 → 权限 里允许「所有文件访问」");
    }

    private void toggleBridge() {
        if (BridgeService.isRunning()) {
            try {
                startService(BridgeService.stopIntent(this));
            } catch (Exception e) {
                BridgeService.stopBridge();
            }
            toast("文件桥已停止，电脑端会连不上");
        } else {
            try {
                startService(BridgeService.startIntent(this));
            } catch (Exception e) {
                BridgeService.startBridge(this);
            }
            toast("文件桥已启动");
        }
        ui.postDelayed(new Runnable() {
            @Override public void run() { refreshStatus(); }
        }, 300);
    }

    private void openWorkdir() {
        File root = FileBridge.root();
        if (!root.exists()) root.mkdirs();
        try {
            Intent i = new Intent(Intent.ACTION_VIEW);
            i.setDataAndType(Uri.parse("content://com.android.externalstorage.documents/root/primary"),
                    "vnd.android.document/root");
            startActivity(i);
            return;
        } catch (Throwable ignored) {
        }
        try {
            startActivity(new Intent(Settings.ACTION_INTERNAL_STORAGE_SETTINGS));
        } catch (Throwable t) {
            toast("用系统文件管理器打开 " + root.getAbsolutePath());
        }
    }

    @Override
    protected void onActivityResult(int req, int result, Intent data) {
        super.onActivityResult(req, result, data);
        ui.postDelayed(new Runnable() {
            @Override public void run() { refreshStatus(); }
        }, 250);
    }

    private void toast(String msg) {
        android.widget.Toast.makeText(this, msg, android.widget.Toast.LENGTH_SHORT).show();
    }

    // ---------------- 配对指引文案 ----------------

    private String brandKey() {
        String m = (Build.MANUFACTURER == null ? "" : Build.MANUFACTURER)
                .toLowerCase(Locale.ROOT);
        if (m.contains("honor")) return "honor";
        if (m.contains("huawei")) return "huawei";
        if (m.contains("xiaomi") || m.contains("redmi") || m.contains("poco")) return "xiaomi";
        if (m.contains("vivo") || m.contains("iqoo")) return "vivo";
        if (m.contains("oppo") || m.contains("realme") || m.contains("oneplus")) return "oppo";
        if (m.contains("samsung")) return "samsung";
        return "other";
    }

    private String brandLabel(String key) {
        switch (key) {
            case "honor": return "荣耀";
            case "huawei": return "华为";
            case "xiaomi": return "小米 / Redmi";
            case "vivo": return "vivo / iQOO";
            case "oppo": return "OPPO / 一加 / realme";
            case "samsung": return "三星";
            default: return "其他品牌";
        }
    }

    /**
     * 分品牌步骤。只写「怎么把开发者选项和无线调试打开」，不写电脑端怎么连
     * （那是电脑上的事，写在这里反而让手机用户困惑）。
     */
    private String pairSteps(String brand) {
        String open;
        switch (brand) {
            case "honor":
            case "huawei":
                open = "1. 设置 → 关于手机 → 连点「版本号」7 次，输入锁屏密码\n"
                        + "2. 设置 → 系统和更新 → 开发人员选项\n"
                        + "3. 打开「USB 调试」，再打开「无线调试」\n"
                        + "4. 点进「无线调试」→「使用配对码配对设备」，会显示 IP、端口和六位码";
                break;
            case "xiaomi":
                open = "1. 设置 → 我的设备 → 全部参数与信息 → 连点「MIUI 版本」7 次\n"
                        + "2. 设置 → 更多设置 → 开发者选项\n"
                        + "3. 打开「USB 调试」，再打开「无线调试」\n"
                        + "4. 点进「无线调试」→「使用配对码配对设备」，会显示 IP、端口和六位码";
                break;
            case "vivo":
                open = "1. 设置 → 系统管理 → 关于手机 → 连点「软件版本号」7 次\n"
                        + "2. 设置 → 系统管理 → 开发者选项\n"
                        + "3. 打开「USB 调试」，再打开「无线调试」\n"
                        + "4. 点进「无线调试」→「使用配对码配对设备」，会显示 IP、端口和六位码";
                break;
            case "oppo":
                open = "1. 设置 → 关于本机 → 版本信息 → 连点「版本号」7 次\n"
                        + "2. 设置 → 系统设置 → 开发者选项\n"
                        + "3. 打开「USB 调试」，再打开「无线调试」\n"
                        + "4. 点进「无线调试」→「使用配对码配对设备」，会显示 IP、端口和六位码";
                break;
            case "samsung":
                open = "1. 设置 → 关于手机 → 软件信息 → 连点「版本号」7 次\n"
                        + "2. 设置 → 开发者选项\n"
                        + "3. 打开「USB 调试」，再打开「无线调试」\n"
                        + "4. 点进「无线调试」→「使用配对码配对设备」，会显示 IP、端口和六位码";
                break;
            default:
                open = "1. 设置 → 关于手机 → 连点「版本号」7 次，开启开发者选项\n"
                        + "2. 在设置里找到「开发者选项」\n"
                        + "3. 打开「USB 调试」，再打开「无线调试」\n"
                        + "4. 点进「无线调试」→「使用配对码配对设备」，会显示 IP、端口和六位码";
                break;
        }
        return open + "\n\n配对码只在弹窗开着的两分钟里有效，关掉就换一个新的。\n"
                + "配对成功后手机可以拔线，电脑上会记住这台机器。";
    }

    private static String human(long bytes) {
        if (bytes < 1024) return bytes + " B";
        if (bytes < 1024L * 1024) return String.format(Locale.ROOT, "%.0f KB", bytes / 1024f);
        if (bytes < 1024L * 1024 * 1024) return String.format(Locale.ROOT, "%.1f MB", bytes / 1048576f);
        return String.format(Locale.ROOT, "%.1f GB", bytes / 1073741824f);
    }
}
