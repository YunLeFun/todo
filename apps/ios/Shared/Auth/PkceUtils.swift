import CryptoKit
import Foundation
import Security

nonisolated enum PkceUtils {
    static func generateRandomToken(byteCount: Int = 32) -> String {
        var bytes = [UInt8](repeating: 0, count: max(16, byteCount))
        let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        if status == errSecSuccess {
            return base64URL(Data(bytes))
        }
        var fallback = [UInt8]()
        fallback.reserveCapacity(byteCount)
        for _ in 0 ..< max(16, byteCount) {
            fallback.append(UInt8.random(in: 0 ... 255))
        }
        return base64URL(Data(fallback))
    }

    static func computeCodeChallenge(_ codeVerifier: String) -> String {
        let digest = SHA256.hash(data: Data(codeVerifier.utf8))
        return base64URL(Data(digest))
    }

    static func base64URL(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}
