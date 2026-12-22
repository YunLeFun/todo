import CoreGraphics
import Foundation
import ImageIO
#if os(iOS)
import UIKit
#endif
import UniformTypeIdentifiers
import Vision

nonisolated struct PreparedSmartAddImage: Equatable, Sendable {
    let jpegData: Data
    let dataURL: String
    let width: Int
    let height: Int
    let sizeBytes: Int
}

nonisolated enum SmartAddProcessingMode: String, Equatable, Sendable {
    case local
    case cloud
}

nonisolated enum SmartAddCloudImageCapabilityState: Equatable, Sendable {
    case unknown
    case resolved(TodoSmartAddImageCapability)
    case unavailable

    var capability: TodoSmartAddImageCapability? {
        if case .resolved(let value) = self {
            return value
        }
        return nil
    }
}

nonisolated enum SmartAddSubmissionMode: Equatable, Sendable {
    case localFoundationModels
    case cloudDirectImage
    case cloudOcrText
    case cloudTextOnly
}

nonisolated enum SmartAddSubmissionDecision: Equatable, Sendable {
    case proceed(SmartAddSubmissionMode)
    case blocked(String)
}

nonisolated enum SmartAddSubmissionPolicy {
    static func isCloudAccessDenied(_ error: TodoApiError) -> Bool {
        error.status == 403 && error.code == "ai_authorization_required"
    }

    static func canRecognize(
        busy: Bool,
        imageProcessing: Bool,
        isAuthenticated: Bool,
        isNotMember: Bool,
        textCount: Int,
        maxInputLength: Int,
        hasTrimmedText: Bool,
        hasImage: Bool,
        mode: SmartAddProcessingMode,
        localAvailable: Bool,
        cloudImageState: SmartAddCloudImageCapabilityState
    ) -> Bool {
        guard !busy, !imageProcessing, isAuthenticated, !isNotMember, textCount <= maxInputLength else {
            return false
        }
        guard hasTrimmedText || hasImage else {
            return false
        }
        if mode == .local {
            return localAvailable
        }
        if hasImage {
            guard case .resolved = cloudImageState else {
                return false
            }
        }
        return true
    }

    static func canDirectAdd(
        busy: Bool,
        imageProcessing: Bool,
        isAuthenticated: Bool,
        textCount: Int,
        maxInputLength: Int,
        hasTrimmedText: Bool,
        hasImage: Bool
    ) -> Bool {
        !busy
            && !imageProcessing
            && isAuthenticated
            && !hasImage
            && textCount <= maxInputLength
            && hasTrimmedText
    }

    static func disclosureText(
        draftsEmpty: Bool,
        mode: SmartAddProcessingMode,
        localAvailable: Bool,
        hasImage: Bool,
        cloudImageState: SmartAddCloudImageCapabilityState
    ) -> String {
        guard draftsEmpty else {
            return "设置具体时间将在保存后自动提醒"
        }
        if mode == .local {
            if !localAvailable {
                return "本机模型暂不可用，不会自动切换云端；可改选「云端识别」"
            }
            return hasImage
                ? "本机识别：图片与文字仅在本地处理，不上传云端"
                : "本机识别：仅在本地拆解，不上传云端"
        }
        if hasImage {
            switch cloudImageState {
            case .unknown:
                return "正在确认服务端识图能力，请稍候…"
            case .unavailable:
                return "暂时无法确认服务端识图能力，请点击「重新检查」"
            case .resolved(let capability):
                return capability.enabled
                    ? "图片已移除位置等元数据，云端不保存原图。识别可能消耗 AI 点数"
                    : "仅发送本机提取的文字，不上传原图。云端识别可能消耗 AI 点数"
            }
        }
        return "云端识别可能消耗 AI 点数，保存前可核对"
    }

    static func decideSubmission(
        mode: SmartAddProcessingMode,
        localAvailable: Bool,
        hasImage: Bool,
        cloudImageState: SmartAddCloudImageCapabilityState
    ) -> SmartAddSubmissionDecision {
        if mode == .local {
            guard localAvailable else {
                return .blocked("本机智能模型当前不可用，请切换到「云端识别」后重试")
            }
            return .proceed(.localFoundationModels)
        }
        guard hasImage else {
            return .proceed(.cloudTextOnly)
        }
        switch cloudImageState {
        case .unknown:
            return .blocked("正在确认服务端识图能力，请稍候再试")
        case .unavailable:
            return .blocked("暂时无法确认服务端识图能力，请点击「重新检查」后再试")
        case .resolved(let capability):
            return .proceed(capability.enabled ? .cloudDirectImage : .cloudOcrText)
        }
    }

    static func validateFrozenSubmissionAfterPreflight(
        frozenMode: SmartAddSubmissionMode,
        processingMode: SmartAddProcessingMode,
        localAvailable: Bool,
        cloudImageState: SmartAddCloudImageCapabilityState
    ) -> String? {
        switch frozenMode {
        case .localFoundationModels:
            guard processingMode == .local && localAvailable else {
                return "本机智能模型当前不可用，请切换到「云端识别」后重试"
            }
            return nil
        case .cloudDirectImage:
            guard cloudImageState.capability?.enabled == true else {
                return "服务端识图配置已更新，请重新确认后再提交"
            }
            return nil
        case .cloudOcrText, .cloudTextOnly:
            return nil
        }
    }
}

