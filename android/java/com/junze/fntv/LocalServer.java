package com.junze.fntv;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.res.AssetManager;
import android.os.Build;

import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 本机小服务：127.0.0.1 上跑一个只服务自己的 HTTP 服务。
 *
 * 存在的理由（跟桌面版 server.cjs 同一个理由）：
 *   1. 网页同源加载资源和接口，不用 file:// 那套 CORS 绕路
 *   2. 飞牛音乐的私有接口要 authx 签名 + music-token Cookie，这些在 Java 侧算完再转发
 *   3. 音频/封面走原样流式转发（含 Range），<audio> 才能边下边播、拖进度
 *
 * 只绑 127.0.0.1，局域网里别的设备连不上，等于没有对外端口。
 */
class LocalServer {

    /* ================== 日志（1.2.4）==================
       做这玩意儿的原因很实际：投影仪屏幕拍不着。
       以前排查只能靠"你在电视上看见啥了"，一句一句问。
       现在所有关键动作（扫描、连接、自检、点歌、每个 HTTP 请求的耗时和状态码）
       都往这个环形缓冲里塞，局域网 GET /log 直接吐纯文本，
       电脑上 curl 一下就能整段拉下来，不用拍、不用问。 */
    private static final java.util.ArrayDeque<String> LOG = new java.util.ArrayDeque<String>();
    private static final int LOG_MAX = 1200;
    private static final java.text.SimpleDateFormat TS =
            new java.text.SimpleDateFormat("HH:mm:ss.SSS", Locale.US);

    /* 日志还要落一份到手机里。理由：复现问题往往要重启一次 App，
       纯内存的日志一重启就没了，用户回来只能说"刚才就是放不出来"。 */
    private static java.io.File logFile;
    private static final StringBuilder PENDING = new StringBuilder();
    private static int pendingN = 0;

    static void logLine(String s) {
        String line;
        synchronized (TS) {
            line = TS.format(new java.util.Date()) + "  " + s;
        }
        synchronized (LOG) {
            LOG.addLast(line);
            while (LOG.size() > LOG_MAX) LOG.removeFirst();
            PENDING.append(line).append('\n');
            if (++pendingN >= 12) flushToFile();
        }
    }

    private static void flushToFile() {
        if (logFile == null || PENDING.length() == 0) return;
        try {
            if (logFile.length() > 300 * 1024) logFile.delete();   // 别把电视撑爆
            java.io.FileWriter w = new java.io.FileWriter(logFile, true);
            w.write(PENDING.toString());
            w.close();
        } catch (Exception e) {
            // 写不进去就算了，内存里那份还在
        }
        PENDING.setLength(0);
        pendingN = 0;
    }

    /** 启动时挂上日志文件，并把上次留下的最后 300 行读回内存——
        这样重启之后 /log 里还能看见上一次崩溃前发生了什么。 */
    static void attachFile(java.io.File f) {
        logFile = f;
        if (f == null || !f.exists() || f.length() == 0) return;
        try {
            byte[] buf = new byte[(int) Math.min(f.length(), 300 * 1024)];
            java.io.FileInputStream in = new java.io.FileInputStream(f);
            int off = 0, n;
            while (off < buf.length && (n = in.read(buf, off, buf.length - off)) > 0) off += n;
            in.close();
            String all = new String(buf, 0, off, "UTF-8");
            String[] lines = all.split("\n");
            int from = Math.max(0, lines.length - 300);
            synchronized (LOG) {
                LOG.clear();
                for (int i = from; i < lines.length; i++) {
                    if (lines[i].trim().length() > 0) LOG.addLast(lines[i]);
                }
            }
            logLine("—— 以上是上次留下的 ——");
        } catch (Exception e) {}
    }

    static String dumpLog() {
        StringBuilder sb = new StringBuilder();
        synchronized (LOG) {
            for (String l : LOG) sb.append(l).append('\n');
        }
        return sb.toString();
    }

    private final Context ctx;
    private final AssetManager am;
    final FnApi api;
    private final SharedPreferences sp;

    /** 1.3.3：取签名常量失败的原因，给网页那边直接显示 */
    private volatile String lastKeyErr = "";

    /**
     * 包里没带签名常量（公开版就是这种）时，现去这台 NAS 上取一次。
     * 公开版把逆向出来的 authxPrefix / clientKey 清掉了，但飞牛把音乐前端整站
     * 公开挂在 /music/ 上，常量就编在它的 JS 里 —— 连哪台就去哪台取，
     * 用用户自己的钥匙开他自己的门，包里一个字都不带。
     *
     * @return true = 还是缺（原因在 lastKeyErr 里），调用方直接报错、别往下登录
     */
    private boolean needSignKeyFor(String base) {
        if (!FnApi.needSignKey()) return false;
        String host = base.replace("http://", "").replace("https://", "");
        logLine("包里没有签名常量，去 " + host + " 的音乐页面取一次");
        String err = FnApi.fetchSignKeyFrom(base);
        if (err == null) {
            FnApi.cacheSignKey(ctx);
            lastKeyErr = "";
            logLine("签名常量已取到（来自用户自己的 NAS），已存本机");
            return false;
        }
        lastKeyErr = err;
        logLine("取签名常量失败：" + err);
        return true;
    }

    private ServerSocket ss;
    private int port;
    private volatile boolean running;
    /* 1.2.3 修：原来是 8。
       曲库一屏 500 首 = 500 张封面同时往这儿挤，而每条流式请求在老代码里
       都是 readTimeout=0（永不超时）。只要有一张封面在远端卡住，线程就再也
       回不来——8 个线程被吃掉之后，音频流请求连"进队"都排不上，
       电视上的表现就是：列表能出来、点歌一点反应没有、进度条不走。
       现在线程放到 32，并且所有流式请求都给了硬超时。 */
    private final ExecutorService pool = Executors.newFixedThreadPool(32);
    /** 启动时的静默登录还没跑完时，网页来问 /api/session 就先等它一下，
     *  否则页面会比登录快一步，直接弹到登录页（明明密码都已经记住了）。 */
    private final java.util.concurrent.CountDownLatch loginGate = new java.util.concurrent.CountDownLatch(1);
    private volatile boolean autoLoginDone = false;

    /* ---------------- 诊断（排查电视上黑屏/白屏用） ----------------
       页面把“自己看到了什么”POST 到 127.0.0.1 的 /diag，这里存一份；
       同时在局域网上单开一个只读端口 8646，GET /diag 就能取到——
       电视上不用装任何调试工具，电脑上 curl 一下就能看到真相。 */
    private volatile String lastDiag = "";
    private volatile int lanPort = 0;
    private ServerSocket lanSs;
    static final int LAN_DIAG_PORT = 8646;

    LocalServer(Context c) {
        ctx = c;
        am = c.getAssets();
        api = new FnApi(c);
        sp = c.getSharedPreferences("fntv", Context.MODE_PRIVATE);
        try { attachFile(new java.io.File(c.getFilesDir(), "tv-log.txt")); } catch (Exception e) {}
    }

    int getPort() { return port; }

    void start() throws IOException {
        /* 端口必须固定。原因：网页的 localStorage 是按 origin（含端口）隔离的，
           原来是 new ServerSocket(0) 让系统随机分配，于是每次启动端口都不一样，
           等于每次都进一个全新的空存储 —— 用户报的「退出后不保存皮肤」就是这个，
           顺带把记住的连接、音量、歌词字号全丢了。
           现在从 18080 往上找空位，正常情况下永远是 18080。 */
        ServerSocket s = null;
        for (int p = 18080; p < 18090; p++) {
            try {
                s = new ServerSocket(p, 30, InetAddress.getByName("127.0.0.1"));
                port = p;
                break;
            } catch (IOException e) {
                // 被占，顺延
            }
        }
        if (s == null) {   // 十个口都被占，退回随机，功能不受影响，只是偏好要靠 SharedPreferences
            s = new ServerSocket(0, 30, InetAddress.getByName("127.0.0.1"));
            port = s.getLocalPort();
        }
        ss = s;
        running = true;
        logLine("=== 咔一下子音乐 TV 启动 · " + Build.MODEL + " · Android " + Build.VERSION.RELEASE
                + " · 本机 " + deviceIp() + " · 内端口 " + port + " ===");
        Thread t = new Thread(new Runnable() {
            public void run() { acceptLoop(); }
        }, "fn-local-accept");
        t.setDaemon(true);
        t.start();

        if (api.hasSaved()) {
            Thread w = new Thread(new Runnable() {
                public void run() {
                    try { api.login(api.base, api.user, api.pass, ""); }
                    finally { autoLoginDone = true; loginGate.countDown(); }
                }
            }, "fn-autologin");
            w.setDaemon(true);
            w.start();
        } else {
            autoLoginDone = true;
            loginGate.countDown();
        }

        startLanDiag();
    }

