import CryptoKit
import Foundation
import ImageIO
import Observation

nonisolated struct TodoAttachmentPresignResponse: Equatable, Sendable {
    let attachmentId: String
    let uploadUrl: URL
    let method: String
    let headers: [String: String]
    let expiresAt: String
}

nonisolated struct TodoAttachmentCommitResponse: Equatable, Sendable {
    let attachment: TodoCloudAttachment
    let record: TodoRecord
}

nonisolated struct TodoAttachmentDownloadResponse: Equatable, Sendable {
    let downloadUrl: URL
    let expiresAt: String
}

nonisolated struct TodoAttachmentDeleteResponse: Equatable, Sendable {
    let record: TodoRecord
}

nonisolated enum TodoAttachmentImageInspector {
    static let maxUploadBytes = 10 * 1024 * 1024
    static let maxDimension = 16_384

    static func detectContentType(from data: Data) -> String? {
        guard !data.isEmpty else { return nil }
        let bytes = [UInt8](data.prefix(16))
        if bytes.count >= 8,
           bytes[0] == 0x89, bytes[1] == 0x50, bytes[2] == 0x4E, bytes[3] == 0x47,
           bytes[4] == 0x0D, bytes[5] == 0x0A, bytes[6] == 0x1A, bytes[7] == 0x0A
        {
            return "image/png"
        }
        if bytes.count >= 3, bytes[0] == 0xFF, bytes[1] == 0xD8, bytes[2] == 0xFF {
            return "image/jpeg"
        }
        if bytes.count >= 12,
           bytes[0] == 0x52, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x46,
           bytes[8] == 0x57, bytes[9] == 0x45, bytes[10] == 0x42, bytes[11] == 0x50
        {
            return "image/webp"
        }
        if bytes.count >= 6,
           bytes[0] == 0x47, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x38,
           (bytes[4] == 0x37 || bytes[4] == 0x39), bytes[5] == 0x61
        {
            return "image/gif"
        }
        if bytes.count >= 12,
           bytes[4] == 0x66, bytes[5] == 0x74, bytes[6] == 0x79, bytes[7] == 0x70,
           let brand = String(bytes: bytes[8..<12], encoding: .ascii),
           ["heic", "heix", "hevc", "hevx", "mif1", "msf1"].contains(brand)
        {
            return "image/heic"
        }
        return nil
    }

    static func extensionForContentType(_ contentType: String) -> String {
        switch contentType.lowercased() {
        case "image/png": return "png"
        case "image/jpeg": return "jpg"
        case "image/webp": return "webp"
        case "image/gif": return "gif"
        case "image/heic": return "heic"
        default: return "img"
        }
    }

    static func detectDimensions(from data: Data) -> (width: Int, height: Int)? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = props[kCGImagePropertyPixelWidth] as? Int,
              let height = props[kCGImagePropertyPixelHeight] as? Int,
              width > 0, height > 0
        else {
            return nil
        }
        let orientation = (props[kCGImagePropertyOrientation] as? Int) ?? 1
        if (5...8).contains(orientation) {
            return (height, width)
        }
        return (width, height)
    }

    static func sha256Hex(of data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}

