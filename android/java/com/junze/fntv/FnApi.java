package com.junze.fntv;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Random;

/**
 * 飞牛音乐私有 API 客户端。
 *
 * 和桌面版 server.cjs 一一对应：authx 签名（前缀明文 + clientKey 与 md5 混算）、
 * music-token 会话、password-login（密码先 sha256 再提交）。
 * 全部在 Java 侧完成，网页只认 /api/p/xxx 这类同源地址。
 */
class FnApi {

    /* 签名常量：来自飞牛音乐前端。开源版本不内置，改为运行时从 assets/fn_config.json 读取，
       避免把逆向成果直接公开。构建前把 fn_config.example.json 复制成 fn_config.json 填入自己的值，
       fn_config.json 已在 .gitignore 里，不会进仓库。 */
    static String AUTHX_PREFIX = "";
    static String CLIENT_KEY = "";
    static final String API_BASE = "/music/api/v1";

    /* 1.3.4：飞牛默认同时开 http(5666) 和 https(5667)，而 https 用的是自签证书。
       不放开校验的话，用户填 https 地址必然 SSLHandshakeException →
       实测 "PKIX path building failed"，界面上就是一句「连不上」，根本查不出原因。
       这个 App 的请求全部指向局域网里的自家 NAS，不访问任何外部域名，
       所以这里统一信任自签证书：收益是 https 端口能用，代价仅限局域网内。 */
    static {
        installTrustAll();
    }

    /** 幂等：重复调用无副作用，LocalServer 启动时也会再调一次兜底 */
    static void installTrustAll() {
        try {
            javax.net.ssl.TrustManager[] tm = new javax.net.ssl.TrustManager[]{
                    new javax.net.ssl.X509TrustManager() {
                        public void checkClientTrusted(java.security.cert.X509Certificate[] c, String a) {}
                        public void checkServerTrusted(java.security.cert.X509Certificate[] c, String a) {}
                        public java.security.cert.X509Certificate[] getAcceptedIssuers() {
                            return new java.security.cert.X509Certificate[0];
                        }
                    }
            };
            javax.net.ssl.SSLContext sc = javax.net.ssl.SSLContext.getInstance("TLS");
            sc.init(null, tm, new java.security.SecureRandom());
            javax.net.ssl.HttpsURLConnection.setDefaultSSLSocketFactory(sc.getSocketFactory());
            javax.net.ssl.HttpsURLConnection.setDefaultHostnameVerifier(
                    new javax.net.ssl.HostnameVerifier() {
                        public boolean verify(String h, javax.net.ssl.SSLSession s) { return true; }
                    });
        } catch (Throwable t) {
            android.util.Log.w("FnApi", "放开自签证书校验失败：" + t.getMessage());
        }
    }

    private final SharedPreferences sp;
    private final Random rnd = new Random();

    volatile String base = "";
    volatile String token = "";
    volatile String user = "";
    volatile String pass = "";

    FnApi(Context ctx) {
        sp = ctx.getSharedPreferences("fntv", Context.MODE_PRIVATE);
        loadSignKey(ctx);
        base = sp.getString("base", "");
        user = sp.getString("user", "");
        pass = sp.getString("pass", "");
    }

    /** 从 assets/fn_config.json 读签名常量；读不到就留空，登录时会明确报错 */
    private static void loadSignKey(Context ctx) {
        if (AUTHX_PREFIX.length() > 0 && CLIENT_KEY.length() > 0) return;
        try {
            java.io.InputStream in = ctx.getAssets().open("fn_config.json");
            java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
            byte[] buf = new byte[1024];
            int n;
            while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
            in.close();
            org.json.JSONObject j = new org.json.JSONObject(bos.toString("UTF-8"));
            AUTHX_PREFIX = j.optString("authxPrefix", "");
            CLIENT_KEY = j.optString("clientKey", "");
        } catch (Exception e) {
            android.util.Log.w("FnApi", "读取 assets/fn_config.json 失败：" + e.getMessage());
        }
        /* 1.3.3：包里没带（公开版就是这种）→ 看看上次有没有从用户自己的 NAS 取到过。
           取一次就存下来，之后每次启动都不用再联网取。 */
        if (AUTHX_PREFIX.length() == 0 || CLIENT_KEY.length() == 0) {
            try {
                android.content.SharedPreferences p =
                        ctx.getSharedPreferences("fntv", Context.MODE_PRIVATE);
                String a = p.getString("authxPrefix", "");
                String c = p.getString("clientKey", "");
                if (a.length() > 0 && c.length() > 0) {
                    AUTHX_PREFIX = a;
                    CLIENT_KEY = c;
                }
            } catch (Throwable t) {}
        }
        if (AUTHX_PREFIX.length() == 0 || CLIENT_KEY.length() == 0) {
            android.util.Log.w("FnApi", "未配置签名常量，登录会失败。"
                    + "请把 fn_config.example.json 复制成 fn_config.json 并填入 authxPrefix / clientKey。");
        }
    }

