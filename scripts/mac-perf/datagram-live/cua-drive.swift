import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation

// MARK: - Constants & Keycodes

private let kDefaultBundleId = "local.uniremote.desktop"

private enum KeyCode {
  static let returnKey: CGKeyCode = 36
  static let space: CGKeyCode = 49
  static let delete: CGKeyCode = 51
  static let escape: CGKeyCode = 53
  static let leftArrow: CGKeyCode = 123
  static let rightArrow: CGKeyCode = 124
  static let downArrow: CGKeyCode = 125
  static let upArrow: CGKeyCode = 126

  // Safe unshifted US-ANSI printable ASCII keycodes (never sends Cmd/Ctrl/Alt/Shift).
  static let safeASCII: [Character: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
    "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26,
    "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
    "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, ",": 43, "/": 44, "n": 45, "m": 46,
    ".": 47, " ": 49,
  ]
}

// MARK: - Errors & Output

private enum ExitCode: Int32 {
  case ok = 0
  case runtimeError = 1
  case usageError = 2
}

private struct CLIError: Error {
  let message: String
  let code: ExitCode
  let details: [String: Any]

  init(_ message: String, code: ExitCode = .runtimeError, details: [String: Any] = [:]) {
    self.message = message
    self.code = code
    self.details = details
  }
}

private func printJSON(_ object: [String: Any]) {
  do {
    let data = try JSONSerialization.data(
      withJSONObject: object,
      options: [.prettyPrinted, .sortedKeys]
    )
    if let text = String(data: data, encoding: .utf8) {
      print(text)
    }
  } catch {
    fputs("{\"ok\":false,\"error\":\"Failed to serialize JSON output\"}\n", stdout)
  }
  fflush(stdout)
}

private func emitErrorAndExit(_ err: CLIError) -> Never {
  var payload = err.details
  payload["ok"] = false
  payload["error"] = err.message
  printJSON(payload)
  fputs("Error: \(err.message)\n", stderr)
  fflush(stderr)
  exit(err.code.rawValue)
}

private func sleepMs(_ ms: Int) {
  guard ms > 0 else { return }
  usleep(useconds_t(ms) * 1000)
}

private func jsonVal<T>(_ opt: T?) -> Any {
  if let value = opt { return value }
  return NSNull()
}

private func rectDict(_ rect: CGRect) -> [String: Any] {
  [
    "x": Int(rect.origin.x.rounded()),
    "y": Int(rect.origin.y.rounded()),
    "width": Int(rect.size.width.rounded()),
    "height": Int(rect.size.height.rounded()),
  ]
}

// MARK: - Signal Handling

private final class SignalController: @unchecked Sendable {
  private let lock = NSLock()
  private var stopFlag = false
  private var sources: [DispatchSourceSignal] = []

  func install() {
    let queue = DispatchQueue(label: "cua-drive.signals")
    for sig in [SIGINT, SIGTERM] {
      signal(sig, SIG_IGN)
      let source = DispatchSource.makeSignalSource(signal: sig, queue: queue)
      source.setEventHandler { [weak self] in
        self?.markStop()
      }
      source.resume()
      sources.append(source)
    }
  }

  func markStop() {
    lock.lock()
    stopFlag = true
    lock.unlock()
  }

  var isStopped: Bool {
    lock.lock()
    defer { lock.unlock() }
    return stopFlag
  }
}

// MARK: - Mapping Helpers

private func fpsToDropdownIndex(_ fps: Int) -> Int? {
  switch fps {
  case 30: return 0
  case 60: return 1
  case 120: return 2
  default: return nil
  }
}

private func mediaModeToDropdownIndex(_ mode: Int) -> Int? {
  switch mode {
  case 0: return 0  // TCP 默认
  case 4: return 1  // TCP 字节背压
  case 2: return 2  // QUIC 数据报
  case 1: return 3  // QUIC 数据报 + FEC
  default: return nil
  }
}

private func parseFpsFromText(_ text: String?) -> Int? {
  guard let raw = text?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
    return nil
  }
  if raw == "120" || raw.hasPrefix("120") || raw.contains("120 FPS") { return 120 }
  if raw == "60" || raw.hasPrefix("60") || raw.contains("60 FPS") { return 60 }
  if raw == "30" || raw.hasPrefix("30") || raw.contains("30 FPS") { return 30 }
  return nil
}

private func parseMediaModeFromText(_ text: String?) -> Int? {
  guard let raw = text?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
    return nil
  }
  if raw == "1" || raw.contains("FEC") || raw.contains("+") { return 1 }
  if raw == "2" || raw.contains("QUIC") || raw.contains("数据报") { return 2 }
  if raw == "3" || raw.contains("回退") { return 3 }
  if raw == "4" || raw.contains("背压") || raw.contains("字节") { return 4 }
  if raw == "0" || raw.contains("TCP") || raw.contains("默认") { return 0 }
  return nil
}

private func encoderSlotsToDropdownIndex(_ slots: Int) -> Int? {
  switch slots {
  case 2: return 0  // 2 帧流水 · 追帧率
  case 1: return 1  // 1 帧零排队 · 追延迟
  default: return nil
  }
}

private func parseEncoderSlotsFromText(_ text: String?) -> Int? {
  guard let raw = text?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
    return nil
  }
  if raw == "1" || raw.contains("1 帧") || raw.contains("零排队") { return 1 }
  if raw == "2" || raw.contains("2 帧") || raw.contains("流水") { return 2 }
  return nil
}

// MARK: - CLI Argument Parsing

private struct CommonOptions {
  var bundleId: String = kDefaultBundleId
  var pid: pid_t? = nil
  var keepFront: Bool = false
}

private enum Command {
  case help
  case inspect(CommonOptions)
  case selectPrefs(CommonOptions, fps: Int, mode: Int?, latest: Bool?, slots: Int?)
  case connect(CommonOptions, timeoutSec: Double)
  case disconnect(CommonOptions, timeoutSec: Double)
  case togglePerf(CommonOptions, open: Bool)
  case setFullscreen(CommonOptions, enable: Bool, timeoutSec: Double)
  case exportCsv(CommonOptions, sheetTimeoutSec: Double)
  case dailyWorkload(CommonOptions, seconds: Double, seed: UInt64)
}

private func usageText() -> String {
  """
  Usage: cua-drive <subcommand> [options]

  macOS Accessibility (AX) + CoreGraphics automation CLI for Uni Remote live testing.

  Subcommands:
    --help, -h
        Print this help message and exit 0.

    inspect [--bundle-id <id>] [--pid <pid>]
        Non-destructive JSON readout (never activates Uni Remote or sends input):
        pid, windows, view/phase (home/desktop/login/overlay), fps, media-mode,
        latest-frame state, and performance panel summary if open.

    select-prefs --fps <60|120> [--mode <0|4|2|1>] [--latest <on|off>] [--slots <1|2>] [--keep-front]
        Activates Uni Remote (restoring prior frontmost app unless --keep-front),
        selects fps and (when #media-mode exists) media-mode (0->TCP默认, 4->TCP字节背压,
        2->QUIC数据报, 1->QUIC数据报+FEC), optionally toggles latest-frame and #encoder-slots
        (2->2 帧流水, 1->1 帧零排队), and verifies live AX values before printing JSON.

    set-fullscreen --enable <true|false> [--timeout <sec>] [--keep-front]
        Sets macOS native fullscreen on the Uni Remote window via AXFullScreen and
        waits until the transition completes.

    connect [--timeout <sec>] [--keep-front]
        Focuses id=connect, presses Return, and waits up to 2s (or --timeout)
        for UI transition out of home screen.

    disconnect [--timeout <sec>] [--keep-front]
        Triggers session disconnect (#end or #cancel) cleanly and verifies
        return to home screen (id=connect visible).

    toggle-perf --open <true|false> [--keep-front]
        Ensures the performance panel matches --open and reads out the active
        route text and key metrics from AX.

    export-csv [--sheet-timeout <sec>] [--keep-front]
        Ensures performance panel is open, triggers id=perf-export, waits up to
        4s for NSSavePanel (AXSheet), presses Return to save into ~/Documents/,
        waits up to 4s for AXSheet to close, and prints {ok: true, exported: true}.

    daily-workload --seconds <N> [--seed <uint>] [--keep-front]
        Runs a deterministic, realistic daily-use interactive loop strictly
        inside the Uni Remote viewer window bounds (inset 80px from edges,
        below top 64px toolbar, never touching macOS menu bar or Dock):
        smooth reading/code scrolling, smooth pointer sweeps + card drag-and-drop,
        safe ASCII typing bursts (no Cmd/Ctrl shortcuts), and 1-2s reading pauses.
        Restores prior frontmost app on completion unless --keep-front is set.

  Common options (accepted on any subcommand):
    --bundle-id <id>   Target macOS bundle identifier (default: local.uniremote.desktop)
    --pid <pid>        Target specific process ID
    --keep-front       Do not restore prior frontmost app on exit
  """
}

private func parseFlagValue(_ args: [String], index: inout Int, flag: String) throws -> String {
  if let eq = args[index].firstIndex(of: "=") {
    let val = String(args[index][args[index].index(after: eq)...])
    if val.isEmpty {
      throw CLIError("Missing value for \(flag)", code: .usageError)
    }
    return val
  }
  guard index + 1 < args.count else {
    throw CLIError("Missing value for \(flag)", code: .usageError)
  }
  index += 1
  return args[index]
}

private func splitFlagName(_ token: String) -> String {
  if token.hasPrefix("--"), let eq = token.firstIndex(of: "=") {
    return String(token[..<eq])
  }
  return token
}

private func parseCommonFlag(
  _ token: String,
  args: [String],
  index: inout Int,
  common: inout CommonOptions,
  seen: inout Set<String>
) throws -> Bool {
  let flag = splitFlagName(token)
  switch flag {
  case "--bundle-id":
    guard seen.insert(flag).inserted else {
      throw CLIError("Duplicate option: \(flag)", code: .usageError)
    }
    let val = try parseFlagValue(args, index: &index, flag: flag)
    guard !val.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      throw CLIError("--bundle-id must be non-empty", code: .usageError)
    }
    common.bundleId = val
    return true
  case "--pid":
    guard seen.insert(flag).inserted else {
      throw CLIError("Duplicate option: \(flag)", code: .usageError)
    }
    let val = try parseFlagValue(args, index: &index, flag: flag)
    guard let parsed = Int32(val), parsed > 0 else {
      throw CLIError("--pid must be a positive integer (got \"\(val)\")", code: .usageError)
    }
    common.pid = parsed
    return true
  case "--keep-front":
    if token.contains("=") {
      throw CLIError("--keep-front does not accept a value", code: .usageError)
    }
    common.keepFront = true
    return true
  default:
    return false
  }
}

private func parseStrictPositiveDouble(_ raw: String, flag: String, min: Double, max: Double) throws -> Double {
  guard let val = Double(raw), val.isFinite, val >= min, val <= max else {
    throw CLIError("\(flag) must be a number between \(min) and \(max) (got \"\(raw)\")", code: .usageError)
  }
  return val
}