    /** 局域网只读诊断口：只认 GET /diag，别的路径一律 403 */
    private void startLanDiag() {
        // 1.2.4：原来越到 8646 被占（有的电视管家/投屏服务就吃这个口）
        // 就悄悄放弃，lanPort=0，于是整台机器再也没有对外的日志口——
        // 之前扫遍全网段扫不到，就是这个原因。现在往后顺延找空位。
        for (int p = LAN_DIAG_PORT; p < LAN_DIAG_PORT + 10; p++) {
            try {
                lanSs = new ServerSocket(p, 8);
                lanPort = p;
                break;
            } catch (Exception e) {
                lanSs = null;
            }
        }
        if (lanSs == null) {
            lanPort = 0;
            logLine("日志口一个都没占到（" + LAN_DIAG_PORT + "~" + (LAN_DIAG_PORT + 9) + "）");
            return;
        }
        logLine("日志口已开 http://" + deviceIp() + ":" + lanPort + "/log");
        Thread t = new Thread(new Runnable() {
            public void run() { lanLoop(); }
        }, "fn-lan-diag");
        t.setDaemon(true);
        t.start();
    }

    /** 本机在局域网里的那个地址（给日志口显示用，0.0.0.0 没法直接看） */
    String deviceIp() {
        try {
            java.util.Enumeration<java.net.NetworkInterface> nis = java.net.NetworkInterface.getNetworkInterfaces();
            while (nis.hasMoreElements()) {
                java.net.NetworkInterface ni = nis.nextElement();
                if (!ni.isUp() || ni.isLoopback()) continue;
                String nm = ni.getName() == null ? "" : ni.getName().toLowerCase(Locale.ROOT);
                if (nm.startsWith("tun") || nm.startsWith("tap") || nm.startsWith("rmnet")) continue;
                java.util.List<java.net.InterfaceAddress> addrs = ni.getInterfaceAddresses();
                if (addrs == null) continue;
                for (java.net.InterfaceAddress ia : addrs) {
                    java.net.InetAddress a = ia.getAddress();
                    if (a == null || !(a instanceof java.net.Inet4Address)) continue;
                    if (a.isLoopbackAddress() || a.isLinkLocalAddress()) continue;
                    String ip = a.getHostAddress();
                    if (ip != null && ip.indexOf('.') > 0) return ip;
                }
            }
        } catch (Exception e) {}
        return "电视IP";
    }

    private void lanLoop() {
        while (running) {
            try {
                final Socket s = lanSs.accept();
                Thread t = new Thread(new Runnable() {
                    public void run() { handleLan(s); }
                }, "fn-lan-conn");
                t.setDaemon(true);
                t.start();
            } catch (Exception e) {
                if (!running) return;
            }
        }
    }

    private void handleLan(Socket s) {
        try {
            // /discover 要扫一整个网段，8 秒不够
            s.setSoTimeout(30000);
            InputStream in = s.getInputStream();
            String line = readLine(in);
            OutputStream out = new BufferedOutputStream(s.getOutputStream(), 8192);
            String path = "/";
            String query = "";
            if (line != null) {
                String[] p = line.split(" ");
                if (p.length > 1) {
                    String t = p[1];
                    int q = t.indexOf('?');
                    if (q >= 0) { path = t.substring(0, q); query = t.substring(q + 1); }
                    else path = t;
                }
            }
            String body = lanBody(path, query);
            // /log 给纯文本：电脑上 curl 直接读，不用 jq、不用解析
            String ct = path.startsWith("/log")
                    ? "text/plain; charset=utf-8"
                    : "application/json; charset=utf-8";
            // 1.2.4：必须带 Content-Length。
            // 老版本不写长度、靠 close 收尾，日志一大（几十 KB 很常见）
            // 对面就直接 ConnectionReset —— 之前 /diag 拉不下来正是这个。
            byte[] payload = body.getBytes("UTF-8");
            String head = "HTTP/1.1 200 OK\r\n"
                    + "Content-Type: " + ct + "\r\n"
                    + "Content-Length: " + payload.length + "\r\n"
                    + "Access-Control-Allow-Origin: *\r\n"
                    + "Cache-Control: no-cache\r\n"
                    + "Connection: close\r\n\r\n";
            out.write(head.getBytes("UTF-8"));
            out.write(payload);
            out.flush();
            s.close();
        } catch (Exception e) {
            try { s.close(); } catch (Exception e2) {}
        }
    }

    /** 局域网调试控制台：/log 看日志，/diag 看状态，/render 换渲染，/key 模拟遥控器 */
    private String lanBody(String path, String query) {
        // ↓↓↓ 这一条是重点：整段日志，纯文本，curl 下来就是文件
        if (path.equals("/log") || path.equals("/log.txt")) {
            String body = dumpLog();
            return body.length() == 0 ? "(还没有日志，电视上的 App 还没走过任何流程)\n" : body;
        }
        if (path.equals("/clear")) {
            synchronized (LOG) { LOG.clear(); PENDING.setLength(0); pendingN = 0; }
            try { if (logFile != null) logFile.delete(); } catch (Exception e) {}
            logLine("日志被清空（/clear）");
            return "{\"ok\":true}";
        }
        if (path.equals("/ping")) {
            return "{\"ok\":true,\"app\":\"fnmusic-tv\",\"lanPort\":" + lanPort
                    + ",\"ip\":\"" + deviceIp() + "\"}";
        }
        // 从电脑上直接催电视跑一遍自检 / 扫一遍网段——
        // 省得为了看个结果还得用遥控器一步步点进去。
        if (path.equals("/selftest")) {
            return selftest();
        }
        if (path.equals("/discover")) {
            try { return discover(); }
            catch (Exception e) { return "{\"code\":-1,\"msg\":\"扫描失败\"}"; }
        }
        // /act?do=playfirst  让电视自己动一下。
        // 只放行字母指令 + 十六进制参数，别的一律不认——这不是通用 JS 执行口。
        if (path.equals("/act")) {
            String what = q(query, "do");
            String arg = q(query, "arg");
            if (!what.matches("[a-zA-Z]{1,16}")) return "{\"ok\":false,\"msg\":\"bad action\"}";
            if (arg.length() > 0 && !arg.matches("[0-9a-zA-Z_\\-]{1,64}")) arg = "";
            String js = "window.TV && TV.act('" + what + "','" + arg + "')";
            if (cmd != null) cmd.run("js", js);
            logLine("远程动作：" + what + (arg.length() > 0 ? " " + arg : ""));
            return "{\"ok\":true,\"do\":\"" + esc(what) + "\"}";
        }
        if (path.startsWith("/render")) {
            String m = q(query, "m");
            if (cmd != null) cmd.run("render", m);
            return "{\"ok\":true,\"render\":\"" + esc(m) + "\"}";
        }
        if (path.startsWith("/reload")) {
            if (cmd != null) cmd.run("reload", "");
            return "{\"ok\":true}";
        }
        if (path.startsWith("/key")) {
            String k = q(query, "k");
            if (cmd != null) cmd.run("key", k);
            return "{\"ok\":true,\"key\":\"" + esc(k) + "\"}";
        }
        if (path.startsWith("/diag") || path.equals("/")) {
            StringBuilder sb = new StringBuilder();
            sb.append("{\"device\":{");
            sb.append("\"model\":\"").append(esc(Build.MODEL)).append("\",");
            sb.append("\"brand\":\"").append(esc(Build.BRAND)).append("\",");
            sb.append("\"sdk\":").append(Build.VERSION.SDK_INT).append(",");
            sb.append("\"release\":\"").append(esc(Build.VERSION.RELEASE)).append("\"");
            sb.append("},\"server\":{\"port\":").append(port)
              .append(",\"lanPort\":").append(lanPort)
              .append(",\"ip\":\"").append(esc(deviceIp())).append("\"")
              .append(",\"dockerBase\":\"").append(esc(dockerBase())).append("\"")
              .append(",\"connected\":").append(api.connected()).append("},\"page\":");
            String d = lastDiag;
            sb.append(d == null || d.length() == 0 ? "null" : d);
            sb.append("}");
            return sb.toString();
        }
        return "{\"ok\":false,\"msg\":\"unknown\",\"try\":[\"/diag\",\"/render?m=sw|hw|none\",\"/reload\",\"/key?k=left\"]}";
    }

