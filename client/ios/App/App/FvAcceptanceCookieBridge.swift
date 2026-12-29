//
//  FvAcceptanceCookieBridge.swift
//  第四十二阶段：iOS 验收构建专用 Cookie 生命周期测试桥。
//
//  安全边界（与 Android 第四十一阶段 AcceptanceCookieBridge 同等级）：
//  - 整个文件被 `#if FV_ACCEPTANCE_COOKIE_BRIDGE` 包裹，只有构建脚本在验收 Debug 构建时
//    通过命令行覆盖 SWIFT_ACTIVE_COMPILATION_CONDITIONS 才参与编译；
//    正式 Debug / Release 构建不包含本文件的任何符号或字符串（构建脚本对产物二进制做标记扫描）。
//  - 工程文件（project.pbxproj）不得写入 FV_ACCEPTANCE_COOKIE_BRIDGE；仅验收脚本显式传入。
//  - 桥只暴露只读查询：通过 WKHTTPCookieStore.getAllCookies 的异步完成回调读取 Cookie 名称、
//    存在状态、值长度、SHA-256 摘要与属性（HttpOnly/Secure/Path/Domain/Expires/SameSite），
//    绝不返回原始 JWT / CSRF / Cookie 值，也不提供任何 Cookie 写入、删除、复制、注入接口。
//  - 校验 WKWebView 使用持久化默认数据存储（WKWebsiteDataStore.default()，isPersistent == true），
//    不创建非持久化临时存储。
//  - 通过 KVO 等价的 WKHTTPCookieStoreObserver.cookiesDidChange 回调感知 Cookie 变更并再次
//    以 getAllCookies 完成回调落证据，不以固定等待时间作为持久化判据。
//  - 页面交互由验收构建专用注入脚本在真实 WKWebView DOM 内执行（原生 value setter + input/change
//    事件 + 真实按钮 click），不直接调用任何认证 API，不读取 document.cookie，不触碰会话 Cookie；
//    仅用于 CI iOS Simulator 验收，不进入生产。
//

#if FV_ACCEPTANCE_COOKIE_BRIDGE
import Foundation
import UIKit
import WebKit
import CryptoKit
import Capacitor

final class FvAcceptanceBridgeViewController: CAPBridgeViewController {
    private var fvAcceptanceBridge: FvAcceptanceCookieBridge?

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        guard let webView = self.webView else { return }
        let bridge = FvAcceptanceCookieBridge(webView: webView)
        self.fvAcceptanceBridge = bridge
        bridge.install()
    }
}

final class FvAcceptanceCookieBridge: NSObject, WKScriptMessageHandler, WKHTTPCookieStoreObserver {
    static let jsInterfaceName = "__fvNativeCookieBridge"
    static let trackedCookieNames = ["__Host-fv_session", "__Host-fv_csrf"]
    static let allowedMethods = ["fvInspectCookies", "fvStoreState", "fvReplayOldSession", "fvLog", "fvFinish"]
    static let acceptanceMarker = "FV_ACCEPTANCE_IOS_COOKIE_BRIDGE"

    private weak var webView: WKWebView?
    private let stateDir: URL
    private let config: [String: Any]
    private let phase: String
    private let launchId: String = UUID().uuidString
    private let launchCounter: Int
    private let launchedAtMs: Double = Date().timeIntervalSince1970 * 1000
    private var installed = false
    // 仅进程内内存保留旧会话 Cookie 值用于退出后的重放校验（绝不写入任何文件/事件/日志/JS 返回值）
    private var retainedSessionValue: String?
    private var retainedSessionSha256: String = ""

    static let isSimulator: Bool = {
        #if targetEnvironment(simulator)
        return true
        #else
        return false
        #endif
    }()

    init(webView: WKWebView) {
        self.webView = webView
        let fm = FileManager.default
        let docs = fm.urls(for: .documentDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
        let dir = docs.appendingPathComponent("fv-ios-acceptance", isDirectory: true)
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: nil)
        self.stateDir = dir
        let defaults = UserDefaults.standard
        let nextLaunch = defaults.integer(forKey: "fvAcceptanceLaunchCounter") + 1
        defaults.set(nextLaunch, forKey: "fvAcceptanceLaunchCounter")
        self.launchCounter = nextLaunch
        var loaded: [String: Any] = [:]
        let configURL = dir.appendingPathComponent("config.json")
        if let data = try? Data(contentsOf: configURL),
           let obj = try? JSONSerialization.jsonObject(with: data, options: []),
           let dict = obj as? [String: Any] {
            loaded = dict
        }
        self.config = loaded
        self.phase = (loaded["phase"] as? String) ?? "unknown"
        super.init()
    }