nonisolated struct SmartAddImageAcquisitionTicket: Equatable, Sendable {
    let epoch: Int
    let uid: String
    let sessionId: String
}

nonisolated struct SmartAddImageSelectionState: Equatable, Sendable {
    private(set) var epoch: Int = 0
    private(set) var isProcessing: Bool = false
    private(set) var attachedImage: PreparedSmartAddImage? = nil
    private(set) var attachedImageName: String = ""

    mutating func beginAcquisition(uid: String, sessionId: String) -> SmartAddImageAcquisitionTicket {
        epoch += 1
        isProcessing = true
        return SmartAddImageAcquisitionTicket(epoch: epoch, uid: uid, sessionId: sessionId)
    }

    func isValid(
        _ ticket: SmartAddImageAcquisitionTicket,
        currentUid: String?,
        currentSessionId: String?
    ) -> Bool {
        ticket.epoch == epoch
            && currentUid == ticket.uid
            && currentSessionId == ticket.sessionId
    }

    @discardableResult
    mutating func completeAcquisition(
        _ ticket: SmartAddImageAcquisitionTicket,
        image: PreparedSmartAddImage,
        name: String,
        currentUid: String?,
        currentSessionId: String?
    ) -> Bool {
        guard isValid(ticket, currentUid: currentUid, currentSessionId: currentSessionId) else {
            return false
        }
        attachedImage = image
        attachedImageName = name
        isProcessing = false
        return true
    }

    @discardableResult
    mutating func failOrCancelAcquisition(
        _ ticket: SmartAddImageAcquisitionTicket,
        currentUid: String?,
        currentSessionId: String?
    ) -> Bool {
        guard ticket.epoch == epoch else {
            return false
        }
        isProcessing = false
        return currentUid == ticket.uid && currentSessionId == ticket.sessionId
    }

    mutating func clear() {
        epoch += 1
        isProcessing = false
        attachedImage = nil
        attachedImageName = ""
    }
}

nonisolated enum OcrCompositionResult: Equatable, Sendable {
    case empty
    case ready(String)
    case needsReview(suggestedText: String, originalUTF16Count: Int)
}

nonisolated enum SmartAddImageError: Error, LocalizedError, Sendable {
    case empty
    case sourceTooLarge
    case invalidImage
    case dimensionsTooLarge
    case compressionFailed
    case ocrFailed

    var errorDescription: String? {
        switch self {
        case .empty:
            return "所选图片为空，请重新选择"
        case .sourceTooLarge:
            return "原图大小不能超过 20 MB"
        case .invalidImage:
            return "无法解码所选图片，请更换常见的图片格式"
        case .dimensionsTooLarge:
            return "图片分辨率过高，请裁切后再试"
        case .compressionFailed:
            return "图片压缩后仍超出上传限制，请裁剪或更换较小的图片"
        case .ocrFailed:
            return "图片文字识别失败，请更换更清晰的图片或直接输入"
        }
    }
}

