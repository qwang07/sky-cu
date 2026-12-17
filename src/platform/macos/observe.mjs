import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

// Query only already-running applications. No AX actions, prompts or window titles leave this probe.
const probe = String.raw`
import AppKit
import ApplicationServices
import CoreGraphics

let trusted = AXIsProcessTrusted()
let hosts = NSWorkspace.shared.runningApplications.filter {
    !$0.isTerminated && ["com.openai.codex", "com.openai.chat"].contains($0.bundleIdentifier ?? "")
}
var result: [String: Any] = ["axTrusted": trusted, "hostRunning": !hosts.isEmpty]
if let windows = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]] {
    result["softwareCursorCount"] = windows.filter { window in
        let owner = window[kCGWindowOwnerName as String] as? String ?? ""
        guard ["ChatGPT Computer Use", "Codex Computer Use", "SkyComputerUse"].contains(where: { owner.contains($0) }),
              (window[kCGWindowAlpha as String] as? Double ?? 0) > 0 else { return false }
        let name = window[kCGWindowName as String] as? String ?? ""
        if name == "Software Cursor" { return true }
        guard name.isEmpty, window[kCGWindowLayer as String] as? Int == 0,
              let bounds = window[kCGWindowBounds as String] as? [String: Any],
              let width = bounds["Width"] as? Double, let height = bounds["Height"] as? Double else { return false }
        return abs(width - 126) <= 4 && abs(height - 126) <= 4
    }.count
}

func attr(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
    return value
}

func children(_ element: AXUIElement) -> [AXUIElement]? {
    return attr(element, "AXChildren") as? [AXUIElement]
}

var accessible = false
var stopVisible = false
if trusted {
    for app in hosts {
        let element = AXUIElementCreateApplication(app.processIdentifier)
        guard let extras = attr(element, "AXExtrasMenuBar"), CFGetTypeID(extras) == AXUIElementGetTypeID(),
              let bars = children(extras as! AXUIElement) else { continue }
        for bar in bars {
            for menu in children(bar) ?? [] {
                guard let items = children(menu), !items.isEmpty else { continue }
                for item in items {
                    let title = attr(item, "AXTitle") as? String ?? ""
                    guard title.contains("Computer Use") || title.contains("使用电脑") || title.contains("电脑控制") else { continue }
                    for submenu in children(item) ?? [] {
                        guard let controls = children(submenu) else { continue }
                        accessible = true
                        for control in controls where attr(control, "AXEnabled") as? Bool == true {
                            if !(attr(control, "AXTitle") as? String ?? "").isEmpty { stopVisible = true }
                        }
                    }
                }
            }
        }
    }
}
result["menuAccessible"] = accessible
result["stopVisible"] = stopVisible
print(String(decoding: try JSONSerialization.data(withJSONObject: result), as: UTF8.self))
`;

export async function observeSkyResiduals({
  execFileImpl = promisify(execFile), platform = process.platform, timeoutMs = 8000,
} = {}) {
  const unknown = { observation: 'unknown', ownershipVerified: false };
  if (platform !== 'darwin') return { ...unknown, reason: 'platform_unsupported' };
  try {
    const { stdout } = await execFileImpl('/usr/bin/swift', ['-e', probe], {
      timeout: timeoutMs, maxBuffer: 65536, encoding: 'utf8', env: { PATH: '/usr/bin:/bin' },
    });
    const data = JSON.parse(stdout);
    const menu = data.menu ?? data;
    const softwareCursorCount = Array.isArray(data.windows)
      ? data.windows.filter((w) => w.isSoftwareCursorHeuristic && w.isOnscreen !== false && w.alpha > 0).length
      : data.softwareCursorCount;
    if (!Number.isSafeInteger(softwareCursorCount) || softwareCursorCount < 0) {
      return { ...unknown, reason: 'windows_unavailable' };
    }
    const base = { ...unknown, softwareCursorCount };
    if (softwareCursorCount > 0) return { ...base, observation: 'residual_detected', reason: 'software_cursor_visible' };
    if (menu.axTrusted !== true) return { ...base, reason: 'accessibility_unavailable' };
    // An absent host only removes the menu signal; the service may still hold residual state.
    if (menu.hostRunning === false) return { ...base, reason: 'menu_host_not_running' };
    if (menu.menuAccessible !== true) return { ...base, reason: 'menu_unavailable' };
    if (menu.stopVisible === true || menu.stopItems?.length) {
      return { ...base, observation: 'residual_detected', reason: 'stop_item_visible' };
    }
    return { ...base, observation: 'clean', reason: 'no_residual_observed' };
  } catch {
    return { ...unknown, reason: 'observation_failed' };
  }
}