private func parseArguments(_ rawArgs: [String]) throws -> Command {
  guard let sub = rawArgs.first else {
    throw CLIError("Missing subcommand. Run with --help for usage.", code: .usageError)
  }
  if sub == "--help" || sub == "-h" || sub == "help" {
    return .help
  }

  let rest = Array(rawArgs.dropFirst())
  if rest.contains("--help") || rest.contains("-h") {
    return .help
  }

  var common = CommonOptions()
  var seen = Set<String>()
  var i = 0

  switch sub {
  case "inspect":
    while i < rest.count {
      let tok = rest[i]
      if try parseCommonFlag(tok, args: rest, index: &i, common: &common, seen: &seen) {
        i += 1
        continue
      }
      throw CLIError("Unknown option for inspect: \(tok)", code: .usageError)
    }
    return .inspect(common)

  case "select-prefs":
    var fps: Int?
    var mode: Int?
    var latest: Bool?
    var slots: Int?
    while i < rest.count {
      let tok = rest[i]
      if try parseCommonFlag(tok, args: rest, index: &i, common: &common, seen: &seen) {
        i += 1
        continue
      }
      let flag = splitFlagName(tok)
      switch flag {
      case "--fps":
        guard seen.insert(flag).inserted else {
          throw CLIError("Duplicate option: \(flag)", code: .usageError)
        }
        let val = try parseFlagValue(rest, index: &i, flag: flag)
        guard let n = Int(val), (n == 60 || n == 120) else {
          throw CLIError("--fps must be 60 or 120 (got \"\(val)\")", code: .usageError)
        }
        fps = n
      case "--mode":
        guard seen.insert(flag).inserted else {
          throw CLIError("Duplicate option: \(flag)", code: .usageError)
        }
        let val = try parseFlagValue(rest, index: &i, flag: flag)
        guard let n = Int(val), mediaModeToDropdownIndex(n) != nil else {
          throw CLIError("--mode must be one of 0, 4, 2, 1 (got \"\(val)\")", code: .usageError)
        }
        mode = n
      case "--latest":
        guard seen.insert(flag).inserted else {
          throw CLIError("Duplicate option: \(flag)", code: .usageError)
        }
        let val = try parseFlagValue(rest, index: &i, flag: flag).lowercased()
        switch val {
        case "on": latest = true
        case "off": latest = false
        default:
          throw CLIError("--latest must be on or off (got \"\(val)\")", code: .usageError)
        }
      case "--slots":
        guard seen.insert(flag).inserted else {
          throw CLIError("Duplicate option: \(flag)", code: .usageError)
        }
        let val = try parseFlagValue(rest, index: &i, flag: flag)
        guard let n = Int(val), encoderSlotsToDropdownIndex(n) != nil else {
          throw CLIError("--slots must be 1 or 2 (got \"\(val)\")", code: .usageError)
        }
        slots = n
      default:
        throw CLIError("Unknown option for select-prefs: \(tok)", code: .usageError)
      }
      i += 1
    }
    guard let resolvedFps = fps else {
      throw CLIError("select-prefs requires --fps <60|120>", code: .usageError)
    }
    return .selectPrefs(common, fps: resolvedFps, mode: mode, latest: latest, slots: slots)

  case "set-fullscreen":
    var enableVal: Bool?
    var timeoutSec = 6.0
    while i < rest.count {
      let tok = rest[i]
      if try parseCommonFlag(tok, args: rest, index: &i, common: &common, seen: &seen) {
        i += 1
        continue
      }
      let flag = splitFlagName(tok)
      switch flag {
      case "--enable":
        guard seen.insert(flag).inserted else {
          throw CLIError("Duplicate option: \(flag)", code: .usageError)
        }
        let val = try parseFlagValue(rest, index: &i, flag: flag).lowercased()
        switch val {
        case "true": enableVal = true
        case "false": enableVal = false
        default:
          throw CLIError("--enable must be true or false (got \"\(val)\")", code: .usageError)
        }
      case "--timeout":
        guard seen.insert(flag).inserted else {
          throw CLIError("Duplicate option: \(flag)", code: .usageError)
        }
        let val = try parseFlagValue(rest, index: &i, flag: flag)
        timeoutSec = try parseStrictPositiveDouble(val, flag: flag, min: 0.5, max: 30.0)
      default:
        throw CLIError("Unknown option for set-fullscreen: \(tok)", code: .usageError)
      }
      i += 1
    }
    guard let resolvedEnable = enableVal else {
      throw CLIError("set-fullscreen requires --enable <true|false>", code: .usageError)
    }
    return .setFullscreen(common, enable: resolvedEnable, timeoutSec: timeoutSec)

  case "connect":
    var timeoutSec = 2.0
    while i < rest.count {
      let tok = rest[i]
      if try parseCommonFlag(tok, args: rest, index: &i, common: &common, seen: &seen) {
        i += 1
        continue
      }
      let flag = splitFlagName(tok)
      if flag == "--timeout" {
        guard seen.insert(flag).inserted else {
          throw CLIError("Duplicate option: \(flag)", code: .usageError)
        }
        let val = try parseFlagValue(rest, index: &i, flag: flag)
        timeoutSec = try parseStrictPositiveDouble(val, flag: flag, min: 0.2, max: 30.0)
      } else {
        throw CLIError("Unknown option for connect: \(tok)", code: .usageError)
      }
      i += 1
    }
    return .connect(common, timeoutSec: timeoutSec)

  case "disconnect":
    var timeoutSec = 4.0
    while i < rest.count {
      let tok = rest[i]
      if try parseCommonFlag(tok, args: rest, index: &i, common: &common, seen: &seen) {
        i += 1
        continue
      }
      let flag = splitFlagName(tok)
      if flag == "--timeout" {
        guard seen.insert(flag).inserted else {
          throw CLIError("Duplicate option: \(flag)", code: .usageError)
        }
        let val = try parseFlagValue(rest, index: &i, flag: flag)
        timeoutSec = try parseStrictPositiveDouble(val, flag: flag, min: 0.5, max: 30.0)
      } else {
        throw CLIError("Unknown option for disconnect: \(tok)", code: .usageError)
      }
      i += 1
    }
    return .disconnect(common, timeoutSec: timeoutSec)

  case "toggle-perf":
    var openVal: Bool?
    while i < rest.count {
      let tok = rest[i]
      if try parseCommonFlag(tok, args: rest, index: &i, common: &common, seen: &seen) {
        i += 1
        continue
      }
      let flag = splitFlagName(tok)
      if flag == "--open" {
        guard seen.insert(flag).inserted else {
          throw CLIError("Duplicate option: \(flag)", code: .usageError)
        }
        let val = try parseFlagValue(rest, index: &i, flag: flag).lowercased()
        switch val {
        case "true": openVal = true
        case "false": openVal = false
        default:
          throw CLIError("--open must be true or false (got \"\(val)\")", code: .usageError)
        }
      } else {
        throw CLIError("Unknown option for toggle-perf: \(tok)", code: .usageError)
      }
      i += 1
    }
    guard let resolvedOpen = openVal else {
      throw CLIError("toggle-perf requires --open <true|false>", code: .usageError)
    }
    return .togglePerf(common, open: resolvedOpen)

  case "export-csv":
    var sheetTimeoutSec = 4.0
    while i < rest.count {
      let tok = rest[i]
      if try parseCommonFlag(tok, args: rest, index: &i, common: &common, seen: &seen) {
        i += 1
        continue
      }
      let flag = splitFlagName(tok)
      if flag == "--sheet-timeout" {
        guard seen.insert(flag).inserted else {
          throw CLIError("Duplicate option: \(flag)", code: .usageError)
        }
        let val = try parseFlagValue(rest, index: &i, flag: flag)
        sheetTimeoutSec = try parseStrictPositiveDouble(val, flag: flag, min: 0.5, max: 30.0)
      } else {
        throw CLIError("Unknown option for export-csv: \(tok)", code: .usageError)
      }
      i += 1
    }
    return .exportCsv(common, sheetTimeoutSec: sheetTimeoutSec)

  case "daily-workload":
    var seconds: Double?
    var seed: UInt64 = 20261225
    while i < rest.count {
      let tok = rest[i]
      if try parseCommonFlag(tok, args: rest, index: &i, common: &common, seen: &seen) {
        i += 1
        continue
      }
      let flag = splitFlagName(tok)
      switch flag {
      case "--seconds":
        guard seen.insert(flag).inserted else {
          throw CLIError("Duplicate option: \(flag)", code: .usageError)
        }
        let val = try parseFlagValue(rest, index: &i, flag: flag)
        seconds = try parseStrictPositiveDouble(val, flag: flag, min: 1.0, max: 3600.0)
      case "--seed":
        guard seen.insert(flag).inserted else {
          throw CLIError("Duplicate option: \(flag)", code: .usageError)
        }
        let val = try parseFlagValue(rest, index: &i, flag: flag)
        guard let s = UInt64(val) else {
          throw CLIError("--seed must be an unsigned integer (got \"\(val)\")", code: .usageError)
        }
        seed = s
      default:
        throw CLIError("Unknown option for daily-workload: \(tok)", code: .usageError)
      }
      i += 1
    }
    guard let resolvedSeconds = seconds else {
      throw CLIError("daily-workload requires --seconds <N>", code: .usageError)
    }
    return .dailyWorkload(common, seconds: resolvedSeconds, seed: seed)

  default:
    throw CLIError("Unknown subcommand: \(sub). Run with --help for usage.", code: .usageError)
  }
}

// MARK: - Accessibility Helpers

private struct AXBox: Hashable {
  let element: AXUIElement

  static func == (lhs: AXBox, rhs: AXBox) -> Bool {
    CFEqual(lhs.element, rhs.element)
  }

  func hash(into hasher: inout Hasher) {
    hasher.combine(CFHash(element))
  }
}

private func axCopy(_ element: AXUIElement, _ attribute: String) -> AnyObject? {
  var value: CFTypeRef?
  let err = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
  guard err == .success, let unwrapped = value else { return nil }
  return unwrapped
}

private func axString(_ element: AXUIElement, _ attribute: String) -> String? {
  guard let val = axCopy(element, attribute) else { return nil }
  if let s = val as? String { return s }
  if let n = val as? NSNumber { return n.stringValue }
  return nil
}

private func axBool(_ element: AXUIElement, _ attribute: String) -> Bool? {
  guard let val = axCopy(element, attribute) else { return nil }
  if let b = val as? Bool { return b }
  if let n = val as? NSNumber { return n.boolValue }
  if let s = val as? String {
    let lower = s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if lower == "true" || lower == "1" { return true }
    if lower == "false" || lower == "0" { return false }
  }
  return nil
}

private func axElements(_ element: AXUIElement, _ attribute: String) -> [AXUIElement] {
  guard let val = axCopy(element, attribute), let arr = val as? [AXUIElement] else {
    return []
  }
  return arr
}

private func axPoint(_ element: AXUIElement) -> CGPoint? {
  guard let val = axCopy(element, kAXPositionAttribute),
        CFGetTypeID(val) == AXValueGetTypeID()
  else {
    return nil
  }
  let axVal = val as! AXValue
  var pt = CGPoint.zero
  guard AXValueGetType(axVal) == .cgPoint, AXValueGetValue(axVal, .cgPoint, &pt) else {
    return nil
  }
  return pt
}

private func axSize(_ element: AXUIElement) -> CGSize? {
  guard let val = axCopy(element, kAXSizeAttribute),
        CFGetTypeID(val) == AXValueGetTypeID()
  else {
    return nil
  }
  let axVal = val as! AXValue
  var sz = CGSize.zero
  guard AXValueGetType(axVal) == .cgSize, AXValueGetValue(axVal, .cgSize, &sz) else {
    return nil
  }
  return sz
}

private func axFrame(_ element: AXUIElement) -> CGRect? {
  guard let origin = axPoint(element), let size = axSize(element) else { return nil }
  return CGRect(origin: origin, size: size)
}

private func axRole(_ element: AXUIElement) -> String? {
  axString(element, kAXRoleAttribute)
}

private func axSubrole(_ element: AXUIElement) -> String? {
  axString(element, kAXSubroleAttribute)
}

private func axDOMId(_ element: AXUIElement) -> String? {
  axString(element, "AXDOMIdentifier")
}

private func axEnabled(_ element: AXUIElement) -> Bool? {
  axBool(element, kAXEnabledAttribute)
}

private func axFocused(_ element: AXUIElement) -> Bool? {
  axBool(element, kAXFocusedAttribute)
}