nonisolated protocol TodoAttachmentApiProtocol: Sendable {
    func presignUpload(
        taskId: String,
        mutationId: String,
        filename: String,
        contentType: String,
        size: Int,
        sha256: String,
        width: Int?,
        height: Int?,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> TodoAttachmentPresignResponse

    func uploadBytes(
        to uploadUrl: URL,
        method: String,
        headers: [String: String],
        data: Data
    ) async throws

    func commitUpload(
        taskId: String,
        attachmentId: String,
        mutationId: String,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> TodoAttachmentCommitResponse

    func getDownloadUrl(
        attachmentId: String,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> TodoAttachmentDownloadResponse

    func downloadBytes(from downloadUrl: URL) async throws -> Data

    func deleteAttachment(
        taskId: String,
        attachmentId: String,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> TodoAttachmentDeleteResponse
}

nonisolated final class URLSessionTodoAttachmentApi: TodoAttachmentApiProtocol, Sendable {
    typealias TokenProvider = @Sendable (_ forceRefresh: Bool, _ expectedUid: String?, _ expectedSessionId: String?) async throws -> String?

    private let normalizedApiOrigin: String
    private let tokenProvider: TokenProvider
    private let transport: HttpTransport

    init(
        apiOrigin: String = TodoConfig.apiOrigin,
        tokenProvider: @escaping TokenProvider,
        transport: HttpTransport? = nil
    ) {
        self.normalizedApiOrigin = apiOrigin.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        self.tokenProvider = tokenProvider
        self.transport = transport ?? { request in
            try await SharedHttpSession.ephemeral.data(for: request)
        }
    }

    func presignUpload(
        taskId: String,
        mutationId: String,
        filename: String,
        contentType: String,
        size: Int,
        sha256: String,
        width: Int?,
        height: Int?,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> TodoAttachmentPresignResponse {
        var payload: [String: Any] = [
            "mutationId": mutationId,
            "filename": filename,
            "contentType": contentType,
            "size": size,
            "sha256": sha256,
        ]
        if let width { payload["width"] = width }
        if let height { payload["height"] = height }
        let bodyData = try JSONSerialization.data(withJSONObject: payload, options: [.withoutEscapingSlashes])
        let url = URL(string: "\(normalizedApiOrigin)/v1/todos/tasks/\(taskId)/attachments/presign")!
        let resp = try await requestJson(
            url: url,
            method: "POST",
            body: bodyData,
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId
        )
        guard let attachmentId = resp["attachmentId"] as? String,
              let uploadUrlStr = resp["uploadUrl"] as? String,
              let uploadUrl = URL(string: uploadUrlStr),
              let method = resp["method"] as? String,
              let expiresAt = resp["expiresAt"] as? String
        else {
            throw TodoApiError(status: 502, code: "invalid_response", message: "上传授权响应格式无效")
        }
        let rawHeaders = resp["headers"] as? [String: Any] ?? [:]
        var headers: [String: String] = [:]
        for (k, v) in rawHeaders {
            if let str = v as? String {
                headers[k] = str
            }
        }
        return TodoAttachmentPresignResponse(
            attachmentId: attachmentId,
            uploadUrl: uploadUrl,
            method: method,
            headers: headers,
            expiresAt: expiresAt
        )
    }

    func uploadBytes(
        to uploadUrl: URL,
        method: String,
        headers: [String: String],
        data: Data
    ) async throws {
        var request = URLRequest(url: uploadUrl)
        request.httpMethod = method
        request.timeoutInterval = 60
        request.assumesHTTP3Capable = false
        request.httpBody = data
        for (key, value) in headers {
            request.setValue(value, forHTTPHeaderField: key)
        }
        let (_, response) = try await transport(request)
        guard let http = response as? HTTPURLResponse else {
            throw TodoApiError(status: 502, code: "upload_failed", message: "对象存储无响应")
        }
        guard (200..<300).contains(http.statusCode) else {
            throw TodoApiError(status: http.statusCode, code: "upload_failed", message: "图片上传失败 (HTTP \(http.statusCode))")
        }
    }

    func commitUpload(
        taskId: String,
        attachmentId: String,
        mutationId: String,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> TodoAttachmentCommitResponse {
        let bodyData = try JSONSerialization.data(withJSONObject: ["mutationId": mutationId], options: [])
        let url = URL(string: "\(normalizedApiOrigin)/v1/todos/tasks/\(taskId)/attachments/\(attachmentId)/commit")!
        let resp = try await requestJson(
            url: url,
            method: "POST",
            body: bodyData,
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId
        )
        guard let attObj = resp["attachment"] as? [String: Any],
              let parsedAttachment = TodoJson.parseAttachments([attObj]).first,
              let recObj = resp["record"] as? [String: Any],
              let record = TodoJson.parseRecord(from: recObj)
        else {
            throw TodoApiError(status: 502, code: "invalid_response", message: "确认附件上传响应无效")
        }
        return TodoAttachmentCommitResponse(attachment: parsedAttachment, record: record)
    }

    func getDownloadUrl(
        attachmentId: String,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> TodoAttachmentDownloadResponse {
        let url = URL(string: "\(normalizedApiOrigin)/v1/todos/attachments/\(attachmentId)/download-url")!
        let resp = try await requestJson(
            url: url,
            method: "GET",
            body: nil,
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId
        )
        guard let urlStr = (resp["url"] as? String) ?? (resp["downloadUrl"] as? String),
              let downloadUrl = URL(string: urlStr),
              let expiresAt = resp["expiresAt"] as? String
        else {
            throw TodoApiError(status: 502, code: "invalid_response", message: "获取下载链接响应无效")
        }
        return TodoAttachmentDownloadResponse(downloadUrl: downloadUrl, expiresAt: expiresAt)
    }

    func downloadBytes(from downloadUrl: URL) async throws -> Data {
        var request = URLRequest(url: downloadUrl)
        request.httpMethod = "GET"
        request.timeoutInterval = 45
        request.assumesHTTP3Capable = false
        let (data, response) = try await transport(request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw TodoApiError(status: 502, code: "download_failed", message: "下载图片附件失败")
        }
        return data
    }

    func deleteAttachment(
        taskId: String,
        attachmentId: String,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> TodoAttachmentDeleteResponse {
        let url = URL(string: "\(normalizedApiOrigin)/v1/todos/tasks/\(taskId)/attachments/\(attachmentId)")!
        let resp = try await requestJson(
            url: url,
            method: "DELETE",
            body: nil,
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId
        )
        guard let recObj = resp["record"] as? [String: Any],
              let record = TodoJson.parseRecord(from: recObj)
        else {
            throw TodoApiError(status: 502, code: "invalid_response", message: "删除附件响应无效")
        }
        return TodoAttachmentDeleteResponse(record: record)
    }

    private func requestJson(
        url: URL,
        method: String,
        body: Data?,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> [String: Any] {
        guard let token = try await tokenProvider(false, expectedUid, expectedSessionId), !token.isEmpty else {
            throw TodoApiError(status: 401, code: "unauthenticated", message: "请先登录云乐坊账号")
        }
        var result = try await executeAuthed(url: url, method: method, token: token, body: body)
        if result.status == 401,
           let refreshed = try await tokenProvider(true, expectedUid, expectedSessionId),
           !refreshed.isEmpty
        {
            result = try await executeAuthed(url: url, method: method, token: refreshed, body: body)
        }
        guard (200..<300).contains(result.status) else {
            throw Self.parseError(status: result.status, data: result.data)
        }
        if let expectedUid, result.subjectHeader != expectedUid {
            throw SubjectMismatchError(expectedUid: expectedUid, actualUid: result.subjectHeader)
        }
        guard let obj = try? JSONSerialization.jsonObject(with: result.data) as? [String: Any] else {
            throw TodoApiError(status: 502, code: "invalid_response", message: "服务端返回了无效 JSON")
        }
        return obj
    }

    private func executeAuthed(
        url: URL,
        method: String,
        token: String,
        body: Data?
    ) async throws -> (status: Int, data: Data, subjectHeader: String?) {
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = 30
        request.assumesHTTP3Capable = false
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let finalRequest = request
        let currentTransport = transport
        let (data, response) = try await TransientNetworkRetry.run {
            try await currentTransport(finalRequest)
        }
        guard let http = response as? HTTPURLResponse else {
            throw TodoApiError(status: 502, code: "invalid_response", message: "网络响应格式无效")
        }
        return (http.statusCode, data, http.value(forHTTPHeaderField: "Yunle-Todo-Subject")?.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    static func parseError(status: Int, data: Data) -> TodoApiError {
        if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            let code = ((obj["error"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? "http_\(status)"
            #if os(iOS)
            if status == 402 || code == "quota_exceeded" {
                return TodoApiError(status: status, code: code, message: Self.friendlyMessage(status: status, code: code))
            }
            #endif
            let rawMsg = (obj["message"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let msg = (rawMsg?.isEmpty == false) ? rawMsg! : Self.friendlyMessage(status: status, code: code)
            return TodoApiError(status: status, code: code, message: msg)
        }
        return TodoApiError(status: status, code: "http_\(status)", message: Self.friendlyMessage(status: status, code: "http_\(status)"))
    }

    private static func friendlyMessage(status: Int, code: String) -> String {
        switch (status, code) {
        case (_, "attachments_unavailable"), (501, _):
            return "当前服务端暂未开启图片附件功能。"
        case (409, "attachment_limit_exceeded"):
            return "单条待办最多保留 20 个附件。"
        case (409, "quota_exceeded"), (402, _):
            return "当前附件存储配额已满，请删除旧附件后重试。"
        case (413, _):
            return "图片大小超过 10 MB 上限。"
        case (415, _):
            return "仅支持 PNG、JPEG、WebP、HEIC 或 GIF 图片。"
        default:
            return "附件操作失败 (HTTP \(status))"
        }
    }
}

@MainActor
@Observable
final class TodoAttachmentManager {
    private let api: any TodoAttachmentApiProtocol
    private let cacheRootURL: URL

    private(set) var activeUid: String?
    private(set) var activeSessionId: String?
    private(set) var uploadingTaskIds: Set<String> = []
    private(set) var deletingAttachmentIds: Set<String> = []
    private(set) var loadingAttachmentIds: Set<String> = []
    private(set) var cachedFileURLs: [String: URL] = [:]
    var lastError: String?

    private var sessionEpoch: Int = 0

    init(
        api: any TodoAttachmentApiProtocol,
        cacheRootURL: URL? = nil
    ) {
        self.api = api
        if let cacheRootURL {
            self.cacheRootURL = cacheRootURL
        } else {
            let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
                ?? FileManager.default.temporaryDirectory
            self.cacheRootURL = caches.appendingPathComponent("YunleTodoAttachments" + TodoConfig.deploymentStorageScope, isDirectory: true)
        }
    }

    func setSession(uid: String?, sessionId: String?) {
        let normalizedUid = uid?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedUid = (normalizedUid?.isEmpty == false) ? normalizedUid : nil
        if activeUid == resolvedUid && activeSessionId == sessionId {
            return
        }
        activeUid = resolvedUid
        activeSessionId = sessionId
        sessionEpoch += 1
        uploadingTaskIds.removeAll()
        deletingAttachmentIds.removeAll()
        loadingAttachmentIds.removeAll()
        cachedFileURLs.removeAll()
        lastError = nil
    }

    func reset() {
        setSession(uid: nil, sessionId: nil)
    }

    func uploadImage(data: Data, filename: String, taskId: String) async -> TodoRecord? {
        guard let uid = activeUid, !uid.isEmpty else {
            lastError = "请先登录后再上传云端图片附件。"
            return nil
        }
        guard !data.isEmpty else {
            lastError = "图片内容为空。"
            return nil
        }
        guard data.count <= TodoAttachmentImageInspector.maxUploadBytes else {
            lastError = "图片大小超过 10 MB 上限。"
            return nil
        }
        guard let contentType = TodoAttachmentImageInspector.detectContentType(from: data) else {
            lastError = "仅支持 PNG、JPEG、WebP、HEIC 或 GIF 图片。"
            return nil
        }
        guard let dims = TodoAttachmentImageInspector.detectDimensions(from: data),
              dims.width <= TodoAttachmentImageInspector.maxDimension,
              dims.height <= TodoAttachmentImageInspector.maxDimension
        else {
            lastError = "无法识别图片尺寸或分辨率超出限制。"
            return nil
        }

        let startEpoch = sessionEpoch
        let targetSessionId = activeSessionId
        let normalizedTaskId = taskId.lowercased()
        let mutationId = UUID().uuidString.lowercased()
        let sha256 = TodoAttachmentImageInspector.sha256Hex(of: data)
        let ext = TodoAttachmentImageInspector.extensionForContentType(contentType)
        let sanitizedFilename = filename.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "image.\(ext)"
            : filename.trimmingCharacters(in: .whitespacesAndNewlines)

        lastError = nil
        uploadingTaskIds.insert(normalizedTaskId)
        defer {
            if sessionEpoch == startEpoch {
                uploadingTaskIds.remove(normalizedTaskId)
            }
        }

        do {
            let presigned = try await api.presignUpload(
                taskId: normalizedTaskId,
                mutationId: mutationId,
                filename: sanitizedFilename,
                contentType: contentType,
                size: data.count,
                sha256: sha256,
                width: dims.width,
                height: dims.height,
                expectedUid: uid,
                expectedSessionId: targetSessionId
            )
            guard sessionEpoch == startEpoch else { return nil }

            try await api.uploadBytes(
                to: presigned.uploadUrl,
                method: presigned.method,
                headers: presigned.headers,
                data: data
            )
            guard sessionEpoch == startEpoch else { return nil }

            let committed = try await api.commitUpload(
                taskId: normalizedTaskId,
                attachmentId: presigned.attachmentId,
                mutationId: mutationId,
                expectedUid: uid,
                expectedSessionId: targetSessionId
            )
            guard sessionEpoch == startEpoch else { return nil }

            if let localUrl = writeCacheFile(data: data, uid: uid, attachmentId: committed.attachment.id, contentType: contentType) {
                cachedFileURLs[committed.attachment.id] = localUrl
            }
            return committed.record
        } catch {
            if sessionEpoch == startEpoch {
                lastError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            }
            return nil
        }
    }

    func loadImageFileURL(for attachment: TodoCloudAttachment) async -> URL? {
        guard let uid = activeUid, !uid.isEmpty else { return nil }
        if let existing = cachedFileURLs[attachment.id], FileManager.default.fileExists(atPath: existing.path) {
            return existing
        }
        let diskCandidate = cacheFileURL(uid: uid, attachmentId: attachment.id, contentType: attachment.contentType)
        if FileManager.default.fileExists(atPath: diskCandidate.path) {
            cachedFileURLs[attachment.id] = diskCandidate
            return diskCandidate
        }

        let startEpoch = sessionEpoch
        let targetSessionId = activeSessionId
        loadingAttachmentIds.insert(attachment.id)
        defer {
            if sessionEpoch == startEpoch {
                loadingAttachmentIds.remove(attachment.id)
            }
        }

        do {
            let download = try await api.getDownloadUrl(
                attachmentId: attachment.id,
                expectedUid: uid,
                expectedSessionId: targetSessionId
            )
            guard sessionEpoch == startEpoch else { return nil }
            let bytes = try await api.downloadBytes(from: download.downloadUrl)
            guard sessionEpoch == startEpoch else { return nil }
            if let localUrl = writeCacheFile(data: bytes, uid: uid, attachmentId: attachment.id, contentType: attachment.contentType) {
                cachedFileURLs[attachment.id] = localUrl
                return localUrl
            }
            return nil
        } catch {
            if sessionEpoch == startEpoch {
                lastError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            }
            return nil
        }
    }

    func deleteAttachment(taskId: String, attachmentId: String) async -> TodoRecord? {
        guard let uid = activeUid, !uid.isEmpty else { return nil }
        let startEpoch = sessionEpoch
        let targetSessionId = activeSessionId
        deletingAttachmentIds.insert(attachmentId)
        lastError = nil
        defer {
            if sessionEpoch == startEpoch {
                deletingAttachmentIds.remove(attachmentId)
            }
        }

        do {
            let result = try await api.deleteAttachment(
                taskId: taskId.lowercased(),
                attachmentId: attachmentId,
                expectedUid: uid,
                expectedSessionId: targetSessionId
            )
            guard sessionEpoch == startEpoch else { return nil }
            if let cached = cachedFileURLs.removeValue(forKey: attachmentId) {
                try? FileManager.default.removeItem(at: cached)
            }
            return result.record
        } catch {
            if sessionEpoch == startEpoch {
                lastError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            }
            return nil
        }
    }

    private func cacheFileURL(uid: String, attachmentId: String, contentType: String) -> URL {
        let uidHash = SHA256.hash(data: Data(uid.utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
        let ext = TodoAttachmentImageInspector.extensionForContentType(contentType)
        let safeId = attachmentId.replacingOccurrences(of: "/", with: "_")
        return cacheRootURL
            .appendingPathComponent(uidHash, isDirectory: true)
            .appendingPathComponent("\(safeId).\(ext)")
    }

    private func writeCacheFile(data: Data, uid: String, attachmentId: String, contentType: String) -> URL? {
        let target = cacheFileURL(uid: uid, attachmentId: attachmentId, contentType: contentType)
        do {
            try FileManager.default.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
            try data.write(to: target, options: .atomic)
            return target
        } catch {
            return nil
        }
    }
}
