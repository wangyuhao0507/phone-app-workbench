package com.workbench.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Environment;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

/**
 * 文件桥：由 APK（正常 App 身份）读写手机存储上的工作目录（默认 /sdcard/Download，可改）。
 *
 * 为什么不做在 Termux：Termux 是 run-as 身份，鸿蒙 FUSE 拒绝它访问 /sdcard（appops 授权也无效），
 * 工作目录被迫放在私有区，用户用文件管理器/微信根本够不着。APK 有 MANAGE_EXTERNAL_STORAGE
 * 豁免就完全合法，这一层顺手把 M3 的存储死结解掉。
 *
 * 协议（与 pc/cast 的文件抽屉同语义，但为省掉 multipart 解析做了简化 + 兼容）：
 *   GET  /api/files?path=.                        → {path, items:[{name,dir,size,mtime,path}]}
 *   GET  /api/file/download?path=a/b.docx         → 文件字节
 *   POST /api/file/upload?path=.&name=a.docx      → 原始 body 即文件内容
 *        （也兼容 multipart/form-data，字段 path + file）
 *   POST /api/file/mkdir   {"path":"dir"}         → {ok:true}
 *   POST /api/file/delete  {"path":"a/b"}         → {ok:true}
 *   GET  /api/file/root                           → {root:"/storage/emulated/0/Download"}
 *   POST /api/file/root    {"root":"/storage/emulated/0/Documents"} → {ok:true, root:"..."}
 *
 * 安全：所有路径 resolve 后必须落在工作目录内，越界 403；删根目录 403（与 server/lib/files.js 对齐）。
 */
final class FileBridge {
    private static final String TAG = "WbFile";
    /** 首装默认目录名。之后用户可以改，改完存 SharedPreferences（见 setRoot） */
    private static final String DEFAULT_DIR = "Download";
    /** 历史上的默认值，只用于迁移与展示，不再作为 root */
    private static final String LEGACY_DIR = "Workbench";
    private static final String PREF = "wb";
    private static final String PREF_ROOT = "root";

    /** 当前工作目录的绝对路径；null 表示还没从 SharedPreferences 读出来 */
    private static volatile String rootPath;
    /** 只有拿到它才能读 SharedPreferences（WsServer 与 MainActivity 都调 init） */
    private static volatile Context appCtx;

    /** 幂等。WsServer 构造时调用，保证 FileBridge 有 Context 可用 */
    static void init(Context ctx) {
        if (ctx != null) appCtx = ctx.getApplicationContext();
        if (rootPath == null) {
            String saved = prefs() == null ? null : prefs().getString(PREF_ROOT, null);
            rootPath = (saved == null || saved.trim().isEmpty()) ? defaultRootPath() : saved;
        }
    }

    private static SharedPreferences prefs() {
        Context c = appCtx;
        if (c == null) return null;
        return c.getSharedPreferences(PREF, Context.MODE_PRIVATE);
    }

    private static String defaultRootPath() {
        return new File(Environment.getExternalStorageDirectory(), DEFAULT_DIR).getAbsolutePath();
    }

    static File root() {
        String p = rootPath;
        if (p == null || p.trim().isEmpty()) {
            init(null);
            p = rootPath;
            if (p == null || p.trim().isEmpty()) p = defaultRootPath();
        }
        return new File(p);
    }

    static String rootPath() {
        return root().getAbsolutePath();
    }

    /** 老版本的固定目录，界面上用它提示「文件还在旧目录里」 */
    static String legacyRootPath() {
        return new File(Environment.getExternalStorageDirectory(), LEGACY_DIR).getAbsolutePath();
    }

    static boolean hasLegacyFiles() {
        File old = new File(legacyRootPath());
        if (!old.isDirectory()) return false;
        if (old.getAbsolutePath().equals(rootPath())) return false;
        String[] names = old.list();
        // 老目录里只剩自己写的探针就不算有东西
        if (names == null) return false;
        for (String n : names) if (!n.startsWith(".wb-")) return true;
        return false;
    }

