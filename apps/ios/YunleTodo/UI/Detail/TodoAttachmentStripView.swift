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
                            onConfirmDelete: {
                                Task { await onDelete(attachment) }
                            }
                        )
                    }
                }
            }
        }
        .sheet(item: $previewTarget) { target in
            AttachmentPreviewModal(attachment: target.attachment, fileURL: target.fileURL)
        }
    }
}

private struct AttachmentThumbnailTile: View {
    let attachment: TodoCloudAttachment
    @Bindable var attachmentManager: TodoAttachmentManager
    let isDeleting: Bool
    let onTapPreview: (URL) -> Void
    let onConfirmDelete: () -> Void

    @State private var loadedURL: URL?
    @State private var isConfirmingDelete = false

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
                    isConfirmingDelete = true
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.caption)
                        .foregroundStyle(.white, Color.black.opacity(0.65))
                }
                .buttonStyle(.plain)
                .padding(4)
                .accessibilityLabel("删除附件 \(attachment.name)")
                .confirmationDialog(
                    "删除图片附件「\(attachment.name)」？",
                    isPresented: $isConfirmingDelete,
                    titleVisibility: .visible
                ) {
                    Button("删除附件", role: .destructive) {
                        onConfirmDelete()
                    }
                    Button("取消", role: .cancel) {}
                }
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

    private struct Row {
        var height: CGFloat = 0
        var width: CGFloat = 0
        var items: [(index: Int, size: CGSize)] = []
    }

    private func computeRows(maxWidth: CGFloat, subviews: Subviews) -> [Row] {
        let childProposal = ProposedViewSize(width: maxWidth.isFinite ? maxWidth : nil, height: nil)
        var rows: [Row] = []
        var currentRow = Row()
        var currentX: CGFloat = 0

        for (index, subview) in subviews.enumerated() {
            let rawSize = subview.sizeThatFits(childProposal)
            let itemWidth = maxWidth.isFinite ? min(rawSize.width, maxWidth) : rawSize.width
            let itemSize = CGSize(width: itemWidth, height: rawSize.height)

            if currentX > 0 && currentX + itemWidth > maxWidth {
                currentRow.width = max(0, currentX - spacing)
                rows.append(currentRow)
                currentRow = Row()
                currentX = 0
            }

            currentRow.items.append((index: index, size: itemSize))
            currentRow.height = max(currentRow.height, itemSize.height)
            currentX += itemWidth + spacing
        }

        if !currentRow.items.isEmpty {
            currentRow.width = max(0, currentX - spacing)
            rows.append(currentRow)
        }
        return rows
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache _: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        let rows = computeRows(maxWidth: maxWidth, subviews: subviews)
        let measuredWidth = rows.map(\.width).max() ?? 0
        let totalRowHeight = rows.reduce(CGFloat(0)) { $0 + $1.height }
        let totalSpacing = lineSpacing * CGFloat(max(0, rows.count - 1))
        return CGSize(
            width: proposal.width ?? measuredWidth,
            height: totalRowHeight + totalSpacing
        )
    }

    func placeSubviews(in bounds: CGRect, proposal _: ProposedViewSize, subviews: Subviews, cache _: inout ()) {
        let rows = computeRows(maxWidth: bounds.width, subviews: subviews)
        var currentY = bounds.minY

        for row in rows {
            var currentX = bounds.minX
            for item in row.items {
                let yOffset = (row.height - item.size.height) / 2
                subviews[item.index].place(
                    at: CGPoint(x: currentX, y: currentY + yOffset),
                    anchor: .topLeading,
                    proposal: ProposedViewSize(width: item.size.width, height: item.size.height)
                )
                currentX += item.size.width + spacing
            }
            currentY += row.height + lineSpacing
        }
    }
}