private func axIsElementVisible(_ element: AXUIElement) -> Bool {
  if let frame = axFrame(element) {
    return frame.width > 0.5 && frame.height > 0.5
  }
  return true
}

private func axCheckboxChecked(_ element: AXUIElement) -> Bool? {
  axBool(element, kAXValueAttribute)
}

private func collectSubtreeText(_ root: AXUIElement, maxNodes: Int = 600) -> [String] {
  var results: [String] = []
  var visited = Set<AXBox>()
  var stack: [(AXUIElement, Int)] = [(root, 0)]
  var seenNodes = 0

  while !stack.isEmpty && seenNodes < maxNodes {
    let (el, depth) = stack.removeLast()
    if depth > 24 { continue }
    let box = AXBox(element: el)
    if visited.contains(box) { continue }
    visited.insert(box)
    seenNodes += 1

    let role = axRole(el) ?? ""
    if role == "AXStaticText" {
      if let v = axString(el, kAXValueAttribute)?.trimmingCharacters(in: .whitespacesAndNewlines),
         !v.isEmpty
      {
        if results.last != v { results.append(v) }
      } else if let t = axString(el, kAXTitleAttribute)?.trimmingCharacters(in: .whitespacesAndNewlines),
                !t.isEmpty
      {
        if results.last != t { results.append(t) }
      }
      continue
    }

    let children = axElements(el, kAXChildrenAttribute)
    if children.isEmpty {
      let candidate =
        axString(el, kAXValueAttribute)
        ?? axString(el, kAXTitleAttribute)
        ?? axString(el, kAXDescriptionAttribute)
      if let text = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
        if results.last != text { results.append(text) }
      }
    } else {
      for child in children.reversed() {
        stack.append((child, depth + 1))
      }
    }
  }
  return results
}

private func axControlText(_ element: AXUIElement) -> String? {
  if let v = axString(element, kAXValueAttribute)?.trimmingCharacters(in: .whitespacesAndNewlines),
     !v.isEmpty
  {
    return v
  }
  if let t = axString(element, kAXTitleAttribute)?.trimmingCharacters(in: .whitespacesAndNewlines),
     !t.isEmpty
  {
    return t
  }
  let parts = collectSubtreeText(element, maxNodes: 60)
  let joined = parts.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
  return joined.isEmpty ? nil : joined
}

private struct DOMSnapshot {
  let byId: [String: [AXUIElement]]
  let nodeCount: Int

  func element(_ id: String, visibleOnly: Bool = true) -> AXUIElement? {
    guard let list = byId[id], !list.isEmpty else { return nil }
    if visibleOnly {
      if let vis = list.first(where: { axIsElementVisible($0) }) {
        return vis
      }
      return nil
    }
    return list.first(where: { axIsElementVisible($0) }) ?? list.first
  }

  func isVisible(_ id: String) -> Bool {
    element(id, visibleOnly: true) != nil
  }
}

private func buildDOMSnapshot(root: AXUIElement, maxNodes: Int = 6000) -> DOMSnapshot {
  var byId: [String: [AXUIElement]] = [:]
  var visited = Set<AXBox>()
  var queue: [(AXUIElement, Int)] = [(root, 0)]
  var head = 0
  var visitedCount = 0

  while head < queue.count && visitedCount < maxNodes {
    let (el, depth) = queue[head]
    head += 1
    if depth > 40 { continue }
    let box = AXBox(element: el)
    if visited.contains(box) { continue }
    visited.insert(box)
    visitedCount += 1

    if let domId = axDOMId(el), !domId.isEmpty {
      byId[domId, default: []].append(el)
    }

    let children = axElements(el, kAXChildrenAttribute)
    for child in children {
      queue.append((child, depth + 1))
    }
  }

  return DOMSnapshot(byId: byId, nodeCount: visitedCount)
}

private func findSaveSheet(appEl: AXUIElement, windowEl: AXUIElement) -> AXUIElement? {
  // 1. Standard attached sheets on the window.
  let sheets = axElements(windowEl, "AXSheets")
  if let first = sheets.first {
    return first
  }
  // 2. Direct AXSheet child inside window children.
  for child in axElements(windowEl, kAXChildrenAttribute) {
    if axRole(child) == "AXSheet" {
      return child
    }
  }
  // 3. Fallback: detached save dialog window owned by the app.
  for win in axElements(appEl, kAXWindowsAttribute) {
    if CFEqual(win, windowEl) { continue }
    let role = axRole(win) ?? ""
    let subrole = axSubrole(win) ?? ""
    if role == "AXSheet" || subrole == "AXDialog" {
      return win
    }
  }
  return nil
}

private func extractSheetFilename(_ sheet: AXUIElement) -> String? {
  var visited = Set<AXBox>()
  var queue: [(AXUIElement, Int)] = [(sheet, 0)]
  var head = 0
  while head < queue.count && visited.count < 400 {
    let (el, depth) = queue[head]
    head += 1
    if depth > 16 { continue }
    let box = AXBox(element: el)
    if visited.contains(box) { continue }
    visited.insert(box)

    let role = axRole(el) ?? ""
    if role == "AXTextField" || role == "AXComboBox" {
      if let v = axString(el, kAXValueAttribute)?.trimmingCharacters(in: .whitespacesAndNewlines),
         !v.isEmpty
      {
        if v.contains("Uni-Remote-") || v.hasSuffix(".csv") {
          return v
        }
      }
    }
    for child in axElements(el, kAXChildrenAttribute) {
      queue.append((child, depth + 1))
    }
  }
  return nil
}

// MARK: - Target App Discovery & Activation Guard

private func requirePermissions(needPostEvents: Bool) throws {
  if !AXIsProcessTrusted() {
    throw CLIError(
      "Accessibility permission not granted (AXIsProcessTrusted=false). Enable in System Settings -> Privacy & Security -> Accessibility."
    )
  }
  if needPostEvents && !CGPreflightPostEventAccess() {
    throw CLIError(
      "Event posting permission not granted (CGPreflightPostEventAccess=false). Enable Accessibility / Input permissions."
    )
  }
}

private func findTargetApp(_ common: CommonOptions) throws -> NSRunningApplication {
  if let pid = common.pid {
    guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated else {
      throw CLIError("No running application found with pid \(pid)")
    }
    return app
  }
  let matches = NSRunningApplication.runningApplications(withBundleIdentifier: common.bundleId)
    .filter { !$0.isTerminated }
  if let regular = matches.first(where: { $0.activationPolicy == .regular }) {
    return regular
  }
  if let first = matches.first {
    return first
  }
  throw CLIError("Target application not running (bundleId: \(common.bundleId))")
}

private func findPrimaryWindow(appEl: AXUIElement) -> (primary: AXUIElement?, all: [AXUIElement]) {
  let all = axElements(appEl, kAXWindowsAttribute)
  if let mainObj = axCopy(appEl, kAXMainWindowAttribute),
     CFGetTypeID(mainObj) == AXUIElementGetTypeID()
  {
    let win = mainObj as! AXUIElement
    return (win, all)
  }
  if let focusedObj = axCopy(appEl, kAXFocusedWindowAttribute),
     CFGetTypeID(focusedObj) == AXUIElementGetTypeID()
  {
    let win = focusedObj as! AXUIElement
    return (win, all)
  }
  if let standard = all.first(where: { axSubrole($0) == "AXStandardWindow" }) {
    return (standard, all)
  }
  return (all.first, all)
}

private func ensureDOMSnapshot(appEl: AXUIElement, windowEl: AXUIElement, allowEnableManualAX: Bool) -> DOMSnapshot {
  let alreadyManual = axBool(appEl, "AXManualAccessibility") == true
  if allowEnableManualAX && !alreadyManual {
    // Electron 45+ exposes partial AX trees before AXManualAccessibility=true,
    // returning empty strings for AXCheckBox/AXRadioButton AXValue until full AX
    // mode finishes initializing. Setting AXManualAccessibility does NOT activate
    // the app or inject any input events.
    _ = AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    let deadline = Date().addingTimeInterval(0.9)
    var latestSnap = buildDOMSnapshot(root: windowEl)
    while Date() < deadline {
      sleepMs(60)
      latestSnap = buildDOMSnapshot(root: windowEl)
      if !latestSnap.byId.isEmpty {
        // If checkboxes exist on screen, wait until AXValue upgrades from "" to boolean 0/1.
        let sampleCheckbox = latestSnap.element("latest-frame") ?? latestSnap.element("local-cursor")
        if sampleCheckbox == nil || axCheckboxChecked(sampleCheckbox!) != nil {
          return latestSnap
        }
      }
    }
    return latestSnap
  }

  let initial = buildDOMSnapshot(root: windowEl)
  if !initial.byId.isEmpty {
    return initial
  }
  sleepMs(100)
  return buildDOMSnapshot(root: windowEl)
}

private final class FrontAppGuard {
  private let targetApp: NSRunningApplication
  private let priorApp: NSRunningApplication?
  private let keepFront: Bool
  private var restored = false

  init(targetApp: NSRunningApplication, keepFront: Bool) {
    self.targetApp = targetApp
    self.keepFront = keepFront
    let front = NSWorkspace.shared.frontmostApplication
    if let front, front.processIdentifier != targetApp.processIdentifier {
      self.priorApp = front
    } else {
      self.priorApp = nil
    }
  }