    /* ================= 运行时去用户自己的 NAS 上取签名常量（1.3.3）=================
       公开版（SHARE=1 打的包）不内置这两个值 —— 它是飞牛音乐前端的逆向成果，
       不该跟着安装包流传，转发几次就等于满网都是。

       但飞牛把音乐前端整站公开挂在每台 NAS 的 /music/ 上，这两个常量就编在它的
       JS 里（一个明文、一个 ^185 异或）。所以改成：**连哪台 NAS，就去哪台把钥匙取回来**。
       用户在公开版里填自己的 IP + 账号 + 密码，App 自己把他 NAS 上的常量抓下来，
       用他自己的钥匙开他自己的门 —— 谁也没多拿到什么。

       提取规则是对着真实前端文件验过的，但飞牛改版就可能失效，所以失败要如实报错，
       不许装作没事、更不许静默卡住。
       ======================================================================== */
    private static final java.util.regex.Pattern P_JSREF =
            java.util.regex.Pattern.compile("(?:src|href)=\"(/[^\"]*?\\.js)\"");
    /** 压缩代码里的样子：[`<prefix>`,r,s,c,o,t].join(`_`) */
    private static final java.util.regex.Pattern P_PREFIX =
            java.util.regex.Pattern.compile("\\[`([^`]{12,80})`,[^\\[\\]]{0,80}?\\]\\.join\\(`_`\\)");
    /** 混淆过的 clientKey：new Uint8Array([...]) … ^185 */
    private static final java.util.regex.Pattern P_XOR =
            java.util.regex.Pattern.compile("new Uint8Array\\(\\[([0-9,\\s]+)\\]\\)([\\s\\S]{0,200}?)\\^(\\d{1,3})");
    private static final java.util.regex.Pattern P_UUID =
            java.util.regex.Pattern.compile("[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}");

    /** 现在缺不缺签名常量 */
    static synchronized boolean needSignKey() {
        return AUTHX_PREFIX.length() == 0 || CLIENT_KEY.length() == 0;
    }

    /**
     * 去 base 这台 NAS 上把签名常量取回来。
     * @return null = 取到了；否则是给人看的失败原因
     */
    static synchronized String fetchSignKeyFrom(String base) {
        String root = normalizeBase(base);
        if (root.length() == 0) return "地址是空的";
        String html;
        try {
            html = httpGetText(root + "/music/", 8000);
        } catch (Exception e) {
            return "连不上这台 NAS 的音乐页面（" + root.replace("/music/", "") + "）";
        }
        if (html == null || html.length() == 0) {
            return "这台 NAS 上没有飞牛音乐（/music/ 打不开），得先在 NAS 上装好飞牛音乐";
        }
        java.util.List<String> refs = new ArrayList<>();
        java.util.regex.Matcher m = P_JSREF.matcher(html);
        while (m.find()) {
            String u = m.group(1);
            if (!refs.contains(u)) refs.add(u);
        }
        if (refs.isEmpty()) return "音乐页面里没找到脚本，飞牛版本可能变了";
        /* 首页会列二十来个 chunk，真正编着常量的那个排在中前段。
           挨个下、命中就停，最多试 16 个，别让电视干等。 */
        int tried = 0;
        for (String u : refs) {
            if (tried++ >= 16) break;
            String js;
            try {
                js = httpGetText(root + u, 10000);
            } catch (Exception e) {
                continue;
            }
            if (js == null || js.indexOf("authx") < 0) continue;
            java.util.regex.Matcher pm = P_PREFIX.matcher(js);
            if (!pm.find()) continue;
            String prefix = pm.group(1);
            String clientKey = null;
            java.util.regex.Matcher um = P_UUID.matcher(js);
            if (um.find()) clientKey = um.group();          // 明文写的
            if (clientKey == null) {                         // 异或混淆的
                java.util.regex.Matcher xm = P_XOR.matcher(js);
                if (xm.find()) {
                    int key = Integer.parseInt(xm.group(3));
                    StringBuilder sb = new StringBuilder();
                    for (String s : xm.group(1).replace(" ", "").split(",")) {
                        if (s.length() == 0) continue;
                        sb.append((char) ((Integer.parseInt(s) ^ key) & 0xFF));
                    }
                    clientKey = sb.toString();
                }
            }
            if (clientKey == null || clientKey.length() < 8) continue;
            AUTHX_PREFIX = prefix;
            CLIENT_KEY = clientKey;
            return null;
        }
        return "没能从这台 NAS 的音乐页面里取到签名常量（飞牛版本可能变了）";
    }

