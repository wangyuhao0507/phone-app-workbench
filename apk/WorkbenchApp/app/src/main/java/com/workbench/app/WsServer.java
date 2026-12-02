package com.workbench.app;

import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageInfo;
import android.os.BatteryManager;
import android.os.StatFs;
import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * 文件桥的 HTTP 服务（零依赖，手写 HTTP，不引第三方库）。
 *
 * 与改造前的区别（执行规格 §7）：
 *  - 只监听回环地址。电脑通过 adb forward 进来，不需要往局域网暴露端口；
 *  - 去掉 WebSocket 与 H.264 推流（投屏已改由电脑端 scrcpy 完成）；
 *  - 新增 GET /api/health 与 POST /api/heartbeat，供电脑端显示「手机上的 App 首屏」。
 *
 * pcOnline 的判定：最近 10 秒内收到过电脑端的心跳。电脑端每 5 秒发一次。
 */
public class WsServer {
    private static final String TAG = "WbBridge";
    public static final int DEFAULT_PORT = 7788;
    /** 心跳超过这个时间没来就算电脑离线；电脑端每 5 秒发一次，留一倍余量 */
    private static final long PC_ONLINE_WINDOW_MS = 10_000L;

    private final Context appCtx;
    private final int port;
    private ServerSocket server;
    private Thread acceptThread;
    private volatile boolean running;

    /** 电脑端最后一次心跳的时间戳；0 表示从未连过 */
    private volatile long lastPcSeen = 0L;
    /** 电脑端在心跳里自报的机器名 */
    private volatile String pcName = null;
    /** 这个服务被打开过几次（MainActivity 的「文件桥」块用它显示运行状态） */
    private volatile long startedAt = 0L;

    WsServer(Context ctx, int port) {
        this.appCtx = ctx.getApplicationContext();
        this.port = port;
        // FileBridge 要靠 Context 读 SharedPreferences 才拿得到用户改过的目录。
        // 放在这里而不是 FileBridge 的静态块里，是因为静态块没有 Context 可用。
        FileBridge.init(this.appCtx);
    }

    int port() {
        return port;
    }

    boolean isRunning() {
        return running;
    }

    long startedAt() {
        return startedAt;
    }

    void start() throws IOException {
        // 只绑回环：电脑侧走 adb forward tcp:0 tcp:7788，不需要局域网可达。
        //
        // 这里必须显式写 IPv4 的 127.0.0.1，不能用 InetAddress.getLoopbackAddress()：
        // 在 Android 上后者返回的是 IPv6 的 ::1，只监听 IPv6 回环，而
        // `adb forward tcp:X tcp:7788` 是往 127.0.0.1 连的 → 一律 Connection refused。
        // （实测：绑 ::1 时手机自己 curl 127.0.0.1:7788 直接拒绝，curl [::1]:7788 才通。）
        server = new ServerSocket(port, 50, InetAddress.getByName("127.0.0.1"));
        running = true;
        startedAt = System.currentTimeMillis();
        acceptThread = new Thread(new Runnable() {
            @Override public void run() { acceptLoop(); }
        }, "wb-bridge-accept");
        acceptThread.setDaemon(true);
        acceptThread.start();
        Log.i(TAG, "bridge listening on 127.0.0.1:" + port);
    }

    void stop() {
        running = false;
        try {
            if (server != null) server.close();
        } catch (Exception ignored) {
        }
        server = null;
    }

    private void acceptLoop() {
        while (running) {
            Socket s;
            try {
                s = server.accept();
            } catch (Exception e) {
                if (running) Log.w(TAG, "accept failed", e);
                break;
            }
            // 每个连接独立线程：上传大文件时不能把后续请求堵死
            final Socket sock = s;
            Thread t = new Thread(new Runnable() {
                @Override public void run() {
                    try {
                        handle(sock);
                    } catch (Exception e) {
                        Log.w(TAG, "handle failed", e);
                        try { sock.close(); } catch (Exception ignored) { }
                    }
                }
            }, "wb-bridge-conn");
            t.setDaemon(true);
            t.start();
        }
    }

    // ---------------- 状态（给 MainActivity 直接读，不走 HTTP） ----------------

    boolean pcOnline() {
        long seen = lastPcSeen;
        return seen > 0 && System.currentTimeMillis() - seen <= PC_ONLINE_WINDOW_MS;
    }