  func activateTarget(windowEl: AXUIElement?) throws {
    if targetApp.isHidden {
      targetApp.unhide()
    }
    let axApp = AXUIElementCreateApplication(targetApp.processIdentifier)
    _ = AXUIElementSetAttributeValue(axApp, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    _ = targetApp.activate()
    if let win = windowEl {
      _ = AXUIElementSetAttributeValue(win, kAXMainAttribute as CFString, kCFBooleanTrue)
      _ = AXUIElementPerformAction(win, kAXRaiseAction as CFString)
    }
    if NSWorkspace.shared.frontmostApplication?.processIdentifier != targetApp.processIdentifier,
       let bundleURL = targetApp.bundleURL {
      let proc = Process()
      proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
      proc.arguments = ["-a", bundleURL.path]
      try? proc.run()
      proc.waitUntilExit()
    }

    let deadline = Date().addingTimeInterval(2.5)
    while Date() < deadline {
      if NSWorkspace.shared.frontmostApplication?.processIdentifier == targetApp.processIdentifier {
        sleepMs(80)
        return
      }
      _ = AXUIElementSetAttributeValue(axApp, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
      _ = targetApp.activate()
      sleepMs(40)
    }

    throw CLIError(
      "Failed to activate Uni Remote (pid=\(targetApp.processIdentifier)) within 2.5s"
    )
  }

  func restore() {
    guard !restored, !keepFront else { return }
    restored = true
    guard let prior = priorApp, !prior.isTerminated else { return }
    let axPrior = AXUIElementCreateApplication(prior.processIdentifier)
    _ = AXUIElementSetAttributeValue(axPrior, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    _ = prior.activate()
    let deadline = Date().addingTimeInterval(0.4)
    while Date() < deadline {
      if NSWorkspace.shared.frontmostApplication?.processIdentifier == prior.processIdentifier {
        break
      }
      sleepMs(20)
    }
  }

  deinit {
    restore()
  }
}

// MARK: - CoreGraphics Input Driver

private final class EventDriver {
  private let source: CGEventSource?
  private var isLeftMouseDown = false
  private var lastMousePosition = CGPoint.zero

  init() {
    self.source = CGEventSource(stateID: .hidSystemState)
  }

  func sendKey(_ keyCode: CGKeyCode, flags: CGEventFlags = [], holdMs: Int = 18, afterMs: Int = 35) throws {
    guard let down = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: true),
          let up = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false)
    else {
      throw CLIError("Failed to construct CGEvent for keyCode \(keyCode)")
    }
    down.flags = flags
    up.flags = flags
    down.post(tap: .cghidEventTap)
    sleepMs(holdMs)
    up.post(tap: .cghidEventTap)
    sleepMs(afterMs)
  }

  func moveMouse(to point: CGPoint) throws {
    guard let ev = CGEvent(
      mouseEventSource: source,
      mouseType: .mouseMoved,
      mouseCursorPosition: point,
      mouseButton: .left
    ) else {
      throw CLIError("Failed to construct mouseMoved CGEvent")
    }
    ev.flags = []
    ev.post(tap: .cghidEventTap)
    lastMousePosition = point
  }

  func leftMouseDown(at point: CGPoint) throws {
    guard let ev = CGEvent(
      mouseEventSource: source,
      mouseType: .leftMouseDown,
      mouseCursorPosition: point,
      mouseButton: .left
    ) else {
      throw CLIError("Failed to construct leftMouseDown CGEvent")
    }
    ev.flags = []
    ev.setIntegerValueField(.mouseEventClickState, value: 1)
    ev.post(tap: .cghidEventTap)
    isLeftMouseDown = true
    lastMousePosition = point
  }

  func leftMouseDragged(to point: CGPoint) throws {
    guard let ev = CGEvent(
      mouseEventSource: source,
      mouseType: .leftMouseDragged,
      mouseCursorPosition: point,
      mouseButton: .left
    ) else {
      throw CLIError("Failed to construct leftMouseDragged CGEvent")
    }
    ev.flags = []
    ev.post(tap: .cghidEventTap)
    lastMousePosition = point
  }

  func leftMouseUp(at point: CGPoint) throws {
    guard let ev = CGEvent(
      mouseEventSource: source,
      mouseType: .leftMouseUp,
      mouseCursorPosition: point,
      mouseButton: .left
    ) else {
      throw CLIError("Failed to construct leftMouseUp CGEvent")
    }
    ev.flags = []
    ev.setIntegerValueField(.mouseEventClickState, value: 1)
    ev.post(tap: .cghidEventTap)
    isLeftMouseDown = false
    lastMousePosition = point
  }

  func releaseMouseIfHeld() {
    guard isLeftMouseDown else { return }
    if let ev = CGEvent(
      mouseEventSource: source,
      mouseType: .leftMouseUp,
      mouseCursorPosition: lastMousePosition,
      mouseButton: .left
    ) {
      ev.flags = []
      ev.post(tap: .cghidEventTap)
    }
    isLeftMouseDown = false
  }

  func postScroll(deltaY: Int32, deltaX: Int32 = 0) throws {
    guard let ev = CGEvent(
      scrollWheelEvent2Source: source,
      units: .pixel,
      wheelCount: 2,
      wheel1: deltaY,
      wheel2: deltaX,
      wheel3: 0
    ) else {
      throw CLIError("Failed to construct scrollWheel CGEvent")
    }
    ev.flags = []
    ev.post(tap: .cghidEventTap)
  }

  deinit {
    releaseMouseIfHeld()
  }
}

// MARK: - AX Focus & Control Actions

private func focusElement(_ element: AXUIElement, timeoutMs: Int = 400) -> Bool {
  _ = AXUIElementPerformAction(element, "AXScrollToVisible" as CFString)
  _ = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
  let deadline = Date().addingTimeInterval(Double(timeoutMs) / 1000.0)
  while Date() < deadline {
    if axFocused(element) == true {
      sleepMs(60)
      return true
    }
    sleepMs(20)
  }
  return axFocused(element) == true
}

private func selectDropdownById(
  id: String,
  targetIndex: Int,
  appEl: AXUIElement,
  windowEl: AXUIElement,
  driver: EventDriver,
  verify: (AXUIElement) -> Bool
) throws -> String? {
  var lastObserved: String? = nil

  for attempt in 1...3 {
    let snap = ensureDOMSnapshot(appEl: appEl, windowEl: windowEl, allowEnableManualAX: true)
    guard let el = snap.element(id) else {
      throw CLIError("Element #\(id) not found in Uni Remote window")
    }
    lastObserved = axControlText(el)
    if verify(el) {
      return lastObserved
    }
    if axEnabled(el) == false {
      throw CLIError("Element #\(id) is currently disabled (value: \(lastObserved ?? "nil"))")
    }
    guard focusElement(el) else {
      if attempt == 3 {
        throw CLIError("Failed to focus #\(id) via AXFocused")
      }
      sleepMs(80)
      continue
    }

    // Verified Electron macOS <select> sequence: Space -> 6x Up -> N x Down -> Return.
    try driver.sendKey(KeyCode.space, holdMs: 20, afterMs: 160)
    for _ in 0..<6 {
      try driver.sendKey(KeyCode.upArrow, holdMs: 15, afterMs: 32)
    }
    for _ in 0..<targetIndex {
      try driver.sendKey(KeyCode.downArrow, holdMs: 15, afterMs: 42)
    }
    sleepMs(50)
    try driver.sendKey(KeyCode.returnKey, holdMs: 20, afterMs: 180)

    let verifyDeadline = Date().addingTimeInterval(0.6)
    while Date() < verifyDeadline {
      let afterSnap = ensureDOMSnapshot(appEl: appEl, windowEl: windowEl, allowEnableManualAX: true)
      if let refreshed = afterSnap.element(id) {
        lastObserved = axControlText(refreshed)
        if verify(refreshed) {
          return lastObserved
        }
      }
      sleepMs(40)
    }

    // Close popup defensively before retry.
    _ = try? driver.sendKey(KeyCode.escape, holdMs: 15, afterMs: 100)
  }

  throw CLIError(
    "Failed to switch #\(id) to dropdown index \(targetIndex) (observed: \(lastObserved ?? "nil"))"
  )
}

private func setCheckboxById(
  id: String,
  desired: Bool,
  appEl: AXUIElement,
  windowEl: AXUIElement,
  driver: EventDriver
) throws -> Bool {
  var lastState: Bool? = nil

  for attempt in 1...3 {
    let snap = ensureDOMSnapshot(appEl: appEl, windowEl: windowEl, allowEnableManualAX: true)
    guard let el = snap.element(id) else {
      throw CLIError("Checkbox #\(id) not found in Uni Remote window")
    }
    lastState = axCheckboxChecked(el)
    if lastState == desired {
      return desired
    }
    if axEnabled(el) == false {
      throw CLIError("Checkbox #\(id) is currently disabled")
    }
    guard focusElement(el) else {
      if attempt == 3 {
        throw CLIError("Failed to focus checkbox #\(id)")
      }
      sleepMs(80)
      continue
    }

    // Space toggles HTML <input type="checkbox"> with real user activation.
    try driver.sendKey(KeyCode.space, holdMs: 20, afterMs: 120)

    let verifyDeadline = Date().addingTimeInterval(0.6)
    while Date() < verifyDeadline {
      let afterSnap = ensureDOMSnapshot(appEl: appEl, windowEl: windowEl, allowEnableManualAX: true)
      if let refreshed = afterSnap.element(id), axCheckboxChecked(refreshed) == desired {
        return desired
      }
      sleepMs(40)
    }
  }

  throw CLIError(
    "Failed to set checkbox #\(id) to \(desired ? "on" : "off") (observed: \(String(describing: lastState)))"
  )
}

private func triggerButtonById(
  id: String,
  appEl: AXUIElement,
  windowEl: AXUIElement,
  driver: EventDriver
) throws {
  let snap = ensureDOMSnapshot(appEl: appEl, windowEl: windowEl, allowEnableManualAX: true)
  guard let btn = snap.element(id) else {
    throw CLIError("Button #\(id) not found in Uni Remote window")
  }
  if axEnabled(btn) == false {
    throw CLIError("Button #\(id) is currently disabled")
  }
  guard focusElement(btn) else {
    throw CLIError("Failed to focus button #\(id) via AXFocused")
  }
  try driver.sendKey(KeyCode.returnKey, holdMs: 22, afterMs: 90)
}

// MARK: - View / State Inspection

private struct ViewSummary {
  let view: String
  let phase: String
  let phaseHeading: String?
  let perfPanelOpen: Bool
  let perfRoute: String?
  let perfRouteCode: Int?
  let perfLatestFrame: String?
  let perfSummaryText: String?
  let perfExportEnabled: Bool
  let perfExportFeedback: String?
  let barMetrics: [String: String]
}

private func inspectViewState(windowEl: AXUIElement, snap: DOMSnapshot) -> ViewSummary {
  let windowTitle = axString(windowEl, kAXTitleAttribute) ?? ""
  let stageEl = snap.element("stage")
  let endEl = snap.element("end")
  let videoEl = snap.element("remote-video")
  let viewerLoginEl = snap.element("viewer-login")
  let confirmLoginEl = snap.element("confirm-login-surface")
  let loginControlOnEl = snap.element("login-control-on")
  let phaseEl = snap.element("phase")
  let cancelEl = snap.element("cancel")
  let openLoginEl = snap.element("open-login")
  let connectEl = snap.element("connect")
  let homeEl = snap.element("home")

  let phaseHeading = phaseEl.flatMap { axControlText($0) }
  let stageDesc = stageEl.flatMap { axString($0, kAXDescriptionAttribute) } ?? ""

  let view: String
  let phase: String

  if stageEl != nil || endEl != nil || videoEl != nil {
    let isLoginStage =
      viewerLoginEl != nil
      || confirmLoginEl != nil
      || loginControlOnEl != nil
      || stageDesc.contains("登录")
      || windowTitle.contains("登录")
    view = isLoginStage ? "login" : "desktop"
    phase = view
  } else if (phaseHeading != nil && !(phaseHeading ?? "").isEmpty) || cancelEl != nil {
    let heading = phaseHeading ?? ""
    let isLoginOverlay =
      openLoginEl != nil || heading.contains("登录") || heading.contains("锁定")
    view = isLoginOverlay ? "login" : "overlay"
    phase = heading.isEmpty ? view : heading
  } else if connectEl != nil || homeEl != nil {
    view = "home"
    phase = "home"
  } else {
    view = "unknown"
    phase = "unknown"
  }

  let perfHudEl = snap.element("perf-hud")
  let perfExportEl = snap.element("perf-export")
  let perfToggleEl = snap.element("perf-toggle")
  let perfTogglePressed = perfToggleEl.flatMap { axBool($0, kAXValueAttribute) } ?? false
  let perfPanelOpen = perfHudEl != nil || perfExportEl != nil || perfTogglePressed

  let perfRoute = snap.element("perf-media-mode").flatMap { axControlText($0) }
  let perfRouteCode = parseMediaModeFromText(perfRoute)
  let perfLatestFrame = snap.element("perf-latest-frame").flatMap { axControlText($0) }
  let perfExportEnabled = perfExportEl.flatMap { axEnabled($0) } ?? false
  let perfExportFeedback = snap.element("perf-export-feedback").flatMap { axControlText($0) }

  var perfSummaryText: String? = nil
  if perfPanelOpen, let hud = perfHudEl {
    let parts = collectSubtreeText(hud, maxNodes: 500)
    if !parts.isEmpty {
      let joined = parts.joined(separator: " | ")
      perfSummaryText = String(joined.prefix(2000))
    }
  }

  var barMetrics: [String: String] = [:]
  let metricIds: [(String, String)] = [
    ("size", "size-stat"),
    ("fps", "fps-stat"),
    ("age", "age-stat"),
    ("rate", "rate-stat"),
    ("rtt", "rtt-stat"),
    ("loss", "loss-stat"),
  ]
  for (key, domId) in metricIds {
    if let el = snap.element(domId), let txt = axControlText(el), !txt.isEmpty {
      barMetrics[key] = txt
    }
  }

  return ViewSummary(
    view: view,
    phase: phase,
    phaseHeading: phaseHeading,
    perfPanelOpen: perfPanelOpen,
    perfRoute: perfRoute,
    perfRouteCode: perfRouteCode,
    perfLatestFrame: perfLatestFrame,
    perfSummaryText: perfSummaryText,
    perfExportEnabled: perfExportEnabled,
    perfExportFeedback: perfExportFeedback,
    barMetrics: barMetrics
  )
}

// MARK: - Subcommand 2: inspect (strictly non-destructive, never activates)

private func runInspect(_ common: CommonOptions) throws {
  let axTrusted = AXIsProcessTrusted()
  let postAccess = CGPreflightPostEventAccess()
  if !axTrusted {
    throw CLIError(
      "Accessibility permission not granted (AXIsProcessTrusted=false)",
      details: ["axTrusted": false, "postEventAccess": postAccess]
    )
  }

  let app = try findTargetApp(common)
  let appEl = AXUIElementCreateApplication(app.processIdentifier)
  let (primaryWindow, allWindows) = findPrimaryWindow(appEl: appEl)

  var windowsJSON: [[String: Any]] = []
  for (idx, win) in allWindows.enumerated() {
    var entry: [String: Any] = [
      "index": idx,
      "title": axString(win, kAXTitleAttribute) ?? "",
      "role": axRole(win) ?? "",
      "subrole": axSubrole(win) ?? "",
      "minimized": axBool(win, kAXMinimizedAttribute) ?? false,
      "main": axBool(win, kAXMainAttribute) ?? false,
      "hasSheet": findSaveSheet(appEl: appEl, windowEl: win) != nil,
    ]
    if let frame = axFrame(win) {
      entry["frame"] = rectDict(frame)
    }
    windowsJSON.append(entry)
  }

  var result: [String: Any] = [
    "ok": true,
    "bundleId": app.bundleIdentifier ?? common.bundleId,
    "pid": Int(app.processIdentifier),
    "isFrontmost": NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier,
    "axTrusted": axTrusted,
    "postEventAccess": postAccess,
    "windows": windowsJSON,
  ]

  guard let win = primaryWindow else {
    result["view"] = "unknown"
    result["phase"] = "no-window"
    printJSON(result)
    return
  }

  // Pure read-only snapshot first; only enable AXManualAccessibility if no DOM IDs are visible.
  let snap = ensureDOMSnapshot(appEl: appEl, windowEl: win, allowEnableManualAX: true)
  let summary = inspectViewState(windowEl: win, snap: snap)

  let fpsEl = snap.element("fps")
  let fpsText = fpsEl.flatMap { axControlText($0) }
  let fpsNumber = parseFpsFromText(fpsText)

  let modeEl = snap.element("media-mode")
  let modeText = modeEl.flatMap { axControlText($0) }
  let modeCode = parseMediaModeFromText(modeText)
  let modeEnabled = modeEl.flatMap { axEnabled($0) }

  let latestEl = snap.element("latest-frame")
  let latestChecked = latestEl.flatMap { axCheckboxChecked($0) }
  let latestEnabled = latestEl.flatMap { axEnabled($0) }

  let hostEl = snap.element("host")
  let resEl = snap.element("resolution")
  let localCursorEl = snap.element("local-cursor")
  let displayVirtualEl = snap.element("display-virtual", visibleOnly: false)
  let displayOriginalEl = snap.element("display-original", visibleOnly: false)
  let displayMode: String?
  if let virtChecked = displayVirtualEl.flatMap({ axCheckboxChecked($0) }), virtChecked {
    displayMode = "virtual"
  } else if let origChecked = displayOriginalEl.flatMap({ axCheckboxChecked($0) }), origChecked {
    displayMode = "original"
  } else {
    displayMode = nil
  }
  let connectEl = snap.element("connect")
  let connectErrEl = snap.element("connect-error")
  let viewerNameEl = snap.element("viewer-name")

  result["view"] = summary.view
  result["phase"] = summary.phase
  result["phaseHeading"] = jsonVal(summary.phaseHeading)
  result["fps"] = jsonVal(fpsText)
  result["fpsNumber"] = jsonVal(fpsNumber)
  let mediaModeDict: [String: Any] = [
    "value": jsonVal(modeText),
    "code": jsonVal(modeCode),
    "enabled": jsonVal(modeEnabled),
  ]
  result["mediaMode"] = mediaModeDict
  let latestFrameDict: [String: Any] = [
    "checked": jsonVal(latestChecked),
    "enabled": jsonVal(latestEnabled),
  ]
  result["latestFrame"] = latestFrameDict
  let homeDict: [String: Any] = [
    "host": jsonVal(hostEl.flatMap { axControlText($0) }),
    "resolution": jsonVal(resEl.flatMap { axControlText($0) }),
    "displayMode": jsonVal(displayMode),
    "localCursorChecked": jsonVal(localCursorEl.flatMap { axCheckboxChecked($0) }),
    "connectVisible": connectEl != nil,
    "connectEnabled": jsonVal(connectEl.flatMap { axEnabled($0) }),
    "connectError": jsonVal(connectErrEl.flatMap { axControlText($0) }),
  ]
  result["home"] = homeDict
  let sessionDict: [String: Any] = [
    "viewerName": jsonVal(viewerNameEl.flatMap { axControlText($0) }),
    "barMetrics": summary.barMetrics,
  ]
  result["session"] = sessionDict
  let perfPanelDict: [String: Any] = [
    "open": summary.perfPanelOpen,
    "route": jsonVal(summary.perfRoute),
    "routeCode": jsonVal(summary.perfRouteCode),
    "latestFrame": jsonVal(summary.perfLatestFrame),
    "exportEnabled": summary.perfExportEnabled,
    "exportFeedback": jsonVal(summary.perfExportFeedback),
    "summaryText": jsonVal(summary.perfSummaryText),
  ]
  result["perfPanel"] = perfPanelDict

  printJSON(result)
}

// MARK: - Subcommand 3: select-prefs

private func runSelectPrefs(_ common: CommonOptions, fps: Int, mode: Int?, latest: Bool?, slots: Int?) throws {
  try requirePermissions(needPostEvents: true)
  guard let fpsIdx = fpsToDropdownIndex(fps) else {
    throw CLIError("Unsupported fps: \(fps)", code: .usageError)
  }
  let modeIdx: Int?
  if let desiredMode = mode {
    guard let idx = mediaModeToDropdownIndex(desiredMode) else {
      throw CLIError("Unsupported mode: \(desiredMode)", code: .usageError)
    }
    modeIdx = idx
  } else {
    modeIdx = nil
  }
  let slotsIdx: Int?
  if let desiredSlots = slots {
    guard let idx = encoderSlotsToDropdownIndex(desiredSlots) else {
      throw CLIError("Unsupported slots: \(desiredSlots)", code: .usageError)
    }
    slotsIdx = idx
  } else {
    slotsIdx = nil
  }

  let app = try findTargetApp(common)
  let appEl = AXUIElementCreateApplication(app.processIdentifier)
  let (primaryWindow, _) = findPrimaryWindow(appEl: appEl)
  guard let win = primaryWindow else {
    throw CLIError("Uni Remote has no accessible window")
  }

  let preSnap = ensureDOMSnapshot(appEl: appEl, windowEl: win, allowEnableManualAX: true)
  let preView = inspectViewState(windowEl: win, snap: preSnap)
  guard preSnap.element("fps") != nil else {
    throw CLIError(
      "Preference control (#fps) not visible; Uni Remote must be on home screen (current view: \(preView.view), phase: \(preView.phase))"
    )
  }
  let hasMediaMode = preSnap.element("media-mode") != nil

  let guardApp = FrontAppGuard(targetApp: app, keepFront: common.keepFront)
  defer { guardApp.restore() }
  try guardApp.activateTarget(windowEl: win)

  let driver = EventDriver()

  // 1. Set #fps first so updateFrameLimit() enables #latest-frame (and optional #media-mode) for 60/120 FPS.
  _ = try selectDropdownById(
    id: "fps",
    targetIndex: fpsIdx,
    appEl: appEl,
    windowEl: win,
    driver: driver,
    verify: { parseFpsFromText(axControlText($0)) == fps }
  )

  // 2. Optionally set #media-mode when the control is present (archived QUIC builds).
  if let desiredMode = mode, let targetModeIdx = modeIdx, hasMediaMode {
    let enableDeadline = Date().addingTimeInterval(0.6)
    while Date() < enableDeadline {
      let snap = ensureDOMSnapshot(appEl: appEl, windowEl: win, allowEnableManualAX: true)
      if let modeEl = snap.element("media-mode"), axEnabled(modeEl) == true {
        break
      }
      sleepMs(40)
    }

    _ = try selectDropdownById(
      id: "media-mode",
      targetIndex: targetModeIdx,
      appEl: appEl,
      windowEl: win,
      driver: driver,
      verify: { parseMediaModeFromText(axControlText($0)) == desiredMode }
    )
  }

  // 3. Optionally set #latest-frame checkbox.
  if let desiredLatest = latest {
    _ = try setCheckboxById(
      id: "latest-frame",
      desired: desiredLatest,
      appEl: appEl,
      windowEl: win,
      driver: driver
    )
  }

  // 3b. Optionally set #encoder-slots dropdown (2->2帧流水, 1->1帧零排队).
  if let desiredSlots = slots, let targetSlotsIdx = slotsIdx {
    let enableDeadline = Date().addingTimeInterval(0.6)
    while Date() < enableDeadline {
      let snap = ensureDOMSnapshot(appEl: appEl, windowEl: win, allowEnableManualAX: true)
      if let slotEl = snap.element("encoder-slots"), axEnabled(slotEl) == true {
        break
      }
      sleepMs(40)
    }
    _ = try selectDropdownById(
      id: "encoder-slots",
      targetIndex: targetSlotsIdx,
      appEl: appEl,
      windowEl: win,
      driver: driver,
      verify: { parseEncoderSlotsFromText(axControlText($0)) == desiredSlots }
    )
  }

  // 4. Final live AX readback verification.
  let finalSnap = ensureDOMSnapshot(appEl: appEl, windowEl: win, allowEnableManualAX: true)
  guard let finalFpsEl = finalSnap.element("fps") else {
    throw CLIError("Could not re-read preference control (#fps) after update")
  }
  let liveFpsText = axControlText(finalFpsEl)
  let liveFps = parseFpsFromText(liveFpsText)
  let finalModeEl = finalSnap.element("media-mode")
  let liveModeText = finalModeEl.flatMap { axControlText($0) }
  let liveMode = parseMediaModeFromText(liveModeText)
  let liveModeEnabled = finalModeEl.flatMap { axEnabled($0) }
  let liveLatestEl = finalSnap.element("latest-frame")
  let liveLatestChecked = liveLatestEl.flatMap { axCheckboxChecked($0) }
  let liveLatestEnabled = liveLatestEl.flatMap { axEnabled($0) }
  let liveSlotsEl = finalSnap.element("encoder-slots")
  let liveSlotsText = liveSlotsEl.flatMap { axControlText($0) }
  let liveSlots = parseEncoderSlotsFromText(liveSlotsText)
  let liveSlotsEnabled = liveSlotsEl.flatMap { axEnabled($0) }

  guard liveFps == fps else {
    throw CLIError("Post-verification mismatch for #fps: expected \(fps), got \(liveFpsText ?? "nil")")
  }
  if let desiredMode = mode, finalModeEl != nil, liveMode != desiredMode {
    throw CLIError("Post-verification mismatch for #media-mode: expected \(desiredMode), got \(liveModeText ?? "nil")")
  }
  if let desiredLatest = latest, liveLatestChecked != desiredLatest {
    throw CLIError(
      "Post-verification mismatch for #latest-frame: expected \(desiredLatest), got \(String(describing: liveLatestChecked))"
    )
  }
  if let desiredSlots = slots, liveSlots != desiredSlots {
    throw CLIError("Post-verification mismatch for #encoder-slots: expected \(desiredSlots), got \(liveSlotsText ?? "nil")")
  }

  printJSON([
    "ok": true,
    "fps": fps,
    "fpsText": jsonVal(liveFpsText),
    "mode": jsonVal(finalModeEl != nil ? liveMode : nil),
    "mediaModePresent": finalModeEl != nil,
    "mediaModeText": jsonVal(liveModeText),
    "mediaModeEnabled": jsonVal(liveModeEnabled),
    "latestFrame": jsonVal(liveLatestChecked),
    "latestFrameEnabled": jsonVal(liveLatestEnabled),
    "encoderSlots": jsonVal(liveSlots),
    "encoderSlotsText": jsonVal(liveSlotsText),
    "encoderSlotsEnabled": jsonVal(liveSlotsEnabled),
  ])
}

// MARK: - Subcommand 6b: set-fullscreen

private func axFullScreen(_ windowEl: AXUIElement) -> Bool? {
  var value: CFTypeRef?
  let err = AXUIElementCopyAttributeValue(windowEl, "AXFullScreen" as CFString, &value)
  guard err == .success, let b = value as? Bool else { return nil }
  return b
}

private func runSetFullscreen(_ common: CommonOptions, enable desired: Bool, timeoutSec: Double) throws {
  try requirePermissions(needPostEvents: true)
  let app = try findTargetApp(common)
  let appEl = AXUIElementCreateApplication(app.processIdentifier)
  let (primaryWindow, _) = findPrimaryWindow(appEl: appEl)
  guard let win = primaryWindow else {
    throw CLIError("Uni Remote has no accessible window")
  }

  let guardApp = FrontAppGuard(targetApp: app, keepFront: common.keepFront)
  defer { guardApp.restore() }
  try guardApp.activateTarget(windowEl: win)

  let start = Date()
  let current = axFullScreen(win) ?? false
  if current != desired {
    let err = AXUIElementSetAttributeValue(
      win,
      "AXFullScreen" as CFString,
      desired ? kCFBooleanTrue : kCFBooleanFalse
    )
    if err != .success {
      throw CLIError("Failed to set AXFullScreen=\(desired) (AXError \(err.rawValue))")
    }
    let deadline = start.addingTimeInterval(timeoutSec)
    while Date() < deadline {
      if (axFullScreen(win) ?? false) == desired {
        break
      }
      sleepMs(80)
    }
    // Let macOS fullscreen animation + ResizeObserver settle.
    sleepMs(900)
  }

  let finalState = axFullScreen(win) ?? false
  guard finalState == desired else {
    throw CLIError("Timed out waiting for AXFullScreen=\(desired) (got \(finalState))")
  }
  let frame = axFrame(win)
  printJSON([
    "ok": true,
    "fullscreen": finalState,
    "changed": current != desired,
    "frame": frame.map(rectDict) ?? NSNull(),
    "elapsedMs": Int((Date().timeIntervalSince(start) * 1000.0).rounded()),
  ])
}

// MARK: - Subcommand 4: connect

private func runConnect(_ common: CommonOptions, timeoutSec: Double) throws {
  try requirePermissions(needPostEvents: true)
  let app = try findTargetApp(common)
  let appEl = AXUIElementCreateApplication(app.processIdentifier)
  let (primaryWindow, _) = findPrimaryWindow(appEl: appEl)
  guard let win = primaryWindow else {
    throw CLIError("Uni Remote has no accessible window")
  }

  let preSnap = ensureDOMSnapshot(appEl: appEl, windowEl: win, allowEnableManualAX: true)
  let preView = inspectViewState(windowEl: win, snap: preSnap)
  guard preSnap.element("connect") != nil else {
    throw CLIError(
      "Connect button (#connect) not visible (current view: \(preView.view), phase: \(preView.phase))"
    )
  }

  let guardApp = FrontAppGuard(targetApp: app, keepFront: common.keepFront)
  defer { guardApp.restore() }
  try guardApp.activateTarget(windowEl: win)

  let driver = EventDriver()
  let start = Date()
  try triggerButtonById(id: "connect", appEl: appEl, windowEl: win, driver: driver)

  let deadline = start.addingTimeInterval(timeoutSec)
  var lastView = preView
  var lastConnectError: String? = nil

  while Date() < deadline {
    let snap = ensureDOMSnapshot(appEl: appEl, windowEl: win, allowEnableManualAX: true)
    lastView = inspectViewState(windowEl: win, snap: snap)
    if let errEl = snap.element("connect-error"),
       let errText = axControlText(errEl),
       !errText.isEmpty
    {
      lastConnectError = errText
      throw CLIError(
        "Connect rejected by UI: \(errText)",
        details: [
          "transitioned": false,
          "view": lastView.view,
          "phase": lastView.phase,
          "connectError": errText,
        ]
      )
    }
    if snap.element("connect") == nil || lastView.view != "home" {
      let elapsedMs = Int((Date().timeIntervalSince(start) * 1000.0).rounded())
      printJSON([
        "ok": true,
        "transitioned": true,
        "view": lastView.view,
        "phase": lastView.phase,
        "phaseHeading": jsonVal(lastView.phaseHeading),
        "elapsedMs": elapsedMs,
      ])
      return
    }
    sleepMs(80)
  }

  throw CLIError(
    "Timed out after \(String(format: "%.1f", timeoutSec))s waiting for UI transition after pressing #connect",
    details: [
      "transitioned": false,
      "view": lastView.view,
      "phase": lastView.phase,
      "connectError": jsonVal(lastConnectError),
    ]
  )
}

// MARK: - Subcommand 5: disconnect

private func runDisconnect(_ common: CommonOptions, timeoutSec: Double) throws {
  try requirePermissions(needPostEvents: true)
  let app = try findTargetApp(common)
  let appEl = AXUIElementCreateApplication(app.processIdentifier)
  let (primaryWindow, _) = findPrimaryWindow(appEl: appEl)
  guard let win = primaryWindow else {
    throw CLIError("Uni Remote has no accessible window")
  }

  let initialSnap = ensureDOMSnapshot(appEl: appEl, windowEl: win, allowEnableManualAX: true)
  let initialView = inspectViewState(windowEl: win, snap: initialSnap)
  if initialView.view == "home" && initialSnap.element("connect") != nil {
    printJSON([
      "ok": true,
      "disconnected": true,
      "alreadyHome": true,
      "view": "home",
    ])
    return
  }

  let guardApp = FrontAppGuard(targetApp: app, keepFront: common.keepFront)
  defer { guardApp.restore() }
  try guardApp.activateTarget(windowEl: win)

  let driver = EventDriver()
  let start = Date()
  let deadline = start.addingTimeInterval(timeoutSec)
  var buttonUsed: String? = nil

  // If a modal save sheet is lingering, dismiss it cleanly first.
  if findSaveSheet(appEl: appEl, windowEl: win) != nil {
    try driver.sendKey(KeyCode.escape, holdMs: 20, afterMs: 180)
  }

  for attempt in 1...3 {
    let snap = ensureDOMSnapshot(appEl: appEl, windowEl: win, allowEnableManualAX: true)
    if snap.element("connect") != nil && inspectViewState(windowEl: win, snap: snap).view == "home" {
      break
    }

    if let endBtn = snap.element("end"), axEnabled(endBtn) != false {
      buttonUsed = "end"
      if focusElement(endBtn) {
        try driver.sendKey(KeyCode.returnKey, holdMs: 22, afterMs: 120)
      } else {
        _ = AXUIElementPerformAction(endBtn, kAXPressAction as CFString)
        sleepMs(120)
      }
    } else if let cancelBtn = snap.element("cancel"), axEnabled(cancelBtn) != false {
      buttonUsed = "cancel"
      if focusElement(cancelBtn) {
        try driver.sendKey(KeyCode.returnKey, holdMs: 22, afterMs: 120)
      } else {
        _ = AXUIElementPerformAction(cancelBtn, kAXPressAction as CFString)
        sleepMs(120)
      }
    } else if attempt == 1 {
      let cur = inspectViewState(windowEl: win, snap: snap)
      throw CLIError(
        "No disconnect button (#end or #cancel) found (current view: \(cur.view), phase: \(cur.phase))"
      )
    }

    let stepDeadline = min(deadline, Date().addingTimeInterval(1.5))
    while Date() < stepDeadline {
      let checkSnap = ensureDOMSnapshot(appEl: appEl, windowEl: win, allowEnableManualAX: true)
      let checkView = inspectViewState(windowEl: win, snap: checkSnap)
      if checkView.view == "home" && checkSnap.element("connect") != nil {
        let elapsedMs = Int((Date().timeIntervalSince(start) * 1000.0).rounded())
        printJSON([
          "ok": true,
          "disconnected": true,
          "alreadyHome": false,
          "buttonUsed": jsonVal(buttonUsed),
          "view": "home",
          "elapsedMs": elapsedMs,
        ])
        return
      }
      sleepMs(80)
    }

    if Date() >= deadline { break }
  }

  let finalSnap = ensureDOMSnapshot(appEl: appEl, windowEl: win, allowEnableManualAX: true)
  let finalView = inspectViewState(windowEl: win, snap: finalSnap)
  if finalView.view == "home" && finalSnap.element("connect") != nil {
    let elapsedMs = Int((Date().timeIntervalSince(start) * 1000.0).rounded())
    printJSON([
      "ok": true,
      "disconnected": true,
      "alreadyHome": false,
      "buttonUsed": jsonVal(buttonUsed),
      "view": "home",
      "elapsedMs": elapsedMs,
    ])
    return
  }

  throw CLIError(
    "Timed out waiting to return to home screen after triggering #\(buttonUsed ?? "disconnect")",
    details: [
      "disconnected": false,
      "view": finalView.view,
      "phase": finalView.phase,
    ]
  )
}

// MARK: - Subcommand 6: toggle-perf

private func ensurePerfPanelState(
  desiredOpen: Bool,
  appEl: AXUIElement,
  windowEl: AXUIElement,
  driver: EventDriver
) throws -> Bool {
  let initialSnap = ensureDOMSnapshot(appEl: appEl, windowEl: windowEl, allowEnableManualAX: true)
  let initialSummary = inspectViewState(windowEl: windowEl, snap: initialSnap)
  if initialSummary.perfPanelOpen == desiredOpen {
    return false
  }
  guard initialSnap.element("perf-toggle") != nil else {
    throw CLIError(
      "Performance toggle (#perf-toggle) not visible (current view: \(initialSummary.view), phase: \(initialSummary.phase))"
    )
  }

  for attempt in 1...3 {
    let snap = ensureDOMSnapshot(appEl: appEl, windowEl: windowEl, allowEnableManualAX: true)
    let cur = inspectViewState(windowEl: windowEl, snap: snap)
    if cur.perfPanelOpen == desiredOpen {
      return true
    }
    let btnId = (!desiredOpen && attempt >= 2 && snap.element("perf-close") != nil)
      ? "perf-close"
      : "perf-toggle"
    try triggerButtonById(id: btnId, appEl: appEl, windowEl: windowEl, driver: driver)

    let waitDeadline = Date().addingTimeInterval(1.0)
    while Date() < waitDeadline {
      let checkSnap = ensureDOMSnapshot(appEl: appEl, windowEl: windowEl, allowEnableManualAX: true)
      let checkView = inspectViewState(windowEl: windowEl, snap: checkSnap)
      if checkView.perfPanelOpen == desiredOpen {
        sleepMs(100)
        return true
      }
      sleepMs(50)
    }
  }

  throw CLIError("Failed to set performance panel open=\(desiredOpen)")
}

private func runTogglePerf(_ common: CommonOptions, open desiredOpen: Bool) throws {
  try requirePermissions(needPostEvents: true)
  let app = try findTargetApp(common)
  let appEl = AXUIElementCreateApplication(app.processIdentifier)
  let (primaryWindow, _) = findPrimaryWindow(appEl: appEl)
  guard let win = primaryWindow else {
    throw CLIError("Uni Remote has no accessible window")
  }

  let preSnap = ensureDOMSnapshot(appEl: appEl, windowEl: win, allowEnableManualAX: true)
  let preSummary = inspectViewState(windowEl: win, snap: preSnap)
  guard preSnap.element("perf-toggle") != nil else {
    throw CLIError(
      "Performance toggle (#perf-toggle) not available (current view: \(preSummary.view), phase: \(preSummary.phase))"
    )
  }

  var toggled = false
  if preSummary.perfPanelOpen != desiredOpen {
    let guardApp = FrontAppGuard(targetApp: app, keepFront: common.keepFront)
    defer { guardApp.restore() }
    try guardApp.activateTarget(windowEl: win)
    let driver = EventDriver()
    toggled = try ensurePerfPanelState(
      desiredOpen: desiredOpen,
      appEl: appEl,
      windowEl: win,
      driver: driver
    )
  }

  // Allow HUD metrics to populate briefly if just opened.
  if desiredOpen && toggled {
    sleepMs(150)
  }

  let finalSnap = ensureDOMSnapshot(appEl: appEl, windowEl: win, allowEnableManualAX: true)
  let summary = inspectViewState(windowEl: win, snap: finalSnap)

  printJSON([
    "ok": true,
    "open": summary.perfPanelOpen,
    "toggled": toggled,
    "view": summary.view,
    "route": jsonVal(summary.perfRoute),
    "routeCode": jsonVal(summary.perfRouteCode),
    "latestFrame": jsonVal(summary.perfLatestFrame),
    "barMetrics": summary.barMetrics,
    "summaryText": jsonVal(summary.perfSummaryText),
  ])
}

// MARK: - Subcommand 7: export-csv

private func runExportCsv(_ common: CommonOptions, sheetTimeoutSec: Double) throws {
  try requirePermissions(needPostEvents: true)
  let app = try findTargetApp(common)
  let appEl = AXUIElementCreateApplication(app.processIdentifier)
  let (primaryWindow, _) = findPrimaryWindow(appEl: appEl)
  guard let win = primaryWindow else {
    throw CLIError("Uni Remote has no accessible window")
  }

  let guardApp = FrontAppGuard(targetApp: app, keepFront: common.keepFront)
  defer { guardApp.restore() }
  try guardApp.activateTarget(windowEl: win)

  let driver = EventDriver()

  if findSaveSheet(appEl: appEl, windowEl: win) != nil {
    throw CLIError("An AXSheet is already open in Uni Remote before triggering export-csv")
  }

  // 1. Ensure performance panel is open.
  _ = try ensurePerfPanelState(desiredOpen: true, appEl: appEl, windowEl: win, driver: driver)

  // 2. Wait briefly for #perf-export to appear and be enabled.
  let readyDeadline = Date().addingTimeInterval(1.5)
  var exportReady = false
  while Date() < readyDeadline {
    let snap = ensureDOMSnapshot(appEl: appEl, windowEl: win, allowEnableManualAX: true)
    if let btn = snap.element("perf-export"), axEnabled(btn) != false {
      exportReady = true
      break
    }
    sleepMs(60)
  }
  guard exportReady else {
    throw CLIError("CSV export button (#perf-export) is missing or disabled")
  }

  // 3. Trigger #perf-export via focus + Return.
  try triggerButtonById(id: "perf-export", appEl: appEl, windowEl: win, driver: driver)

  // 4. Wait up to sheetTimeoutSec (default 4s) for NSSavePanel (AXSheet) to appear.
  let appearDeadline = Date().addingTimeInterval(sheetTimeoutSec)
  var detectedSheet: AXUIElement? = nil
  var lastFeedback: String? = nil

  while Date() < appearDeadline {
    if let sheet = findSaveSheet(appEl: appEl, windowEl: win) {
      detectedSheet = sheet
      break
    }
    let snap = ensureDOMSnapshot(appEl: appEl, windowEl: win, allowEnableManualAX: true)
    if let fbEl = snap.element("perf-export-feedback"),
       let fb = axControlText(fbEl),
       !fb.isEmpty
    {
      lastFeedback = fb
      if let btn = snap.element("perf-export"), axEnabled(btn) == true {
        throw CLIError(
          "CSV export did not open save panel: \(fb)",
          details: ["exported": false, "feedback": fb]
        )
      }
    }
    sleepMs(50)
  }

  guard let sheet = detectedSheet else {
    throw CLIError(
      "Timed out after \(String(format: "%.1f", sheetTimeoutSec))s waiting for NSSavePanel (AXSheet)",
      details: ["exported": false, "feedback": jsonVal(lastFeedback)]
    )
  }

  let suggestedFilename = extractSheetFilename(sheet)

  // 5. Let sheet slide-in finish, ensure Uni Remote is frontmost, then press Return to save into ~/Documents/.
  sleepMs(200)
  if NSWorkspace.shared.frontmostApplication?.processIdentifier != app.processIdentifier {
    try guardApp.activateTarget(windowEl: win)
  }
  try driver.sendKey(KeyCode.returnKey, holdMs: 25, afterMs: 120)

  // 6. Wait up to sheetTimeoutSec (default 4s) for AXSheet to close.
  let closeStart = Date()
  let closeDeadline = closeStart.addingTimeInterval(sheetTimeoutSec)
  var retriedReturn = false
  var closed = false

  while Date() < closeDeadline {
    if findSaveSheet(appEl: appEl, windowEl: win) == nil {
      closed = true
      break
    }
    if !retriedReturn && Date().timeIntervalSince(closeStart) >= 1.5 {
      retriedReturn = true
      try driver.sendKey(KeyCode.returnKey, holdMs: 25, afterMs: 120)
    }
    sleepMs(50)
  }

  guard closed else {
    throw CLIError(
      "Timed out after \(String(format: "%.1f", sheetTimeoutSec))s waiting for NSSavePanel (AXSheet) to close",
      details: [
        "exported": false,
        "suggestedFilename": jsonVal(suggestedFilename),
      ]
    )
  }

  sleepMs(150)
  let postSnap = ensureDOMSnapshot(appEl: appEl, windowEl: win, allowEnableManualAX: true)
  let postFeedback = postSnap.element("perf-export-feedback").flatMap { axControlText($0) }

  printJSON([
    "ok": true,
    "exported": true,
    "suggestedFilename": jsonVal(suggestedFilename),
    "feedback": jsonVal(postFeedback),
  ])
}

// MARK: - Subcommand 8: daily-workload

private func screenVisibleRectCG(containing point: CGPoint) -> CGRect? {
  let primaryHeight = CGDisplayBounds(CGMainDisplayID()).height
  var fallback: CGRect? = nil
  for screen in NSScreen.screens {
    let full = screen.frame
    let fullCG = CGRect(
      x: full.minX,
      y: primaryHeight - full.maxY,
      width: full.width,
      height: full.height
    )
    let vis = screen.visibleFrame
    let visCG = CGRect(
      x: vis.minX,
      y: primaryHeight - vis.maxY,
      width: vis.width,
      height: vis.height
    )
    if fallback == nil { fallback = visCG }
    if fullCG.contains(point) {
      return visCG
    }
  }
  return fallback
}

private func computeSafeInteractionRect(
  windowRect: CGRect,
  videoRect: CGRect?,
  hudRect: CGRect?,
  screenVisibleCG: CGRect?
) -> CGRect? {
  guard windowRect.width > 160, windowRect.height > 160 else { return nil }

  // Inset 80px from window edges and stay strictly below top 64px toolbar (+ titlebar / remote topbar).
  let left = windowRect.minX + 80.0
  let right = windowRect.maxX - 80.0
  let bottom = windowRect.maxY - 80.0
  let toolbarFloor = max(windowRect.minY + 80.0, windowRect.minY + 64.0 + 32.0)
  let videoTopFloor = videoRect.map { $0.minY + 36.0 } ?? toolbarFloor
  let top = max(toolbarFloor, videoTopFloor)

  var safe = CGRect(x: left, y: top, width: right - left, height: bottom - top)

  if let vr = videoRect, vr.width > 80, vr.height > 80 {
    let insetVideo = CGRect(
      x: vr.minX + 16.0,
      y: vr.minY + 36.0,
      width: max(0, vr.width - 32.0),
      height: max(0, vr.height - 52.0)
    )
    safe = safe.intersection(insetVideo)
  }

  // Clamp strictly inside screen visible area (inset 8pt away from macOS menu bar and Dock).
  if let vis = screenVisibleCG {
    let safeScreen = vis.insetBy(dx: 8.0, dy: 8.0)
    safe = safe.intersection(safeScreen)
  }

  // If the performance HUD is open on the right side, avoid clicking on it when room permits.
  if let hud = hudRect, hud.width > 20, hud.height > 20, safe.intersects(hud) {
    let candidateMaxX = hud.minX - 16.0
    if candidateMaxX - safe.minX >= 220.0 {
      safe = CGRect(
        x: safe.minX,
        y: safe.minY,
        width: candidateMaxX - safe.minX,
        height: safe.height
      )
    }
  }

  guard !safe.isNull, !safe.isEmpty, safe.width >= 120.0, safe.height >= 120.0 else {
    return nil
  }
  return safe
}

private func clampPoint(_ pt: CGPoint, to rect: CGRect) -> CGPoint {
  CGPoint(
    x: min(max(pt.x, rect.minX + 1.0), rect.maxX - 1.0),
    y: min(max(pt.y, rect.minY + 1.0), rect.maxY - 1.0)
  )
}

private func normPoint(_ nx: Double, _ ny: Double, in rect: CGRect) -> CGPoint {
  clampPoint(
    CGPoint(x: rect.minX + rect.width * nx, y: rect.minY + rect.height * ny),
    to: rect
  )
}

private func smoothStep(_ t: Double) -> Double {
  let c = min(max(t, 0.0), 1.0)
  return c * c * (3.0 - 2.0 * c)
}

private func runDailyWorkload(_ common: CommonOptions, seconds: Double, seed: UInt64) throws {
  try requirePermissions(needPostEvents: true)
  let app = try findTargetApp(common)
  let appEl = AXUIElementCreateApplication(app.processIdentifier)
  let (primaryWindow, _) = findPrimaryWindow(appEl: appEl)
  guard let win = primaryWindow else {
    throw CLIError("Uni Remote has no accessible window")
  }
  guard let winFrame = axFrame(win) else {
    throw CLIError("Could not read Uni Remote window frame via AX")
  }

  let preSnap = ensureDOMSnapshot(appEl: appEl, windowEl: win, allowEnableManualAX: true)
  let preView = inspectViewState(windowEl: win, snap: preSnap)
  guard preView.view == "desktop" else {
    throw CLIError(
      "daily-workload requires an active desktop session (current view: \(preView.view), phase: \(preView.phase))"
    )
  }

  let videoFrame = preSnap.element("remote-video").flatMap { axFrame($0) }
  let hudFrame = preView.perfPanelOpen ? preSnap.element("perf-hud").flatMap { axFrame($0) } : nil
  let winCenter = CGPoint(x: winFrame.midX, y: winFrame.midY)
  let screenVis = screenVisibleRectCG(containing: winCenter)

  guard let safeRect = computeSafeInteractionRect(
    windowRect: winFrame,
    videoRect: videoFrame,
    hudRect: hudFrame,
    screenVisibleCG: screenVis
  ) else {
    throw CLIError(
      "Uni Remote viewer window has insufficient safe area inside visible screen bounds",
      details: ["windowFrame": rectDict(winFrame)]
    )
  }

  let signals = SignalController()
  signals.install()

  let guardApp = FrontAppGuard(targetApp: app, keepFront: common.keepFront)
  let driver = EventDriver()
  defer {
    driver.releaseMouseIfHeld()
    guardApp.restore()
  }

  try guardApp.activateTarget(windowEl: win)

  let startTime = Date()
  let deadline = startTime.addingTimeInterval(seconds)

  var currentPos = normPoint(0.34, 0.28, in: safeRect)
  var scrollEvents = 0
  var dragGestures = 0
  var pointerSteps = 0
  var keystrokes = 0
  var pauses = 0
  var cyclesCompleted = 0
  var focusLost = false

  func remainingMs() -> Int {
    Int((deadline.timeIntervalSinceNow * 1000.0).rounded(.down))
  }

  func shouldContinue() -> Bool {
    if signals.isStopped || Date() >= deadline { return false }
    if NSWorkspace.shared.frontmostApplication?.processIdentifier != app.processIdentifier {
      sleepMs(80)
      if NSWorkspace.shared.frontmostApplication?.processIdentifier != app.processIdentifier {
        focusLost = true
        return false
      }
    }
    return true
  }

  func interruptiblePause(ms: Int) {
    pauses += 1
    let pauseEnd = min(deadline, Date().addingTimeInterval(Double(ms) / 1000.0))
    while Date() < pauseEnd && !signals.isStopped {
      let step = min(50, max(5, Int(pauseEnd.timeIntervalSinceNow * 1000.0)))
      sleepMs(step)
    }
  }

  func glidePointer(to target: CGPoint, steps: Int, stepMs: Int) throws {
    let clampedTarget = clampPoint(target, to: safeRect)
    let startPt = currentPos
    for s in 1...max(1, steps) {
      guard shouldContinue() else { return }
      let t = smoothStep(Double(s) / Double(max(1, steps)))
      let pt = clampPoint(
        CGPoint(
          x: startPt.x + (clampedTarget.x - startPt.x) * t,
          y: startPt.y + (clampedTarget.y - startPt.y) * t
        ),
        to: safeRect
      )
      try driver.moveMouse(to: pt)
      currentPos = pt
      pointerSteps += 1
      sleepMs(stepMs)
    }
  }

  func scrollBurst(at target: CGPoint, steps: Int, baseDeltaY: Int32, stepMs: Int) throws {
    guard shouldContinue() else { return }
    try glidePointer(to: target, steps: 10, stepMs: 12)
    for s in 0..<steps {
      guard shouldContinue() else { return }
      // Smooth acceleration/deceleration profile like trackpad reading scroll.
      let phase = Double(s) / Double(max(1, steps - 1))
      let envelope = 0.55 + 0.45 * sin(phase * Double.pi)
      let rawDelta = Int32((Double(baseDeltaY) * envelope).rounded())
      let dy: Int32 = rawDelta == 0 ? (baseDeltaY < 0 ? -1 : 1) : rawDelta
      try driver.postScroll(deltaY: dy)
      scrollEvents += 1
      sleepMs(stepMs)
    }
  }

  func dragGesture(from startPt: CGPoint, to endPt: CGPoint, arcOffsetY: Double, steps: Int, stepMs: Int) throws {
    guard shouldContinue() else { return }
    let a = clampPoint(startPt, to: safeRect)
    let b = clampPoint(endPt, to: safeRect)
    try glidePointer(to: a, steps: 14, stepMs: 12)
    guard shouldContinue() else { return }

    try driver.leftMouseDown(at: a)
    currentPos = a
    sleepMs(40)

    for s in 1...max(1, steps) {
      guard shouldContinue() else {
        driver.releaseMouseIfHeld()
        return
      }
      let frac = Double(s) / Double(max(1, steps))
      let t = smoothStep(frac)
      let arc = sin(frac * Double.pi) * arcOffsetY
      let pt = clampPoint(
        CGPoint(
          x: a.x + (b.x - a.x) * t,
          y: a.y + (b.y - a.y) * t + arc
        ),
        to: safeRect
      )
      try driver.leftMouseDragged(to: pt)
      currentPos = pt
      pointerSteps += 1
      sleepMs(stepMs)
    }

    sleepMs(30)
    try driver.leftMouseUp(at: currentPos)
    dragGestures += 1
  }

  func typeBurst(at editorPt: CGPoint, phrase: String, backspaceCount: Int) throws {
    guard shouldContinue() else { return }
    let target = clampPoint(editorPt, to: safeRect)
    try glidePointer(to: target, steps: 14, stepMs: 12)
    guard shouldContinue() else { return }

    // Click once in editor area to focus remote video + textarea.
    try driver.leftMouseDown(at: target)
    sleepMs(25)
    try driver.leftMouseUp(at: target)
    sleepMs(90)

    for ch in phrase.lowercased() {
      guard shouldContinue() else { return }
      guard let code = KeyCode.safeASCII[ch] else { continue }
      try driver.sendKey(code, flags: [], holdMs: 16, afterMs: 48)
      keystrokes += 1
    }

    sleepMs(140)
    for _ in 0..<backspaceCount {
      guard shouldContinue() else { return }
      try driver.sendKey(KeyCode.delete, flags: [], holdMs: 16, afterMs: 46)
      keystrokes += 1
    }
  }

  // Deterministic phrases (pure safe lowercase ASCII + digits + spaces).
  let phrases = [
    "smooth 4k frame pacing check 01 ",
    "quic datagram fec recovery ok 02 ",
    "scroll drag type echo latency 03 ",
    "steady window and slow window 04 ",
  ]

  // Deterministic card drag routes within the top-right board area (returns back so cards stay reachable).
  let cardRoutes: [((Double, Double), (Double, Double), Double)] = [
    ((0.71, 0.18), (0.90, 0.24), -16.0),
    ((0.83, 0.18), (0.71, 0.37), 15.0),
    ((0.71, 0.38), (0.90, 0.34), -14.0),
  ]

  // Initial pointer placement inside docs pane + gentle click to ensure #remote-video has focus.
  try driver.moveMouse(to: currentPos)
  sleepMs(40)
  try driver.leftMouseDown(at: currentPos)
  sleepMs(20)
  try driver.leftMouseUp(at: currentPos)
  sleepMs(80)

  var cycleIndex = Int(seed % 1024)

  while shouldContinue() {
    let docsPt = normPoint(0.34, 0.25, in: safeRect)
    let feedPt = normPoint(0.80, 0.80, in: safeRect)
    let editorPt = normPoint(0.24, 0.80, in: safeRect)

    // 1. Smooth reading/code scrolling burst (down, brief pause, down, up).
    try scrollBurst(at: docsPt, steps: 28, baseDeltaY: -28, stepMs: 18)
    if !shouldContinue() { break }
    interruptiblePause(ms: min(320, max(0, remainingMs())))
    if !shouldContinue() { break }
    try scrollBurst(at: docsPt, steps: 24, baseDeltaY: -26, stepMs: 18)
    if !shouldContinue() { break }
    try scrollBurst(at: docsPt, steps: 48, baseDeltaY: 28, stepMs: 18)
    if !shouldContinue() { break }

    if cycleIndex % 2 == 1 {
      try scrollBurst(at: feedPt, steps: 24, baseDeltaY: -30, stepMs: 18)
      if !shouldContinue() { break }
      try scrollBurst(at: feedPt, steps: 24, baseDeltaY: 30, stepMs: 18)
      if !shouldContinue() { break }
    }

    // 2. Natural reading pause (1.3s - 1.7s) to exercise static-tail transitions.
    let pause1Ms = (cycleIndex % 2 == 0) ? 1300 : 1700
    interruptiblePause(ms: min(pause1Ms, max(0, remainingMs())))
    if !shouldContinue() { break }

    // 3. Smooth pointer sweep + back-and-forth drag-and-drop gestures on cards.
    let route = cardRoutes[cycleIndex % cardRoutes.count]
    let ptA = normPoint(route.0.0, route.0.1, in: safeRect)
    let ptB = normPoint(route.1.0, route.1.1, in: safeRect)
    try dragGesture(from: ptA, to: ptB, arcOffsetY: route.2, steps: 40, stepMs: 14)
    if !shouldContinue() { break }
    interruptiblePause(ms: min(240, max(0, remainingMs())))
    if !shouldContinue() { break }
    try dragGesture(from: ptB, to: ptA, arcOffsetY: -route.2, steps: 36, stepMs: 14)
    if !shouldContinue() { break }

    // 4. Short natural reading pause (1.1s - 1.4s).
    let pause2Ms = (cycleIndex % 2 == 0) ? 1100 : 1400
    interruptiblePause(ms: min(pause2Ms, max(0, remainingMs())))
    if !shouldContinue() { break }

    // 5. Short interactive typing burst (safe printable ASCII + Backspace).
    let phrase = phrases[cycleIndex % phrases.count]
    try typeBurst(at: editorPt, phrase: phrase, backspaceCount: min(14, phrase.count))
    if !shouldContinue() { break }

    // 6. Natural reading pause (1.4s - 1.8s) before next cycle.
    let pause3Ms = (cycleIndex % 2 == 0) ? 1400 : 1800
    interruptiblePause(ms: min(pause3Ms, max(0, remainingMs())))

    cyclesCompleted += 1
    cycleIndex += 1
  }

  driver.releaseMouseIfHeld()
  let elapsedSec = Date().timeIntervalSince(startTime)

  if focusLost {
    throw CLIError(
      "Uni Remote lost frontmost focus during daily-workload; aborted safely",
      details: [
        "durationRequestedSec": seconds,
        "elapsedSec": (elapsedSec * 100.0).rounded() / 100.0,
        "safeRect": rectDict(safeRect),
        "cyclesCompleted": cyclesCompleted,
        "actions": [
          "scrollEvents": scrollEvents,
          "dragGestures": dragGestures,
          "pointerSteps": pointerSteps,
          "keystrokes": keystrokes,
          "pauses": pauses,
        ],
      ]
    )
  }

  printJSON([
    "ok": true,
    "interrupted": signals.isStopped,
    "durationRequestedSec": seconds,
    "elapsedSec": (elapsedSec * 100.0).rounded() / 100.0,
    "safeRect": rectDict(safeRect),
    "cyclesCompleted": cyclesCompleted,
    "actions": [
      "scrollEvents": scrollEvents,
      "dragGestures": dragGestures,
      "pointerSteps": pointerSteps,
      "keystrokes": keystrokes,
      "pauses": pauses,
    ],
  ])
}

// MARK: - Entry Point

do {
  let command = try parseArguments(Array(CommandLine.arguments.dropFirst()))
  switch command {
  case .help:
    print(usageText())
    exit(ExitCode.ok.rawValue)
  case .inspect(let common):
    try runInspect(common)
  case .selectPrefs(let common, let fps, let mode, let latest, let slots):
    try runSelectPrefs(common, fps: fps, mode: mode, latest: latest, slots: slots)
  case .connect(let common, let timeoutSec):
    try runConnect(common, timeoutSec: timeoutSec)
  case .disconnect(let common, let timeoutSec):
    try runDisconnect(common, timeoutSec: timeoutSec)
  case .togglePerf(let common, let open):
    try runTogglePerf(common, open: open)
  case .setFullscreen(let common, let enable, let timeoutSec):
    try runSetFullscreen(common, enable: enable, timeoutSec: timeoutSec)
  case .exportCsv(let common, let sheetTimeoutSec):
    try runExportCsv(common, sheetTimeoutSec: sheetTimeoutSec)
  case .dailyWorkload(let common, let seconds, let seed):
    try runDailyWorkload(common, seconds: seconds, seed: seed)
  }
} catch let err as CLIError {
  emitErrorAndExit(err)
} catch {
  emitErrorAndExit(CLIError("Unexpected error: \(error.localizedDescription)"))
}
