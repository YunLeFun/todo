import SwiftUI

struct SharedHelpSheet: View {
    let isAuthenticated: Bool
    let onOpenSignIn: () -> Void
    let onOpenCreate: () -> Void
    let onOpenJoin: () -> Void

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section {
                    VStack(spacing: 10) {
                        ZStack {
                            Circle()
                                .fill(TodoColors.accent.opacity(0.14))
                                .frame(width: 54, height: 54)
                            Image(systemName: "person.2.fill")
                                .font(.title2.weight(.semibold))
                                .foregroundStyle(TodoColors.accent)
                        }

                        Text("不用学 GitHub Issue，发个链接就能一起用")
                            .font(.headline.weight(.bold))
                            .multilineTextAlignment(.center)

                        Text("把项目拆成共享清单发给朋友、同事或客户，对方打开链接或输入口令即可共同补充待办与勾选完成。")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 4)
                }
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 4, trailing: 16))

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
                    HStack(alignment: .top, spacing: 12) {
                        ZStack {
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(TodoColors.accent.opacity(0.14))
                                .frame(width: 30, height: 30)
                            Image(systemName: "person.2.badge.key.fill")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(TodoColors.accent)
                        }
                        VStack(alignment: .leading, spacing: 4) {
                            Text("拥有者与协作者权限清晰")
                                .font(.subheadline.weight(.semibold))
                            Text("所有成员都能新增、修改、完成和指派待办。普通成员默认只能删除自己创建的待办。拥有者和管理员可以删除任意待办、管理邀请和移除普通成员。仅拥有者可以授权或撤销管理员、调整清单设置和解散清单。")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(.vertical, 2)

                    HStack(alignment: .top, spacing: 12) {
                        ZStack {
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(TodoColors.inboxTeal.opacity(0.14))
                                .frame(width: 30, height: 30)
                            Image(systemName: "lock.shield.fill")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(TodoColors.inboxTeal)
                        }
                        VStack(alignment: .leading, spacing: 4) {
                            Text("个人隐私数据严格隔离")
                                .font(.subheadline.weight(.semibold))
                            Text("共享待办仅包含标题、状态、重要度、纯文本备注、截止日期、子步骤与 HTTP(S) 链接；不会混入你的「我的一天」、重复规则、本地闹钟提醒、小组件、COS 附件或 JSON 个人备份。")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(.vertical, 2)
                }

                Section {
                    if isAuthenticated {
                        Button {
                            dismiss()
                            onOpenCreate()
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "person.2.badge.plus")
                                Text("立即新建共享清单")
                            }
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(TodoColors.accent)
                        .controlSize(.large)
                        .listRowInsets(EdgeInsets(top: 10, leading: 14, bottom: 8, trailing: 14))
                        .listRowSeparator(.hidden)

                        Button {
                            dismiss()
                            onOpenJoin()
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "link.badge.plus")
                                Text("我有链接，立即加入")
                            }
                            .font(.subheadline.weight(.medium))
                            .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bordered)
                        .tint(TodoColors.accent)
                        .controlSize(.large)
                        .listRowInsets(EdgeInsets(top: 4, leading: 14, bottom: 10, trailing: 14))
                        .listRowSeparator(.hidden)
                    } else {
                        Button {
                            dismiss()
                            onOpenSignIn()
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "person.crop.circle.badge.checkmark")
                                Text("登录云乐坊账号以开启")
                            }
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(TodoColors.accent)
                        .controlSize(.large)
                        .listRowInsets(EdgeInsets(top: 10, leading: 14, bottom: 10, trailing: 14))
                        .listRowSeparator(.hidden)
                    }
                }
                .listRowBackground(Color.clear)
            }
            .listStyle(.insetGrouped)
            .navigationTitle("共享清单使用指南")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                        .fontWeight(.semibold)
                }
            }
        }
    }

    private func stepRow(number: String, title: String, detail: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Text(number)
                .font(.caption.weight(.bold))
                .foregroundStyle(.white)
                .frame(width: 22, height: 22)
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
