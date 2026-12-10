import AppKit
import Darwin

// Only called after the bundle's bridge verified the release signature and DMG SHA-256.
enum UpdateInstaller {
    private static let appID = "app.neoread.companion.mac"

    private static func run(_ command: String, _ arguments: [String]) throws {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: command)
        process.arguments = arguments
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try process.run()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else { throw CocoaError(.fileReadCorruptFile) }
    }

    static func replaceInstalledApp(from image: URL, installed: URL, version: String, build: Int) throws -> Bool {
        let fm = FileManager.default
        let destination = installed.standardizedFileURL.resolvingSymlinksInPath()
        let parent = destination.deletingLastPathComponent()
        let allowed = [URL(fileURLWithPath: "/Applications"), fm.homeDirectoryForCurrentUser.appendingPathComponent("Applications")]
        // Do not overwrite an app launched from a disk image, a download, or App Translocation.
        guard allowed.contains(where: { $0.resolvingSymlinksInPath().path == parent.path }),
              Bundle(url: destination)?.bundleIdentifier == appID, fm.isWritableFile(atPath: parent.path),
              fm.isWritableFile(atPath: destination.path) else { return false }
        let mount = fm.temporaryDirectory.appendingPathComponent("NeoRead-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: mount, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        var attached = false
        defer {
            if attached { try? run("/usr/bin/hdiutil", ["detach", mount.path, "-quiet"]) }
            try? fm.removeItem(at: mount)
        }
        try run("/usr/bin/hdiutil", ["attach", image.path, "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mount.path, "-quiet"])
        attached = true
        let candidate = mount.appendingPathComponent("NeoRead 伴侣.app", isDirectory: true)
        let stage = parent.appendingPathComponent(".NeoRead-update-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: stage, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? fm.removeItem(at: stage) }
        let staged = stage.appendingPathComponent("NeoRead 伴侣.app", isDirectory: true)
        try run("/usr/bin/ditto", [candidate.path, staged.path])
        guard let bundle = Bundle(url: staged), bundle.bundleIdentifier == appID,
              bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String == version,
              bundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String == String(build) else {
            throw CocoaError(.fileReadCorruptFile)
        }
        try run("/usr/bin/codesign", ["--verify", "--deep", "--strict", staged.path])
        // The replacement is fully prepared on the same volume. Do not remove the old copy first.
        guard renameatx_np(AT_FDCWD, destination.path, AT_FDCWD, staged.path, UInt32(RENAME_SWAP)) == 0 else {
            if errno == EACCES || errno == EPERM { return false }
            throw CocoaError(.fileWriteUnknown)
        }
        return true
    }

    static func restart(_ installed: URL) throws {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sh")
        process.arguments = ["-c", "i=0; while kill -0 \"$1\" 2>/dev/null && [ \"$i\" -lt 40 ]; do /bin/sleep 0.25; i=$((i+1)); done; exec /usr/bin/open -n \"$2\"",
                             "neoread-restart", String(getpid()), installed.path]
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try process.run()
    }
}