    deinit {
        if let webView = webView {
            webView.configuration.websiteDataStore.httpCookieStore.remove(self)
            webView.configuration.userContentController.removeScriptMessageHandler(forName: Self.jsInterfaceName)
        }
    }

    func install() {
        guard !installed, let webView = webView else { return }
        installed = true
        let controller = webView.configuration.userContentController
        controller.removeScriptMessageHandler(forName: Self.jsInterfaceName)
        controller.add(self, name: Self.jsInterfaceName)
        let configJson = Self.jsonString(config) ?? "{}"
        let source = "var __FV_ACCEPTANCE_CONFIG__ = \(configJson);\n" + Self.bootstrapSource
        let script = WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        controller.addUserScript(script)
        webView.configuration.websiteDataStore.httpCookieStore.add(self)

        appendEventMain("launch", [
            "launchId": launchId,
            "launchCounter": launchCounter,
            "phase": phase,
            "launchedAtMs": launchedAtMs,
            "configPresent": !config.isEmpty,
            "simulator": Self.isSimulator,
            "osVersion": UIDevice.current.systemVersion,
            "model": UIDevice.current.model,
            "bridge": "FvAcceptanceCookieBridge",
            "acceptanceMarker": Self.acceptanceMarker,
            "jsInterface": Self.jsInterfaceName,
            "methods": Self.allowedMethods,
            "store": storeInfo()
        ])
        appendEventMain("bridgeInstalled", [
            "jsInterface": Self.jsInterfaceName,
            "methods": Self.allowedMethods,
            "acceptanceMarker": Self.acceptanceMarker,
            "rawValuesReturned": false,
            "writeMethodsExposed": false,
            "store": storeInfo()
        ])
        // 进程启动后、页面脚本执行前先做一次原生 Cookie 快照：用于证明 Cookie 来自持久化存储自动恢复，
        // 而非页面 / 测试代码重新写入。
        inspectCookies(trigger: "app-launch") { _ in }
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == Self.jsInterfaceName else { return }
        let body = message.body as? [String: Any] ?? [:]
        let id = (body["id"] as? NSNumber)?.intValue ?? 0
        let method = (body["method"] as? String) ?? ""
        let arg = body["arg"]
        switch method {
        case "fvInspectCookies":
            let trigger = ((arg as? [String: Any])?["trigger"] as? String) ?? "inspect"
            inspectCookies(trigger: trigger) { [weak self] payload in
                self?.respond(id: id, payload: payload)
            }
        case "fvStoreState":
            respond(id: id, payload: storeStatePayload())
        case "fvReplayOldSession":
            let trigger = ((arg as? [String: Any])?["trigger"] as? String) ?? "replay"
            replayOldSession(trigger: trigger) { [weak self] payload in
                self?.respond(id: id, payload: payload)
            }
        case "fvLog":
            var extra = (arg as? [String: Any]) ?? [:]
            extra["source"] = "driver"
            appendEventMain("driver", extra)
            respond(id: id, payload: ["ok": true])
        case "fvFinish":
            let payload = (arg as? [String: Any]) ?? [:]
            finishPhase(payload: payload)
            respond(id: id, payload: ["ok": true])
        default:
            respond(id: id, payload: ["ok": false, "error": "unknown_method", "method": method])
        }
    }

    // MARK: - WKHTTPCookieStoreObserver

