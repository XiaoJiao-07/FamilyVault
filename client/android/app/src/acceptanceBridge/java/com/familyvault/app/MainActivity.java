package com.familyvault.app;

import android.os.Bundle;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // 仅验收构建（-PfvAcceptanceCookieBridge=true）：在 WebView 首次 loadUrl 之前注册只读/落盘测试桥。
        // 正式 Debug / Release 构建使用 src/standardBridge 下的 MainActivity，完全不包含任何测试桥接代码。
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
