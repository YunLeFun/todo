import AuthenticationServices
import Foundation
import UIKit
import YunleAuth
import YunleAuthBrowser

@MainActor
final class WebAuthSessionPresenter {
    private let webSession = YunleWebAuthSession()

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
}