    /** 取到之后存起来，下次启动直接用，不必每次开机都再下一次 */
    static void cacheSignKey(Context ctx) {
        try {
            ctx.getSharedPreferences("fntv", Context.MODE_PRIVATE).edit()
                    .putString("authxPrefix", AUTHX_PREFIX)
                    .putString("clientKey", CLIENT_KEY).apply();
        } catch (Throwable t) {}
    }

    /** 极简 GET：只用来读网页和 JS，不管 cookie / 代理 */
    private static String httpGetText(String url, int timeoutMs) throws Exception {
        java.net.HttpURLConnection c = (java.net.HttpURLConnection) new java.net.URL(url).openConnection();
        c.setConnectTimeout(timeoutMs);
        c.setReadTimeout(timeoutMs);
        c.setInstanceFollowRedirects(true);
        c.setRequestProperty("User-Agent",
                "Mozilla/5.0 (Linux; Android 9) AppleWebKit/537.36 Chrome/66.0 fnmusic-tv");
        c.setRequestProperty("Accept", "*/*");
        int code = c.getResponseCode();
        if (code / 100 != 2) return null;
        java.io.InputStream in = c.getInputStream();
        java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[16384];
        int n;
        int total = 0;
        while ((n = in.read(buf)) > 0) {
            total += n;
            if (total > 6 * 1024 * 1024) break;   // 单个 chunk 不可能这么大，防呆
            bos.write(buf, 0, n);
        }
        in.close();
        return new String(bos.toByteArray(), "UTF-8");
    }

    /** 硬盘上到底存没存密码。
     *  1.3.0：以前看的是内存里的 pass —— 可是「不记住」时内存里也留着
     *  （token 过期要自动重登），于是界面永远显示「已记住」，
     *  杀进程重开才发现要重新输。现在以 SharedPreferences 那份为准。 */
    boolean hasSaved() {
        return base.length() > 0 && user.length() > 0
                && sp.getString("pass", "").length() > 0;
    }

    /** 只动「硬盘上那份」，不碰内存里的（本次会话还要用它自动重登）。 */
    void rememberPass(boolean on) {
        if (on) {
            if (pass.length() > 0) sp.edit().putString("pass", pass).apply();
        } else {
            sp.edit().remove("pass").apply();
        }
    }

    /** 网页留空密码时用：本机存着的那一份。
     *  只认硬盘，不拿内存里的兜底 —— 用户既然把「记住密码」关了，
     *  就不能再偷偷用内存里那份把他登进去。 */
    String savedPass() {
        return sp.getString("pass", "");
    }

    String savedBase() {
        return base;
    }

    String savedUser() {
        return user;
    }

    boolean connected() {
        return token.length() > 0;
    }

    void saveCred(String b, String u, String p, boolean remember) {
        base = b;
        user = u;
        if (remember) {
            pass = p;
            sp.edit().putString("base", b).putString("user", u).putString("pass", p).apply();
        } else {
            pass = p; // 只在内存里留着，用于 token 过期后自动重登
            sp.edit().putString("base", b).putString("user", u).remove("pass").apply();
        }
    }

    void forget() {
        token = "";
        sp.edit().remove("pass").apply();
    }

    // ---------------- 加解密小工具 ----------------

    static String md5(String s) {
        return digest("MD5", s);
    }

    static String sha256hex(String s) {
        return digest("SHA-256", s);
    }

    private static String digest(String alg, String s) {
        try {
            MessageDigest md = MessageDigest.getInstance(alg);
            byte[] d = md.digest(s.getBytes("UTF-8"));
            StringBuilder sb = new StringBuilder(d.length * 2);
            for (byte b : d) {
                int v = b & 0xff;
                if (v < 16) sb.append('0');
                sb.append(Integer.toHexString(v));
            }
            return sb.toString();
        } catch (Exception e) {
            return "";
        }
    }

    static String enc(String s) {
        try {
            return URLEncoder.encode(s, "UTF-8")
                    .replace("+", "%20")
                    .replace("*", "%2A")
                    .replace("%7E", "~");
        } catch (Exception e) {
            return s;
        }
    }

