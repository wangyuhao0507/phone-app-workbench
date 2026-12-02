// 在手机上用系统自己的 PackageManager 取 App 图标和应用名。
//
// 为什么这么做：ADB 没有任何命令能直接拿到已装 App 的图标。图标是 APK 里的
// drawable，自己解析要处理 density 分桶、adaptive icon 两层、vector drawable、
// 各家 ROM 的私货 —— 我们为此手写过一千多行 AXML/矢量/颜色解析，能出图但很脆。
//
// 换个思路：把这份代码用 app_process 跑到手机上，直接用系统的
// PackageManager.getApplicationIcon() / getApplicationLabel()，让系统把已经合成好的
// AdaptiveIconDrawable 画成位图吐出来。adaptive / vector / ROM 私货全都由系统自己
// 处理，我们一行都不用管。App 名也顺带由系统给（跟着系统语言走，中文就中文）。
//
// 跑法（和 scrcpy-server 同一条通道）：
//   CLASSPATH=/data/local/tmp/wbicons.dex app_process /system/bin IconDump \
//     /data/local/tmp/wbicons [包名清单文件]
//
// 第二个参数可选：文件里一行一个包名，只导这些；不给就导全部应用。
// 输出：<outDir>/<package>.png（192x192）+ index.txt
// TSV 五列：包名 \t 名称 \t 版本名 \t 字节数 \t 兼容性标记
//
// 「兼容性标记」是给「三档 App 兼容降级」用的（docs/PC模式-对照与借鉴.md §2.5）：
// 有些 App 装进虚拟屏会摆出固定尺寸的界面、或者根本不适配任意窗口，提前知道
// 就能少让用户撞墙。用单个字母表示，避免 TSV 里出现逗号/分号（可以多个字母叠加）：
//   X = 没有 launcher 入口（点开会是空窗口，scrcpy 侧 `Cannot create launch intent`）
//   S = fixedOrientation（锁定方向，横屏虚拟屏里会转不过来）
//   N = notResizeable（没声明可缩放，塞进自由尺寸窗口可能布局错乱）
//   F = forcedResize（声明了强制缩放，能装但会被拉伸）
//   - = 没有任何需要注意的
// 这些标记全部来自 PackageManager 自己的 API 与 ActivityInfo 字段，不做任何猜测。

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.drawable.Drawable;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.io.Writer;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

public class IconDump {

    private static final int SIZE = 192;

    // 打开会把每个包的图标来源打到日志里（排查「全是机器人默认图」用）
    private static final boolean DEBUG = true;

    // 取一个能用的 Context。app_process 起的进程没有 Activity，几条路依次试：
    // ①ActivityThread.systemMain() —— 造一个系统进程的 ActivityThread（最正）
    // ②ActivityThread.currentActivityThread() —— 若已有现成的就用它
    // ③AppGlobals.getInitialApplication() —— 兜底
    // 都是 hidden API，全走反射。失败时把 cause 链打出来，否则只会看到
    // 一句 InvocationTargetException 完全不知道为什么。
    private static Context systemContext() throws Exception {
        Class<?> at = Class.forName("android.app.ActivityThread");
        Context ctx = null;

        try {
            Method systemMain = at.getDeclaredMethod("systemMain");
            systemMain.setAccessible(true);
            Object thread = systemMain.invoke(null);
            Method getSystemContext = at.getDeclaredMethod("getSystemContext");
            getSystemContext.setAccessible(true);
            ctx = (Context) getSystemContext.invoke(thread);
            if (ctx != null) { System.out.println("CTX systemMain"); return ctx; }
        } catch (Throwable t) { dumpCause("systemMain", t); }

        try {
            Method current = at.getDeclaredMethod("currentActivityThread");
            current.setAccessible(true);
            Object thread = current.invoke(null);
            if (thread != null) {
                Method getSystemContext = at.getDeclaredMethod("getSystemContext");
                getSystemContext.setAccessible(true);
                ctx = (Context) getSystemContext.invoke(thread);
                if (ctx != null) { System.out.println("CTX currentActivityThread"); return ctx; }
            }
        } catch (Throwable t) { dumpCause("currentActivityThread", t); }

        try {
            Class<?> ag = Class.forName("android.app.AppGlobals");
            Method init = ag.getDeclaredMethod("getInitialApplication");
            init.setAccessible(true);
            ctx = (Context) init.invoke(null);
            if (ctx != null) { System.out.println("CTX AppGlobals"); return ctx; }
        } catch (Throwable t) { dumpCause("AppGlobals", t); }

        throw new IllegalStateException("三条路都没拿到 Context");
    }

