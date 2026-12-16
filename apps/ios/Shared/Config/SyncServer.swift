import Foundation
import SwiftUI

nonisolated enum SyncServer {
    static let preference = "todo.sync.server"
    private static let activeKey = "todo.sync.activeServer"

    // Freeze the endpoints for the lifetime of the database and token providers.
    // Only the host app can promote a pending selection for its extensions.
    static let active = resolve(defaults: TodoConfig.sharedDefaults, isExtension: Bundle.main.bundleURL.pathExtension == "appex")

    static func resolve(defaults: UserDefaults, isExtension: Bool) -> String? {
        if !isExtension {
            defaults.set(defaults.string(forKey: preference), forKey: activeKey)
        }
        return defaults.string(forKey: activeKey).flatMap(normalize)
    }

    static func normalize(_ input: String) -> String? {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.contains("%"), !text.contains("\\"),
              var parts = URLComponents(string: text),
              parts.scheme?.lowercased() == "https", let host = parts.host, !host.isEmpty,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.path.isEmpty || parts.path == "/", (1...65535).contains(parts.port ?? 443),
              !text.trimmingCharacters(in: CharacterSet(charactersIn: "/")).hasSuffix(":")
        else { return nil }
        parts.scheme = "https"
        parts.host = host.lowercased()
        parts.path = ""
        if parts.port == 443 { parts.port = nil }
        return parts.url?.absoluteString
    }

    private final class RejectRedirects: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask,
                        willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest,
                        completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }

    private struct Health: Decodable {
        let ok: Bool
        let mode: String
    }

    static func check(_ origin: String) async throws {
        guard let url = URL(string: origin + "/health") else { throw URLError(.badURL) }
        let session = URLSession(configuration: .ephemeral, delegate: RejectRedirects(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (bytes, response) = try await session.bytes(for: URLRequest(url: url, timeoutInterval: 8))
        var data = Data()
        for try await byte in bytes {
            guard data.count < 16384 else { throw URLError(.dataLengthExceedsMaximum) }
            data.append(byte)
        }
        guard response.url == url, (response as? HTTPURLResponse)?.statusCode == 200,
              let health = try? JSONDecoder().decode(Health.self, from: data),
              health.ok, health.mode == "self-hosted"
        else { throw URLError(.badServerResponse) }
    }
}

struct SyncServerSettings: View {
    @AppStorage(SyncServer.preference, store: TodoConfig.sharedDefaults) private var saved = ""
    @State private var draft = ""
    @State private var checking = false
    @State private var error: String?
    @State private var expanded = false

    var body: some View {
        Section("同步服务") {
            DisclosureGroup(isExpanded: $expanded) {
                TextField("https://todo.example.com", text: $draft)
                    #if os(iOS)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    #endif
                    .autocorrectionDisabled()
                    .accessibilityLabel("自建服务地址")
                Text("填写可信的自建服务 HTTPS 地址，留空恢复默认。完全退出并重新打开应用后生效。各服务的数据独立保留，不会自动迁移。")
                    .font(.caption).foregroundStyle(.secondary)
                if let error { Text(error).foregroundStyle(.red) }
                Button(checking ? "正在检查…" : "检查并保存") {
                    Task { await save() }
                }
                .disabled(draft == saved)
                if !saved.isEmpty || !draft.isEmpty {
                    Button("恢复默认服务") { draft = ""; saved = ""; error = nil }
                }
            } label: {
                LabeledContent("当前服务", value: TodoConfig.apiOrigin)
            }
            .disabled(checking)
            if saved != (SyncServer.active ?? "") {
                Text("下次启动使用：\(saved.isEmpty ? "默认服务" : saved)")
                    .font(.caption)
                Button("撤销切换") { saved = SyncServer.active ?? ""; draft = saved; error = nil }
                    .disabled(checking)
            }
        }
        .onAppear { draft = saved }
    }

    private func save() async {
        error = nil
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { saved = ""; draft = ""; return }
        guard let origin = SyncServer.normalize(text) else {
            error = "请填写 HTTPS 地址，可带端口，不含路径、账号或参数。"
            return
        }
        checking = true
        defer { checking = false }
        do {
            try await SyncServer.check(origin)
            saved = origin
            draft = origin
        } catch {
            self.error = "无法确认自建服务，请检查地址、证书和 /health 响应。"
        }
    }
}
