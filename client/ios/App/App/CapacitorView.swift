import SwiftUI
import Capacitor

public struct CapacitorView: UIViewControllerRepresentable {
    public func makeUIViewController(context: Context) -> CAPBridgeViewController {
        #if FV_ACCEPTANCE_COOKIE_BRIDGE
        // 第四十二阶段：仅验收构建（由 scripts/ios-cookie-acceptance.mjs 通过命令行
        // SWIFT_ACTIVE_COMPILATION_CONDITIONS 显式加入 FV_ACCEPTANCE_COOKIE_BRIDGE）挂载只读
        // Cookie 生命周期测试桥；正式 Debug / Release 构建走标准分支，不包含任何测试桥代码。
        return FvAcceptanceBridgeViewController()
        #else
        return CAPBridgeViewController()
        #endif
    }

    public func updateUIViewController(_ vc: CAPBridgeViewController, context: Context) {}
}