    String pcNameOrNull() {
        String n = pcName;
        return (n == null || n.isEmpty()) ? null : n;
    }

    long lastPcSeen() {
        return lastPcSeen;
    }

    void noteHeartbeat(String name) {
        lastPcSeen = System.currentTimeMillis();
        if (name != null && !name.trim().isEmpty()) pcName = name.trim();
    }

    /** GET /api/health 的响应体（也供 MainActivity 自己显示用，保证两边口径一致） */
    String healthJson() {
        String name = pcNameOrNull();
        int[] bat = battery();
        long[] usage = usage();
        StringBuilder sb = new StringBuilder(320);
        sb.append("{\"app\":\"").append(escapeJson(appLabel())).append('"')
          .append(",\"version\":\"").append(escapeJson(versionName())).append('"')
          .append(",\"pcOnline\":").append(pcOnline())
          .append(",\"pcName\":").append(name == null ? "null" : "\"" + escapeJson(name) + "\"")
          .append(",\"lastPcSeen\":").append(lastPcSeen)
          .append(",\"battery\":{\"level\":").append(bat[0]).append(",\"charging\":").append(bat[1] == 1).append('}')
          .append(",\"workdir\":\"").append(escapeJson(FileBridge.root().getAbsolutePath())).append('"')
          .append(",\"rootEditable\":true")
          .append(",\"legacyWorkdir\":\"").append(escapeJson(FileBridge.legacyRootPath())).append('"')
          .append(",\"legacyHasFiles\":").append(FileBridge.hasLegacyFiles())
          .append(",\"usage\":{\"used\":").append(usage[0]).append(",\"total\":").append(usage[1]).append('}')
          .append(",\"port\":").append(port)
          .append('}');
        return sb.toString();
    }

    /** @return {电量百分比, 是否在充电 0/1}；读不到时 {-1, 0} */
    private int[] battery() {
        try {
            Intent b = appCtx.registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
            if (b == null) return new int[]{-1, 0};
            int lv = b.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
            int scale = b.getIntExtra(BatteryManager.EXTRA_SCALE, -1);
            int st = b.getIntExtra(BatteryManager.EXTRA_STATUS, -1);
            int pct = (lv >= 0 && scale > 0) ? Math.round(lv * 100f / scale) : -1;
            boolean charging = st == BatteryManager.BATTERY_STATUS_CHARGING
                    || st == BatteryManager.BATTERY_STATUS_FULL;
            return new int[]{pct, charging ? 1 : 0};
        } catch (Throwable t) {
            return new int[]{-1, 0};
        }
    }

    /** @return {已用字节, 总字节}；Workbench 所在分区 */
    private long[] usage() {
        try {
            File root = FileBridge.root();
            StatFs sf = new StatFs(root.getAbsolutePath());
            long total = sf.getTotalBytes();
            long free = sf.getAvailableBytes();
            return new long[]{Math.max(0, total - free), total};
        } catch (Throwable t) {
            return new long[]{0, 0};
        }
    }

    private String appLabel() {
        try {
            return appCtx.getPackageManager()
                    .getApplicationLabel(appCtx.getApplicationInfo()).toString();
        } catch (Exception e) {
            return "手机工作台";
        }
    }

    private String versionName() {
        try {
            PackageInfo pi = appCtx.getPackageManager()
                    .getPackageInfo(appCtx.getPackageName(), 0);
            return pi.versionName == null ? "" : pi.versionName;
        } catch (Exception e) {
            return "";
        }
    }

    // ---------------- HTTP ----------------

