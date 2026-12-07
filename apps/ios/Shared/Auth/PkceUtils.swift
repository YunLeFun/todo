import Foundation
import YunleAuth

nonisolated enum PkceUtils {
    static func generateRandomToken(byteCount: Int = 32) -> String {
        do {
            return try YunleAuth.PkceUtils.generateRandomToken(byteCount: max(16, byteCount))
        } catch {
            var fallback = [UInt8]()
            fallback.reserveCapacity(max(16, byteCount))
            for _ in 0 ..< max(16, byteCount) {
                fallback.append(UInt8.random(in: 0 ... 255))
            }
            return base64URL(Data(fallback))
        }
    }

    static func computeCodeChallenge(_ codeVerifier: String) -> String {
        (try? YunleAuth.PkceUtils.computeCodeChallenge(codeVerifier)) ?? ""
    }

    static func base64URL(_ data: Data) -> String {
        YunleAuth.PkceUtils.base64URL(data)
    }
}
