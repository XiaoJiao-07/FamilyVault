package com.familyvault.app;

import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Collections;
import java.util.Map;
import java.util.WeakHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/**
 * 第四十一阶段补修：仅验收构建（Gradle -PfvAcceptanceCookieBridge=true）编译的 Cookie 持久化测试桥。
 *
 * 安全边界：
 * - 该源文件所在目录仅在显式传入 -PfvAcceptanceCookieBridge=true 时加入 Android 源码集；
 *   正式 Debug / Release 构建只包含 src/standardBridge 下的 MainActivity，不包含本类与任何 JS 接口。
 * - 只提供两个方法：读取 Cookie 名称/存在状态/长度/SHA-256 摘要（不含原始值），以及后台线程同步调用
 *   CookieManager.flush() 后返回执行元数据；不提供任何 Cookie 写入/删除接口，也不返回原始 JWT/CSRF。
 * - CookieManager.flush() 会阻塞调用线程直到落盘完成，绝不在 Android 主线程执行：JS 接口线程把任务提交到
 *   专用单线程执行器 "fv-cookie-io" 并等待结果，再把 JSON 字符串返回给验收脚本。
 */
public final class AcceptanceCookieBridge {

    static final String JS_INTERFACE_NAME = "__fvNativeCookieBridge";
    private static final String[] TRACKED_COOKIES = { "__Host-fv_session", "__Host-fv_csrf" };
    private static final long TASK_TIMEOUT_SECONDS = 30L;
    // 第四十六阶段补修：按 WebView 实例记录是否已注册 JS 接口（WeakHashMap 键弱引用，不阻止 WebView 回收）。
    // 旧实现使用进程级布尔 INSTALLED：Activity/WebView 重建后新实例会被误判为"已安装"而永久缺少测试桥。
    private static final Map<WebView, Boolean> INSTALLED_WEBVIEWS = Collections.synchronizedMap(new WeakHashMap<>());

