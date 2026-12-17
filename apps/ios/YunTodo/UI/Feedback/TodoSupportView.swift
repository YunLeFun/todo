import SwiftUI
import YunleFeedback

struct TodoSupportView: View {
    let sessionId: String?
    @State private var category = "problem"
    @State private var message = ""
    @State private var diagnostics: FeedbackDiagnostics?
    @State private var guest: SupportFeedbackAccess?
    @State private var receipt: SupportFeedbackReceipt?
    @State private var attempt: SupportFeedbackSubmission?
    @State private var key = UUID().uuidString
    @State private var busy = false
    @State private var failure: String?
    @State private var opened = Date()

    private let client = SupportFeedbackClient()
    private let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "1"
    #if os(iOS)
    private let source = "todo-ios"
    #else
    private let source = "todo-macos"
    #endif

    var body: some View {
        Form {
            #if os(iOS)
            IncidentConsentSection()
            #endif
            if let receipt {
                Section("反馈已提交") {
                    Text("反馈编号 \(receipt.ticketId ?? receipt.id)").textSelection(.enabled)
                    if let url = SupportFeedbackClient.ticketURL(receipt, requiringGuestAccess: true) {
                        Link("查看反馈进度", destination: url)
                        ShareLink(item: url, label: { Text("保存私密链接") })
                        Text("请保存链接以便查看回复。任何持有链接的人都可以查看这条反馈。").font(.footnote)
                    }
                    if diagnostics != nil && !busy && receipt.ticketId != nil {
                        Button("重试发送诊断信息") { Task { await send() } }
                    }
                }
            } else {
                Section {
                    Picker("反馈类型", selection: $category) {
                        Text("遇到问题").tag("problem")
                        Text("功能建议").tag("suggestion")
                    }.onChange(of: category) { _ in diagnostics = nil }
                    TextField("请描述遇到的问题或建议（5–4000 字）", text: $message, axis: .vertical)
                        .lineLimit(4...10)
                } footer: {
                    Text("以访客身份私密提交。请勿填写密码、验证码或敏感的待办内容。")
                }
                if category == "problem" {
                    FeedbackDiagnosticsSection(appName: "云待办", snapshot: $diagnostics) {
                        var events = sessionId.map { todoFailures.events(scope: $0) } ?? []
                        events.append(.init(code: "feedback.opened", time: Int64(opened.timeIntervalSince1970 * 1000)))
                        return FeedbackDiagnostics(version: version,
                            build: Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "1",
                            events: events, allowed: ["feedback.opened", "network.request.failed"])
                    }
                }
                Button("提交反馈") { Task { await send() } }
                    .disabled(!(5...4000).contains(message.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count))
                Link("使用网页版反馈", destination: URL(string: "https://support.yunle.fun/contact?product=todo&source=\(source)")!)
            }
            if busy { ProgressView() }
            if let failure { Text(failure).foregroundStyle(.red) }
        }
        .formStyle(.grouped)
        .disabled(busy)
        .navigationTitle("问题反馈")
    }

    @MainActor private func send() async {
        guard !busy else { return }
        busy = true
        failure = nil
        defer { busy = false }
        do {
            if guest == nil { guest = try await client.connectGuest() }
            guard let guest else { return }
            if receipt == nil {
                let submission = SupportFeedbackSubmission(product: "todo", category: category, description: message,
                    context: .init(source: source, version: version))
                if attempt != submission {
                    key = UUID().uuidString
                    attempt = submission
                }
                receipt = try await client.submit(submission, key: key, access: guest)
            }
            if let snapshot = diagnostics {
                guard let id = receipt?.ticketId else {
                    failure = "未取得工单编号，诊断信息未发送。"
                    return
                }
                try await client.attach(snapshot, ticketID: id, access: guest)
                diagnostics = nil
            }
        } catch {
            failure = receipt == nil ? "提交失败，请重试或使用网页版反馈。" : "反馈已收到，诊断信息发送失败。"
        }
    }
}
