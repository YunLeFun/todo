// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "YunleDiagnostics",
    platforms: [.iOS(.v16), .macOS(.v13)],
    products: [.library(name: "YunleDiagnostics", targets: ["YunleDiagnostics"])],
    targets: [.target(name: "YunleDiagnostics"), .testTarget(name: "YunleDiagnosticsTests", dependencies: ["YunleDiagnostics"])]
)
