// Un WKWebView (el motor de Pilas en Mac) que obedece renglones de JSON: ventana.mjs manda uno y espera su respuesta.
// No se ve ni le quita el foco a nadie: la ventana vive fuera de la pantalla y la app no aparece en el Dock.
import AppKit
import WebKit

/// Se cree siempre al frente: sin esto WebKit no enseña el foco, no toma las teclas y deja de pintar.
final class Ventana: NSWindow {
  override var isKeyWindow: Bool { true }
  override var isMainWindow: Bool { true }
  override var isVisible: Bool { true }
  override var canBecomeKey: Bool { true }
  override var occlusionState: NSWindow.OcclusionState { [.visible] }
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let conf = WKWebViewConfiguration()
conf.websiteDataStore = .nonPersistent()
conf.preferences.inactiveSchedulingPolicy = .none
conf.preferences.setValue(true, forKey: "tabFocusesLinks") // como wry (src/wkwebview/mod.rs)
let web = WKWebView(frame: .zero, configuration: conf)
web.setValue(false, forKey: "windowOcclusionDetectionEnabled")
let win = Ventana(contentRect: NSRect(x: -6000, y: -6000, width: 1280, height: 820), styleMask: [.borderless], backing: .buffered, defer: false)
win.contentView = web
win.makeFirstResponder(web)
setvbuf(stdout, nil, _IOLBF, 0)

func contesta(_ id: Any, _ v: Any?, _ error: String? = nil) {
  let o: [String: Any] = error == nil ? ["id": id, "v": v ?? NSNull()] : ["id": id, "error": error!]
  print(String(data: try! JSONSerialization.data(withJSONObject: o, options: .fragmentsAllowed), encoding: .utf8)!)
}
func hora() -> TimeInterval { ProcessInfo.processInfo.systemUptime }

func haz(_ o: [String: Any]) {
  let id = o["id"]!, n = { (k: String) in (o[k] as? NSNumber)?.doubleValue ?? 0 }, t = { (k: String) in o[k] as? String ?? "" }
  let mods = NSEvent.ModifierFlags(rawValue: UInt(n("mods")))
  switch t("que") {
  case "va": web.load(URLRequest(url: URL(string: t("url"))!)); contesta(id, nil)
  case "tamano":
    win.setContentSize(NSSize(width: n("ancho"), height: n("alto")))
    contesta(id, nil)
  case "js":
    web.callAsyncJavaScript(t("js"), arguments: [:], in: nil, in: .page) { r in
      switch r {
      case .success(let v): contesta(id, v)
      case .failure(let e): contesta(id, nil, "\((e as NSError).userInfo["WKJavaScriptExceptionMessage"] ?? e)")
      }
    }
  case "tecla":
    let baja = o["baja"] as? Bool ?? true
    let e = NSEvent.keyEvent(with: baja ? .keyDown : .keyUp, location: .zero, modifierFlags: mods, timestamp: hora(), windowNumber: win.windowNumber, context: nil, characters: t("letra"), charactersIgnoringModifiers: t("letra"), isARepeat: false, keyCode: UInt16(n("codigo")))!
    // Los atajos pasan primero por el menú de la app, como en una ventana de verdad.
    if !baja { web.keyUp(with: e) } else if mods.isDisjoint(with: [.command, .control]) || !web.performKeyEquivalent(with: e) { web.keyDown(with: e) }
    contesta(id, nil)
  case "raton":
    let tipos: [String: NSEvent.EventType] = ["llega": .mouseMoved, "baja": .leftMouseDown, "sube": .leftMouseUp], tipo = tipos[t("tipo")]!
    let e = NSEvent.mouseEvent(with: tipo, location: NSPoint(x: n("x"), y: web.frame.height - n("y")), modifierFlags: mods, timestamp: hora(), windowNumber: win.windowNumber, context: nil, eventNumber: 0, clickCount: tipo == .mouseMoved ? 0 : 1, pressure: tipo == .leftMouseDown ? 1 : 0)!
    switch tipo {
    // El puntero lo oye quien cuida el área de seguimiento (en macOS nuevos ya no es la vista): sin eso no hay `:hover` ni `pointermove`.
    case .mouseMoved: for a in web.trackingAreas where a.options.contains(.mouseMoved) { _ = (a.owner as? NSObject)?.perform(#selector(NSResponder.mouseMoved(with:)), with: e) }
    case .leftMouseDown: web.mouseDown(with: e)
    default: web.mouseUp(with: e)
    }
    contesta(id, nil)
  case "foto":
    let c = WKSnapshotConfiguration()
    c.afterScreenUpdates = true
    web.takeSnapshot(with: c) { im, e in
      guard let t = im?.tiffRepresentation, let d = NSBitmapImageRep(data: t)?.representation(using: .png, properties: [:]) else { return contesta(id, nil, "sin foto: \(String(describing: e))") }
      contesta(id, d.base64EncodedString())
    }
  default: contesta(id, nil, "no sé «\(t("que"))»")
  }
}

Thread.detachNewThread {
  while let l = readLine() { DispatchQueue.main.async { haz(try! JSONSerialization.jsonObject(with: Data(l.utf8)) as! [String: Any]) } }
  exit(0) // quien mandaba se fue
}
app.run()