    /** key 排序 + URLSearchParams 风格编码（与桌面版 canonicalQuery 一致） */
    static String canonicalQuery(Map<String, String> q) {
        if (q == null || q.isEmpty()) return "";
        List<String> keys = new ArrayList<>(q.keySet());
        Collections.sort(keys);
        StringBuilder sb = new StringBuilder();
        for (String k : keys) {
            String v = q.get(k);
            if (v == null) continue;
            if (sb.length() > 0) sb.append('&');
            sb.append(enc(k)).append('=').append(enc(v));
        }
        return sb.toString();
    }

    /** 与桌面版 hashPayload 一致：处理孤立 % 后 decode 再 md5 */
    static String hashPayload(String str) {
        if (str == null) str = "";
        String t = str.replaceAll("%(?![0-9A-Fa-f]{2})", "%25");
        try {
            return md5(URLDecoder.decode(t, "UTF-8"));
        } catch (Exception e) {
            return md5(str);
        }
    }

    String makeAuthx(String method, String pathname, Map<String, String> query, String body) {
        if (AUTHX_PREFIX.length() == 0 || CLIENT_KEY.length() == 0) {
            // 1.3.3：正常情况下连接前会先 fetchSignKeyFrom() 自动取一次，
            // 走到这里说明取也没取到 —— 别再把用户往「去改 config 文件」上引。
            throw new IllegalStateException(
                    "缺少飞牛签名密钥，而且没能从这台 NAS 上自动取到。"
                            + "先确认浏览器能打开 NAS 上的飞牛音乐（地址和端口填对了吗？）");
        }
        boolean isGet = "GET".equalsIgnoreCase(method);
        String nonce = String.valueOf(100000 + rnd.nextInt(900000));
        String ts = String.valueOf(System.currentTimeMillis());
        String payloadHash = isGet ? hashPayload(canonicalQuery(query)) : md5(body == null ? "" : body);
        String src = AUTHX_PREFIX + "_" + pathname + "_" + nonce + "_" + ts + "_" + payloadHash + "_" + CLIENT_KEY;
        return "nonce=" + nonce + "&timestamp=" + ts + "&sign=" + md5(src);
    }

    String deviceId() {
        String v = sp.getString("deviceId", "");
        if (v != null && v.matches("^[a-f0-9]{32}$")) return v;
        StringBuilder sb = new StringBuilder();
        while (sb.length() < 32) sb.append(Integer.toHexString(rnd.nextInt(16)));
        v = sb.toString();
        sp.edit().putString("deviceId", v).apply();
        return v;
    }

    static String normalizeBase(String raw) {
        String b = raw == null ? "" : raw.trim();
        while (b.endsWith("/")) b = b.substring(0, b.length() - 1);
        if (b.length() > 0 && !b.matches("(?i)^https?://.*")) b = "http://" + b;
        return b;
    }

    /* 上一次探测成功的组合，避免每次连接都白跑一遍探测 */
    private static volatile String lastRaw = "";
    private static volatile String lastBase = "";

    /**
     * 1.3.4：裸地址（只写 host:port）自动判断到底该走 http 还是 https。
     *
     * 以前一律补成 http:// —— 可 5667 是 TLS 端口，明文打过去被回 400，
     * 用户看到的就是「连不上」，其实是协议猜错了。现在：用户写明了协议就尊重他；
     * 没写就先用 http 试，不通再换 https 试一次，哪个通用哪个。
     */
    static String resolveBase(String raw) {
        installTrustAll();          // 幂等：不依赖类初始化顺序，探测 https 前必须在位
        String s = raw == null ? "" : raw.trim();
        if (s.length() == 0) return "";
        if (s.equals(lastRaw) && lastBase.length() > 0) return lastBase;

        boolean hasScheme = s.matches("(?i)^https?://.*");
        String b = normalizeBase(s);
        if (b.length() == 0) return b;

        String out;
        if (hasScheme) {
            out = b;                              // 用户写明了 http:// 或 https://
        } else if (probeProtocol(b)) {
            out = b;                              // http 能应答
        } else {
            String alt = normalizeBase("https://" + s);
            out = probeProtocol(alt) ? alt : b;   // 换 https 再试；都不通就交回 http 版让登录去报错
        }
        lastRaw = s;
        lastBase = out;
        return out;
    }

