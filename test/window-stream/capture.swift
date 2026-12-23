import AppKit
import ScreenCaptureKit

func log(_ message: String) {
  FileHandle.standardError.write(Data((message + "\n").utf8))
}

final class Frames: NSObject, SCStreamOutput {
  let context = CIContext()
  let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
  var count = 0
  var bytes = 0
  var encoding = 0.0
  var receiverClosed = false

  func stream(
    _ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType
  ) {
    guard !receiverClosed, let buffer = sample.imageBuffer,
      let info =
        (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
        as? [[SCStreamFrameInfo: Any]])?.first,
      info[.status] as? Int == SCFrameStatus.complete.rawValue
    else { return }
    let start = CACurrentMediaTime()
    guard
      let jpeg = context.jpegRepresentation(
        of: CIImage(cvPixelBuffer: buffer), colorSpace: colorSpace,
        options: [kCGImageDestinationLossyCompressionQuality as CIImageRepresentationOption: 0.88])
    else { return }
    encoding += CACurrentMediaTime() - start
    count += 1
    bytes += jpeg.count
    var length = UInt32(jpeg.count).bigEndian
    do {
      try withUnsafeBytes(of: &length) { try FileHandle.standardOutput.write(contentsOf: Data($0)) }
      try FileHandle.standardOutput.write(contentsOf: jpeg)
    } catch {
      receiverClosed = true
    }
  }
}

struct Failure: Error {
  let message: String
  init(_ message: String) { self.message = message }
}

@MainActor func capture() async throws {
  guard CGPreflightScreenCaptureAccess() else {
    throw Failure("Screen recording is not authorized. No capture started.")
  }
  // Initialize the helper before Chromium so the nonactivating panel doesn't steal focus.
  _ = NSApplication.shared
  NSApp.setActivationPolicy(.accessory)
  let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
  let profile = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  try FileManager.default.createDirectory(at: profile, withIntermediateDirectories: false)
  defer { try? FileManager.default.removeItem(at: profile) }
  let browser = Process()
  browser.executableURL = URL(fileURLWithPath: CommandLine.arguments[1])
  let extensionPath = root.appendingPathComponent("extension").path
  browser.arguments = [
    "--user-data-dir=\(profile.path)", "--no-first-run", "--no-default-browser-check",
    "--disable-background-networking", "--use-mock-keychain", "--window-size=900,640",
    "--window-position=80,100",
    "--disable-extensions-except=\(extensionPath)", "--load-extension=\(extensionPath)",
    CommandLine.arguments[2],
  ]
  browser.standardOutput = FileHandle.nullDevice
  browser.standardError = FileHandle.nullDevice
  try browser.run()
  defer {
    if browser.isRunning {
      browser.terminate()
      browser.waitUntilExit()
    }
  }

  for _ in 0..<50 {
    guard browser.isRunning else { throw Failure("Chromium exited") }
    let content = try await SCShareableContent.excludingDesktopWindows(
      true, onScreenWindowsOnly: true)
    if let window = content.windows.first(where: {
      $0.owningApplication?.processID == browser.processIdentifier
        && $0.title?.contains("Window stream probe") == true && $0.frame.width > 600
    }),
      let display = content.displays.first(where: { $0.frame.contains(window.frame) })
    {
      try await runStream(browser, window, display)
      return
    }
    try await Task.sleep(for: .milliseconds(100))
  }
  throw Failure("No fully visible fixture window found")
}

@MainActor func runStream(_ browser: Process, _ window: SCWindow, _ display: SCDisplay) async throws
{
  let rect = window.frame
  // Only this window and its children are included. Cropping alone would leak other apps.
  let filter = SCContentFilter(display: display, including: [window])
  filter.includeMenuBar = false
  let config = SCStreamConfiguration()
  config.sourceRect = rect.offsetBy(dx: -display.frame.minX, dy: -display.frame.minY)
  config.width = Int(rect.width)
  config.height = Int(rect.height)
  config.includeChildWindows = !CommandLine.arguments.contains("--main-only")
  config.ignoreShadowsDisplay = true
  config.showsCursor = false
  config.minimumFrameInterval = CMTime(value: 1, timescale: 30)
  config.queueDepth = 3

  // The test panel obstructs the page but should never appear in the stream.
  let panel = NSPanel(
    contentRect: NSRect(
      x: rect.minX + 30, y: NSScreen.screens[0].frame.maxY - rect.midY, width: 180, height: 100),
    styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
  panel.backgroundColor = .magenta
  panel.level = .floating
  panel.ignoresMouseEvents = true
  panel.orderFrontRegardless()
  defer { panel.orderOut(nil) }

  // A closed preview must unwind capture and remove the temporary browser profile.
  signal(SIGPIPE, SIG_IGN)
  let frames = Frames()
  let queue = DispatchQueue(label: "jpeg")
  let stream = SCStream(filter: filter, configuration: config, delegate: nil)
  try stream.addStreamOutput(frames, type: .screen, sampleHandlerQueue: queue)
  try await stream.startCapture()
  let start = CACurrentMediaTime()
  var covered = false
  var popupVisible = false
  var popupCount = 0
  while CACurrentMediaTime() - start < 10 && browser.isRunning {
    try await Task.sleep(for: .milliseconds(350))
    if queue.sync(execute: { frames.receiverClosed }) { break }
    let content = try await SCShareableContent.excludingDesktopWindows(
      true, onScreenWindowsOnly: true)
    let own = content.windows.filter {
      $0.owningApplication?.processID == browser.processIdentifier
    }
    // Verify a separate popup was present even in the main-window-only control.
    let popup = own.contains {
      $0.windowID != window.windowID && $0.frame.width > 250 && $0.frame.height > 100
        && rect.contains($0.frame)
    }
    if popup && !popupVisible { popupCount += 1 }
    popupVisible = popup
    if popup {
      covered = content.windows.contains {
        $0.windowID == panel.windowNumber && rect.contains($0.frame)
      }
      if !covered { break }
    }
  }
  try await stream.stopCapture()
  let seconds = CACurrentMediaTime() - start
  queue.sync {
    let fps = Double(frames.count) / seconds
    let mbps = Double(frames.bytes) * 8 / seconds / 1e6
    let ms = frames.encoding * 1000 / Double(max(1, frames.count))
    log(
      String(
        format: "%dx%d: %d frames, %.1f fps, %.2f Mbit/s JPEG, %.2f ms/encode", config.width,
        config.height, frames.count, fps, mbps, ms))
  }
  guard browser.isRunning else { throw Failure("Fixture closed during capture") }
  if queue.sync(execute: { frames.receiverClosed }) { throw Failure("Receiver closed") }
  guard popupCount == 3 else {
    throw Failure("Observed \(popupCount) separate popups, expected 3. Keep the fixture focused.")
  }
  guard covered else { throw Failure("Missing occlusion control") }
}

do { try await capture() } catch {
  log(String(describing: error))
  exit(1)
}