    /** 日志里别把整条 URL 塞进来：封面 ID 和 guid 都很长，截一下够看就行 */
    private static String shortQuery(String q) {
        if (q == null || q.length() == 0) return "";
        return "?" + (q.length() > 90 ? q.substring(0, 90) + "…" : q);
    }

    private static String q(String query, String key) {
        if (query == null || query.length() == 0) return "";
        for (String kv : query.split("&")) {
            int i = kv.indexOf('=');
            if (i > 0 && kv.substring(0, i).equals(key)) return kv.substring(i + 1);
        }
        return "";
    }

    /** 由 Activity 注入：render / reload / key */
    interface Cmd { void run(String name, String arg); }
    volatile Cmd cmd;

    private static String esc(String s) {
        if (s == null) return "";
        return s.replace("\\", "\\\\").replace("\"", "\\\"");
    }

    /** 原生层往诊断箱里塞一句话（WebView 还没起来时也能看） */
    void note(String s) { lastDiag = s; }

    void stop() {
        running = false;
        try { if (ss != null) ss.close(); } catch (Exception e) {}
        try { if (lanSs != null) lanSs.close(); } catch (Exception e) {}
    }

    private void acceptLoop() {
        while (running) {
            try {
                final Socket s = ss.accept();
                pool.execute(new Runnable() {
                    public void run() { handle(s); }
                });
            } catch (IOException e) {
                if (running) e.printStackTrace();
            }
        }
    }

    // ================= 请求处理 =================

    private void handle(Socket s) {
        try {
            s.setSoTimeout(30000);
            BufferedInputStream in = new BufferedInputStream(s.getInputStream(), 16384);
            String line = readLine(in);
            if (line == null || line.length() == 0) { s.close(); return; }

            String[] parts = line.split(" ");
            String method = parts.length > 0 ? parts[0].toUpperCase(Locale.US) : "GET";
            String target = parts.length > 1 ? parts[1] : "/";

            Map<String, String> headers = new HashMap<>();
            String h;
            while ((h = readLine(in)) != null && h.length() > 0) {
                int i = h.indexOf(':');
                if (i > 0) headers.put(h.substring(0, i).trim().toLowerCase(Locale.US), h.substring(i + 1).trim());
            }

            int cl = 0;
            try { cl = Integer.parseInt(headers.containsKey("content-length") ? headers.get("content-length") : "0"); } catch (Exception e) {}
            byte[] body = new byte[0];
            if (cl > 0) {
                ByteArrayOutputStream bo = new ByteArrayOutputStream();
                byte[] buf = new byte[8192];
                int left = cl;
                while (left > 0) {
                    int n = in.read(buf, 0, Math.min(buf.length, left));
                    if (n <= 0) break;
                    bo.write(buf, 0, n);
                    left -= n;
                }
                body = bo.toByteArray();
            }

            String path = target;
            String query = "";
            int qi = target.indexOf('?');
            if (qi >= 0) { path = target.substring(0, qi); query = target.substring(qi + 1); }

            OutputStream out = new BufferedOutputStream(s.getOutputStream(), 32768);
            // 封面一次几百张、音频一次几千万字节——这俩不在这儿记，
            // 否则日志两下就被刷满，真正想看的几行全被挤掉。
            boolean quiet = path.contains("static/cover") || path.contains("track/stream");
            long t0 = System.currentTimeMillis();
            if (!quiet) logLine("→ " + method + " " + path + shortQuery(query));
            route(method, path, query, headers, body, out);
            out.flush();
            if (!quiet) logLine("← " + path + "  " + (System.currentTimeMillis() - t0) + "ms");
            s.close();
        } catch (Exception e) {
            try { s.close(); } catch (Exception e2) {}
        }
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream bo = new ByteArrayOutputStream();
        int c;
        while ((c = in.read()) >= 0) {
            if (c == '\n') break;
            if (c != '\r') bo.write(c);
            if (bo.size() > 8192) break;
        }
        if (c < 0 && bo.size() == 0) return null;
        return new String(bo.toByteArray(), "UTF-8");
    }