    private static final ExecutorService IO_EXECUTOR = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "fv-cookie-io");
        thread.setDaemon(true);
        return thread;
    });

    // 在 UI 线程（install）捕获 CookieManager 单例与主线程 Handler，避免后台线程首次触发 WebView 初始化；
    // API 26（WebView 69）的 getCookie 在非主线程调用会返回 null，因此读取固定派发到主线程执行。
    private static volatile CookieManager cookieManager;
    private static volatile Handler mainHandler;

    private AcceptanceCookieBridge() {
    }

    /** 在 UI 线程调用：注册 JS 接口。同一 WebView 实例重复调用无副作用；新 WebView 实例会重新注册。 */
    public static void install(WebView webView) {
        if (webView == null) return;
        synchronized (INSTALLED_WEBVIEWS) {
            if (INSTALLED_WEBVIEWS.containsKey(webView)) return;
            cookieManager = CookieManager.getInstance();
            mainHandler = new Handler(Looper.getMainLooper());
            webView.addJavascriptInterface(new AcceptanceCookieBridge(), JS_INTERFACE_NAME);
            INSTALLED_WEBVIEWS.put(webView, Boolean.TRUE);
        }
    }

    /** 读取 CookieManager.getCookie(url) 中跟踪的 Cookie 名称、存在状态与 SHA-256 摘要（绝不返回原始值）。 */
    @JavascriptInterface
    public String fvInspectCookies(String url) {
        // getCookie 只做内存读取，派发到主线程以兼容 API 26 WebView 的线程亲和性（flush 仍在后台线程）
        return runOnMain(() -> inspectJson(url));
    }

    /** 在专用后台线程执行 CookieManager.flush()，阻塞直到落盘完成或失败后返回结果。 */
    @JavascriptInterface
    public String fvFlushCookies() {
        return runOnIo(() -> {
            long started = System.currentTimeMillis();
            JSONObject out = new JSONObject();
            try {
                Thread current = Thread.currentThread();
                out.put("ok", true);
                out.put("action", "flush");
                out.put("api", "CookieManager.getInstance().flush()");
                out.put("thread", current.getName());
                out.put("mainThread", current == Looper.getMainLooper().getThread());
                out.put("sdkInt", Build.VERSION.SDK_INT);
                CookieManager manager = cookieManager;
                if (manager == null) {
                    out.put("ok", false);
                    out.put("error", "not_installed");
                    out.put("elapsedMs", System.currentTimeMillis() - started);
                    return out.toString();
                }
                manager.flush();
                out.put("elapsedMs", System.currentTimeMillis() - started);
            } catch (Throwable t) {
                try {
                    out.put("ok", false);
                    out.put("error", t.getClass().getSimpleName());
                    out.put("elapsedMs", System.currentTimeMillis() - started);
                } catch (Exception ignored) {
                    // JSONObject.put 不会在 String 值下失败；保底返回
                }
            }
            return out.toString();
        });
    }

    private interface IoTask {
        String run() throws Exception;
    }

    private static String errorJson(Throwable t) {
        try {
            return new JSONObject().put("ok", false).put("error", t.getClass().getSimpleName()).toString();
        } catch (Exception ignored) {
            return "{\"ok\":false,\"error\":\"bridge\"}";
        }
    }

    // 读取类调用（getCookie）派发到主线程执行并等待结果；只做内存读取，不执行磁盘 I/O
    private static String runOnMain(IoTask task) {
        final String[] result = new String[1];
        final CountDownLatch latch = new CountDownLatch(1);
        Runnable runnable = () -> {
            try {
                result[0] = task.run();
            } catch (Throwable t) {
                result[0] = errorJson(t);
            } finally {
                latch.countDown();
            }
        };
        Handler handler = mainHandler;
        if (handler == null) return "{\"ok\":false,\"error\":\"no_main_handler\"}";
        if (Looper.myLooper() == Looper.getMainLooper()) {
            runnable.run();
        } else if (!handler.post(runnable)) {
            return "{\"ok\":false,\"error\":\"post_failed\"}";
        }
        try {
            if (!latch.await(10, TimeUnit.SECONDS)) {
                return "{\"ok\":false,\"error\":\"timeout\"}";
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return "{\"ok\":false,\"error\":\"interrupted\"}";
        }
        return result[0];
    }

    private static String runOnIo(IoTask task) {
        final String[] result = new String[1];
        final CountDownLatch latch = new CountDownLatch(1);
        try {
            IO_EXECUTOR.execute(() -> {
                try {
                    result[0] = task.run();
                } catch (Throwable t) {
                    result[0] = errorJson(t);
                } finally {
                    latch.countDown();
                }
            });
        } catch (Throwable t) {
            return "{\"ok\":false,\"error\":\"executor\"}";
        }
        try {
            if (!latch.await(TASK_TIMEOUT_SECONDS, TimeUnit.SECONDS)) {
                return "{\"ok\":false,\"error\":\"timeout\"}";
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return "{\"ok\":false,\"error\":\"interrupted\"}";
        }
        return result[0];
    }

    private static String inspectJson(String url) throws Exception {
        JSONObject out = new JSONObject();
        CookieManager manager = cookieManager;
        if (manager == null) {
            out.put("ok", false);
            out.put("error", "not_installed");
            return out.toString();
        }
        String raw = manager.getCookie(url);
        Map<String, String> parsed = new LinkedHashMap<>();
        if (raw != null && !raw.isEmpty()) {
            for (String part : raw.split(";")) {
                String item = part.trim();
                if (item.isEmpty()) continue;
                int eq = item.indexOf('=');
                if (eq <= 0) continue;
                String name = item.substring(0, eq).trim();
                String value = item.substring(eq + 1).trim();
                parsed.put(name, value);
            }
        }
        JSONArray cookies = new JSONArray();
        for (String name : TRACKED_COOKIES) {
            String value = parsed.get(name);
            boolean present = value != null && !value.isEmpty();
            JSONObject cookie = new JSONObject();
            cookie.put("name", name);
            cookie.put("present", present);
            cookie.put("valueLength", value == null ? 0 : value.length());
            cookie.put("valueSha256", value == null || value.isEmpty() ? "" : sha256Hex(value));
            cookies.put(cookie);
        }
        JSONArray others = new JSONArray();
        for (Map.Entry<String, String> entry : parsed.entrySet()) {
            boolean tracked = false;
            for (String name : TRACKED_COOKIES) {
                if (name.equals(entry.getKey())) {
                    tracked = true;
                    break;
                }
            }
            if (tracked) continue;
            JSONObject other = new JSONObject();
            other.put("name", entry.getKey());
            other.put("valueLength", entry.getValue() == null ? 0 : entry.getValue().length());
            other.put("valueSha256", entry.getValue() == null ? "" : sha256Hex(entry.getValue()));
            others.put(other);
        }
        out.put("ok", true);
        out.put("action", "inspect");
        out.put("url", url);
        out.put("cookies", cookies);
        out.put("otherCookies", others);
        out.put("rawValueIncluded", false);
        return out.toString();
    }

    static String sha256Hex(String value) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] bytes = digest.digest(value.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(bytes.length * 2);
            for (byte b : bytes) {
                String hex = Integer.toHexString(b & 0xff);
                if (hex.length() == 1) sb.append('0');
                sb.append(hex);
            }
            return sb.toString();
        } catch (Exception e) {
            return "";
        }
    }
}