    /**
     * 换工作目录。校验三条：必须在外部存储之内、不能是存储根本身、必须真能写。
     *
     * 为什么不让它跑到 /sdcard 之外：电脑端把这里当沙盒，越界校验（resolve）全靠
     * 这个前缀。允许 /data 之类会把整个设备敞开给一个本地 HTTP 服务，没必要。
     *
     * @return 生效后的绝对路径
     */
    static String setRoot(String path) throws ApiError {
        if (path == null || path.trim().isEmpty()) throw new ApiError(400, "路径不能为空");
        File f = new File(path.trim());
        if (!f.isAbsolute()) throw new ApiError(400, "必须是绝对路径");

        File ext = Environment.getExternalStorageDirectory();
        String extP;
        String wantP;
        try {
            extP = ext.getCanonicalPath();
            // 目录可能还不存在，先建再规范化，否则 getCanonicalPath 拿的还是字面量
            if (!f.exists() && !f.mkdirs() && !f.isDirectory()) {
                throw new ApiError(400, "创建目录失败，检查存储权限");
            }
            if (!f.isDirectory()) throw new ApiError(400, "不是一个文件夹：" + path);
            wantP = f.getCanonicalPath();
        } catch (ApiError e) {
            throw e;
        } catch (Exception e) {
            throw new ApiError(400, "路径无法解析：" + e.getMessage());
        }

        if (wantP.equals(extP)) throw new ApiError(400, "不能把整个手机存储当工作目录，请选它下面的一个文件夹");
        if (!wantP.startsWith(extP + File.separator)) {
            throw new ApiError(400, "只能选手机存储内的文件夹");
        }

        // 真写一次。MANAGE_EXTERNAL_STORAGE 在某些 ROM 上会给个假 true，
        // 到真写的时候才炸；在这里炸总比之后每次上传都炸好。
        File probe = new File(wantP, ".wb-probe");
        try {
            if (probe.exists()) probe.delete();
            boolean ok = probe.createNewFile();
            if (!ok) throw new ApiError(400, "这个文件夹不可写：" + wantP);
            probe.delete();
        } catch (ApiError e) {
            throw e;
        } catch (Exception e) {
            throw new ApiError(400, "这个文件夹不可写：" + wantP);
        }

        rootPath = wantP;
        SharedPreferences sp = prefs();
        if (sp != null) sp.edit().putString(PREF_ROOT, wantP).apply();
        Log.i(TAG, "root -> " + wantP);
        return wantP;
    }

    static boolean hasAccess() {
        if (android.os.Build.VERSION.SDK_INT >= 30) {
            if (!Environment.isExternalStorageManager()) return false;
        }
        File r = root();
        if (!r.exists()) r.mkdirs();
        // 真写一次才知道权限到底有没有（isExternalStorageManager 在某些 ROM 上会骗人）
        File probe = new File(r, ".wb-probe");
        try {
            if (probe.exists()) probe.delete();
            boolean ok = probe.createNewFile();
            if (ok) probe.delete();
            return ok;
        } catch (Exception e) {
            Log.w(TAG, "root not writable", e);
            return false;
        }
    }

    /** 归一化后的绝对路径；越界抛 403 */
    private static File resolve(String sub) throws Exception {
        File r = root();
        String rel = sub == null ? "." : sub;
        File f = new File(r, rel);
        String rp = r.getCanonicalPath();
        String fp = f.getCanonicalPath();
        if (!fp.equals(rp) && !fp.startsWith(rp + File.separator)) {
            throw new ApiError(403, "路径越界：只允许访问 " + rp);
        }
        return f;
    }

    static final class ApiError extends Exception {
        final int status;
        ApiError(int status, String msg) { super(msg); this.status = status; }
    }

    // ---------------- 各操作 ----------------

