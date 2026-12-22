import AuthenticationServices
import Foundation
#if os(iOS)
import UIKit
#elseif os(macOS)
import AppKit
#endif
import YunleAuth
import YunleAuthBrowser

@MainActor
final class WebAuthSessionPresenter {
    #if os(iOS)
    private let webSession = YunleWebAuthSession()

    var hasActiveAttempt: Bool { false }
    var activeAuthorizationURL: URL? { nil }

    init() {}

    func authenticate(url: URL, callbackScheme: String, ephemeral: Bool) async throws -> URL {
        guard let anchor = currentAnchor() else {
            throw OAuthTokenError(status: 500, code: "session_start_failed", message: "无法启动系统认证窗口")
        }
        let state = URLComponents(url: url, resolvingAgainstBaseURL: false)?
            .queryItems?
            .first(where: { $0.name == "state" })?
            .value ?? ""
        let request = PendingSignInRequest(
            attemptID: UUID(),
            authorizationURL: url,
            redirect: .customScheme(scheme: callbackScheme, path: TodoConfig.callbackPath),
            state: state
        )
        do {
            return try await webSession.authenticate(
                request: request,
                anchor: anchor,
                prefersEphemeralSession: ephemeral
            )
        } catch YunleAuthError.cancelled {
            throw NSError(
                domain: ASWebAuthenticationSessionError.errorDomain,
                code: ASWebAuthenticationSessionError.canceledLogin.rawValue
            )
        } catch YunleAuthError.browserStartFailed {
            throw OAuthTokenError(status: 500, code: "session_start_failed", message: "无法启动系统认证窗口")
        }
    }

    @discardableResult
    func deliverCallback(_ url: URL) -> Bool { false }

    @discardableResult
    func reopenActiveURL() -> Bool { false }

    func cancel() {
        webSession.cancel()
    }

    private func currentAnchor() -> ASPresentationAnchor? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        for scene in scenes {
            if let keyWindow = scene.windows.first(where: \.isKeyWindow) {
                return keyWindow
            }
        }
        if let firstWindow = scenes.first?.windows.first {
            return firstWindow
        }
        if let firstScene = scenes.first {
            return ASPresentationAnchor(windowScene: firstScene)
        }
        return nil
    }
    #elseif os(macOS)
    private struct PendingAttempt {
        let id: UUID
        let authorizationURL: URL
        let callbackScheme: String
        let callbackPath: String
        let expectedState: String
        let continuation: CheckedContinuation<URL, Error>
        var timeoutTask: Task<Void, Never>?
    }

    private let openURL: @MainActor (URL) -> Bool
    private let timeoutSeconds: TimeInterval
    private var activeAttempt: PendingAttempt?

    var hasActiveAttempt: Bool { activeAttempt != nil }
    var activeAuthorizationURL: URL? { activeAttempt?.authorizationURL }

    init(
        openURL: @escaping @MainActor (URL) -> Bool = { NSWorkspace.shared.open($0) },
        timeoutSeconds: TimeInterval = 300
    ) {
        self.openURL = openURL
        self.timeoutSeconds = timeoutSeconds
    }

    /// Uses RFC 8252 system-browser OAuth on macOS to avoid `ASWebAuthenticationSession`
    /// hangs with third-party default browsers and reuse existing browser sessions.
    func authenticate(url: URL, callbackScheme: String, ephemeral: Bool) async throws -> URL {
        if activeAttempt != nil {
            cancel()
        }

        let expectedState = URLComponents(url: url, resolvingAgainstBaseURL: false)?
            .queryItems?
            .first(where: { $0.name == "state" })?
            .value ?? ""
        let callbackPath = TodoConfig.callbackPath
        let attemptId = UUID()

        guard openURL(url) else {
            throw OAuthTokenError(
                status: 500,
                code: "browser_open_failed",
                message: "无法打开系统浏览器，请检查默认浏览器设置后重试"
            )
        }

        return try await withTaskCancellationHandler {
            try Task.checkCancellation()
            return try await withCheckedThrowingContinuation { continuation in
                var attempt = PendingAttempt(
                    id: attemptId,
                    authorizationURL: url,
                    callbackScheme: callbackScheme,
                    callbackPath: callbackPath,
                    expectedState: expectedState,
                    continuation: continuation,
                    timeoutTask: nil
                )
                if timeoutSeconds > 0 {
                    let duration = timeoutSeconds
                    attempt.timeoutTask = Task { @MainActor [weak self] in
                        try? await Task.sleep(for: .seconds(duration))
                        guard !Task.isCancelled, let self else { return }
                        self.finish(
                            attemptId: attemptId,
                            result: .failure(
                                OAuthTokenError(
                                    status: 408,
                                    code: "auth_timeout",
                                    message: "登录等待超时，请重试"
                                )
                            )
                        )
                    }
                }
                self.activeAttempt = attempt
            }
        } onCancel: {
            Task { @MainActor [weak self] in
                guard let self, self.activeAttempt?.id == attemptId else { return }
                self.cancel()
            }
        }
    }

    @discardableResult
    func deliverCallback(_ url: URL) -> Bool {
        guard let attempt = activeAttempt else { return false }
        guard let scheme = url.scheme,
              scheme.caseInsensitiveCompare(attempt.callbackScheme) == .orderedSame,
              (url.host == nil || url.host?.isEmpty == true),
              url.path == attempt.callbackPath
        else {
            return false
        }
        if !attempt.expectedState.isEmpty {
            let callbackState = URLComponents(url: url, resolvingAgainstBaseURL: false)?
                .queryItems?
                .first(where: { $0.name == "state" })?
                .value
            guard callbackState == attempt.expectedState else {
                return false
            }
        }
        finish(attemptId: attempt.id, result: .success(url))
        return true
    }

    @discardableResult
    func reopenActiveURL() -> Bool {
        guard let url = activeAttempt?.authorizationURL else { return false }
        return openURL(url)
    }

    func cancel() {
        guard let attempt = activeAttempt else { return }
        finish(
            attemptId: attempt.id,
            result: .failure(
                NSError(
                    domain: ASWebAuthenticationSessionError.errorDomain,
                    code: ASWebAuthenticationSessionError.canceledLogin.rawValue
                )
            )
        )
    }

    private func finish(attemptId: UUID, result: Result<URL, Error>) {
        guard let attempt = activeAttempt, attempt.id == attemptId else { return }
        activeAttempt = nil
        attempt.timeoutTask?.cancel()
        attempt.continuation.resume(with: result)
    }
    #endif
}