    private void handle(Socket s) throws Exception {
        s.setTcpNoDelay(true);
        s.setSoTimeout(30_000);
        InputStream in = s.getInputStream();
        OutputStream out = s.getOutputStream();

        byte[] head = readHeaders(in);
        if (head == null) { s.close(); return; }
        String req = new String(head, StandardCharsets.ISO_8859_1);

        // POST 也要解析出真实路径（老版本只给 GET 取路径，POST /api/* 会掉进页面分支）
        String method = "GET";
        String path = "/";
        int sp1 = req.indexOf(' ');
        if (sp1 > 0) {
            method = req.substring(0, sp1);
            String target = req.substring(sp1 + 1).trim();
            int sp2 = target.indexOf(' ');
            if (sp2 > 0) target = target.substring(0, sp2);
            // 保留查询串：FileBridge.barePath() 会剥掉它，FileBridge.query() 还要用它
            if (target.startsWith("http://") || target.startsWith("https://")) {
                int slash = target.indexOf('/', target.indexOf("//") + 2);
                target = slash >= 0 ? target.substring(slash) : "/";
            }
            if (!target.isEmpty()) path = target;
        }

        if (path.startsWith("/api/")) {
            try {
                handleApi(method, path, req, in, out);
            } catch (FileBridge.ApiError e) {
                FileBridge.writeJson(out, e.status, "{\"error\":\"" + escapeJson(e.getMessage()) + "\"}");
            } catch (Exception e) {
                Log.w(TAG, "api failed " + path, e);
                FileBridge.writeJson(out, 500, "{\"error\":\"" + escapeJson(String.valueOf(e)) + "\"}");
            }
            s.close();
            return;
        }

        byte[] body;
        String ctype;
        if (path.equals("/health")) {
            // 老接口，留着给外部探活脚本用
            body = "{\"ok\":true}".getBytes(StandardCharsets.UTF_8);
            ctype = "application/json; charset=utf-8";
        } else if (path.equals("/") || path.equals("/index.html")) {
            body = ("手机工作台 · 文件桥在运行\n"
                    + "端口 " + port + "（只监听 127.0.0.1，电脑端经 adb forward 访问）\n\n"
                    + "GET  /api/health\n"
                    + "GET  /api/files?path=.\n"
                    + "GET  /api/file/download?path=\n"
                    + "POST /api/file/upload?path=.&name=\n"
                    + "POST /api/file/mkdir   {\"path\":\"...\"}\n"
                    + "POST /api/file/delete  {\"path\":\"...\"}\n"
                    + "POST /api/file/zip     {\"paths\":[...]}\n"
                    + "GET  /api/file/root\n"
                    + "POST /api/file/root    {\"root\":\"/storage/emulated/0/Download\"}\n"
                    + "POST /api/heartbeat    {\"name\":\"电脑名\"}\n").getBytes(StandardCharsets.UTF_8);
            ctype = "text/plain; charset=utf-8";
        } else {
            body = "404".getBytes(StandardCharsets.UTF_8);
            ctype = "text/plain; charset=utf-8";
        }
        String h = "HTTP/1.1 200 OK\r\n"
                + "Content-Type: " + ctype + "\r\n"
                + "Content-Length: " + body.length + "\r\n"
                + "Cache-Control: no-store\r\n"
                + "Connection: close\r\n\r\n";
        out.write(h.getBytes(StandardCharsets.ISO_8859_1));
        out.write(body);
        out.flush();
        s.close();
    }