    /** 只问一句「这个协议的端口答不答应」，拿到任意状态码都算通 */
    private static boolean probeProtocol(String base) {
        java.net.HttpURLConnection c = null;
        try {
            c = (java.net.HttpURLConnection) new java.net.URL(base + "/").openConnection();
            c.setConnectTimeout(2000);
            c.setReadTimeout(2500);
            c.setInstanceFollowRedirects(false);
            c.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 9) fnmusic-tv");
            int code = c.getResponseCode();
            /* 拿 http 去打 TLS 端口会回 400 —— 这不叫通，叫协议错了 */
            if (code == 400 && base.toLowerCase().startsWith("http://")) return false;
            return code > 0;
        } catch (Throwable t) {
            return false;
        } finally {
            if (c != null) { try { c.disconnect(); } catch (Throwable t2) {} }
        }
    }

    // ---------------- 登录 ----------------

    /** 返回 null 表示成功，否则是错误文案 */
    String login(String b, String u, String p, String accessCode) {
        String pathname = API_BASE + "/user/password-login";
        try {
            JSONObject body = new JSONObject();
            body.put("username", u);
            body.put("password", sha256hex(p));
            body.put("deviceId", deviceId());
            String bodyStr = body.toString();

            HttpURLConnection c = (HttpURLConnection) new URL(b + pathname).openConnection();
            c.setRequestMethod("POST");
            c.setConnectTimeout(8000);
            c.setReadTimeout(15000);
            c.setDoOutput(true);
            c.setRequestProperty("Accept", "application/json");
            c.setRequestProperty("Accept-Language", "zh-CN");
            c.setRequestProperty("Content-Type", "application/json");
            c.setRequestProperty("User-Agent", "fnmusic-tv/1.0");
            c.setRequestProperty("authx", makeAuthx("POST", pathname, null, bodyStr));
            if (accessCode != null && accessCode.length() > 0) {
                c.setRequestProperty("x-access-code", b64(accessCode));
                c.setRequestProperty("x-access-source", "app");
            }
            OutputStream os = c.getOutputStream();
            os.write(bodyStr.getBytes("UTF-8"));
            os.close();

            int code = c.getResponseCode();
            String txt = readAll(code >= 400 ? c.getErrorStream() : c.getInputStream());
            JSONObject o = new JSONObject(txt);
            if (o.optInt("code", -1) == 0) {
                JSONObject d = o.optJSONObject("data");
                String tk = d == null ? "" : d.optString("userToken", "");
                if (tk.length() > 0) {
                    token = tk;
                    return null;
                }
            }
            String msg = o.optString("msg", "");
            if (msg.length() == 0) msg = "登录失败（HTTP " + code + "）";
            return msg;
        } catch (Exception e) {
            return "连不上 NAS：" + e.getMessage();
        }
    }

    private static String b64(String s) {
        try {
            return android.util.Base64.encodeToString(s.getBytes("UTF-8"), android.util.Base64.NO_WRAP);
        } catch (Exception e) {
            return "";
        }
    }

    static String readAll(InputStream in) {
        return readAll(in, 0);
    }

    /** 带上限的版本：扫局域网时要抓别人机器上的网页，不能让人家一个超大文件把内存吃光 */
    static String readAll(InputStream in, int maxBytes) {
        if (in == null) return "";
        try {
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) {
                bo.write(buf, 0, n);
                if (maxBytes > 0 && bo.size() >= maxBytes) break;
            }
            return new String(bo.toByteArray(), "UTF-8");
        } catch (Exception e) {
            return "";
        } finally {
            try { in.close(); } catch (Exception e) {}
        }
    }

    static Map<String, String> parseQuery(String raw) {
        Map<String, String> m = new LinkedHashMap<>();
        if (raw == null || raw.length() == 0) return m;
        for (String kv : raw.split("&")) {
            if (kv.length() == 0) continue;
            int i = kv.indexOf('=');
            try {
                if (i < 0) m.put(URLDecoder.decode(kv, "UTF-8"), "");
                else m.put(URLDecoder.decode(kv.substring(0, i), "UTF-8"),
                           URLDecoder.decode(kv.substring(i + 1), "UTF-8"));
            } catch (Exception e) { /* 坏参数直接跳过 */ }
        }
        return m;
    }

    static String buildQuery(Map<String, String> q) {
        StringBuilder sb = new StringBuilder();
        for (Iterator<Map.Entry<String, String>> it = q.entrySet().iterator(); it.hasNext(); ) {
            Map.Entry<String, String> e = it.next();
            if (sb.length() > 0) sb.append('&');
            sb.append(enc(e.getKey())).append('=').append(enc(e.getValue()));
        }
        return sb.toString();
    }
}