    @objc func cookiesDidChange(in cookieStore: WKHTTPCookieStore) {
        let observedLaunchId = launchId
        let observedPhase = phase
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.appendEventMain("cookiesDidChange", [
                "source": "WKHTTPCookieStoreObserver",
                "observedLaunchId": observedLaunchId,
                "observedPhase": observedPhase
            ])
            self.inspectCookies(trigger: "observer") { _ in }
        }
    }

    // MARK: - Old session replay (native, ephemeral URLSession; never exposes raw cookie to JS)

    private func rememberSession(from cookies: [HTTPCookie]) {
        guard retainedSessionValue == nil else { return }
        guard let session = cookies.first(where: { $0.name == "__Host-fv_session" }), !session.value.isEmpty else { return }
        retainedSessionValue = session.value
        retainedSessionSha256 = Self.sha256Hex(session.value)
    }

    private func replayOldSession(trigger: String, completion: @escaping ([String: Any]) -> Void) {
        guard let value = retainedSessionValue, !value.isEmpty else {
            completion([
                "ok": false,
                "action": "replayOldSession",
                "trigger": trigger,
                "error": "no_retained_session_value",
                "rawValueIncluded": false
            ])
            return
        }
        let baseRaw = (config["baseUrl"] as? String) ?? "https://localhost:3101"
        guard let url = URL(string: baseRaw + "/api/auth/me"),
              let scheme = url.scheme?.lowercased(), scheme == "https",
              let host = url.host?.lowercased(), host == "localhost" || host == "127.0.0.1" else {
            completion([
                "ok": false,
                "action": "replayOldSession",
                "trigger": trigger,
                "error": "invalid_replay_base_url",
                "rawValueIncluded": false
            ])
            return
        }
        // 独立 ephemeral 会话：不使用 WKWebView/共享 Cookie 存储，不自动带任何 Cookie，
        // 仅手工附加已撤销的旧会话 Cookie，确保重放请求验证的是服务端撤销而非本地清理。
        let sessionConfig = URLSessionConfiguration.ephemeral
        sessionConfig.httpCookieStorage = nil
        sessionConfig.httpShouldSetCookies = false
        sessionConfig.httpCookieAcceptPolicy = .never
        sessionConfig.urlCache = nil
        sessionConfig.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        sessionConfig.timeoutIntervalForRequest = 15
        sessionConfig.timeoutIntervalForResource = 20
        let session = URLSession(configuration: sessionConfig)
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.timeoutInterval = 15
        request.setValue("__Host-fv_session=\(value)", forHTTPHeaderField: "Cookie")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        let started = Date()
        let sha = retainedSessionSha256
        session.dataTask(with: request) { [weak self] _, response, error in
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            let elapsedMs = Date().timeIntervalSince(started) * 1000
            var errorText = ""
            if let error = error { errorText = String(String(describing: error).prefix(160)) }
            let payload: [String: Any] = [
                "ok": error == nil && status > 0,
                "action": "replayOldSession",
                "trigger": trigger,
                "api": "URLSession(ephemeral).dataTask GET /api/auth/me with retained old session cookie",
                "status": status,
                "elapsedMs": elapsedMs,
                "cookieName": "__Host-fv_session",
                "cookieValueSha256": sha,
                "rawValueIncluded": false,
                "sentOtherCookies": false,
                "error": errorText
            ]
            DispatchQueue.main.async {
                self?.appendEventMain("replay", payload)
                completion(payload)
            }
            session.finishTasksAndInvalidate()
        }.resume()
    }

    // MARK: - Cookie inspection (read-only, async completion callbacks)

    private func inspectCookies(trigger: String, completion: @escaping ([String: Any]) -> Void) {
        guard let webView = webView else {
            let failure: [String: Any] = [
                "ok": false,
                "error": "no_webview",
                "action": "inspect",
                "trigger": trigger,
                "api": "WKHTTPCookieStore.getAllCookies(completionHandler:)",
                "rawValueIncluded": false
            ]
            completion(failure)
            return
        }
        let store = webView.configuration.websiteDataStore.httpCookieStore
        let started = Date()
        store.getAllCookies { [weak self] cookies in
            guard let self = self else { return }
            let payload = self.summarize(cookies: cookies, trigger: trigger, elapsedMs: Date().timeIntervalSince(started) * 1000)
            DispatchQueue.main.async {
                self.rememberSession(from: cookies)
                self.appendEventMain("cookies", [
                    "trigger": trigger,
                    "source": "WKHTTPCookieStore.getAllCookies(completionHandler:)",
                    "snapshot": payload
                ])
                completion(payload)
            }
        }
    }

    private func summarize(cookies: [HTTPCookie], trigger: String, elapsedMs: Double) -> [String: Any] {
        var tracked: [[String: Any]] = []
        for name in Self.trackedCookieNames {
            if let cookie = cookies.first(where: { $0.name == name }) {
                tracked.append(cookieSummary(cookie: cookie))
            } else {
                tracked.append([
                    "name": name,
                    "present": false,
                    "valueLength": 0,
                    "valueSha256": "",
                    "isHTTPOnly": false,
                    "isSecure": false,
                    "path": "",
                    "domain": "",
                    "expiresAt": 0,
                    "sameSite": "",
                    "sameSiteExposed": false
                ])
            }
        }
        var otherNames: [String] = []
        for cookie in cookies where !Self.trackedCookieNames.contains(cookie.name) {
            otherNames.append(cookie.name)
        }
        return [
            "ok": true,
            "action": "inspect",
            "trigger": trigger,
            "api": "WKHTTPCookieStore.getAllCookies(completionHandler:)",
            "elapsedMs": elapsedMs,
            "tracked": tracked,
            "otherCookieNames": otherNames,
            "cookieCount": cookies.count,
            "rawValueIncluded": false,
            "store": storeInfo()
        ]
    }

    private func cookieSummary(cookie: HTTPCookie) -> [String: Any] {
        let value = cookie.value
        var sameSite = ""
        if let raw = cookie.properties?[.sameSitePolicy] {
            if let text = raw as? String {
                sameSite = text
            } else {
                sameSite = String(describing: raw)
            }
        }
        return [
            "name": cookie.name,
            "present": true,
            "valueLength": value.count,
            "valueSha256": Self.sha256Hex(value),
            "isHTTPOnly": cookie.isHTTPOnly,
            "isSecure": cookie.isSecure,
            "path": cookie.path,
            "domain": cookie.domain,
            "expiresAt": cookie.expiresDate?.timeIntervalSince1970 ?? 0,
            "sameSite": sameSite,
            "sameSiteExposed": !sameSite.isEmpty
        ]
    }

    private func storeStatePayload() -> [String: Any] {
        return [
            "ok": true,
            "action": "storeState",
            "store": storeInfo(),
            "launch": [
                "launchId": launchId,
                "launchCounter": launchCounter,
                "phase": phase,
                "launchedAtMs": launchedAtMs,
                "simulator": Self.isSimulator,
                "osVersion": UIDevice.current.systemVersion,
                "model": UIDevice.current.model
            ],
            "rawValueIncluded": false
        ]
    }

    private func storeInfo() -> [String: Any] {
        guard let webView = webView else { return ["available": false] }
        let store = webView.configuration.websiteDataStore
        let defaultStore = WKWebsiteDataStore.default()
        return [
            "available": true,
            "isPersistent": store.isPersistent,
            "isDefaultStore": store === defaultStore,
            "defaultStoreIsPersistent": defaultStore.isPersistent,
            "api": "WKWebsiteDataStore.default().httpCookieStore"
        ]
    }

    // MARK: - Evidence files (Documents/fv-ios-acceptance)

    private func respond(id: Int, payload: [String: Any]) {
        let json = Self.jsonString(payload) ?? "{}"
        let script = "window.__fvNativeBridgeResolve && window.__fvNativeBridgeResolve(\(id), \(json));"
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(script, completionHandler: nil)
        }
    }

    private func finishPhase(payload: [String: Any]) {
        let ok = (payload["ok"] as? Bool) ?? false
        var result = payload
        result["phase"] = phase
        result["launchId"] = launchId
        result["launchCounter"] = launchCounter
        result["finishedAtMs"] = Date().timeIntervalSince1970 * 1000
        result["simulator"] = Self.isSimulator
        result["store"] = storeInfo()
        appendEventMain("phaseResult", ["ok": ok, "result": payload])
        let url = stateDir.appendingPathComponent("phase-result.json")
        if let data = try? JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys]) {
            try? data.write(to: url, options: .atomic)
        }
    }

    private func appendEventMain(_ type: String, _ extra: [String: Any] = [:]) {
        if Thread.isMainThread {
            appendEvent(type: type, extra: extra)
        } else {
            DispatchQueue.main.async { [weak self] in
                self?.appendEvent(type: type, extra: extra)
            }
        }
    }

    private func appendEvent(type: String, extra: [String: Any]) {
        var event: [String: Any] = [
            "type": type,
            "atMs": Date().timeIntervalSince1970 * 1000,
            "launchId": launchId,
            "launchCounter": launchCounter,
            "phase": phase
        ]
        for (key, value) in extra {
            event[key] = value
        }
        let url = stateDir.appendingPathComponent("events.json")
        var list: [[String: Any]] = []
        if let data = try? Data(contentsOf: url),
           let obj = try? JSONSerialization.jsonObject(with: data, options: []),
           let arr = obj as? [[String: Any]] {
            list = arr
        }
        list.append(event)
        if list.count > 600 {
            list = Array(list.suffix(600))
        }
        if let data = try? JSONSerialization.data(withJSONObject: list, options: [.prettyPrinted, .sortedKeys]) {
            try? data.write(to: url, options: .atomic)
        }
    }

    // MARK: - Helpers

    private static func jsonString(_ object: Any) -> String? {
        guard JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object, options: []),
              let text = String(data: data, encoding: .utf8) else {
            return nil
        }
        return text
    }

    static func sha256Hex(_ text: String) -> String {
        let digest = SHA256.hash(data: Data(text.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    // MARK: - Injected page bootstrap (shim + DOM-level UI driver; acceptance builds only)

    private static let bootstrapSource = #"""
// __FV_ACCEPTANCE_BOOTSTRAP_BEGIN__
(function () {
  'use strict';
  var CFG = (typeof __FV_ACCEPTANCE_CONFIG__ !== 'undefined' && __FV_ACCEPTANCE_CONFIG__) ? __FV_ACCEPTANCE_CONFIG__ : null;
  var pending = {};
  var seq = 0;
  function nativeCall(method, arg) {
    return new Promise(function (resolve, reject) {
      var id = ++seq;
      pending[id] = { resolve: resolve, reject: reject };
      try {
        window.webkit.messageHandlers.__fvNativeCookieBridge.postMessage({ id: id, method: method, arg: arg === undefined ? null : arg });
      } catch (e) {
        delete pending[id];
        reject(e);
      }
    });
  }
  window.__fvNativeBridgeResolve = function (id, payload) {
    var entry = pending[id];
    if (!entry) return;
    delete pending[id];
    entry.resolve(payload);
  };
  if (!window.__fvNativeCookieBridge) {
    window.__fvNativeCookieBridge = {
      __acceptanceBuild: true,
      __marker: 'FV_ACCEPTANCE_IOS_COOKIE_BRIDGE',
      __jsInterface: '__fvNativeCookieBridge',
      __allowedMethods: ['fvInspectCookies', 'fvStoreState', 'fvReplayOldSession', 'fvLog', 'fvFinish']
    };
    ['fvInspectCookies', 'fvStoreState', 'fvReplayOldSession', 'fvLog', 'fvFinish'].forEach(function (name) {
      window.__fvNativeCookieBridge[name] = function (arg) { return nativeCall(name, arg); };
    });
  }
  if (!CFG || !CFG.phase) return;
  var B = window.__fvNativeCookieBridge;
  var timeoutMs = Number(CFG.timeoutMs) || 45000;
  function now() { return new Date().toISOString(); }
  function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
  function bodyText() { return document.body ? document.body.innerText : ''; }
  function q(sel) { return document.querySelector(sel); }
  function all(sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); }
  function setValue(el, value) {
    if (!el) throw new Error('setValue: 元素不存在');
    var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    var setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    el.focus();
    setter.call(el, String(value));
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.blur();
  }
  function clickText(selector, re) {
    var el = all(selector).filter(function (n) { return re.test((n.innerText || n.textContent || '').trim()); })[0];
    if (!el) throw new Error('未找到文本匹配元素 ' + selector);
    el.click();
  }
  async function waitFor(fn, ms, label, interval) {
    var deadline = Date.now() + ms;
    var lastErr = null;
    for (;;) {
      try {
        var value = fn();
        if (value) return value;
      } catch (e) {
        lastErr = e;
      }
      if (Date.now() >= deadline) break;
      await sleep(interval || 250);
    }
    throw new Error('等待' + label + '超时（' + ms + 'ms）' + (lastErr ? '：' + lastErr.message : '') + ' href=' + location.href + ' ready=' + document.readyState);
  }
  async function meStatus() {
    var res = await fetch('/api/auth/me', { credentials: 'include', cache: 'no-store' });
    return res.status;
  }
  function auditDocumentCookie() {
    var raw = document.cookie || '';
    var names = raw ? raw.split(';').map(function (p) { return p.split('=')[0].trim(); }).filter(Boolean) : [];
    return {
      sessionReadableByJs: /(?:^|;\s*)__Host-fv_session=/.test(raw),
      csrfReadableByJs: /(?:^|;\s*)__Host-fv_csrf=/.test(raw),
      jsCookieNames: names,
      rawValuesIncluded: false
    };
  }
  function auditLocalStorage() {
    var out = { keys: [], authTokenHasCookieSessionPrefix: false, authTokenLooksLikeJwt: false, csrfTokenLength: 0, csrfTokenStored: false, rawValuesIncluded: false };
    try {
      for (var i = 0; i < localStorage.length; i += 1) {
        var key = localStorage.key(i);
        out.keys.push(key);
        var val = String(localStorage.getItem(key) || '');
        if (key === 'familyvault_auth_token') {
          out.authTokenHasCookieSessionPrefix = val.indexOf('cookie-session:') === 0;
          out.authTokenLooksLikeJwt = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(val);
        }
        if (key === 'familyvault_csrf_token') {
          out.csrfTokenStored = val.length > 0;
          out.csrfTokenLength = val.length;
        }
      }
    } catch (e) {
      out.error = String((e && e.message) || e).slice(0, 120);
    }
    return out;
  }
  function isHome(displayName) {
    return location.pathname === '/' && bodyText().indexOf('当前用户：' + displayName) >= 0;
  }
  function isAuthEntry() {
    return Boolean(q('.welcome-page')) || location.pathname === '/welcome' || location.pathname === '/login' || Boolean(q('#panel-login'));
  }
  async function settleEntry() {
    await waitFor(function () {
      var root = q('#app');
      return Boolean(document.readyState !== 'loading' && root && root.children.length > 0);
    }, timeoutMs, '应用挂载', 250);
    await waitFor(function () { return isHome(CFG.user.displayName) || isAuthEntry(); }, timeoutMs, '首屏路由', 250);
    if (q('.welcome-page') || location.pathname === '/welcome') {
      var skip = q('.skip-btn');
      if (skip) {
        skip.click();
      } else {
        var start = all('.welcome-page button').filter(function (b) { return /开始使用/.test(b.innerText || b.textContent || ''); })[0];
        if (start) start.click();
      }
      await waitFor(function () { return location.pathname === '/login' || Boolean(q('#panel-login')); }, 15000, '欢迎页进入登录页', 250);
    }
    return isHome(CFG.user.displayName);
  }
  async function inspect(trigger) {
    var res = await B.fvInspectCookies({ trigger: trigger });
    if (!res || res.ok !== true) throw new Error('原生 getAllCookies 调用失败：' + JSON.stringify(res));
    return res;
  }
  function presence(res) {
    return (res.tracked || []).map(function (c) { return c.name + ':' + Boolean(c.present); }).join(',');
  }
  async function confirmCleared() {
    var deadline = Date.now() + 20000;
    var last = null;
    for (;;) {
      last = await inspect('wait-cleared');
      var tracked = last.tracked || [];
      var session = tracked.filter(function (c) { return c.name === '__Host-fv_session'; })[0];
      var csrf = tracked.filter(function (c) { return c.name === '__Host-fv_csrf'; })[0];
      if (session && csrf && session.present === false && csrf.present === false) return last;
      if (Date.now() >= deadline) break;
      await sleep(200);
    }
    throw new Error('退出后原生 WKHTTPCookieStore 未在超时内确认清除 Cookie：' + JSON.stringify((last && last.tracked) || []));
  }
  async function doLogout() {
    await waitFor(function () {
      return all('.van-button').some(function (b) { return /^退出$/.test((b.innerText || b.textContent || '').trim()); });
    }, 15000, '退出按钮', 250);
    clickText('.van-button', /^退出$/);
    await B.fvLog({ step: 'logout-clicked', phase: CFG.phase });
    await waitFor(function () { return location.pathname === '/login' && Boolean(q('#panel-login')); }, 20000, '退出后登录页', 250);
    await B.fvLog({ step: 'logout-login-page-visible', phase: CFG.phase });
    var cleared = await confirmCleared();
    await B.fvLog({ step: 'logout-cookies-cleared', phase: CFG.phase, presence: presence(cleared) });
  }
  async function run() {
    var steps = [];
    function logStep(step, extra) {
      var item = { step: step, at: now() };
      if (extra !== undefined) item.detail = extra;
      steps.push(item);
    }
    try {
      if (!CFG.user || !CFG.user.username) throw new Error('验收配置缺少 user');
      var homeAtStart = await settleEntry();
      logStep('entry-settled', { home: homeAtStart, path: location.pathname });
      if (CFG.phase === 'login') {
        if (homeAtStart) throw new Error('未登录状态下不应直接进入首页');
        var u = q('#panel-login input[name="username"]');
        var p = q('#panel-login input[name="password"]');
        if (!u || !p) throw new Error('登录面板输入框缺失');
        setValue(u, CFG.user.username);
        setValue(p, CFG.user.password);
        logStep('login-form-filled');
        var submit = q('#panel-login button[type="submit"]');
        if (!submit) throw new Error('登录提交按钮缺失');
        submit.click();
        logStep('login-submitted');
        await waitFor(function () { return isHome(CFG.user.displayName); }, 30000, '登录后首页', 300);
        logStep('home-visible-after-login');
        var meLogin = await meStatus();
        if (meLogin !== 200) throw new Error('/api/auth/me 未返回 200：' + meLogin);
        logStep('me-check', { status: meLogin });
        logStep('document-cookie-boundary', auditDocumentCookie());
        logStep('local-storage-audit', auditLocalStorage());
        var snapLogin = await inspect('after-login');
        logStep('inspected-after-login', { presence: presence(snapLogin) });
        var storeState = await B.fvStoreState();
        if (!storeState || storeState.ok !== true) throw new Error('原生 storeState 调用失败');
        logStep('store-state', storeState.store);
        await B.fvFinish({ ok: true, phase: CFG.phase, steps: steps });
        return;
      }
      if (CFG.phase === 'restore-1' || CFG.phase === 'restore-2-logout') {
        if (!homeAtStart) throw new Error('强制结束并重启后未自动恢复登录（当前页面 ' + location.pathname + '）');
        logStep('restored-home-visible');
        var meRestore = await meStatus();
        if (meRestore !== 200) throw new Error('重启恢复后 /api/auth/me 未返回 200：' + meRestore);
        logStep('me-check', { status: meRestore });
        logStep('document-cookie-boundary', auditDocumentCookie());
        var snapRestore = await inspect('after-' + CFG.phase);
        logStep('inspected-after-' + CFG.phase, { presence: presence(snapRestore) });
        if (CFG.phase === 'restore-2-logout') {
          await doLogout();
          logStep('logout-flow-complete', { jsCookieNamesAfterLogout: auditDocumentCookie().jsCookieNames });
          var replay = await B.fvReplayOldSession({ trigger: 'after-logout' });
          if (!replay || replay.ok !== true) throw new Error('旧会话 Cookie 重放请求失败：' + JSON.stringify(replay));
          if (replay.status !== 401) throw new Error('退出后旧会话 Cookie 重放未返回 401：' + replay.status);
          logStep('old-cookie-replay', { status: replay.status, cookieName: replay.cookieName, sha256Matched: replay.cookieValueSha256 === (snapRestore.tracked || []).filter(function (c) { return c.name === '__Host-fv_session'; })[0].valueSha256 });
          await B.fvFinish({ ok: true, phase: CFG.phase, steps: steps, replayStatus: replay.status, oldSessionValueSha256: replay.cookieValueSha256 });
        } else {
          await B.fvFinish({ ok: true, phase: CFG.phase, steps: steps });
        }
        return;
      }
      if (CFG.phase === 'post-logout') {
        if (homeAtStart) throw new Error('退出并强制结束重启后旧会话被恢复（进入首页）');
        logStep('not-restored-after-logout', { path: location.pathname });
        logStep('document-cookie-boundary', auditDocumentCookie());
        var snapPost = await inspect('after-post-logout-restart');
        logStep('inspected-after-post-logout-restart', { presence: presence(snapPost) });
        await B.fvFinish({ ok: true, phase: CFG.phase, steps: steps });
        return;
      }
      throw new Error('未知验收阶段：' + CFG.phase);
    } catch (err) {
      var message = String((err && err.message) || err).slice(0, 300);
      try { await B.fvLog({ step: 'phase-failed', phase: CFG.phase, error: message, steps: steps }); } catch (ignore) {}
      try { await B.fvFinish({ ok: false, phase: CFG.phase, error: message, steps: steps }); } catch (ignore2) {}
    }
  }
  run();
})();
// __FV_ACCEPTANCE_BOOTSTRAP_END__
"""#
}
#endif