    private static void dumpCause(String tag, Throwable t) {
        Throwable c = t;
        int depth = 0;
        while (c != null && depth < 6) {
            System.out.println("CTXFAIL " + tag + " [" + depth + "] "
                    + c.getClass().getName() + ": " + c.getMessage());
            c = c.getCause();
            depth++;
        }
    }

    // Drawable → 位图。adaptive icon 直接 draw 到画布上，两层由系统自己铺。
    private static Bitmap render(Drawable d) {
        if (d == null) return null;
        Bitmap bmp = Bitmap.createBitmap(SIZE, SIZE, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(bmp);
        d.setBounds(0, 0, SIZE, SIZE);
        d.draw(c);
        return bmp;
    }

    // 名称里的制表符/换行会把 TSV 撑坏，压成空格
    private static String oneLine(CharSequence cs) {
        if (cs == null) return "";
        String s = cs.toString().replace('\t', ' ').replace('\n', ' ').replace('\r', ' ');
        return s.trim();
    }

    // 兼容性标记：这个 App 装进任意尺寸的虚拟屏会不会摆不平。
    //
    // 全部取自 PackageManager 自己的字段，不做猜测：
    //   ActivityInfo.screenOrientation 是锁定值 → S
    //   ActivityInfo.resizeMode 不可缩放 → N，强制缩放 → F
    // 拿不到 launcher activity 就给 "-"，绝不因为读不到就当成有问题。
    //
    // resizeMode 是 @hide 字段，android.jar 里没有符号（javac 报「找不到符号」），
    // 但运行期它一定在 —— app_process 起来的是系统进程，hidden API 免检。
    // 所以这一段走反射，常量按 AOSP 里的数值硬写（注释标出来源）。
    private static String compatFlags(PackageManager pm, String pkg) {
        String out = "";
        try {
            android.content.Intent it = new android.content.Intent(
                    android.content.Intent.ACTION_MAIN);
            it.addCategory(android.content.Intent.CATEGORY_LAUNCHER);
            it.setPackage(pkg);
            android.content.pm.ResolveInfo ri = pm.resolveActivity(it, 0);
            // 没有 launcher 入口的包（实测 com.carplus.vehicle 就是这样）：点开会是
            // 0 帧空窗口（scrcpy 日志 `Cannot create launch intent for app`）。
            // 标 X 让界面能给个准话，别让用户对着黑窗口猜。
            if (ri == null || ri.activityInfo == null) return "X";
            android.content.pm.ActivityInfo ai = ri.activityInfo;

            // 锁定方向：UNSPECIFIED / NOSENSOR / FULL_* / USER / SENSOR 这几个算「随便转」，
            // 其余（portrait/landscape/*_LOCKED 等）算锁了
            int so = ai.screenOrientation;
            boolean free = so == android.content.pm.ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
                    || so == android.content.pm.ActivityInfo.SCREEN_ORIENTATION_NOSENSOR
                    || so == android.content.pm.ActivityInfo.SCREEN_ORIENTATION_FULL_SENSOR
                    || so == android.content.pm.ActivityInfo.SCREEN_ORIENTATION_FULL_USER
                    || so == android.content.pm.ActivityInfo.SCREEN_ORIENTATION_USER
                    || so == android.content.pm.ActivityInfo.SCREEN_ORIENTATION_SENSOR;
            if (!free && so != android.content.pm.ActivityInfo.SCREEN_ORIENTATION_LOCKED) out += "S";

            // ActivityInfo.resizeMode（@hide，数值取自 AOSP ActivityInfo.java）：
            // 0 UNRESIZEABLE / 1 RESIZEABLE / 2 RESIZEABLE_VIA_SDK_VERSION
            // 3 FORCE_RESIZEABLE / 4 FORCE_RESIZE_APP / 5 FORCE_RESIZE_ACTIVITY
            // 6 FIXED_ORIENTATION
            try {
                java.lang.reflect.Field f = android.content.pm.ActivityInfo.class.getField("resizeMode");
                int rm = f.getInt(ai);
                // 把原始值打出来，否则「反射失败」和「真的没问题」在日志里都是 "-"
                System.out.println("  COMPAT " + pkg + " so=" + so + " resizeMode=" + rm);
                if (rm == 0) out += "N";
                else if (rm == 3 || rm == 4 || rm == 5 || rm == 6) out += "F";
            } catch (Throwable ignoreResize) {
                // 老系统上没有这个字段，跳过（不要因此把这个 App 判成有问题）
                System.out.println("  COMPAT " + pkg + " so=" + so + " resizeMode=n/a (" + ignoreResize + ")");
            }
        } catch (Throwable t) {
            return "-";
        }
        return out.length() == 0 ? "-" : out;
    }

    // ColorDrawable 的话把颜色打出来，方便判断「是不是退成了纯白底色」
    private static String describeColor(Drawable d) {
        try {
            if (d instanceof android.graphics.drawable.ColorDrawable) {
                return "0x" + Integer.toHexString(
                        ((android.graphics.drawable.ColorDrawable) d).getColor());
            }
            return d.getIntrinsicWidth() + "x" + d.getIntrinsicHeight();
        } catch (Throwable t) {
            return "?";
        }
    }

    // 调试用：把某一层的位图单独存一份，方便肉眼对比
    private static void saveBitmap(File dir, String name, Bitmap bmp) {
        if (bmp == null) return;
        try {
            File f = new File(dir, name + ".png");
            FileOutputStream fos = new FileOutputStream(f);
            bmp.compress(Bitmap.CompressFormat.PNG, 100, fos);
            fos.close();
        } catch (Throwable ignored) {
        } finally {
            bmp.recycle();
        }
    }

    private static Set<String> readWhitelist(String file) {
        Set<String> set = new HashSet<String>();
        BufferedReader r = null;
        try {
            r = new BufferedReader(new InputStreamReader(new FileInputStream(file), "UTF-8"));
            String line;
            while ((line = r.readLine()) != null) {
                line = line.trim();
                if (line.length() > 0) set.add(line);
            }
        } catch (Throwable t) {
            System.out.println("WARN 读不到包名清单 " + file + " -> 导全部: " + t);
            return null;
        } finally {
            try { if (r != null) r.close(); } catch (Throwable ignored) { }
        }
        return set;
    }

    public static void main(String[] args) {
        // app_process 起来的主线程没有 Looper，而 ActivityThread.systemMain()
        // 内部要 new Handler(...) —— 会抛
        //   RuntimeException: Can't create handler inside thread Thread[main,5,main]
        //   that has not called Looper.prepare()
        // 所以先把主 Looper 装上。装完不调 Looper.loop()：PackageManager 的调用
        // 都是同步 Binder，不需要跑消息循环。
        try {
            Class<?> looper = Class.forName("android.os.Looper");
            Method prepareMain = looper.getDeclaredMethod("prepareMainLooper");
            prepareMain.setAccessible(true);
            prepareMain.invoke(null);
            System.out.println("LOOPER ready");
        } catch (Throwable t) {
            dumpCause("prepareMainLooper", t);
        }

        Writer idx = null;
        try {
            String outDir = args.length > 0 ? args[0] : "/data/local/tmp/wbicons";
            File dir = new File(outDir);
            if (!dir.exists() && !dir.mkdirs()) {
                System.out.println("ERR mkdir " + outDir);
                return;
            }
            Set<String> only = args.length > 1 ? readWhitelist(args[1]) : null;

            Context ctx = systemContext();
            PackageManager pm = ctx.getPackageManager();
            List<ApplicationInfo> list = pm.getInstalledApplications(0);

            List<ApplicationInfo> targets = new ArrayList<ApplicationInfo>();
            for (ApplicationInfo ai : list) {
                if (ai == null || ai.packageName == null) continue;
                // 包名要当文件名用，只放行常规字符
                if (!ai.packageName.matches("[A-Za-z0-9._]+")) continue;
                if (only != null && !only.contains(ai.packageName)) continue;
                targets.add(ai);
            }
            System.out.println("APPS " + list.size() + " TARGETS " + targets.size());

            idx = new OutputStreamWriter(new FileOutputStream(new File(dir, "index.txt")), "UTF-8");
            int ok = 0;
            int fail = 0;
            for (ApplicationInfo ai : targets) {
                String pkg = ai.packageName;
                String label = "";
                String version = "";
                try {
                    label = oneLine(ai.loadLabel(pm));
                    // 版本名不在 ApplicationInfo 上，得问 PackageInfo
                    version = oneLine(pm.getPackageInfo(pkg, 0).versionName);
                } catch (Throwable t) {
                    // 名称拿不到不致命，包名兜底
                }
                if (label.length() == 0) label = pkg;
                String compat = compatFlags(pm, pkg);
                try {
                    // 取图标。实测 pm.getApplicationIcon / ai.loadIcon 全返回
                    // getDefaultActivityIcon()（绿色安卓机器人 + 网格底），说明
                    // PackageManager 那条路在这个进程里拿不到别的包的资源。
                    // 于是直接用 Resources 解：getResourcesForApplication(ai)
                    // 拿到该包自己的 AssetManager，再按 ai.icon 这个资源 id 取
                    // drawable —— 依然是「让系统自己解」，我们不解任何 AXML。
                    Drawable d = null;
                    String how = "";
                    try {
                        android.content.res.Resources res = pm.getResourcesForApplication(ai);
                        d = res.getDrawable(ai.icon, null);
                        how = "resources:" + (res == null ? "null" : "ok");
                    } catch (Throwable t) {
                        dumpCause("getResourcesForApplication " + pkg, t);
                        how = "resources:fail";
                    }
                    if (d == null) {
                        try { d = ai.loadIcon(pm); how = "loadIcon"; } catch (Throwable t) { dumpCause("loadIcon " + pkg, t); }
                    }
                    if (d == null) {
                        try { d = pm.getApplicationIcon(ai); how = "getAppIcon(appInfo)"; } catch (Throwable t) { dumpCause("getAppIcon(ai) " + pkg, t); }
                    }
                    Bitmap bmp = render(d);
                    if (DEBUG) {
                        int cx = 0;
                        int nonEmpty = 0;
                        if (bmp != null) {
                            for (int y = 0; y < SIZE; y += 8) {
                                for (int x = 0; x < SIZE; x += 8) {
                                    if (((bmp.getPixel(x, y) >>> 24) & 0xFF) > 8) nonEmpty++;
                                }
                            }
                            cx = bmp.getPixel(SIZE / 2, SIZE / 2);
                        }
                        System.out.println("DUMP " + pkg + " icon0x=" + Integer.toHexString(ai.icon)
                                + " how=" + how
                                + " cls=" + (d == null ? "null" : d.getClass().getName())
                                + " intrinsic=" + (d == null ? "-" : d.getIntrinsicWidth() + "x" + d.getIntrinsicHeight())
                                + " center=0x" + Integer.toHexString(cx)
                                + " filled=" + nonEmpty);
                        // AdaptiveIconDrawable 的两层各是什么？全是白方块说明
                        // 资源没加载进来，退成了 ColorDrawable(WHITE)。
                        if (d instanceof android.graphics.drawable.AdaptiveIconDrawable) {
                            android.graphics.drawable.AdaptiveIconDrawable ad =
                                    (android.graphics.drawable.AdaptiveIconDrawable) d;
                            Drawable bg = ad.getBackground();
                            Drawable fg = ad.getForeground();
                            System.out.println("  LAYER " + pkg
                                    + " bg=" + (bg == null ? "null" : bg.getClass().getName()
                                        + "(" + describeColor(bg) + ")")
                                    + " fg=" + (fg == null ? "null" : fg.getClass().getName()
                                        + "(" + describeColor(fg) + ")"));
                            // 分层各存一张，用来判断到底是哪一层不对
                            // （实测整张出来是系统默认的绿色机器人，说明 draw() 出来的
                            //  东西根本不是这两层，得逐层验证）。
                            saveBitmap(dir, pkg + ".bg", render(bg));
                            saveBitmap(dir, pkg + ".fg", render(fg));
                        }
                    }
                    if (bmp == null) {
                        fail++;
                        idx.write(pkg + "\t" + label + "\t" + version + "\t0\t" + compat + "\n");
                        continue;
                    }
                    File f = new File(dir, pkg + ".png");
                    FileOutputStream fos = new FileOutputStream(f);
                    bmp.compress(Bitmap.CompressFormat.PNG, 100, fos);
                    fos.close();
                    bmp.recycle();
                    idx.write(pkg + "\t" + label + "\t" + version + "\t" + f.length() + "\t" + compat + "\n");
                    ok++;
                } catch (Throwable t) {
                    fail++;
                    System.out.println("FAIL " + pkg + " " + t);
                    try { idx.write(pkg + "\t" + label + "\t" + version + "\t0\t" + compat + "\n"); } catch (Throwable ignored) { }
                }
            }
            idx.flush();
            System.out.println("DONE ok=" + ok + " fail=" + fail);
        } catch (Throwable t) {
            System.out.println("ERR " + t);
        } finally {
            try { if (idx != null) idx.close(); } catch (Throwable ignored) { }
        }
    }
}
