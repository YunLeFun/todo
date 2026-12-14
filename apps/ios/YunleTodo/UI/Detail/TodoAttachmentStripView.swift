import ImageIO
import SwiftUI
#if os(iOS)
import UIKit
#elseif os(macOS)
import AppKit
#endif

struct TodoAttachmentStripView: View {
    let task: TodoTaskItem
    let isAuthenticated: Bool
    let attachmentsEnabled: Bool
    @Bindable var attachmentManager: TodoAttachmentManager
    let onDelete: (TodoCloudAttachment) async -> Void

    @State private var previewTarget: PreviewTarget?
    @State private var pendingDeleteAttachment: TodoCloudAttachment?

    private struct PreviewTarget: Identifiable {
        let attachment: TodoCloudAttachment
        let fileURL: URL
        var id: String { attachment.id }
    }

    var body: some View {
        let attachments = task.value.attachments
        let isUploading = attachmentManager.uploadingTaskIds.contains(task.id.lowercased())

        VStack(alignment: .leading, spacing: 10) {
            if !isAuthenticated {
                Text("登录后可将图片附件加密保存至云端并在多端查看。")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else if !attachmentsEnabled && attachments.isEmpty {
                Text("当前服务端尚未启用云端图片附件。")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            if isUploading {
                HStack(spacing: 8) {
                    ProgressView()
                        .controlSize(.small)
                    Text("正在加密校验并上传图片…")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            if let error = attachmentManager.lastError, !error.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(TodoColors.overdueRed)
                    Text(error)
                        .font(.caption)
                        .foregroundStyle(TodoColors.overdueRed)
                    Spacer()
                    Button("关闭") {
                        attachmentManager.lastError = nil
                    }
                    .buttonStyle(.borderless)
                    .font(.caption)
                }
            }

            if !attachments.isEmpty {
                LazyVGrid(
                    columns: [GridItem(.adaptive(minimum: 84, maximum: 112), spacing: 8)],
                    spacing: 8
                ) {
                    ForEach(attachments) { attachment in
                        AttachmentThumbnailTile(
                            attachment: attachment,
                            attachmentManager: attachmentManager,
                            isDeleting: attachmentManager.deletingAttachmentIds.contains(attachment.id),
                            onTapPreview: { url in
                                previewTarget = PreviewTarget(attachment: attachment, fileURL: url)
                            },
                            onRequestDelete: {
                                pendingDeleteAttachment = attachment
                            }
                        )
                    }
                }
            }
        }
        .sheet(item: $previewTarget) { target in
            AttachmentPreviewModal(attachment: target.attachment, fileURL: target.fileURL)
        }
        .confirmationDialog(
            "删除图片附件「\(pendingDeleteAttachment?.name ?? "")」？",
            isPresented: Binding(
                get: { pendingDeleteAttachment != nil },
                set: { if !$0 { pendingDeleteAttachment = nil } }
            ),
            titleVisibility: .visible
        ) {
            Button("删除附件", role: .destructive) {
                if let target = pendingDeleteAttachment {
                    pendingDeleteAttachment = nil
                    Task { await onDelete(target) }
                }
            }
            Button("取消", role: .cancel) {
                pendingDeleteAttachment = nil
            }
        }
    }
}

private struct AttachmentThumbnailTile: View {
    let attachment: TodoCloudAttachment
    @Bindable var attachmentManager: TodoAttachmentManager
    let isDeleting: Bool
    let onTapPreview: (URL) -> Void
    let onRequestDelete: () -> Void

    @State private var loadedURL: URL?

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Button {
                if let loadedURL {
                    onTapPreview(loadedURL)
                } else {
                    Task {
                        if let url = await attachmentManager.loadImageFileURL(for: attachment) {
                            loadedURL = url
                            onTapPreview(url)
                        }
                    }
                }
            } label: {
                ZStack {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(Color.secondary.opacity(0.12))

                    if let loadedURL, let image = loadPlatformImage(at: loadedURL) {
                        image
                            .resizable()
                            .scaledToFill()
                    } else if attachmentManager.loadingAttachmentIds.contains(attachment.id) {
                        ProgressView()
                            .controlSize(.small)
                    } else {
                        VStack(spacing: 4) {
                            Image(systemName: "photo")
                                .font(.title3)
                                .foregroundStyle(.secondary)
                            Text(TodoFormatting.formatByteCount(attachment.size))
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                .frame(height: 84)
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
            .buttonStyle(.plain)
            .help(attachment.name)

            if isDeleting {
                ProgressView()
                    .controlSize(.mini)
                    .padding(4)
            } else {
                Button(role: .destructive) {
                    onRequestDelete()
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.caption)
                        .foregroundStyle(.white, Color.black.opacity(0.65))
                }
                .buttonStyle(.plain)
                .padding(4)
                .accessibilityLabel("删除附件 \(attachment.name)")
            }
        }
        .task(id: attachment.id) {
            if loadedURL == nil {
                loadedURL = await attachmentManager.loadImageFileURL(for: attachment)
            }
        }
    }

    private func loadPlatformImage(at url: URL) -> Image? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else {
            return nil
        }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: 280,
        ]
        guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
            return nil
        }
        #if os(iOS)
        return Image(uiImage: UIImage(cgImage: cgImage))
        #elseif os(macOS)
        return Image(nsImage: NSImage(cgImage: cgImage, size: NSSize(width: cgImage.width, height: cgImage.height)))
        #endif
    }
}

