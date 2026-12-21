import SwiftUI
import YunleAuth
#if os(iOS)
import YunleSupportUI
#endif

struct AccountBalancesSection: View {
    let container: TodoAppContainer

    var actionOnly = false

    var body: some View {
        let auth = container.authSnapshot
        if TodoUsageHistory.isOfficial(deployment: TodoConfig.deploymentId, origin: TodoConfig.platformApiOrigin),
           auth.status == .authenticated, let uid = auth.uid, let session = auth.sessionId,
           container.repository.activeUid == uid {
            AccountBalanceRows(container: container, uid: uid, session: session, actionOnly: actionOnly)
                .id(session + "|" + uid)
        }
    }
}

private struct AccountBalanceRows: View {
    let container: TodoAppContainer
    let uid: String
    let session: String
    let actionOnly: Bool
    @State private var presented = false
    @Environment(\.scenePhase) private var phase
    @State private var balances: YunleAccountBalances?
    @State private var failed = false
    @State private var retry = 0

    @ViewBuilder
    private var triggerButton: some View {
        if actionOnly {
            Button("查看账户余额") { presented = true }
                .buttonStyle(.borderless)
        } else {
            Button { presented = true } label: {
                HStack(spacing: 12) {
                    #if os(iOS)
                    SettingsIconBadge(
                        systemImage: "sparkles",
                        color: TodoColors.plannedPurple
                    )
                    #endif
                    Text("账户余额")
                        .foregroundStyle(.primary)
                        .fixedSize(horizontal: true, vertical: false)
                    Spacer()
                    Text("AI 点数 \(balances?.formattedPoints ?? "—") · 云币 \(balances?.coin.formatted() ?? "—")")
                        .font(.caption).foregroundStyle(.secondary)
                        .lineLimit(1).minimumScaleFactor(0.8)
                    Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                }
                .contentShape(Rectangle())
            }
            #if os(iOS)
            .foregroundStyle(.primary)
            #else
            .buttonStyle(.borderless)
            .foregroundStyle(.primary)
            #endif
        }
    }

    var body: some View {
        Group {
            if actionOnly {
                triggerButton
            } else {
                Section {
                    triggerButton
                }
            }
        }
        .accessibilityIdentifier(actionOnly ? "smart_add_balance" : "account_balance")
        .sheet(isPresented: $presented) {
            NavigationStack {
                Form {
                    Section {
                        LabeledContent("AI 点数", value: balances?.formattedPoints ?? "—")
                        LabeledContent("云币", value: balances?.coin.formatted() ?? "—")
                        if failed { Button("重试") { retry += 1 } }
                    }
                    UsageSections(container: container, uid: uid, session: session)
                    #if !os(iOS)
                    Link("查看全部账户明细 ↗", destination: YunleAccountBalances.historyURL)
                    #endif
                }
                .formStyle(.grouped)
                .navigationTitle("账户余额")
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("完成") { presented = false }
                    }
                }
            }
            #if os(macOS)
            .frame(width: 480, height: 560)
            #endif
        }
        .monospacedDigit()
        .task(id: "\(phase == .active)-\(retry)-\(actionOnly && presented)") {
            guard phase == .active, !actionOnly || presented else { return }
            failed = false
            do {
                let client = container.makeAccountClient()
                for refresh in [false, true] {
                    let token = try await container.authManager.getAccessToken(
                        forceRefresh: refresh, expectedUid: uid, expectedSessionId: session,
                        allowReauthOnFailure: false
                    )
                    try Task.checkCancellation()
                    do {
                        let result = try await client.fetchBalances(accessToken: token, expectedUID: uid)
                        guard !Task.isCancelled, container.authSnapshot.sessionId == session,
                              container.authSnapshot.uid == uid else { return }
                        balances = result
                        return
                    } catch YunleAccountDeletionError.httpError(status: 401, code: _, message: _) where !refresh {
                        continue
                    }
                }
            } catch {
                guard !Task.isCancelled else { return }
                balances = nil
                failed = true
            }
        }
    }
}

struct TodoUsageHistory {
    static func isOfficial(deployment: String, origin: String) -> Bool {
        deployment == TodoConfig.officialDeploymentId && origin == YunleAccountClient.defaultPlatformAPIOrigin
    }

    static func accepts(_ auth: AuthSnapshot, uid: String, session: String) -> Bool {
        !Task.isCancelled && auth.status == .authenticated && auth.uid == uid && auth.sessionId == session
    }

    private(set) var summary: String?
    mutating func apply(_ month: YunleAccountUsageSummary, uid: String) throws {
        guard month.uid == uid, month.business == "todo" else { throw YunleAccountDeletionError.invalidResponse }
        summary = month.aiPoints.formattedPoints
    }

    private(set) var items: [YunleUsageTransaction] = []
    private(set) var cursor: String?

    mutating func append(_ page: YunleUsageTransactionPage, uid: String) throws {
        guard page.uid == uid, page.business == "todo" else { throw YunleAccountDeletionError.invalidResponse }
        let ids = Set(items.map(\.id))
        items += page.items.filter { !ids.contains($0.id) }
        cursor = page.nextCursor
    }
}

private struct UsageSections: View {
    let container: TodoAppContainer
    let uid: String
    let session: String
    @State private var history = TodoUsageHistory()
    @State private var failure = false
    @State private var loading = true
    @State private var request = 0

    private var current: Bool {
        TodoUsageHistory.accepts(container.authSnapshot, uid: uid, session: session)
    }

    var body: some View {
        Section("本月云待办消耗") {
            LabeledContent("AI 点数", value: history.summary ?? "—")
        }
        Section("最近使用") {
            ForEach(history.items, id: \.id) { item in
                let refund = item.type == "refund"
                HStack {
                    VStack(alignment: .leading, spacing: 4) {
                        Text((item.appId == "todo-vision" ? "图片智能识别" : "文字智能识别") + (refund ? " · 退回" : ""))
                        Text(Date(timeIntervalSince1970: Double(item.createdAt) / 1000), format: .dateTime.month().day().hour().minute())
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Text((refund ? "+" : "−") + item.formattedPoints).monospacedDigit()
                }
            }
            if loading {
                ProgressView()
            } else if failure {
                Button("消耗记录加载失败，重试") { loading = true; request += 1 }
                    .accessibilityIdentifier("account_usage_retry")
            } else if history.items.isEmpty {
                Text("暂无使用记录").foregroundStyle(.secondary)
            } else if history.cursor != nil {
                Button("查看更多记录") { loading = true; request += 1 }
                    .accessibilityIdentifier("account_usage_more")
            }
        }
        .task(id: request) {
            guard loading || failure else { return }
            loading = true
            failure = false
            do {
                let client = container.makeAccountClient()
                for refresh in [false, true] {
                    let token = try await container.authManager.getAccessToken(
                        forceRefresh: refresh, expectedUid: uid, expectedSessionId: session, allowReauthOnFailure: false)
                    guard current else { return }
                    do {
                        if history.summary == nil {
                            let month = try await client.fetchUsageSummary(accessToken: token, expectedUID: uid)
                            guard current else { return }
                            try history.apply(month, uid: uid)
                        }
                        let page = try await client.listUsageTransactions(accessToken: token, expectedUID: uid, cursor: history.cursor)
                        guard current else { return }
                        try history.append(page, uid: uid)
                        break
                    } catch YunleAccountDeletionError.httpError(status: 401, code: _, message: _) where !refresh {
                        continue
                    }
                }
            } catch {
                guard current else { return }
                failure = true
            }
            loading = false
        }
    }
}