nonisolated enum SmartAddImageProcessor {
    static let maxSourceImageBytes = 20 * 1024 * 1024
    static let clientMaxImageBytes = 1_048_576
    static let minServerImageBytes = 65_536
    static let maxSourceDimension = 12_000
    static let maxSourcePixels = 64_000_000
    static let targetMaxEdge = 1536

    static func resolveEffectiveMaxBytes(serverMaxBytes: Int?) -> Int {
        guard let serverMaxBytes, serverMaxBytes >= minServerImageBytes else {
            return clientMaxImageBytes
        }
        return min(clientMaxImageBytes, serverMaxBytes)
    }

    static func prepareJPEG(
        from rawData: Data,
        maxBytes: Int = clientMaxImageBytes
    ) throws -> PreparedSmartAddImage {
        guard !rawData.isEmpty else { throw SmartAddImageError.empty }
        guard rawData.count <= maxSourceImageBytes else { throw SmartAddImageError.sourceTooLarge }

        let effectiveMax = resolveEffectiveMaxBytes(serverMaxBytes: maxBytes)
        let preferredMax = Int(Double(effectiveMax) * 0.9)

        let sourceOptions: [CFString: Any] = [
            kCGImageSourceShouldCache: false,
        ]
        guard let source = CGImageSourceCreateWithData(rawData as CFData, sourceOptions as CFDictionary),
              CGImageSourceGetCount(source) >= 1
        else {
            throw SmartAddImageError.invalidImage
        }

        if let props = CGImageSourceCopyPropertiesAtIndex(source, 0, sourceOptions as CFDictionary) as? [CFString: Any],
           let rawWidth = props[kCGImagePropertyPixelWidth] as? Int,
           let rawHeight = props[kCGImagePropertyPixelHeight] as? Int
        {
            guard rawWidth >= 1, rawHeight >= 1 else { throw SmartAddImageError.invalidImage }
            if rawWidth > maxSourceDimension || rawHeight > maxSourceDimension || rawWidth * rawHeight > maxSourcePixels {
                throw SmartAddImageError.dimensionsTooLarge
            }
        }

        let initialThumbOptions: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: targetMaxEdge,
        ]
        guard let decodedThumb = CGImageSourceCreateThumbnailAtIndex(source, 0, initialThumbOptions as CFDictionary) else {
            throw SmartAddImageError.invalidImage
        }

        guard decodedThumb.width >= 1, decodedThumb.height >= 1 else {
            throw SmartAddImageError.invalidImage
        }

        let baseFlattened = try flattenOntoWhiteBackground(
            decodedThumb,
            width: decodedThumb.width,
            height: decodedThumb.height
        )

        let steps: [(edge: Int, qualities: [Double])] = [
            (targetMaxEdge, [0.85, 0.72, 0.58]),
            (1024, [0.70]),
            (768, [0.60]),
        ]

        var smallestCandidate: (data: Data, width: Int, height: Int)?

        for step in steps {
            let scaled = try scaledImageIfNeeded(baseFlattened, maxEdge: step.edge)
            for quality in step.qualities {
                let encoded = try encodeJPEG(scaled, quality: quality)
                if smallestCandidate == nil || encoded.count < smallestCandidate!.data.count {
                    smallestCandidate = (encoded, scaled.width, scaled.height)
                }
                if encoded.count <= preferredMax {
                    return finalize(data: encoded, width: scaled.width, height: scaled.height)
                }
            }
        }

        if let best = smallestCandidate, best.data.count <= effectiveMax {
            return finalize(data: best.data, width: best.width, height: best.height)
        }
        throw SmartAddImageError.compressionFailed
    }

    static func recognizeText(from imageData: Data) async throws -> String {
        try await Task.detached(priority: .userInitiated) {
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .accurate
            request.usesLanguageCorrection = true
            request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]

            let handler = VNImageRequestHandler(data: imageData, options: [:])
            do {
                try handler.perform([request])
            } catch {
                throw SmartAddImageError.ocrFailed
            }
            let lines = (request.results ?? []).compactMap { observation in
                observation.topCandidates(1).first?.string
            }
            return deduplicateLines(lines)
        }.value
    }

    static func composeOcrText(
        ocrText: String,
        userNote: String,
        maxUTF16Length: Int = 2000
    ) -> OcrCompositionResult {
        let cleanedOcr = deduplicateLines(ocrText.components(separatedBy: .newlines))
        let trimmedNote = userNote.trimmingCharacters(in: .whitespacesAndNewlines)

        let combined: String
        switch (cleanedOcr.isEmpty, trimmedNote.isEmpty) {
        case (true, true):
            return .empty
        case (true, false):
            combined = trimmedNote
        case (false, true):
            combined = cleanedOcr
        case (false, false):
            combined = "\(trimmedNote)\n\n图片文字内容：\n\(cleanedOcr)"
        }

        let count = combined.utf16.count
        if count <= maxUTF16Length {
            return .ready(combined)
        }
        return .needsReview(suggestedText: combined, originalUTF16Count: count)
    }

    private static func deduplicateLines(_ rawLines: [String]) -> String {
        var result: [String] = []
        result.reserveCapacity(rawLines.count)
        for line in rawLines {
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            if result.last != trimmed {
                result.append(trimmed)
            }
        }
        return result.joined(separator: "\n")
    }

    private static func scaledImageIfNeeded(_ image: CGImage, maxEdge: Int) throws -> CGImage {
        let longest = max(image.width, image.height)
        guard longest > maxEdge else { return image }
        let scale = Double(maxEdge) / Double(longest)
        let targetWidth = max(1, Int((Double(image.width) * scale).rounded()))
        let targetHeight = max(1, Int((Double(image.height) * scale).rounded()))
        return try flattenOntoWhiteBackground(image, width: targetWidth, height: targetHeight)
    }

    private static func flattenOntoWhiteBackground(_ image: CGImage, width: Int, height: Int) throws -> CGImage {
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let context = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
        ) else {
            throw SmartAddImageError.compressionFailed
        }
        context.interpolationQuality = .high
        context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
        let rect = CGRect(x: 0, y: 0, width: width, height: height)
        context.fill(rect)
        context.draw(image, in: rect)
        guard let output = context.makeImage() else {
            throw SmartAddImageError.compressionFailed
        }
        return output
    }

    private static func encodeJPEG(_ image: CGImage, quality: Double) throws -> Data {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(
            data,
            UTType.jpeg.identifier as CFString,
            1,
            nil
        ) else {
            throw SmartAddImageError.compressionFailed
        }
        // Explicitly omit source metadata/EXIF properties so location/device tags are stripped.
        let options: [CFString: Any] = [
            kCGImageDestinationLossyCompressionQuality: quality,
        ]
        CGImageDestinationAddImage(destination, image, options as CFDictionary)
        guard CGImageDestinationFinalize(destination) else {
            throw SmartAddImageError.compressionFailed
        }
        return data as Data
    }

    static func finalize(data: Data, width: Int, height: Int) -> PreparedSmartAddImage {
        PreparedSmartAddImage(
            jpegData: data,
            dataURL: "data:image/jpeg;base64,\(data.base64EncodedString())",
            width: width,
            height: height,
            sizeBytes: data.count
        )
    }

    #if os(iOS)
    static func encodeUIImageForPreparation(_ image: UIImage) throws -> Data {
        let pixelWidth: Int
        let pixelHeight: Int
        let hasAlpha: Bool

        if let cgImage = image.cgImage {
            pixelWidth = cgImage.width
            pixelHeight = cgImage.height
            switch cgImage.alphaInfo {
            case .none, .noneSkipFirst, .noneSkipLast:
                hasAlpha = false
            default:
                hasAlpha = true
            }
        } else {
            pixelWidth = Int((image.size.width * image.scale).rounded())
            pixelHeight = Int((image.size.height * image.scale).rounded())
            hasAlpha = false
        }

        guard pixelWidth >= 1, pixelHeight >= 1 else {
            throw SmartAddImageError.invalidImage
        }
        if pixelWidth > maxSourceDimension || pixelHeight > maxSourceDimension || pixelWidth * pixelHeight > maxSourcePixels {
            throw SmartAddImageError.dimensionsTooLarge
        }

        if !hasAlpha {
            guard let jpeg = image.jpegData(compressionQuality: 0.90), !jpeg.isEmpty else {
                throw SmartAddImageError.invalidImage
            }
            return jpeg
        }

        if max(pixelWidth, pixelHeight) <= targetMaxEdge,
           let png = image.pngData(),
           !png.isEmpty,
           png.count <= maxSourceImageBytes
        {
            return png
        }

        let orientedWidth = image.size.width > 0 ? Double(image.size.width * image.scale) : Double(pixelWidth)
        let orientedHeight = image.size.height > 0 ? Double(image.size.height * image.scale) : Double(pixelHeight)
        let longest = max(orientedWidth, orientedHeight)
        let scaleFactor = longest > Double(targetMaxEdge) ? Double(targetMaxEdge) / longest : 1.0
        let targetSize = CGSize(
            width: max(1, (orientedWidth * scaleFactor).rounded()),
            height: max(1, (orientedHeight * scaleFactor).rounded())
        )

        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let renderer = UIGraphicsImageRenderer(size: targetSize, format: format)
        let jpeg = renderer.jpegData(withCompressionQuality: 0.90) { ctx in
            ctx.cgContext.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
            ctx.cgContext.fill(CGRect(origin: .zero, size: targetSize))
            image.draw(in: CGRect(origin: .zero, size: targetSize))
        }
        guard !jpeg.isEmpty else {
            throw SmartAddImageError.compressionFailed
        }
        return jpeg
    }
    #endif
}

nonisolated enum SmartAddClipboardHelper {
    static func mergePastedText(existing: String, pasted: String) -> String? {
        let trimmed = pasted.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if existing.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return trimmed
        }
        return existing.hasSuffix("\n") ? "\(existing)\(trimmed)" : "\(existing)\n\(trimmed)"
    }
}
