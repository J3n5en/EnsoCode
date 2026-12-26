import EnsoCore
import ObjectiveC
import UIKit
import UserNotifications

// 由 scripts/verify-notification-delegate.sh 以 Mac Catalyst 编译，与 App/EnsoPushManager.swift 原文件一起跑。
// 像系统那样经 ObjC selector 调代理，检查完成回调恰好一次且在主线程：
// UIKit 会在 didReceive 的完成回调里同步做状态快照，不在主线程就直接 abort。

typealias ReceiveFn = @convention(c) (
    AnyObject, Selector, UNUserNotificationCenter, UNNotificationResponse, @escaping @convention(block) () -> Void
) -> Void
typealias PresentFn = @convention(c) (
    AnyObject, Selector, UNUserNotificationCenter, UNNotification, @escaping @convention(block) (UInt) -> Void
) -> Void

final class Completions: @unchecked Sendable {
    private let lock = NSLock()
    private var onMain: [Bool] = []

    func record() {
        lock.lock()
        onMain.append(Thread.isMainThread)
        lock.unlock()
    }

    var values: [Bool] {
        lock.lock()
        defer { lock.unlock() }
        return onMain
    }
}

func makeNotification(_ userInfo: [AnyHashable: Any], category: String) -> UNNotification {
    let content = UNMutableNotificationContent()
    content.title = "harness"
    content.userInfo = userInfo
    content.categoryIdentifier = category
    let request = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
    let cls: AnyObject = UNNotification.self
    return cls.perform(NSSelectorFromString("notificationWithRequest:date:"), with: request, with: Date())!
        .takeUnretainedValue() as! UNNotification
}

func makeResponse(_ action: String, _ userInfo: [AnyHashable: Any], category: String) -> UNNotificationResponse {
    let cls: AnyObject = UNNotificationResponse.self
    return cls.perform(
        NSSelectorFromString("responseWithNotification:actionIdentifier:"),
        with: makeNotification(userInfo, category: category),
        with: action
    )!.takeUnretainedValue() as! UNNotificationResponse
}

@MainActor
func settle(_ completions: Completions) async {
    for _ in 0 ..< 200 where completions.values.isEmpty {
        try? await Task.sleep(nanoseconds: 10_000_000)
    }
    // 多等一拍，重复回调才看得到
    try? await Task.sleep(nanoseconds: 50_000_000)
}

@MainActor
final class Harness {
    private let manager = EnsoPushManager.shared
    private var failures = 0

    private func check(_ name: String, _ ok: Bool, _ detail: String) {
        print("\(ok ? "PASS" : "FAIL") \(name): \(detail)")
        if !ok { failures += 1 }
    }

    private func receive(
        _ name: String,
        action: String = UNNotificationDefaultActionIdentifier,
        category: String = "",
        userInfo: [AnyHashable: Any]
    ) async {
        let sel = NSSelectorFromString("userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:")
        let fn = unsafeBitCast(class_getMethodImplementation(EnsoPushManager.self, sel)!, to: ReceiveFn.self)
        let done = Completions()
        fn(manager, sel, .current(), makeResponse(action, userInfo, category: category)) { done.record() }
        await settle(done)
        check(name, done.values == [true], "completion onMain=\(done.values)")
    }

    private func present(_ name: String) async {
        let sel = NSSelectorFromString("userNotificationCenter:willPresentNotification:withCompletionHandler:")
        let fn = unsafeBitCast(class_getMethodImplementation(EnsoPushManager.self, sel)!, to: PresentFn.self)
        let done = Completions()
        fn(manager, sel, .current(), makeNotification(["sessionId": "s1"], category: "")) { _ in done.record() }
        await settle(done)
        check(name, done.values == [true], "completion onMain=\(done.values)")
    }

    func run() async {
        var opened: [String] = []

        await receive("冷启动：界面未就绪时点通知", userInfo: ["sessionId": "cold"])
        manager.configure(onOpenSession: { opened.append($0) })
        check("冷启动：界面就绪后补开会话", opened == ["cold"], "opened=\(opened)")

        opened = []
        await receive("已运行：点通知", userInfo: ["sessionId": "warm"])
        check("已运行：打开对应会话", opened == ["warm"], "opened=\(opened)")

        opened = []
        await receive("payload 为空", userInfo: [:])
        await receive("sessionId 为空串", userInfo: ["sessionId": ""])
        await receive("sessionId 类型不对", userInfo: ["sessionId": 42])
        await receive("划掉通知", action: UNNotificationDismissActionIdentifier, userInfo: ["sessionId": "s1"])
        check("无效 payload 不开会话", opened.isEmpty, "opened=\(opened)")

        PendingSystemActionCoordinator.shared.setDeliveryHandler { action in
            DispatchQueue.global().async {
                PendingSystemActionCoordinator.shared.acknowledge(id: action.id, ok: true)
            }
        }
        PendingSystemActionCoordinator.shared.markWebReady()
        await receive(
            "通知按钮：允许",
            action: EnsoNotificationActionIdentifiers.allow,
            category: PushNotificationKind.approvalCategoryIdentifier,
            userInfo: ["sessionId": "s1", "actionId": "a1"]
        )
        await receive(
            "通知按钮：缺 sessionId",
            action: EnsoNotificationActionIdentifiers.allow,
            category: PushNotificationKind.approvalCategoryIdentifier,
            userInfo: [:]
        )
        await present("前台收到通知")

        print(failures == 0 ? "ALL PASS" : "\(failures) FAILED")
        exit(failures == 0 ? 0 : 1)
    }
}

final class HarnessDelegate: NSObject, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        Task { @MainActor in await Harness().run() }
        return true
    }
}

setvbuf(stdout, nil, _IOLBF, 0)
UIApplicationMain(CommandLine.argc, CommandLine.unsafeArgv, nil, NSStringFromClass(HarnessDelegate.self))
