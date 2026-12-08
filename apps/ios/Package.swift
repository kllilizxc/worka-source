// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "WorkaMobileCore",
    platforms: [.iOS(.v17), .macOS(.v13)],
    products: [.library(name: "WorkaMobileCore", targets: ["WorkaMobileCore"])],
    targets: [
        .systemLibrary(name: "CSQLite"),
        .target(name: "WorkaMobileCore", dependencies: ["CSQLite"]),
        .testTarget(name: "WorkaMobileCoreTests", dependencies: ["WorkaMobileCore"])
    ]
)