    /**
     * 文件桥路由。语义与旧版一致（越界 403、删根 403），额外多 /api/health 与 /api/heartbeat。
     */
    private void handleApi(String method, String path, String req, InputStream in, OutputStream out)
            throws Exception {
        String bare = FileBridge.barePath(path);

        if (bare.equals("/api/health")) {
            FileBridge.writeJson(out, 200, healthJson());
            return;
        }

        if (bare.equals("/api/heartbeat")) {
            // 电脑端每 5 秒来一次；body 可能为空（只要「我还活着」这个信号）
            int len = intHeader(req, "content-length", 0);
            String name = null;
            if (len > 0 && len <= 65536) {
                byte[] body = FileBridge.readExact(in, len);
                name = jsonField(new String(body, StandardCharsets.UTF_8), "name");
            }
            noteHeartbeat(name);
            FileBridge.writeJson(out, 200, "{\"ok\":true}");
            return;
        }

        if (bare.equals("/api/files")) {
            String p = FileBridge.query(path, "path");
            FileBridge.writeJson(out, 200, FileBridge.listJson(p == null ? "." : p));
            return;
        }

        if (bare.equals("/api/file/download")) {
            String p = FileBridge.query(path, "path");
            File f = FileBridge.fileForDownload(p);
            byte[] data;
            InputStream fi = new java.io.FileInputStream(f);
            try {
                data = FileBridge.readAll(fi, 512 << 20);
            } finally {
                fi.close();
            }
            String name = f.getName();
            String h = "HTTP/1.1 200 OK\r\n"
                    + "Content-Type: application/octet-stream\r\n"
                    + "Content-Length: " + data.length + "\r\n"
                    + "Content-Disposition: attachment; filename*=UTF-8''"
                    + java.net.URLEncoder.encode(name, "UTF-8").replace("+", "%20") + "\r\n"
                    + "Cache-Control: no-store\r\n"
                    + "Connection: close\r\n\r\n";
            out.write(h.getBytes(StandardCharsets.ISO_8859_1));
            out.write(data);
            out.flush();
            return;
        }

        if (bare.equals("/api/file/upload")) {
            int len = intHeader(req, "content-length", 0);
            byte[] body = new byte[len];
            int got = 0;
            while (got < len) {
                int n = in.read(body, got, len - got);
                if (n < 0) break;
                got += n;
            }
            if (got != len) throw new FileBridge.ApiError(400, "上传内容不完整");
            String ctype = header(req, "content-type");
            String name = FileBridge.query(path, "name");
            String dir = FileBridge.query(path, "path");
            if (dir == null) dir = ".";
            if (ctype != null && ctype.toLowerCase(Locale.ROOT).startsWith("multipart/form-data")) {
                int bi = ctype.indexOf("boundary=");
                String boundary = bi < 0 ? null : ctype.substring(bi + 9).trim().replace("\"", "");
                if (boundary != null) {
                    String fp = FileBridge.multipartField(body, boundary, "path");
                    if (fp != null && !fp.isEmpty()) dir = fp;
                    Object[] f = FileBridge.multipartFile(body, boundary);
                    if (f == null) throw new FileBridge.ApiError(400, "缺少文件字段");
                    name = (String) f[0];
                    body = (byte[]) f[1];
                }
            }
            FileBridge.writeJson(out, 200, FileBridge.saveUpload(dir, name, body));
            return;
        }

        if (bare.equals("/api/file/zip")) {
            // 多选打包 ZIP：GET 用重复的 path= 参数，POST 用 {"paths":[...]}
            List<String> want = new ArrayList<>();
            if ("POST".equalsIgnoreCase(method)) {
                int len = intHeader(req, "content-length", 0);
                byte[] body = new byte[len];
                int got = 0;
                while (got < len) {
                    int n = in.read(body, got, len - got);
                    if (n < 0) break;
                    got += n;
                }
                want.addAll(jsonArray(new String(body, StandardCharsets.UTF_8), "paths"));
            }
            if (want.isEmpty()) {
                String q = path.indexOf('?') < 0 ? "" : path.substring(path.indexOf('?') + 1);
                for (String kv : q.split("&")) {
                    if (!kv.startsWith("path=")) continue;
                    try {
                        want.add(java.net.URLDecoder.decode(kv.substring(5), "UTF-8"));
                    } catch (Exception e) {
                        want.add(kv.substring(5));
                    }
                }
            }
            if (want.isEmpty()) throw new FileBridge.ApiError(400, "没有选中任何文件");
            byte[] zip = FileBridge.zipOf(want);
            String zname = FileBridge.zipName(want);
            String h = "HTTP/1.1 200 OK\r\n"
                    + "Content-Type: application/zip\r\n"
                    + "Content-Length: " + zip.length + "\r\n"
                    + "Content-Disposition: attachment; filename*=UTF-8''"
                    + java.net.URLEncoder.encode(zname, "UTF-8").replace("+", "%20") + "\r\n"
                    + "Cache-Control: no-store\r\n"
                    + "Connection: close\r\n\r\n";
            out.write(h.getBytes(StandardCharsets.ISO_8859_1));
            out.write(zip);
            out.flush();
            return;
        }

        if (bare.equals("/api/file/mkdir") || bare.equals("/api/file/delete")) {
            int len = intHeader(req, "content-length", 0);
            byte[] body = new byte[len];
            int got = 0;
            while (got < len) {
                int n = in.read(body, got, len - got);
                if (n < 0) break;
                got += n;
            }
            String p = jsonField(new String(body, StandardCharsets.UTF_8), "path");
            if (bare.endsWith("mkdir")) {
                FileBridge.mkdir(p);
            } else {
                FileBridge.delete(p);
            }
            FileBridge.writeJson(out, 200, "{\"ok\":true}");
            return;
        }

        if (bare.equals("/api/file/root")) {
            // GET 读、POST 改。改完立刻在响应里回新路径，电脑端不用再问一次。
            String cur = FileBridge.rootPath();
            if (!"POST".equalsIgnoreCase(method)) {
                FileBridge.writeJson(out, 200, "{\"root\":\"" + escapeJson(cur)
                        + "\",\"legacy\":\"" + escapeJson(FileBridge.legacyRootPath()) + "\"}");
                return;
            }
            int len = intHeader(req, "content-length", 0);
            byte[] body = new byte[Math.max(len, 0)];
            int got = 0;
            while (got < len) {
                int n = in.read(body, got, len - got);
                if (n < 0) break;
                got += n;
            }
            String want = jsonField(new String(body, StandardCharsets.UTF_8), "root");
            String applied = FileBridge.setRoot(want);
            FileBridge.writeJson(out, 200, "{\"ok\":true,\"root\":\"" + escapeJson(applied) + "\"}");
            return;
        }

        FileBridge.writeJson(out, 404, "{\"error\":\"unknown api\"}");
    }

