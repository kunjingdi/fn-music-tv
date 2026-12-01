package com.junze.fntv;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.media.AudioManager;
import android.media.ToneGenerator;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.util.TypedValue;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

/**
 * TV 端外壳：一个 WebView + 遥控器按键翻译。
 *
 * 遥控器规则（默认播放态）：
 *   ← / →  上一曲 / 下一曲
 *   ↑      进曲库（进去之后方向键变成"选歌"，不再切歌）
 *   ↓      功能菜单（皮肤 / 配色 / 播放模式 / 进度）
 *   OK     播放 / 暂停
 *   音量键 系统媒体音量（页面弹一个音量条）
 *   返回   退出面板；在播放页连按两次退出应用
 *
 * 1.0.3 针对"投影仪上全黑、但按键有反应"重做了渲染：
 *   - 清单里关掉硬件加速，WebView 再显式压到软件层（电视盒子 GPU 驱动是黑屏头号原因）
 *   - 原生诊断条改成"页面自己报数"：内核版本 / CSS 变量支持 / 舞台尺寸 / 页面文字，
 *     全部走 JsBridge 回传，哪怕网页一个像素都画不出来，这条也能显示
 */
public class MainActivity extends Activity {

    private WebView web;
    private LocalServer server;
    private AudioManager am;
    private LinearLayout tip;       // 原生诊断面板：坐在 WebView 上面，证明"这一层到底能不能画"
    private TextView tipTitle;
    private TextView tipBody;
    private String page = "player";
    private long lastBack = 0;
    private long lastNav = 0;