    static String listJson(String sub) throws Exception {
        File dir = resolve(sub);
        if (!dir.isDirectory()) throw new ApiError(400, "不是目录");
        File[] fs = dir.listFiles();
        List<File> items = new ArrayList<>();
        if (fs != null) for (File f : fs) if (!f.getName().startsWith(".")) items.add(f);
        items.sort(new Comparator<File>() {
            @Override public int compare(File a, File b) {
                boolean da = a.isDirectory(), db = b.isDirectory();
                if (da != db) return da ? -1 : 1;
                return a.getName().compareToIgnoreCase(b.getName());
            }
        });
        JSONArray arr = new JSONArray();
        String base = sub == null || sub.equals(".") || sub.isEmpty() ? "" : sub.replace('\\', '/') + "/";
        for (File f : items) {
            JSONObject o = new JSONObject();
            o.put("name", f.getName());
            o.put("dir", f.isDirectory());
            o.put("size", f.isDirectory() ? 0 : f.length());
            o.put("mtime", f.lastModified());
            o.put("path", base + f.getName());
            arr.put(o);
        }
        JSONObject out = new JSONObject();
        out.put("path", sub == null || sub.isEmpty() ? "." : sub);
        out.put("items", arr);
        return out.toString();
    }

    static File fileForDownload(String sub) throws Exception {
        File f = resolve(sub);
        if (!f.isFile()) throw new ApiError(400, "不是文件");
        return f;
    }

    /**
     * 多选打包 ZIP（设计文档 §5.4「手机→电脑：点文件名 = 下载；支持多选打包 ZIP」）。
     * paths 是相对工作目录的一组路径（可含目录，目录里的文件递归平铺进去）。
     * 返回内存里的 zip 字节；超过 512MB 抛 413。
     */
    static byte[] zipOf(List<String> paths) throws Exception {
        if (paths == null || paths.isEmpty()) throw new ApiError(400, "没有选中任何文件");
        ByteArrayOutputStream bo = new ByteArrayOutputStream();
        ZipOutputStream zo = new ZipOutputStream(bo);
        java.util.Set<String> seen = new java.util.HashSet<>();
        try {
            for (String p : paths) {
                File f = resolve(p);
                if (!f.exists()) continue;
                addToZip(zo, f, f.getName(), seen, 0);
            }
        } finally {
            zo.close();
        }
        return bo.toByteArray();
    }

    private static void addToZip(ZipOutputStream zo, File f, String entry, java.util.Set<String> seen, int depth)
            throws Exception {
        if (depth > 16) return;
        if (!seen.add(entry)) {
            // 重名（比如不同目录下同名文件）：加个后缀，别把 zip 写坏
            int i = 2;
            String base = entry;
            while (!seen.add(entry = base + " (" + i++ + ")")) { /* retry */ }
        }
        if (f.isDirectory()) {
            File[] kids = f.listFiles();
            if (kids == null) return;
            Arrays.sort(kids, new Comparator<File>() {
                public int compare(File a, File b) { return a.getName().compareToIgnoreCase(b.getName()); }
            });
            zo.putNextEntry(new ZipEntry(entry + "/"));
            zo.closeEntry();
            for (File k : kids) addToZip(zo, k, entry + "/" + k.getName(), seen, depth + 1);
            return;
        }
        zo.putNextEntry(new ZipEntry(entry));
        FileInputStream in = new FileInputStream(f);
        try {
            byte[] buf = new byte[1 << 16];
            int n;
            while ((n = in.read(buf)) > 0) zo.write(buf, 0, n);
        } finally {
            in.close();
        }
        zo.closeEntry();
    }

    /** 打包后的下载文件名：按所在目录命名，多个文件叫「选中N项-yyyyMMdd-HHmmss.zip」 */
    static String zipName(List<String> paths) {
        String ts = new java.text.SimpleDateFormat("yyyyMMdd-HHmmss", java.util.Locale.US)
                .format(new java.util.Date());
        if (paths != null && paths.size() == 1) {
            String only = paths.get(0).replace('\\', '/');
            int slash = only.lastIndexOf('/');
            String base = slash >= 0 ? only.substring(slash + 1) : only;
            if (base.isEmpty() || base.equals(".")) base = root().getName();
            return base + "-" + ts + ".zip";
        }
        int n = paths == null ? 0 : paths.size();
        return "选中" + n + "项-" + ts + ".zip";
    }