    private static int intHeader(String req, String name, int dflt) {
        String v = header(req, name);
        if (v == null) return dflt;
        try { return Integer.parseInt(v.trim()); } catch (Exception e) { return dflt; }
    }

    /** 极简 JSON 取值：只支持 {"name":"..."} 这种扁平对象，够用且不引库 */
    private static String jsonField(String json, String field) {
        if (json == null) return null;
        String key = "\"" + field + "\"";
        int i = json.indexOf(key);
        if (i < 0) return null;
        i = json.indexOf(':', i + key.length());
        if (i < 0) return null;
        i++;
        while (i < json.length() && Character.isWhitespace(json.charAt(i))) i++;
        if (i >= json.length()) return null;
        if (json.charAt(i) != '"') return null;
        StringBuilder sb = new StringBuilder();
        for (i++; i < json.length(); i++) {
            char ch = json.charAt(i);
            if (ch == '\\' && i + 1 < json.length()) { sb.append(json.charAt(++i)); continue; }
            if (ch == '"') break;
            sb.append(ch);
        }
        return sb.toString();
    }

    /** 极简 JSON 数组取值：只支持 {"paths":["a","b"]} 这种字符串数组 */
    private static List<String> jsonArray(String json, String field) {
        List<String> out = new ArrayList<>();
        String key = "\"" + field + "\"";
        int i = json.indexOf(key);
        if (i < 0) return out;
        int lb = json.indexOf('[', i + key.length());
        int rb = lb < 0 ? -1 : json.indexOf(']', lb);
        if (lb < 0 || rb < 0) return out;
        String inner = json.substring(lb + 1, rb);
        int p = 0;
        while (true) {
            int s = inner.indexOf('"', p);
            if (s < 0) break;
            StringBuilder sb = new StringBuilder();
            int k = s + 1;
            for (; k < inner.length(); k++) {
                char ch = inner.charAt(k);
                if (ch == '\\' && k + 1 < inner.length()) { sb.append(inner.charAt(++k)); continue; }
                if (ch == '"') break;
                sb.append(ch);
            }
            out.add(sb.toString());
            p = k + 1;
        }
        return out;
    }

    private static String escapeJson(String s) {
        if (s == null) return "";
        return s.replace("\\", "\\\\").replace("\"", "\\\"")
                .replace("\n", "\\n").replace("\r", "");
    }

    /** 读到 \r\n\r\n 为止（请求头很小） */
    private static byte[] readHeaders(InputStream in) throws IOException {
        ByteArrayOutputStream bo = new ByteArrayOutputStream();
        int c;
        while ((c = in.read()) >= 0) {
            bo.write(c);
            if (bo.size() >= 4) {
                byte[] a = bo.toByteArray();
                int n = a.length;
                if (a[n - 4] == '\r' && a[n - 3] == '\n' && a[n - 2] == '\r' && a[n - 1] == '\n') return a;
            }
            if (bo.size() > 16384) return null;
        }
        return null;
    }

    private static String header(String req, String name) {
        for (String line : req.split("\r\n")) {
            int i = line.indexOf(':');
            if (i <= 0) continue;
            if (line.substring(0, i).trim().equalsIgnoreCase(name)) return line.substring(i + 1).trim();
        }
        return null;
    }
}