    /* 长按左右键 = 连续快退/快进。
       判定方式：按下后先不切歌，等 450ms 还没松手才进入"连续 seek"模式；
       松手时如果从没进入过 seek，才算一次单击（上一曲/下一曲）。 */
    private final Handler uiH = new Handler(Looper.getMainLooper());
    private boolean holdFiredL = false, holdFiredR = false;
    private final Runnable holdL = new Runnable() {
        public void run() {
            holdFiredL = true;
            key("seek-back");
            uiH.postDelayed(this, 220);
        }
    };
    private final Runnable holdR = new Runnable() {
        public void run() {
            holdFiredR = true;
            key("seek-fwd");
            uiH.postDelayed(this, 220);
        }
    };
    private boolean tipPinned = false;
    /** 1.3.2：页面有没有回报过（probe 来过一次就算）。
     *  用来判断「6 秒兜底」要不要上屏 —— 页面正常就别弹那块绿布。 */
    private volatile boolean probeGot = false;
    private ToneGenerator tone;   // 按键音：遥控器没反馈很难盲操作

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);

        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (Build.VERSION.SDK_INT >= 21) {
            getWindow().setStatusBarColor(Color.TRANSPARENT);
            getWindow().setNavigationBarColor(Color.TRANSPARENT);
        }
        hideSystemUi();

        am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#081120"));
        setContentView(root);   // 先把容器挂上去，后面哪一步炸了都还能往上贴字

        // ============ 0) 局域网诊断口最先起来 ============
        try {
            server = new LocalServer(this);
            server.cmd = new LocalServer.Cmd() {
                public void run(String name, String arg) {
                    if ("reload".equals(name)) {
                        runOnUiThread(new Runnable() { public void run() { if (web != null) web.reload(); } });
                    } else if ("key".equals(name)) {
                        final String k = arg;
                        runOnUiThread(new Runnable() { public void run() { key(k); } });
                    } else if ("js".equals(name)) {
                        // 1.2.4：局域网 /act 走这条。代码是 LocalServer 拼好的白名单调用，
                        // 不接受外面传进来的任意脚本。
                        final String code = arg;
                        runOnUiThread(new Runnable() { public void run() { js(code); } });
                    } else if ("render".equals(name)) {
                        final String m = arg;
                        runOnUiThread(new Runnable() { public void run() { setRender(m); } });
                    }
                }
            };
            server.start();
            note("server up, port=" + server.getPort());
        } catch (Throwable t) {
            server = null;
            Toast.makeText(this, "本地服务没起来：" + t, Toast.LENGTH_LONG).show();
        }

        // ============ 1) WebView（失败也不许崩） ============
        try {
            web = new WebView(this);
            WebSettings st = web.getSettings();
            st.setJavaScriptEnabled(true);
            st.setDomStorageEnabled(true);
            st.setDatabaseEnabled(true);
            st.setMediaPlaybackRequiresUserGesture(false);   // 遥控器不算"用户手势"，必须放开
            st.setAllowFileAccess(false);
            st.setAllowContentAccess(false);
            st.setLoadsImagesAutomatically(true);
            st.setUseWideViewPort(true);
            st.setLoadWithOverviewMode(true);
            st.setCacheMode(WebSettings.LOAD_NO_CACHE);
            st.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);

            web.setBackgroundColor(Color.parseColor("#081120"));
            web.setWebViewClient(new WebViewClient() {
                @Override
                public boolean shouldOverrideUrlLoading(WebView v, String url) {
                    return !url.startsWith("http://127.0.0.1");
                }
                @Override
                public void onPageFinished(WebView v, String url) {
                    append("页面已加载完成");
                    // 页面脚本到底跑没跑，别靠猜：直接注入一句问它
                    try {
                        v.evaluateJavascript(
                                "(function(){var s=document.getElementById('stage');return JSON.stringify({TV:typeof window.TV,css:document.styleSheets.length,js:document.scripts.length,stageKids:s?s.children.length:-1});})()",
                                new android.webkit.ValueCallback<String>() {
                                    public void onReceiveValue(String val) {
                                        append("探测 " + String.valueOf(val).replace("\\\"", "\""));
                                    }
                                });
                    } catch (Throwable t) {
                        append("探测失败 " + t);
                    }
                }
                @Override
                public void onReceivedError(WebView v, int code, String desc, String url) {
                    appendShow("加载出错 " + code + " " + desc);
                }
            });
            web.setWebChromeClient(new WebChromeClient());
            // 1.0.5：1.0.4 已证明页面数据全对（stage 铺满、渐变生效、JS 在跑），
            // 但屏幕上一个像素都没有 → 就是合成层。压到软件层，绕开 GPU。
            web.setLayerType(View.LAYER_TYPE_SOFTWARE, null);
            web.addJavascriptInterface(new JsBridge(), "FnTV");

            root.addView(web, new FrameLayout.LayoutParams(-1, -1));
        } catch (Throwable t) {
            web = null;
            status("WebView 起不来", "异常：" + t, 0xFFFF6B6B);
        }

        // ============ 2) 原生诊断面板：最后加 = 盖在最上层 ============
        buildTip(root);
        root.addView(tip, tipParams());
        // 1.3.2：启动信息只进日志，不再开机就往屏幕上糊一块绿布。
        // 真黑屏时按「菜单」键就能拉出来，或者电脑上 curl 8646/log。
        logNote("咔一下子音乐TV " + appVersion() + " · 原生层 OK · WebView " + chromeVer()
                + " · Android " + Build.VERSION.RELEASE + " · " + screenInfo() + " · 正在加载页面…");

        if (web != null && server != null) {
            try {
                web.loadUrl("http://127.0.0.1:" + server.getPort() + "/");
            } catch (Throwable t) {
                appendShow("加载失败：" + t);
            }
        }
        Toast.makeText(this, "飞牛音乐 TV 启动中…", Toast.LENGTH_SHORT).show();

        // 6 秒后页面还没报到，才算真出事：这时候才把面板摆出来
        new android.os.Handler(getMainLooper()).postDelayed(new Runnable() {
            public void run() {
                if (probeGot || tipPinned) return;
                appendShow("6 秒仍未收到页面回报 · 按「菜单」键看自检 · 电脑上 curl 8646/log");
            }
        }, 6000);
    }


    /** 版本号只认清单里的 versionName。
     *  1.3.1：原来这里写死 "1.0.8"，页面里写死 "1.2.9"，打包脚本里又写一遍 ——
     *  三处各写各的，装完用户看到「还是 1.2.9」根本分不清到底换没换。 */
    String appVersion() {
        try {
            android.content.pm.PackageInfo pi = getPackageManager()
                    .getPackageInfo(getPackageName(), 0);
            return pi.versionName == null ? "?" : pi.versionName;
        } catch (Throwable t) {
            return "?";
        }
    }

    private void buildTip(FrameLayout root) {
        tip = new LinearLayout(this);
        tip.setOrientation(LinearLayout.VERTICAL);
        tip.setBackgroundColor(0xF0000000);
        tip.setPadding(dp(26), dp(18), dp(26), dp(20));

        tipTitle = new TextView(this);
        tipTitle.setTextColor(0xFF39FF88);
        tipTitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 19);
        tip.addView(tipTitle);

        tipBody = new TextView(this);
        tipBody.setTextColor(0xFFD8F5E4);
        tipBody.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        tipBody.setPadding(0, dp(8), 0, 0);
        tipBody.setLineSpacing(dp(3), 1f);
        tip.addView(tipBody);
        // 1.3.2：建好后先藏起来。不然不调 status 的时候，
        // 屏幕上会留一条 26dp 高的全黑透明空条压在界面顶部。
        tip.setVisibility(View.GONE);
    }

    private FrameLayout.LayoutParams tipParams() {
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(-1, -2);
        lp.leftMargin = dp(20);
        lp.rightMargin = dp(20);
        lp.topMargin = dp(16);
        lp.gravity = Gravity.TOP;
        return lp;
    }

    private int dp(int v) {
        return (int) (v * getResources().getDisplayMetrics().density + 0.5f);
    }

    /* ================== 1.3.2：提示分流 ==================
       以前启动时「页面已加载完成 / 探测 xxx / 页面 JS 已就绪 / 页面自检回报」
       会挨个往屏幕上刷，那块绿色面板从启动一直盖到界面出来之后好几秒，
       正常使用时等于每次开机都被糊一脸 —— 用户反馈「挺碍事的」。

       现在分两路：
         · logNote / append  —— 只进日志（curl 8646/log 能看），屏幕上一律不出现；
         · appendShow / status —— 真出故障才摆到屏幕上（黑屏时这是唯一的证据）。
       想看面板随时按遥控器「菜单」键，pinned 之后所有内容照样往上刷。
       ====================================================== */
    private void logNote(String line) {
        try { LocalServer.logLine("[boot] " + line); } catch (Throwable t) {}
    }

    private void status(String title, String body, int color) {
        logNote(title + " · " + String.valueOf(body).replace('\n', ' '));
        if (tip == null) return;
        tipTitle.setText(title);
        tipTitle.setTextColor(color);
        tipBody.setText(body);
        tip.setVisibility(View.VISIBLE);
    }

    /** 往诊断面板末尾追一行。默认只进日志；用户钉住面板才真的刷到屏幕上。 */
    private void append(String line) {
        logNote(line);
        if (!tipPinned) return;
        appendToPanel(line);
        autoHideTip();
    }

    /** 出故障才用的：不管用户按没按菜单键，都摆到屏幕上。 */
    private void appendShow(String line) {
        logNote(line);
        appendToPanel(line);
        autoHideTip();
    }

    private void appendToPanel(String line) {
        if (tipBody == null) return;
        String old = tipBody.getText() == null ? "" : tipBody.getText().toString();
        if (old.length() > 900) old = old.substring(old.length() - 700);
        tipBody.setText(old.length() == 0 ? line : old + "\n" + line);
        tip.setVisibility(View.VISIBLE);
    }

    /**
     * 1.2.2 修：面板一旦被 append 叫出来，以前就再也不会自己收。
     * 曲库一屏几十张封面，只要封面取不到就是几十条日志，
     * 面板会被刷满并永久盖在界面上层，遥控器也关不掉。
     * 现在统一给一个重排式的自动收起：每次追加都重置计时，最后一次之后 8 秒收。
     */
    private android.os.Handler tipHideHandler;
    private Runnable tipHideTask;

    private void autoHideTip() {
        if (tip == null) return;
        if (tipHideHandler == null) tipHideHandler = new android.os.Handler(getMainLooper());
        if (tipHideTask != null) tipHideHandler.removeCallbacks(tipHideTask);
        tipHideTask = new Runnable() {
            public void run() {
                if (!tipPinned && tip != null) tip.setVisibility(View.GONE);
            }
        };
        tipHideHandler.postDelayed(tipHideTask, 8000);
    }

    private String chromeVer() {
        try {
            if (web == null) return "无";
            String ua = web.getSettings().getUserAgentString();
            java.util.regex.Matcher m = java.util.regex.Pattern
                    .compile("Chrome/([0-9.]+)").matcher(ua == null ? "" : ua);
            if (m.find()) return m.group(1);
            return "非Chromium";
        } catch (Throwable t) {
            return "?";
        }
    }

    private String screenInfo() {
        try {
            android.util.DisplayMetrics dm = getResources().getDisplayMetrics();
            return dm.widthPixels + "x" + dm.heightPixels + "@" + dm.densityDpi + "dpi";
        } catch (Throwable t) {
            return "?";
        }
    }

    private void note(String s) {
        // 原生层说的话也进同一本日志（1.2.4）——以前只在内存里躺一行，
        // 局域网 /log 拿不到，等于白记
        try { LocalServer.logLine("[native] " + s); } catch (Throwable t) {}
        if (server != null) server.note("{\"native\":\"" + s.replace("\"", "'") + "\"}");
    }

    /** 按一下给个短促的"哒"，让手知道按到了 */
    private void click() {
        try {
            if (tone == null) tone = new ToneGenerator(AudioManager.STREAM_MUSIC, 45);
            tone.startTone(ToneGenerator.TONE_PROP_BEEP, 14);
        } catch (Throwable t) { /* 没声音也不能影响按键 */ }
    }

    private void hideSystemUi() {
        View d = getWindow().getDecorView();
        d.setSystemUiVisibility(
                View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                        | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
    }

    @Override
    public void onWindowFocusChanged(boolean has) {
        super.onWindowFocusChanged(has);
        if (has) hideSystemUi();
    }

    // ================= 遥控器 =================

    private void js(String code) {
        if (web == null) return;
        web.evaluateJavascript(code, null);
    }

    private void key(String name) {
        js("window.TV && TV.key('" + name + "')");
    }

    /** hw / sw / none —— 现场换渲染方式，黑屏时逐档试 */
    private void setRender(String mode) {
        if (web == null) return;
        if ("sw".equals(mode)) web.setLayerType(View.LAYER_TYPE_SOFTWARE, null);
        else if ("none".equals(mode)) web.setLayerType(View.LAYER_TYPE_NONE, null);
        else if ("hw".equals(mode)) web.setLayerType(View.LAYER_TYPE_HARDWARE, null);
        web.invalidate();
        Toast.makeText(this, "渲染方式：" + mode, Toast.LENGTH_SHORT).show();
    }

    @Override
    public boolean onKeyDown(int code, KeyEvent e) {
        boolean repeat = e.getRepeatCount() > 0;
        long now = System.currentTimeMillis();

        switch (code) {
            case KeyEvent.KEYCODE_DPAD_UP:
                if (repeat && now - lastNav < 120) return true;
                lastNav = now;
                click();
                key("up");
                return true;
            case KeyEvent.KEYCODE_DPAD_DOWN:
                if (repeat && now - lastNav < 120) return true;
                lastNav = now;
                click();
                key("down");
                return true;
            case KeyEvent.KEYCODE_DPAD_LEFT:
                if (repeat) return true;              // 系统重复交给自己的循环，别重复触发
                if (playerPage()) {
                    click();
                    holdFiredL = false;
                    uiH.removeCallbacks(holdL);
                    uiH.postDelayed(holdL, 450);
                    return true;
                }
                if (now - lastNav < 120) return true;
                lastNav = now;
                click();
                key("left");
                return true;
            case KeyEvent.KEYCODE_DPAD_RIGHT:
                if (repeat) return true;
                if (playerPage()) {
                    click();
                    holdFiredR = false;
                    uiH.removeCallbacks(holdR);
                    uiH.postDelayed(holdR, 450);
                    return true;
                }
                if (now - lastNav < 120) return true;
                lastNav = now;
                click();
                key("right");
                return true;
            case KeyEvent.KEYCODE_DPAD_CENTER:
            case KeyEvent.KEYCODE_ENTER:
            case KeyEvent.KEYCODE_NUMPAD_ENTER:
            case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE:
            case KeyEvent.KEYCODE_HEADSETHOOK:
                if (repeat) return true;
                click();
                key("ok");
                return true;
            case KeyEvent.KEYCODE_MEDIA_NEXT:
                key("next");
                return true;
            case KeyEvent.KEYCODE_MEDIA_PREVIOUS:
                key("prev");
                return true;
            case KeyEvent.KEYCODE_MEDIA_STOP:
                key("ok");
                return true;

            case KeyEvent.KEYCODE_MENU:
            case KeyEvent.KEYCODE_INFO:
                // 菜单键 = 钉住/收起诊断面板
                if (repeat) return true;
                tipPinned = !tipPinned;
                if (tipPinned) {
                    tip.setVisibility(View.VISIBLE);
                    // 1.3.2：原来这里是 TV.diag()，而 TV 上根本没有 diag 这个方法
                    // （只有 key('diag')）—— 等于空调用，按菜单键只会看到残留的旧内容。
                    // probe 改成静默之后这就是致命的，所以改调页面专门留的那个入口。
                    js("window.__nativeProbe && window.__nativeProbe()");
                } else {
                    tip.setVisibility(View.GONE);
                }
                return true;

            case KeyEvent.KEYCODE_VOLUME_UP:
                am.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_RAISE, 0);
                reportVolume();
                return true;
            case KeyEvent.KEYCODE_VOLUME_DOWN:
                am.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_LOWER, 0);
                reportVolume();
                return true;
            case KeyEvent.KEYCODE_VOLUME_MUTE:
                am.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_TOGGLE_MUTE, 0);
                reportVolume();
                return true;

            case KeyEvent.KEYCODE_BACK:
                if (repeat) return true;
                click();
                if (tipPinned) { tipPinned = false; tip.setVisibility(View.GONE); return true; }
                if (!"player".equals(page)) {
                    key("back");
                    return true;
                }
                if (now - lastBack < 2000) {
                    js("window.TV && TV.beforeExit && TV.beforeExit()");
                    finish();
                } else {
                    lastBack = now;
                    js("window.TV && TV.toast && TV.toast('再按一次返回退出')");
                }
                return true;
        }
        return super.onKeyDown(code, e);
    }

    /** 只有播放页才有"长按快进"；曲库/菜单里左右键还是移动焦点 */
    private boolean playerPage() {
        return "player".equals(page);
    }

    @Override
    public boolean onKeyUp(int code, KeyEvent e) {
        if (code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT) {
            boolean isL = code == KeyEvent.KEYCODE_DPAD_LEFT;
            Runnable r = isL ? holdL : holdR;
            uiH.removeCallbacks(r);
            if (!playerPage()) return true;          // 非播放页：按下时已经发过了
            boolean fired = isL ? holdFiredL : holdFiredR;
            if (isL) holdFiredL = false; else holdFiredR = false;
            if (!fired) key(isL ? "left" : "right"); // 单击：上一曲 / 下一曲
            return true;
        }
        return super.onKeyUp(code, e);
    }

    private void reportVolume() {
        int cur = am.getStreamVolume(AudioManager.STREAM_MUSIC);
        int max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
        js("window.TV && TV.vol && TV.vol(" + cur + "," + max + ")");
    }

    // ================= 页面 → 原生 =================

    /** addJavascriptInterface 走反射，类必须是 public、方法必须带 @JavascriptInterface */
    public class JsBridge {
        @JavascriptInterface
        public void page(String name) {
            page = name == null ? "player" : name;
        }

        @JavascriptInterface
        public void toast(final String msg) {
            runOnUiThread(new Runnable() {
                public void run() { Toast.makeText(MainActivity.this, msg, Toast.LENGTH_SHORT).show(); }
            });
        }

        @JavascriptInterface
        public void exit() {
            runOnUiThread(new Runnable() {
                public void run() { finish(); }
            });
        }

        @JavascriptInterface
        public void volume(final int v) {
            runOnUiThread(new Runnable() {
                public void run() {
                    am.setStreamVolume(AudioManager.STREAM_MUSIC, v, 0);
                    reportVolume();
                }
            });
        }

        @JavascriptInterface
        public void render(final String mode) {
            runOnUiThread(new Runnable() {
                public void run() { setRender(mode); }
            });
        }

        @JavascriptInterface
        public String build() { return "fntv-" + appVersion(); }

        /* ── 偏好持久化 ──────────────────────────────────────────────
           为什么不能只靠 localStorage：它按 origin（含端口）隔离，只要本机
           服务换了端口，之前存的东西就读不到了（皮肤、主题、歌词字号全丢）。
           端口已经改成固定 18080，但端口仍可能被别的应用占走，所以再存一份
           到 SharedPreferences，页面启动时优先读这里。 */
        @JavascriptInterface
        public String getPref(String key) {
            try {
                return getSharedPreferences("fntv_app", MODE_PRIVATE).getString(key, "");
            } catch (Throwable t) { return ""; }
        }

        @JavascriptInterface
        public void setPref(String key, String val) {
            try {
                getSharedPreferences("fntv_app", MODE_PRIVATE)
                        .edit().putString(key, val == null ? "" : val).apply();
            } catch (Throwable t) { }
        }

        /**
         * 页面早期的错误 / 资源 404。
         * 1.2.2 起只进 Logcat，不再贴到屏幕上 ——
         * 曲库几十张封面取不到时会疯狂刷屏，把整个界面盖住且不消失。
         * 真要看现场，按遥控器「菜单」键拉自检面板（probe），那个是主动的、会自己收。
         */
        @JavascriptInterface
        public void log(final String msg) {
            android.util.Log.i("FnTV", String.valueOf(msg));
            // 1.2.4：Logcat 只有插着线才看得到，电视上等于没有。
            // 同一个线程上顺手写进那本可以 curl 的日志里。
            try { LocalServer.logLine("[web] " + msg); } catch (Throwable t) {}
        }

        /**
         * 页面把自检结果整段送上来。
         * 1.3.2 起：默认只进日志，屏幕上一律不弹 —— 以前每次开机都糊一块绿色
         * 「页面自检回报（x.x.x）」盖在界面上，正常用是被它挡着。
         * 按遥控器「菜单」键钉住面板（tipPinned）时才照旧刷到屏幕上；
         * 黑屏时那个面板是原生控件画的，一定看得见，兜底能力没丢。
         */
        @JavascriptInterface
        public void probe(final String json) {
            probeGot = true;
            final String text = fmtJson(json);
            // 先落日志：不管屏幕上弹不弹，电脑上 curl 8646/log 都能拿到全量
            try { LocalServer.logLine("[probe] " + text.replace('\n', ' ')); } catch (Throwable t) {}
            runOnUiThread(new Runnable() {
                public void run() {
                    if (!tipPinned) return;   // 没钉住 = 用户没要，别挡着
                    status("页面自检回报（" + appVersion() + "）", text, 0xFF39FF88);
                }
            });
        }

        /** 页面 JS 跑起来了 */
        @JavascriptInterface
        public void ready() {
            logNote("页面 JS 已就绪");
            runOnUiThread(new Runnable() {
                public void run() {
                    if (!tipPinned) return;
                    appendToPanel("页面 JS 已就绪");
                    autoHideTip();
                }
            });
        }
    }

    /** 把页面送上来的 JSON 拍平成好读的多行文字 */
    private String fmtJson(String json) {
        if (json == null) return "(空)";
        StringBuilder sb = new StringBuilder();
        try {
            org.json.JSONObject o = new org.json.JSONObject(json);
            java.util.Iterator<String> it = o.keys();
            while (it.hasNext()) {
                String k = it.next();
                sb.append(k).append("：").append(String.valueOf(o.opt(k))).append('\n');
            }
        } catch (Throwable t) {
            sb.append(json);
        }
        return sb.toString().trim();
    }

    @Override
    public void onBackPressed() {
        onKeyDown(KeyEvent.KEYCODE_BACK, new KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_BACK));
    }

    @Override
    protected void onDestroy() {
        try { if (tone != null) { tone.release(); tone = null; } } catch (Exception e) {}
        try { if (server != null) server.stop(); } catch (Exception e) {}
        try { if (web != null) { web.loadUrl("about:blank"); web.destroy(); } } catch (Exception e) {}
        super.onDestroy();
    }
}