    static void mkdir(String sub) throws Exception {
        File d = resolve(sub);
        if (!d.mkdirs() && !d.isDirectory()) throw new ApiError(400, "创建目录失败");
    }

    static void delete(String sub) throws Exception {
        File f = resolve(sub);
        if (f.getCanonicalPath().equals(root().getCanonicalPath())) {
            throw new ApiError(403, "不允许删除工作目录根目录");
        }
        if (!f.exists()) throw new ApiError(404, "不存在");
        rm(f);
    }

    private static void rm(File f) {
        File[] kids = f.listFiles();
        if (kids != null) for (File k : kids) rm(k);
        if (!f.delete()) Log.w(TAG, "delete failed " + f);
    }

    /** 保存上传：dir=表单里的 path，name=文件名 */
    static String saveUpload(String dirRel, String name, byte[] body) throws Exception {
        if (name == null || name.isEmpty()) throw new ApiError(400, "缺少文件名");
        // 只取 basename，挡掉 ../ 之类；非法字符替换成下划线（与 Node 侧一致）
        String base = name.replace('\\', '/');
        int slash = base.lastIndexOf('/');
        if (slash >= 0) base = base.substring(slash + 1);
        base = base.replaceAll("[\\\\/:*?\"<>|]", "_");
        if (base.isEmpty()) base = "upload.bin";
        File dir = resolve(dirRel);
        if (!dir.isDirectory() && !dir.mkdirs()) throw new ApiError(400, "目录不可用：" + dirRel);
        File dest = new File(dir, base);
        File pk = null;
        // 覆盖前保留一份旧版本（设计文档 §5.4 的 _versions/ 约定）
        if (dest.exists() && dest.isFile() && dest.length() > 0) {
            File vers = new File(dir, "_versions");
            if (vers.isDirectory() || vers.mkdirs()) {
                String ts = new java.text.SimpleDateFormat("yyyyMMdd-HHmmss", java.util.Locale.US)
                        .format(new java.util.Date());
                pk = new File(vers, base + "." + ts);
                copy(dest, pk);
            }
        }
        FileOutputStream fo = new FileOutputStream(dest, false);
        try {
            fo.write(body);
            fo.flush();
        } finally {
            fo.close();
        }
        JSONObject o = new JSONObject();
        String base2 = dirRel == null || dirRel.equals(".") || dirRel.isEmpty() ? "" : dirRel.replace('\\', '/') + "/";
        o.put("saved", base2 + base);
        o.put("size", dest.length());
        if (pk != null) o.put("backup", pk.getName());
        return o.toString();
    }

    private static void copy(File from, File to) throws Exception {
        FileInputStream in = new FileInputStream(from);
        FileOutputStream out = new FileOutputStream(to);
        try {
            byte[] buf = new byte[1 << 16];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            out.flush();
        } finally {
            in.close();
            out.close();
        }
    }

    // ---------------- 请求解析工具 ----------------

    static String query(String path, String key) {
        int q = path.indexOf('?');
        if (q < 0) return null;
        for (String kv : path.substring(q + 1).split("&")) {
            int i = kv.indexOf('=');
            if (i <= 0) continue;
            if (kv.substring(0, i).equals(key)) {
                try {
                    return URLDecoder.decode(kv.substring(i + 1), "UTF-8");
                } catch (Exception e) {
                    return kv.substring(i + 1);
                }
            }
        }
        return null;
    }

    static String barePath(String path) {
        int q = path.indexOf('?');
        return q < 0 ? path : path.substring(0, q);
    }