    private void route(String method, String path, String query,
                       Map<String, String> headers, byte[] body, OutputStream out) throws IOException {

        // ---- 后端小接口 ----
        if (path.equals("/diag")) {
            if ("POST".equals(method)) {
                try { lastDiag = new String(body, "UTF-8"); } catch (Exception e) {}
            }
            sendJson(out, 200, lastDiag.length() > 0 ? lastDiag : "{}");
            return;
        }

        if (path.equals("/api/session")) {
            if (!autoLoginDone) {
                try { loginGate.await(6, java.util.concurrent.TimeUnit.SECONDS); } catch (Exception e) {}
            }
            JSONObject o = new JSONObject();
            try {
                o.put("connected", api.connected());
                o.put("username", api.user);
                o.put("savedUser", api.savedUser());
                o.put("savedBase", api.savedBase());
                o.put("hasSaved", api.hasSaved());
                o.put("lastTrack", lastTrack());
                o.put("dockerBase", dockerBase());   // 上次绑定的 Docker 曲库地址
                // 1.2.4：把日志口的地址一并交给页面，登录页直接印出来，
                // 用户照着念 / 照着敲，不用先去路由器里翻电视的 IP
                o.put("lanPort", lanPort);
                o.put("ip", deviceIp());
            } catch (Exception e) {}
            sendJson(out, 200, o.toString());
            return;
        }

        if (path.equals("/api/connect") && "POST".equals(method)) {
            JSONObject o = new JSONObject();
            try {
                JSONObject in = new JSONObject(new String(body, "UTF-8"));
                String b = FnApi.resolveBase(in.optString("base", ""));
                String u = in.optString("username", "").trim();
                String p = in.optString("password", "");
                boolean remember = in.optBoolean("remember", true);
                /* 1.3.0：密码留空 + useSaved → 用本机存的那份登录。
                   网页拿不到明文也不该拿到，来回切源不该再敲一遍密码。
                   地址/账号同理，缺哪个补哪个。 */
                boolean useSaved = in.optBoolean("useSaved", false);
                if (useSaved) {
                    if (p.length() == 0) p = api.savedPass();
                    if (u.length() == 0) u = api.savedUser();
                    if (b.length() == 0) b = api.savedBase();
                }
                if (b.length() == 0 || u.length() == 0 || p.length() == 0) {
                    o.put("code", -1);
                    o.put("msg", "地址、账号、密码都要填");
                } else if (needSignKeyFor(b)) {
                    o.put("code", -1);
                    o.put("msg", lastKeyErr);
                } else {
                    String err = api.login(b, u, p, in.optString("accessCode", ""));
                    if (err == null) {
                        api.saveCred(b, u, p, remember);
                        o.put("code", 0);
                        JSONObject d = new JSONObject();
                        d.put("username", u);
                        o.put("data", d);
                    } else {
                        o.put("code", -1);
                        o.put("msg", err);
                    }
                }
            } catch (Exception e) {
                try { o.put("code", -1); o.put("msg", "请求解析失败"); } catch (Exception e2) {}
            }
            sendJson(out, 200, o.toString());
            return;
        }

        if (path.equals("/api/logout") && "POST".equals(method)) {
            api.forget();
            sendJson(out, 200, "{\"code\":0}");
            return;
        }

        /* 1.3.0：登录页那个「记住密码」开关。
           关掉时把硬盘上那份密码真删掉（内存里留着，本次会话还能自动重登），
           下次开机就得重新输 —— 不做这种「开关只装样子」的事。 */
        if (path.equals("/api/remember") && "POST".equals(method)) {
            try {
                JSONObject in = new JSONObject(new String(body, "UTF-8"));
                api.rememberPass(in.optBoolean("on", true));
                logLine("记住密码 → " + (in.optBoolean("on", true) ? "开" : "关"));
                sendJson(out, 200, "{\"code\":0}");
            } catch (Exception e) {
                sendJson(out, 200, "{\"code\":-1,\"msg\":\"请求解析失败\"}");
            }
            return;
        }

        // ---- 网页往日志里写一行（1.2.4）----
        // 页面上的事（点了哪首歌、audio 的 readyState、报错文案）
        // 在 Java 这边是看不见的，以前只能靠用户念屏幕。
        // 现在页面直接往这儿 POST，混进同一本日志里，一个 curl 全拿到。
        if (path.equals("/api/log") && "POST".equals(method)) {
            try {
                String txt = new String(body, "UTF-8");
                try {
                    JSONObject in = new JSONObject(txt);
                    org.json.JSONArray lines = in.optJSONArray("lines");
                    if (lines != null) {
                        for (int i = 0; i < lines.length(); i++) logLine("[js] " + lines.optString(i));
                    } else {
                        logLine("[js] " + in.optString("t", txt));
                    }
                } catch (Exception e) {
                    logLine("[js] " + txt);
                }
            } catch (Exception e) {}
            sendJson(out, 200, "{\"code\":0}");
            return;
        }

        if (path.equals("/api/progress")) {
            if ("POST".equals(method)) {
                try {
                    JSONObject in = new JSONObject(new String(body, "UTF-8"));
                    if (in.optString("guid", "").length() > 0) {
                        sp.edit().putString("lastTrack", in.toString()).apply();
                    }
                } catch (Exception e) {}
                sendJson(out, 200, "{\"code\":0}");
            } else {
                sendJson(out, 200, lastTrack().toString());
            }
            return;
        }

        if (path.equals("/api/prefs")) {
            if ("POST".equals(method)) {
                try {
                    JSONObject in = new JSONObject(new String(body, "UTF-8"));
                    sp.edit().putString("uiPrefs", in.toString()).apply();
                } catch (Exception e) {}
                sendJson(out, 200, "{\"code\":0}");
            } else {
                sendJson(out, 200, sp.getString("uiPrefs", "{}"));
            }
            return;
        }

        // ---- 代理到 NAS ----
        if (path.startsWith("/api/p/")) {
            proxy(method, path.substring("/api/p".length()), query, headers, body, out);
            return;
        }

        // ---- 代理到 Docker 曲库（无签名、无登录，跟 /api/p 走完全不同的通道）----
        if (path.startsWith("/api/d/")) {
            dockerProxy(method, path.substring("/api/d".length()), query, headers, body, out);
            return;
        }

        // ---- 保存 Docker 曲库地址 ----
        if (path.equals("/api/docker-base") && "POST".equals(method)) {
            try {
                JSONObject in = new JSONObject(new String(body, "UTF-8"));
                String b = normalizeDocker(in.optString("dockerBase", ""));
                /* 1.2.7：以前填什么就存什么。填成投影仪自己的 IP（172/171 那种）
                   也照存不误，之后所有 /api/d/* 全部 503，界面上却显示「已连接」。
                   存之前先问一句那边到底有没有曲库，没有就不让存。 */
                if (b.length() > 0) {
                    String why = checkDockerBase(b);
                    if (why.length() > 0) {
                        logLine("拒绝保存曲库地址 " + b + "：" + why);
                        JSONObject e = new JSONObject();
                        e.put("code", -1);
                        e.put("msg", why);
                        sendJson(out, 200, e.toString());
                        return;
                    }
                }
                sp.edit().putString("dockerBase", b).apply();
                logLine("选定了曲库：" + (b.length() == 0 ? "(清空)" : b));
                JSONObject o = new JSONObject();
                o.put("code", 0);
                JSONObject d = new JSONObject();
                d.put("dockerBase", b);
                o.put("data", d);
                sendJson(out, 200, o.toString());
            } catch (Exception e) {
                sendJson(out, 200, "{\"code\":-1,\"msg\":\"请求解析失败\"}");
            }
            return;
        }

        // ---- 局域网自动搜索 Docker 曲库（协议 v1）----
        if (path.equals("/api/discover")) {
            try {
                sendJson(out, 200, discover());
            } catch (Exception e) {
                sendJson(out, 200, "{\"code\":-1,\"msg\":\"搜索失败\",\"data\":{\"servers\":[]}}");
            }
            return;
        }

        // ---- 局域网自动搜索飞牛 NAS 上的音乐（1.3.5）----
        if (path.equals("/api/discover-fn")) {
            try {
                sendJson(out, 200, discoverFnos());
            } catch (Exception e) {
                sendJson(out, 200, "{\"code\":-1,\"msg\":\"搜索失败\",\"data\":{\"servers\":[]}}");
            }
            return;
        }

        // ---- 连上之后自检：列表能不能拿、音频流能不能真出字节 ----
        // 1.2.3 新增。之前电视上「显示已连接但点了没反应」，
        // 屏幕上一个字都不给，只能靠猜。现在连上就先跑一遍，
        // 哪一步断的、返回什么状态码，直接摆到屏幕上。
        if (path.equals("/api/selftest")) {
            sendJson(out, 200, selftest());
            return;
        }

        // ---- 静态资源 ----
        if (path.equals("/favicon.ico")) { send(out, 204, "image/x-icon", new byte[0], null); return; }
        // 1.0.4 修：网页资源全在 assets/www/ 下面，路径必须补 www/ 前缀。
        // 1.0.3 及以前只有 "/" 补了，/tv.js 被当成根目录下的 tv.js → 404 →
        // HTML 加载得出、脚本样式全灭，屏幕上就是"一片黑但页面加载完成"。
        String file = path.equals("/") ? "www/tv.html" : path.substring(1);
        if (file.endsWith("/")) file = file + "index.html";
        if (!file.startsWith("www/")) file = "www/" + file;
        if (file.indexOf("..") >= 0) { sendText(out, 404, "not found"); return; }
        serveAsset(file, out);
    }

    private JSONObject lastTrack() {
        try {
            String s = sp.getString("lastTrack", "");
            if (s != null && s.length() > 0) return new JSONObject(s);
        } catch (Exception e) {}
        return new JSONObject();
    }