private struct AttachmentPreviewModal: View {
    let attachment: TodoCloudAttachment
    let fileURL: URL

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                if let img = loadFullImage() {
                    img
                        .resizable()
                        .scaledToFit()
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .padding()
                } else {
                    ContentUnavailableView("无法加载图片", systemImage: "photo")
                }

                HStack(spacing: 12) {
                    Text(attachment.name)
                        .font(.caption)
                        .lineLimit(1)
                    Spacer()
                    if let w = attachment.width, let h = attachment.height {
                        Text("\(w)×\(h)")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                    Text(TodoFormatting.formatByteCount(attachment.size))
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal)
                .padding(.bottom, 12)
            }
            .navigationTitle("图片预览")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("关闭") { dismiss() }
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 520, minHeight: 420)
        #endif
    }

    private func loadFullImage() -> Image? {
        #if os(iOS)
        guard let uiImage = UIImage(contentsOfFile: fileURL.path) else { return nil }
        return Image(uiImage: uiImage)
        #elseif os(macOS)
        guard let nsImage = NSImage(contentsOfFile: fileURL.path) else { return nil }
        return Image(nsImage: nsImage)
        #endif
    }
}

nonisolated struct FlowLayout: Layout {
    var spacing: CGFloat = 8
    var lineSpacing: CGFloat = 4

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache _: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        let childProposal = ProposedViewSize(width: maxWidth.isFinite ? maxWidth : nil, height: nil)
        var currentX: CGFloat = 0
        var currentY: CGFloat = 0
        var lineHeight: CGFloat = 0
        var measuredWidth: CGFloat = 0

        for subview in subviews {
            let rawSize = subview.sizeThatFits(childProposal)
            let itemWidth = maxWidth.isFinite ? min(rawSize.width, maxWidth) : rawSize.width
            if currentX > 0 && currentX + itemWidth > maxWidth {
                measuredWidth = max(measuredWidth, currentX - spacing)
                currentX = 0
                currentY += lineHeight + lineSpacing
                lineHeight = 0
            }
            currentX += itemWidth + spacing
            lineHeight = max(lineHeight, rawSize.height)
        }
        measuredWidth = max(measuredWidth, max(0, currentX - spacing))
        return CGSize(
            width: proposal.width ?? measuredWidth,
            height: currentY + lineHeight
        )
    }

    func placeSubviews(in bounds: CGRect, proposal _: ProposedViewSize, subviews: Subviews, cache _: inout ()) {
        let availableWidth = bounds.width
        let childProposal = ProposedViewSize(width: availableWidth, height: nil)
        var currentX = bounds.minX
        var currentY = bounds.minY
        var lineHeight: CGFloat = 0

        for subview in subviews {
            let rawSize = subview.sizeThatFits(childProposal)
            let itemWidth = min(rawSize.width, availableWidth)
            if currentX > bounds.minX && currentX + itemWidth > bounds.maxX {
                currentX = bounds.minX
                currentY += lineHeight + lineSpacing
                lineHeight = 0
            }
            subview.place(
                at: CGPoint(x: currentX, y: currentY),
                anchor: .topLeading,
                proposal: ProposedViewSize(width: itemWidth, height: rawSize.height)
            )
            currentX += itemWidth + spacing
            lineHeight = max(lineHeight, rawSize.height)
        }
    }
}
