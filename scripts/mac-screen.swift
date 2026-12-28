import AppKit
import CoreGraphics
import Foundation

// Screen, click, and type helper for the Mac screen connector.
// Coordinates are points, origin at the top-left of the main display.
// Prints one JSON object to stdout. Errors go to stderr and exit 1.

struct Failure: Error { let message: String }

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

func arg(_ index: Int) -> String {
    guard CommandLine.arguments.count > index else { fail("missing argument \(index)") }
    return CommandLine.arguments[index]
}

func number(_ index: Int) -> Double {
    guard let value = Double(arg(index)) else { fail("argument \(index) must be a number") }
    return value
}

func screenSize() -> (width: Int, height: Int) {
    let frame = NSScreen.main?.frame ?? .zero
    return (Int(frame.width.rounded()), Int(frame.height.rounded()))
}

func emit(_ object: [String: Any]) {
    let data = try! JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
}

func point(_ x: Double, _ y: Double) -> CGPoint {
    let size = screenSize()
    guard x >= 0, y >= 0, x < Double(size.width), y < Double(size.height) else {
        fail("point \(Int(x)),\(Int(y)) is outside the \(size.width)x\(size.height) screen")
    }
    return CGPoint(x: x, y: y)
}

func post(_ event: CGEvent?) {
    guard let event else { fail("could not create the input event") }
    event.post(tap: .cghidEventTap)
}

func mouseButton(_ name: String) -> (CGMouseButton, CGEventType, CGEventType) {
    switch name {
    case "left": return (.left, .leftMouseDown, .leftMouseUp)
    case "right": return (.right, .rightMouseDown, .rightMouseUp)
    default: fail("button must be left or right")
    }
}

let keyCodes: [String: CGKeyCode] = [
    "return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51, "escape": 53,
    "left": 123, "right": 124, "down": 125, "up": 126,
    "a": 0, "c": 8, "v": 9, "x": 7, "z": 6, "l": 37, "t": 17, "w": 13, "q": 12,
]

func flags(_ names: [String]) -> CGEventFlags {
    var value: CGEventFlags = []
    for name in names {
        switch name {
        case "command", "cmd": value.insert(.maskCommand)
        case "shift": value.insert(.maskShift)
        case "option", "alt": value.insert(.maskAlternate)
        case "control", "ctrl": value.insert(.maskControl)
        default: fail("unknown modifier \(name)")
        }
    }
    return value
}

let command = arg(1)
let source = CGEventSource(stateID: .hidSystemState)

switch command {
case "status":
    let size = screenSize()
    emit(["width": size.width, "height": size.height, "origin": "top-left"])

case "screenshot":
    let path = arg(2)
    let task = Process()
    task.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    task.arguments = ["-x", "-t", "jpg", path]
    try task.run()
    task.waitUntilExit()
    guard task.terminationStatus == 0, FileManager.default.fileExists(atPath: path) else {
        fail("screen capture failed. Grant Screen Recording to the node binary that runs the connector.")
    }
    let size = screenSize()
    emit(["path": path, "width": size.width, "height": size.height, "mime_type": "image/jpeg"])

case "move":
    let location = point(number(2), number(3))
    post(CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: location, mouseButton: .left))
    emit(["ok": true, "x": Int(location.x), "y": Int(location.y)])

case "click":
    let location = point(number(2), number(3))
    let buttonName = CommandLine.arguments.count > 4 ? arg(4) : "left"
    let (button, downType, upType) = mouseButton(buttonName)
    let count = CommandLine.arguments.count > 5 ? Int(number(5)) : 1
    guard count >= 1 && count <= 3 else { fail("click count must be 1, 2, or 3") }
    post(CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: location, mouseButton: button))
    for n in 1...count {
        let down = CGEvent(mouseEventSource: source, mouseType: downType, mouseCursorPosition: location, mouseButton: button)
        let up = CGEvent(mouseEventSource: source, mouseType: upType, mouseCursorPosition: location, mouseButton: button)
        down?.setIntegerValueField(.mouseEventClickState, value: Int64(n))
        up?.setIntegerValueField(.mouseEventClickState, value: Int64(n))
        post(down)
        post(up)
    }
    emit(["ok": true, "x": Int(location.x), "y": Int(location.y), "button": buttonName, "count": count])

case "scroll":
    let location = point(number(2), number(3))
    let dy = Int32(number(4))
    let dx = CommandLine.arguments.count > 5 ? Int32(number(5)) : 0
    post(CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: location, mouseButton: .left))
    let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0)
    post(event)
    emit(["ok": true, "x": Int(location.x), "y": Int(location.y), "dy": dy, "dx": dx])

case "type":
    let text = arg(2)
    guard text.count <= 2000 else { fail("type text is limited to 2000 characters") }
    for scalar in text.unicodeScalars {
        if scalar == "\n" {
            let down = CGEvent(keyboardEventSource: source, virtualKey: 36, keyDown: true)
            let up = CGEvent(keyboardEventSource: source, virtualKey: 36, keyDown: false)
            post(down)
            post(up)
            continue
        }
        var chars = Array(String(scalar).utf16)
        let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true)
        let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false)
        down?.keyboardSetUnicodeString(stringLength: chars.count, unicodeString: &chars)
        up?.keyboardSetUnicodeString(stringLength: chars.count, unicodeString: &chars)
        post(down)
        post(up)
    }
    emit(["ok": true, "typed": text.count])

case "key":
    let name = arg(2).lowercased()
    let modifiers = CommandLine.arguments.count > 3 ? arg(3).split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces).lowercased() }.filter { !$0.isEmpty } : []
    guard let code = keyCodes[name] else { fail("unknown key \(name)") }
    let modifierFlags = flags(modifiers)
    let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true)
    let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false)
    down?.flags = modifierFlags
    up?.flags = modifierFlags
    post(down)
    post(up)
    emit(["ok": true, "key": name, "modifiers": modifiers])

default:
    fail("unknown command \(command)")
}
