import SwiftUI

struct SharedHelpSheet: View {
    let isAuthenticated: Bool
    let onOpenSignIn: () -> Void
    let onOpenCreate: () -> Void
    let onOpenJoin: () -> Void

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Section("核心优势") {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("不用学 GitHub Issue，发个链接就能一起用")
                            .font(.subheadline.weight(.semibold))
                        Text("把某个项目拆成共享清单发给朋友、同事或客户，对方打开链接或在本 App 输入口令，就能一起补充待办、拆分子步骤并勾选完成。")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 2)
                }

                Section("三步开始协作") {
                    stepRow(
                        number: "1",
                        title: "创建或复制清单",
                        detail: "在总览页「共享项目清单」新建空白清单，或从个人清单带降级预览复制基础待办。"
                    )
                    stepRow(
                        number: "2",
                        title: "生成邀请链接并分享",
                        detail: "进入清单右上角「成员与邀请」，设置有效期与使用次数，生成 /join#token=... 链接并复制或直接系统分享。"
                    )
                    stepRow(
                        number: "3",
                        title: "加入后实时推进",
                        detail: "协作者点击链接或在本 App「通过链接加入」预览详情并确认加入，即可相互指派负责人与记录完成。"
                    )
                }

                Section("分工权限与隐私边界") {
                    VStack(alignment: .leading, spacing: 8) {
                        Label("拥有者与协作者权限清晰", systemImage: "person.2.badge.key")
                            .font(.caption.weight(.semibold))
                        Text("所有人均可增改待办、完成与指派负责人；删除待办仅限清单拥有者或该待办创建者；仅拥有者可重命名、管理/撤销邀请、移除成员或解散清单。")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 2)

                    VStack(alignment: .leading, spacing: 8) {
                        Label("个人隐私数据严格隔离", systemImage: "lock.shield")
                            .font(.caption.weight(.semibold))
                        Text("共享待办仅包含标题、状态、重要度、纯文本备注、截止日期、子步骤与 HTTP(S) 链接；不会混入你的「我的一天」、重复规则、本地闹钟提醒、小组件、COS 附件或 JSON 个人备份。")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 2)
                }

                Section {
                    if isAuthenticated {
                        Button {
                            dismiss()
                            onOpenCreate()
                        } label: {
                            Label("立即新建共享清单", systemImage: "person.2.badge.plus")
                                .fontWeight(.semibold)
                        }
                        Button {
                            dismiss()
                            onOpenJoin()
                        } label: {
                            Label("我有链接，立即加入", systemImage: "link.badge.plus")
                        }
                    } else {
                        Button {
                            dismiss()
                            onOpenSignIn()
                        } label: {
                            Label("登录云乐坊账号以开启", systemImage: "person.crop.circle.badge.checkmark")
                                .fontWeight(.semibold)
                        }
                    }
                }
            }
            .navigationTitle("共享清单使用指南")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                }
            }
        }
    }

    private func stepRow(number: String, title: String, detail: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Text(number)
                .font(.caption.weight(.bold))
                .foregroundStyle(.white)
                .frame(width: 20, height: 20)
                .background(TodoColors.accent, in: Circle())
            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                    .font(.subheadline.weight(.medium))
                Text(detail)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 2)
    }
}
