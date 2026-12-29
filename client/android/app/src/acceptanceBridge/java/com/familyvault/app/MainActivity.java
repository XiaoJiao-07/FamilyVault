package com.familyvault.app;

import android.os.Bundle;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    /**
     * 第四十六阶段补修（API 34 原生 Cookie 桥首文档偶发缺失竞态）：
     * BridgeActivity.onCreate 的顺序是 setContentView(capacitor_bridge_layout_main) → this.load()，
     * 而 load() 内部创建 Bridge 时会立即执行 webView.loadUrl(appUrl)（首个文档导航）。
     * 此前测试桥在 super.onCreate() 之后才 install，即 addJavascriptInterface 晚于首个 loadUrl；
     * 在 WebView 113（API 34 镜像）上偶发首个文档提交时未携带 JS 接口，且 SPA 全程不重建文档，
     * 导致该次运行从注册到退出期间 window.__fvNativeCookieBridge 始终不可见。
     * 这里覆写 load()：此时布局已 setContentView、WebView 已存在但尚未 loadUrl，先注册测试桥再
     * 交给 super.load()，与 Capacitor 自身 MessageHandler 的注册顺序（loadUrl 之前）保持一致。
     */
    @Override
    protected void load() {
        WebView webView = findViewById(com.getcapacitor.android.R.id.webview);
        if (webView != null) {
            AcceptanceCookieBridge.install(webView);
        }
        super.load();
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // 保底：若 Capacitor 版本调整导致 load() 阶段未取到 WebView，则在 onCreate 末尾按 WebView 实例幂等补装
        // （AcceptanceCookieBridge.install 以 WebView 实例为键防重，不会重复 addJavascriptInterface）。
        // 仅验收构建（-PfvAcceptanceCookieBridge=true）：正式构建使用 src/standardBridge 下的 MainActivity，
        // 完全不包含任何测试桥接代码。
        if (bridge != null) {
            WebView webView = bridge.getWebView();
            if (webView != null) {
                AcceptanceCookieBridge.install(webView);
            }
        }

        // 系统返回键优先回退 WebView 历史（SPA 路由页面），无历史时再交给系统退出应用。
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView webView = bridge != null ? bridge.getWebView() : null;
                if (webView != null && webView.canGoBack()) {
                    webView.goBack();
                } else {
                    setEnabled(false);
                    getOnBackPressedDispatcher().onBackPressed();
                }
            }
        });
    }
}