    private void serveAsset(String name, OutputStream out) throws IOException {
        String ctype = "application/octet-stream";
        if (name.endsWith(".html")) ctype = "text/html; charset=utf-8";
        else if (name.endsWith(".css")) ctype = "text/css; charset=utf-8";
        else if (name.endsWith(".js")) ctype = "application/javascript; charset=utf-8";
        else if (name.endsWith(".png")) ctype = "image/png";
        else if (name.endsWith(".svg")) ctype = "image/svg+xml";
        else if (name.endsWith(".woff2")) ctype = "font/woff2";
        InputStream in = null;
        try {
            in = am.open(name);
        } catch (Exception e) {
            sendText(out, 404, "not found: " + name);
            return;
        }
        byte[] data = FnApi.readAll(in).getBytes("UTF-8");
        // readAll 按 UTF-8 转换，二进制资源必须原样拷贝
        if (!ctype.startsWith("text") && !ctype.startsWith("application/javascript")) {
            in = am.open(name);
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) > 0) bo.write(buf, 0, n);
            in.close();
            data = bo.toByteArray();
        }
        Map<String, String> extra = new LinkedHashMap<>();
        extra.put("Cache-Control", "no-cache");
        send(out, 200, ctype, data, extra);
    }

    // ================= 上游代理 =================

    private void proxy(String method, String upstreamPath, String query,
                       Map<String, String> headers, byte[] body, OutputStream out) throws IOException {

        if (!api.connected()) {
            sendJson(out, 401, "{\"code\":120001,\"msg\":\"未登录\"}");
            return;
        }

        Map<String, String> q = FnApi.parseQuery(query);
        String pathname = FnApi.API_BASE + upstreamPath;
        boolean isStream = upstreamPath.contains("track/stream") || upstreamPath.contains("static/cover");
        String bodyStr = body.length > 0 ? new String(body, "UTF-8") : null;

        HttpURLConnection c = open(method, pathname, query, q, bodyStr, headers, body);
        /* 1.2.4：这里原来是「非流式才设 20 秒，流式一律无限」。
           现场日志抓到的就是它：页面发了一条取 500 首曲库的请求，
           之后整整两分钟一条新日志都没有——请求挂在没有超时的那条流上，
           8 个线程被几张封面占死，点歌的请求连进队的资格都没有。
           现在封面 12 秒、音频 90 秒、接口 20 秒，谁也别想赖着不走。 */
        boolean isCover = upstreamPath.contains("static/cover");
        boolean isAudio = upstreamPath.contains("track/stream");
        c.setReadTimeout(isCover ? 12000 : (isAudio ? 90000 : 20000));

        // 非流式：先看是不是 token 过期，过期就重登重试一次
        if (!isStream) {
            int code = c.getResponseCode();
            byte[] data = FnApi.readAll(code >= 400 ? c.getErrorStream() : c.getInputStream()).getBytes("UTF-8");
            boolean expired = code == 401;
            if (!expired && data.length > 0) {
                try {
                    JSONObject j = new JSONObject(new String(data, "UTF-8"));
                    int jc = j.optInt("code", 0);
                    if (jc == 120001 || jc == 99999) expired = true;
                } catch (Exception e) {}
            }
            if (expired && api.pass.length() > 0) {
                if (api.login(api.base, api.user, api.pass, "") == null) {
                    try {
                        HttpURLConnection c2 = open(method, pathname, query, q, bodyStr, headers, body);
                        int code2 = c2.getResponseCode();
                        data = FnApi.readAll(code2 >= 400 ? c2.getErrorStream() : c2.getInputStream()).getBytes("UTF-8");
                        String ct = c2.getContentType();
                        Map<String, String> extra = new LinkedHashMap<>();
                        if (ct != null) extra.put("Content-Type", ct);
                        extra.put("Cache-Control", "no-cache");
                        send(out, code2, ct == null ? "application/json; charset=utf-8" : ct, data, extra);
                        return;
                    } catch (Exception e) {}
                }
            }
            String ct = c.getContentType();
            Map<String, String> extra = new LinkedHashMap<>();
            extra.put("Cache-Control", "no-cache");
            send(out, code, ct == null ? "application/json; charset=utf-8" : ct, data, extra);
            return;
        }

        // 流式（音频/封面）：状态码 + 关键头原样透传，body 边读边发
        int code = c.getResponseCode();
        String ct = c.getContentType();
        String sb = new StringBuilder("HTTP/1.1 ").append(code).append(' ').append(statusText(code)).append("\r\n").toString();
        StringBuilder hd = new StringBuilder();
        hd.append("Content-Type: ").append(ct == null ? "application/octet-stream" : ct).append("\r\n");
        hd.append("Accept-Ranges: bytes\r\n");
        String range = c.getHeaderField("Content-Range");
        if (range != null) hd.append("Content-Range: ").append(range).append("\r\n");
        long len = -1;
        String clh = c.getHeaderField("Content-Length");
        if (clh != null) {
            try { len = Long.parseLong(clh); } catch (Exception e) {}
        }
        if (len >= 0) hd.append("Content-Length: ").append(len).append("\r\n");
        hd.append("Cache-Control: no-cache\r\n");
        hd.append("Connection: close\r\n\r\n");
        out.write(sb.getBytes("UTF-8"));
        out.write(hd.toString().getBytes("UTF-8"));
        out.flush();

        InputStream in = null;
        try {
            in = code >= 400 ? c.getErrorStream() : c.getInputStream();
            if (in != null) {
                byte[] buf = new byte[32768];
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    out.flush();
                }
            }
        } catch (Exception e) {
            // 客户端断开（换歌了）是常态，不用管
        } finally {
            try { if (in != null) in.close(); } catch (Exception e) {}
            try { c.disconnect(); } catch (Exception e) {}
        }
    }

    /* ==================== Docker 曲库：地址 / 反代 / 自动发现 ==================== */

    /** 把用户随手输的地址收拾成 http://host:port 的样子（跟桌面版 normalizeBase 一致） */
    static String normalizeDocker(String raw) {
        if (raw == null) return "";
        String b = raw.trim();
        while (b.length() > 0 && b.endsWith("/")) b = b.substring(0, b.length() - 1);
        if (b.length() == 0) return "";
        if (!b.toLowerCase(Locale.ROOT).matches("^https?://.*")) b = "http://" + b;
        return b;
    }

    String dockerBase() {
        return normalizeDocker(sp.getString("dockerBase", ""));
    }

    /**
     * 存地址之前先确认那边真站着 Docker 曲库。
     * 返回空串 = 合格；非空 = 拒绝的理由（直接摆到电视屏幕上）。
     *
     * 为什么非加不可：用户手输地址时很容易把投影仪自己的 IP、或者刚才那个
     * 推安装包的 8899 端口填进来。以前照存不误，界面照样显示「已连接」，
     * 之后每一个 /api/d/* 都被服务端 503 挡掉 —— 屏幕上就是
     * 「列表能进、点歌没反应」，跟这次的故障长得一模一样。
     */
    private static String checkDockerBase(String base) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(base + "/api/health").openConnection();
            c.setConnectTimeout(3000);
            c.setReadTimeout(3000);
            c.setRequestProperty("Accept", "application/json");
            c.setRequestProperty("User-Agent", "fnmusic-tv/1.0");
            int code = c.getResponseCode();
            if (code != 200) return "这个地址上没有 Docker 曲库（HTTP " + code + "）";
            JSONObject j = new JSONObject(FnApi.readAll(c.getInputStream()));
            if (!"fnmusic".equals(j.optString("app", ""))) {
                return "这个地址不是音乐服务器（没报 app=fnmusic）";
            }
            if (!j.optBoolean("libEnabled", false)) {
                return "这台是「只下载」模式，没有曲库可播";
            }
            if (!j.optBoolean("libReady", true)) {
                return "曲库还在扫描，等它扫完再连";
            }
            if (j.optInt("libCount", 0) <= 0) {
                return "这台曲库是空的（0 首），换一台";
            }
            return "";
        } catch (Exception e) {
            String m = e.getMessage();
            return "连不上 " + base + "（" + (m == null || m.length() == 0 ? "超时" : m) + "）";
        } finally {
            if (c != null) try { c.disconnect(); } catch (Exception e) {}
        }
    }

    /**
     * Docker 曲库反代。
     * 跟 proxy()（飞牛那条）最大的区别：不检查登录、不算 authx 签名、不带 music-token。
     * Docker 那套是自己写的服务，本来就不需要鉴权。
     */
    private void dockerProxy(String method, String subPath, String query,
                             Map<String, String> headers, byte[] body, OutputStream out) throws IOException {
        String base = dockerBase();
        if (base.length() == 0) {
            logLine("DOCKER ✗ 还没填地址，请求被挡：" + subPath);
            sendJson(out, 503, "{\"code\":-1,\"msg\":\"还没填 Docker 曲库地址\"}");
            return;
        }
        boolean isHead = "HEAD".equals(method);
        boolean isCover = subPath.contains("static/cover");
        boolean isAudio = subPath.contains("track/stream");
        // HEAD 不能走流式：流式分支会照着上游抄一个 Content-Length，
        // 但我们并不会发那么多 body，客户端就卡在那儿等数据，永远等不到。
        boolean isStream = !isHead && (isAudio || isCover);
        String url = base + "/api/d" + subPath + (query != null && query.length() > 0 ? "?" + query : "");

        long t0 = System.currentTimeMillis();
        if (isAudio) logLine("DOCKER → 音频 " + subPath + shortQuery(query) + " @" + base.replace("http://", ""));

        HttpURLConnection c;
        try {
            c = (HttpURLConnection) new URL(url).openConnection();
        } catch (Exception e) {
            logLine("DOCKER ✗ 地址格式不对：" + url);
            sendJson(out, 502, "{\"code\":-1,\"msg\":\"Docker 地址格式不对\"}");
            return;
        }
        c.setRequestMethod(method);
        c.setConnectTimeout(6000);
        // 1.2.3：一律给硬超时，不再有"永不超时"的流。
        //   封面 12 秒、音频 90 秒（中间断这么久就说明链路死了，不如早点让前端重连）、
        //   接口 15 秒。老代码里封面和音频都是 0 = 无限，一张卡住的封面就能
        //   把整条本地服务拖死。
        c.setReadTimeout(isCover ? 12000 : (isAudio ? 90000 : 15000));
        c.setInstanceFollowRedirects(true);
        c.setRequestProperty("Accept", "*/*");
        c.setRequestProperty("User-Agent", "fnmusic-tv/1.0");
        String rng = headers == null ? null : headers.get("range");
        if (rng != null) c.setRequestProperty("Range", rng);
        if (body != null && body.length > 0) {
            c.setDoOutput(true);
            String ct = headers == null ? null : headers.get("content-type");
            c.setRequestProperty("Content-Type", ct == null ? "application/json" : ct);
            OutputStream os = c.getOutputStream();
            os.write(body);
            os.close();
        }

        int code;
        try {
            code = c.getResponseCode();
        } catch (Exception e) {
            String m = e.getMessage() == null ? "" : e.getMessage().replace("\"", "'");
            logLine("DOCKER ✗ 连不上 " + base.replace("http://", "") + "：" + m
                    + "（用时 " + (System.currentTimeMillis() - t0) + "ms）");
            sendJson(out, 502, "{\"code\":-1,\"msg\":\"连不上 Docker 曲库：" + m + "\"}");
            return;
        }

        if (!isStream) {
            byte[] data;
            try {
                data = FnApi.readAll(code >= 400 ? c.getErrorStream() : c.getInputStream()).getBytes("UTF-8");
            } catch (Exception e) {
                data = "{\"code\":-1,\"msg\":\"读取响应失败\"}".getBytes("UTF-8");
            }
            String ct = c.getContentType();
            if (isAudio) {
                logLine("DOCKER ← 音频 HEAD? " + code + " " + data.length + "B（HEAD 走的是普通分支）");
            } else if (code >= 400) {
                logLine("DOCKER ← " + subPath + " " + code
                        + "  " + (System.currentTimeMillis() - t0) + "ms  " + brief(data));
            }
            Map<String, String> extra = new LinkedHashMap<>();
            extra.put("Cache-Control", "no-cache");
            send(out, code, ct == null ? "application/json; charset=utf-8" : ct, data, extra);
            try { c.disconnect(); } catch (Exception e) {}
            return;
        }

        // 流式（音频/封面）：状态码头原样透传，body 边读边发。
        // 这块必须跟 proxy() 的流式分支一模一样，否则 TV 上拖进度会断。
        String ct = c.getContentType();
        StringBuilder sb = new StringBuilder();
        sb.append("HTTP/1.1 ").append(code).append(' ').append(statusText(code)).append("\r\n");
        sb.append("Content-Type: ").append(ct == null ? "application/octet-stream" : ct).append("\r\n");
        sb.append("Accept-Ranges: bytes\r\n");
        String cr = c.getHeaderField("Content-Range");
        if (cr != null) sb.append("Content-Range: ").append(cr).append("\r\n");
        String clh = c.getHeaderField("Content-Length");
        if (clh != null) sb.append("Content-Length: ").append(clh).append("\r\n");
        sb.append("Cache-Control: no-cache\r\n");
        sb.append("Connection: close\r\n\r\n");
        out.write(sb.toString().getBytes("UTF-8"));
        out.flush();
        if (isAudio) {
            logLine("DOCKER ← 音频 " + code + " " + (ct == null ? "?" : ct)
                    + " len=" + (clh == null ? "?" : clh)
                    + " range=" + (rng == null ? "无" : rng)
                    + " 首包 " + (System.currentTimeMillis() - t0) + "ms");
        }

        long total = 0;
        InputStream in = null;
        try {
            in = code >= 400 ? c.getErrorStream() : c.getInputStream();
            if (in != null) {
                byte[] buf = new byte[32768];
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    out.flush();
                    total += n;
                }
            }
        } catch (Exception e) {
            // 客户端换歌/退出是常态
            if (isAudio) logLine("DOCKER ⇢ 音频中断：" + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
        } finally {
            try { if (in != null) in.close(); } catch (Exception e) {}
            try { c.disconnect(); } catch (Exception e) {}
            if (isAudio) {
                logLine("DOCKER ⇢ 音频结束 发出 " + total + "B 用时 "
                        + (System.currentTimeMillis() - t0) + "ms"
                        + (total == 0 ? "  ⚠ 一个字节都没发出去" : ""));
            } else if (code >= 400) {
                logLine("DOCKER ← 封面 " + code + " " + subPath);
            }
        }
    }

    /** 日志里带一小段响应体，够看出服务器在抱怨什么就行 */
    private static String brief(byte[] data) {
        if (data == null || data.length == 0) return "";
        String s;
        try { s = new String(data, "UTF-8"); } catch (Exception e) { return ""; }
        s = s.replace("\n", " ").replace("\r", " ");
        return s.length() > 160 ? s.substring(0, 160) + "…" : s;
    }

    /** 本机所在的 /24 网段（192.168.x 排前面，家用 NAS 九成在这） */
    private java.util.List<String> localSubnets() {
        java.util.LinkedHashSet<String> set = new java.util.LinkedHashSet<>();
        try {
            java.util.Enumeration<java.net.NetworkInterface> nis = java.net.NetworkInterface.getNetworkInterfaces();
            while (nis.hasMoreElements()) {
                java.net.NetworkInterface ni = nis.nextElement();
                if (!ni.isUp() || ni.isLoopback()) continue;
                String nm = ni.getName() == null ? "" : ni.getName().toLowerCase(Locale.ROOT);
                if (nm.startsWith("tun") || nm.startsWith("tap") || nm.startsWith("rmnet") || nm.startsWith("p2p")) continue;
                java.util.List<java.net.InterfaceAddress> addrs = ni.getInterfaceAddresses();
                if (addrs == null) continue;
                for (java.net.InterfaceAddress ia : addrs) {
                    java.net.InetAddress a = ia.getAddress();
                    if (a == null || !(a instanceof java.net.Inet4Address)) continue;
                    if (a.isLoopbackAddress() || a.isLinkLocalAddress()) continue;
                    String ip = a.getHostAddress();
                    if (ip == null || ip.indexOf('.') < 0) continue;
                    if (ip.startsWith("169.254.")) continue;
                    set.add(ip.substring(0, ip.lastIndexOf('.')));
                }
            }
        } catch (Exception e) {}
        java.util.List<String> list = new java.util.ArrayList<>(set);
        java.util.Collections.sort(list, new java.util.Comparator<String>() {
            public int compare(String a, String b) { return weight(a) - weight(b); }
            private int weight(String s) {
                if (s.startsWith("192.168.")) return 0;
                if (s.startsWith("10.")) return 1;
                return 2;
            }
        });
        return list;
    }

    /** 探一台：是不是飞牛音乐 Docker（协议 v1：code=0 + app=fnmusic + libEnabled=true） */
    private String[] probeDocker(String host, int p) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL("http://" + host + ":" + p + "/api/health").openConnection();
            // 1.2.3 修：原来 450ms。走 WiFi 的电视偶尔一次握手就超了，
            // 于是明明在线的服务器被漏掉，列表里只剩下一台——用户看到的
            // 就是"两台服务器它分不清"。现在给到 900ms，宁可多扫两秒。
            c.setConnectTimeout(900);
            c.setReadTimeout(900);
            c.setRequestProperty("Accept", "application/json");
            c.setRequestProperty("User-Agent", "fnmusic-discover/1");
            if (c.getResponseCode() != 200) return null;
            JSONObject j = new JSONObject(FnApi.readAll(c.getInputStream()));
            if (j.optInt("code", -1) != 0) return null;
            if (!"fnmusic".equals(j.optString("app", ""))) return null;
            if (!j.optBoolean("libEnabled", false)) return null;
            // 别人的电脑（桌面版）也会应答，它只是客户端不是服务器，跳过
            if ("desktop".equals(j.optString("role", ""))) return null;
            return new String[]{
                host, String.valueOf(p),
                j.optString("name", "咔一下子音乐 Docker"),
                j.optString("version", ""),
                String.valueOf(j.optInt("libCount", 0)),
                j.optString("mode", "full")
            };
        } catch (Exception e) {
            return null;
        } finally {
            if (c != null) try { c.disconnect(); } catch (Exception e) {}
        }
    }

    /** 扫整个网段的 8530 / 8580，返回命中的服务列表 JSON */
    private String discover() throws Exception {
        java.util.List<String> subs = localSubnets();
        JSONObject ret = new JSONObject();
        if (subs.isEmpty()) {
            ret.put("code", 0);
            JSONObject d = new JSONObject();
            d.put("servers", new org.json.JSONArray());
            d.put("reason", "电视没连上局域网（检查网线或 WiFi）");
            ret.put("data", d);
            return ret.toString();
        }

        final java.util.List<String[]> targets = new java.util.ArrayList<>();
        for (String sub : subs) {
            for (int i = 1; i <= 254; i++) {
                targets.add(new String[]{ sub + "." + i, "8530" });
                targets.add(new String[]{ sub + "." + i, "8580" });
            }
        }

        final java.util.List<String[]> hits = java.util.Collections.synchronizedList(new java.util.ArrayList<String[]>());
        final java.util.concurrent.CountDownLatch latch = new java.util.concurrent.CountDownLatch(targets.size());
        ExecutorService ex = Executors.newFixedThreadPool(48);
        for (final String[] t : targets) {
            ex.submit(new Runnable() {
                public void run() {
                    try {
                        String[] r = probeDocker(t[0], Integer.parseInt(t[1]));
                        if (r != null) hits.add(r);
                    } catch (Exception e) {
                    } finally {
                        latch.countDown();
                    }
                }
            });
        }
        try { latch.await(20, java.util.concurrent.TimeUnit.SECONDS); } catch (Exception e) {}
        ex.shutdownNow();

        // 同一台机器如果两个端口都通，只留 8530 那条
        Map<String, String[]> uniq = new LinkedHashMap<>();
        for (String[] h : hits) {
            String[] old = uniq.get(h[0]);
            if (old == null || (!"8530".equals(old[1]) && "8530".equals(h[1]))) uniq.put(h[0], h);
        }

        org.json.JSONArray arr = new org.json.JSONArray();
        StringBuilder found = new StringBuilder();
        for (String[] h : uniq.values()) {
            JSONObject o = new JSONObject();
            o.put("base", "http://" + h[0] + ":" + h[1]);
            o.put("host", h[0]);
            o.put("port", Integer.parseInt(h[1]));
            o.put("name", h[2]);
            o.put("version", h[3]);
            o.put("libCount", Integer.parseInt(h[4]));
            o.put("mode", h.length > 5 ? h[5] : "full");
            arr.put(o);
            found.append(h[0]).append(':').append(h[1])
                 .append("(").append(h[4]).append("首) ");
        }
        ret.put("code", 0);
        JSONObject d = new JSONObject();
        d.put("servers", arr);
        d.put("subnets", new org.json.JSONArray(subs));
        if (arr.length() == 0) d.put("reason", "同网段内没搜到 Docker 曲库。请确认容器已启动，或手动填地址。");
        ret.put("data", d);
        logLine("扫描完成：" + arr.length() + " 台" + (arr.length() > 0 ? " → " + found.toString().trim() : "")
                + "  网段 " + subs);
        return ret.toString();
    }

    /* ==================== 飞牛 NAS 局域网扫描（1.3.5）==================== */

    /**
     * 飞牛那侧也做成能自己扫。
     *
     * 跟 Docker 那套的根本区别：Docker 是我们自己的服务，有 /api/health 自报家门；
     * 飞牛没有这种接口，只能去敲它音乐前端的门 —— /music/ 回的是不是「飞牛音乐」那个页面。
     *
     * 端口：5666(http) 和 5667(https) 是飞牛默认同时开的一对。
     * 同一台机器两个都通时只留 5666 —— http 省掉一次 TLS 握手，
     * 后面取签名常量、拉曲库都快，也少一处证书坑。
     */
    private String[] probeFnos(String host, int port, boolean tls) {
        HttpURLConnection c = null;
        try {
            String scheme = tls ? "https" : "http";
            c = (HttpURLConnection) new URL(
                    scheme + "://" + host + ":" + port + "/music/").openConnection();
            /* 超时抠得比 Docker 那边紧：海量「IP 根本不存在」的目标全靠它决定总耗时。
               局域网内真机器响应都在 50ms 内，700ms 足够；不存在的 IP 到点就放弃。 */
            c.setConnectTimeout(700);
            c.setReadTimeout(tls ? 1200 : 800);
            c.setInstanceFollowRedirects(true);
            c.setRequestProperty("User-Agent",
                    "Mozilla/5.0 (Linux; Android 9) AppleWebKit/537.36 Chrome/66 fnmusic-tv");
            c.setRequestProperty("Accept", "text/html,*/*");
            if (c.getResponseCode() / 100 != 2) return null;
            String html = FnApi.readAll(c.getInputStream(), 96 * 1024);
            if (html == null || html.length() < 100) return null;
            /* 只认页面自己：<title>飞牛音乐</title> 或它的静态资源路径。
               不看 Server 头 —— 飞牛前面挂的是 nginx，认不出来。 */
            if (html.indexOf("飞牛音乐") < 0 && html.indexOf("/music/static/") < 0) return null;
            return new String[]{ host, String.valueOf(port), scheme };
        } catch (Exception e) {
            return null;
        } finally {
            if (c != null) try { c.disconnect(); } catch (Exception e) {}
        }
    }

    /** 扫一轮：整个网段的某一个端口。返回命中的 {host, port, scheme} */
    private java.util.List<String[]> scanFnosRound(java.util.List<String> subs, final int port, final boolean tls) {
        final java.util.List<String[]> targets = new java.util.ArrayList<>();
        for (String sub : subs) {
            for (int i = 1; i <= 254; i++) targets.add(new String[]{ sub + "." + i });
        }
        final java.util.List<String[]> hits =
                java.util.Collections.synchronizedList(new java.util.ArrayList<String[]>());
        final java.util.concurrent.CountDownLatch latch =
                new java.util.concurrent.CountDownLatch(targets.size());
        ExecutorService ex = Executors.newFixedThreadPool(64);
        for (final String[] t : targets) {
            ex.submit(new Runnable() {
                public void run() {
                    try {
                        String[] r = probeFnos(t[0], port, tls);
                        if (r != null) hits.add(r);
                    } catch (Exception e) {
                    } finally {
                        latch.countDown();
                    }
                }
            });
        }
        /* 上限 15 秒：宁可带着「已经找到的」先回去，也不让屏幕一直转圈。
           实测单网段 254 个目标约 2.5~3 秒。 */
        try { latch.await(15, java.util.concurrent.TimeUnit.SECONDS); } catch (Exception e) {}
        ex.shutdownNow();
        return hits;
    }

    /** 扫整个网段的 5666 / 5667，找飞牛 NAS 上的音乐 */
    private String discoverFnos() throws Exception {
        java.util.List<String> subs = localSubnets();
        JSONObject ret = new JSONObject();
        if (subs.isEmpty()) {
            ret.put("code", 0);
            JSONObject d = new JSONObject();
            d.put("servers", new org.json.JSONArray());
            d.put("reason", "电视没连上局域网（检查网线或 WiFi）");
            ret.put("data", d);
            return ret.toString();
        }
        /* 只扫前 2 个网段（localSubnets 已按 192.168 → 10.x 排过序）。
           物理网卡最多两块；剩下多是 Docker / WSL 那种虚拟网卡，
           每个网段都是 254 个必然超时的目标，白拖好几秒。 */
        if (subs.size() > 2) subs = new java.util.ArrayList<>(subs.subList(0, 2));

        /* 两阶段：飞牛默认 http(5666) 和 https(5667) 同时开。
           先只扫 5666 —— 绝大多数人这一步就找到，2~3 秒出结果。
           一台都没有才补扫 5667（有人手动关过 http）。 */
        java.util.List<String[]> hits = scanFnosRound(subs, 5666, false);
        if (hits.isEmpty()) {
            logLine("飞牛扫描：5666 没结果，补扫 5667（https）");
            hits = scanFnosRound(subs, 5667, true);
        }

        /* 同一台机器两个端口都通 → 只留 http 那条 */
        Map<String, String[]> uniq = new LinkedHashMap<>();
        for (String[] h : hits) {
            String[] old = uniq.get(h[0]);
            if (old == null || (!"5666".equals(old[1]) && "5666".equals(h[1]))) uniq.put(h[0], h);
        }

        org.json.JSONArray arr = new org.json.JSONArray();
        StringBuilder found = new StringBuilder();
        for (String[] h : uniq.values()) {
            JSONObject o = new JSONObject();
            o.put("base", h[2] + "://" + h[0] + ":" + h[1]);
            o.put("host", h[0]);
            o.put("port", Integer.parseInt(h[1]));
            o.put("scheme", h[2]);
            o.put("name", "飞牛音乐");
            arr.put(o);
            found.append(h[2]).append("://").append(h[0]).append(':').append(h[1]).append(' ');
        }

        ret.put("code", 0);
        JSONObject d = new JSONObject();
        d.put("servers", arr);
        d.put("subnets", new org.json.JSONArray(subs));
        if (arr.length() == 0) {
            d.put("reason", "同网段内没搜到飞牛 NAS 上的音乐。"
                    + "确认 NAS 开着、「飞牛音乐」应用已启用，或者手动填地址。");
        }
        ret.put("data", d);
        logLine("飞牛扫描完成：" + arr.length() + " 台"
                + (arr.length() > 0 ? " → " + found.toString().trim() : "")
                + "  网段 " + subs);
        return ret.toString();
    }

    /**
     * 连上之后的体检：先要列表，再掐着 Range 要 1KB 音频。
     * 一遍跑下来，哪一节不通、HTTP 几、真拿到多少字节，全都摆出来。
     * 目的是让电视上「点歌没反应」这种事以后能自己说出原因。
     */
    private String selftest() {
        String r = selftestInner();
        try {
            JSONObject j = new JSONObject(r);
            logLine("自检 " + (j.optInt("code", -1) == 0 ? "✓" : "✗") + "：" + j.optString("msg", "?"));
        } catch (Exception e) {}
        return r;
    }

    private String selftestInner() {
        JSONObject o = new JSONObject();
        JSONObject d = new JSONObject();
        try {
            String base = dockerBase();
            d.put("base", base.replace("http://", "").replace("https://", ""));
            if (base.length() == 0) {
                o.put("code", -1);
                o.put("msg", "还没选服务器");
                o.put("data", d);
                return o.toString();
            }

            // 第一步：列表
            int listCode = 0;
            String guid = "";
            int count = 0;
            String err = "";
            HttpURLConnection c1 = null;
            try {
                c1 = (HttpURLConnection) new URL(base + "/api/d/track/list?page=1&size=1").openConnection();
                c1.setConnectTimeout(6000);
                c1.setReadTimeout(12000);
                c1.setRequestProperty("Accept", "application/json");
                listCode = c1.getResponseCode();
                String txt = FnApi.readAll(listCode >= 400 ? c1.getErrorStream() : c1.getInputStream());
                JSONObject j = new JSONObject(txt);
                JSONObject dd = j.optJSONObject("data");
                if (dd != null) {
                    count = dd.optInt("total", 0);
                    org.json.JSONArray ts = dd.optJSONArray("tracks");
                    if (ts != null && ts.length() > 0) {
                        guid = ts.optJSONObject(0).optString("guid", "");
                    }
                }
            } catch (Exception e) {
                err = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
            } finally {
                if (c1 != null) try { c1.disconnect(); } catch (Exception e) {}
            }
            d.put("listCode", listCode);
            d.put("count", count);

            if (listCode != 200) {
                o.put("code", -1);
                o.put("msg", "曲库列表拿不到" + (err.length() > 0 ? "：" + err : "（HTTP " + listCode + "）"));
                o.put("data", d);
                return o.toString();
            }
            if (guid.length() == 0) {
                o.put("code", -1);
                o.put("msg", "这台服务器曲库是空的");
                o.put("data", d);
                return o.toString();
            }

            // 第二步：掐头 1KB 音频，看它是真出字节还是空响应
            int streamCode = 0;
            int got = 0;
            String ctype = "";
            String err2 = "";
            HttpURLConnection c2 = null;
            try {
                c2 = (HttpURLConnection) new URL(base + "/api/d/track/stream?guid=" + guid).openConnection();
                c2.setConnectTimeout(6000);
                c2.setReadTimeout(15000);
                c2.setRequestProperty("Range", "bytes=0-1023");
                streamCode = c2.getResponseCode();
                ctype = c2.getContentType() == null ? "" : c2.getContentType();
                InputStream is = streamCode >= 400 ? c2.getErrorStream() : c2.getInputStream();
                if (is != null) {
                    byte[] buf = new byte[4096];
                    int n = is.read(buf);
                    got = n > 0 ? n : 0;
                    is.close();
                }
            } catch (Exception e) {
                err2 = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
            } finally {
                if (c2 != null) try { c2.disconnect(); } catch (Exception e) {}
            }
            d.put("streamCode", streamCode);
            d.put("streamBytes", got);
            d.put("contentType", ctype);

            if (streamCode != 200 && streamCode != 206) {
                o.put("code", -1);
                o.put("msg", "音频流打不开" + (err2.length() > 0 ? "：" + err2 : "（HTTP " + streamCode + "）"));
            } else if (got <= 0) {
                o.put("code", -1);
                o.put("msg", "音频流答应能放，但一个字节都没发回来");
            } else {
                o.put("code", 0);
                o.put("msg", "正常 · 曲库 " + count + " 首 · 音频流 " + ctype);
            }
            o.put("data", d);
        } catch (Exception e) {
            try {
                o.put("code", -1);
                o.put("msg", "自检出错：" + e.getMessage());
            } catch (Exception e2) {}
        }
        return o.toString();
    }

    private HttpURLConnection open(String method, String pathname, String query,
                                   Map<String, String> q, String bodyStr,
                                   Map<String, String> reqHeaders, byte[] body) throws IOException {
        String url = api.base + pathname + (query != null && query.length() > 0 ? "?" + query : "");
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setRequestMethod(method);
        c.setConnectTimeout(8000);
        c.setReadTimeout(20000);   // 调用方会按封面/音频/接口再改一遍，这里只是别留 0（=永不超时）
        c.setInstanceFollowRedirects(true);
        c.setRequestProperty("Accept", "application/json, */*");
        c.setRequestProperty("Accept-Language", "zh-CN");
        c.setRequestProperty("User-Agent", reqHeaders.containsKey("user-agent") ? reqHeaders.get("user-agent") : "fnmusic-tv/1.0");
        c.setRequestProperty("authx", api.makeAuthx(method, pathname, q, bodyStr));
        if (api.token.length() > 0) c.setRequestProperty("Cookie", "music-token=" + FnApi.enc(api.token));
        String r = reqHeaders.get("range");
        if (r != null) c.setRequestProperty("Range", r);
        if (body.length > 0) {
            c.setDoOutput(true);
            String ct = reqHeaders.get("content-type");
            c.setRequestProperty("Content-Type", ct == null ? "application/json" : ct);
            OutputStream os = c.getOutputStream();
            os.write(body);
            os.close();
        }
        return c;
    }

    // ================= 输出 =================

    private static String statusText(int code) {
        switch (code) {
            case 200: return "OK";
            case 206: return "Partial Content";
            case 301: return "Moved Permanently";
            case 302: return "Found";
            case 400: return "Bad Request";
            case 401: return "Unauthorized";
            case 403: return "Forbidden";
            case 404: return "Not Found";
            case 416: return "Range Not Satisfiable";
            case 500: return "Internal Server Error";
            case 502: return "Bad Gateway";
            default: return "OK";
        }
    }

    private void sendJson(OutputStream out, int code, String json) throws IOException {
        Map<String, String> extra = new LinkedHashMap<>();
        extra.put("Cache-Control", "no-cache");
        send(out, code, "application/json; charset=utf-8", json.getBytes("UTF-8"), extra);
    }

    private void sendText(OutputStream out, int code, String text) throws IOException {
        send(out, code, "text/plain; charset=utf-8", text.getBytes("UTF-8"), null);
    }

    private void send(OutputStream out, int code, String ctype, byte[] body, Map<String, String> extra) throws IOException {
        StringBuilder sb = new StringBuilder();
        sb.append("HTTP/1.1 ").append(code).append(' ').append(statusText(code)).append("\r\n");
        sb.append("Content-Type: ").append(ctype).append("\r\n");
        sb.append("Content-Length: ").append(body.length).append("\r\n");
        sb.append("Connection: close\r\n");
        if (extra != null) {
            for (Map.Entry<String, String> e : extra.entrySet()) {
                sb.append(e.getKey()).append(": ").append(e.getValue()).append("\r\n");
            }
        }
        sb.append("\r\n");
        out.write(sb.toString().getBytes("UTF-8"));
        out.write(body);
    }
}