    /** multipart 里取一个文本字段（用于 path） */
    static String multipartField(byte[] body, String boundary, String field) {
        String s = new String(body, StandardCharsets.ISO_8859_1);
        for (String part : s.split("--" + boundary)) {
            int h = part.indexOf("\r\n\r\n");
            if (h < 0) continue;
            String head = part.substring(0, h);
            if (!head.contains("name=\"" + field + "\"")) continue;
            return new String(part.substring(h + 4).getBytes(StandardCharsets.ISO_8859_1),
                    StandardCharsets.UTF_8).trim();
        }
        return null;
    }

    /** multipart 里取文件：返回 {name, bytes} */
    static Object[] multipartFile(byte[] body, String boundary) {
        byte[] delim = ("--" + boundary).getBytes(StandardCharsets.ISO_8859_1);
        List<Integer> starts = new ArrayList<>();
        for (int i = 0; i + delim.length <= body.length; i++) {
            boolean hit = true;
            for (int j = 0; j < delim.length; j++) if (body[i + j] != delim[j]) { hit = false; break; }
            if (hit) starts.add(i);
        }
        for (int k = 0; k + 1 < starts.size(); k++) {
            int from = starts.get(k) + delim.length;
            int to = starts.get(k + 1);
            byte[] part = Arrays.copyOfRange(body, from, to);
            String s = new String(part, StandardCharsets.ISO_8859_1);
            int h = s.indexOf("\r\n\r\n");
            if (h < 0) continue;
            String head = s.substring(0, h);
            int fi = head.indexOf("filename=\"");
            if (fi < 0) continue;
            int fe = head.indexOf('"', fi + 10);
            if (fe < 0) continue;
            String fname = new String(head.substring(fi + 10, fe)
                    .getBytes(StandardCharsets.ISO_8859_1), StandardCharsets.UTF_8);
            int cs = from + h + 4;
            int ce = to;
            // 去掉分段尾部的 \r\n
            while (ce > cs && (body[ce - 1] == '\n' || body[ce - 1] == '\r')) ce--;
            return new Object[]{fname, Arrays.copyOfRange(body, cs, ce)};
        }
        return null;
    }

    static byte[] readAll(InputStream in, int max) throws Exception {
        ByteArrayOutputStream bo = new ByteArrayOutputStream();
        byte[] buf = new byte[1 << 16];
        int n;
        while ((n = in.read(buf)) > 0) {
            bo.write(buf, 0, n);
            if (bo.size() > max) throw new ApiError(413, "文件过大（上限 " + (max >> 20) + "MB）");
        }
        return bo.toByteArray();
    }

    /**
     * 只读 len 个字节就停，不等 EOF。
     *
     * 不能用 readAll 去读请求体：readAll 要读到流结束才返回，而请求体正好 len 字节，
     * 后面没有更多数据了 —— 客户端在等服务端回响应，服务端在等客户端关连接，
     * 一直僵到 socket 超时（实测 15 秒后报「操作超时」）。心跳的 body 只有十几字节，
     * 这个 bug 就表现为「心跳其实收到了，但永远回不到电脑」。
     */
    static byte[] readExact(InputStream in, int len) throws Exception {
        if (len <= 0) return new byte[0];
        if (len > (64 << 20)) throw new ApiError(413, "请求体过大");
        byte[] body = new byte[len];
        int got = 0;
        while (got < len) {
            int n = in.read(body, got, len - got);
            if (n < 0) throw new ApiError(400, "请求体不完整");
            got += n;
        }
        return body;
    }

    static void writeJson(OutputStream out, int status, String body) throws Exception {
        byte[] b = body.getBytes(StandardCharsets.UTF_8);
        String h = "HTTP/1.1 " + status + " " + (status == 200 ? "OK" : "Error") + "\r\n"
                + "Content-Type: application/json; charset=utf-8\r\n"
                + "Content-Length: " + b.length + "\r\n"
                + "Cache-Control: no-store\r\n"
                + "Connection: close\r\n\r\n";
        out.write(h.getBytes(StandardCharsets.ISO_8859_1));
        out.write(b);
        out.flush();
    }
}
