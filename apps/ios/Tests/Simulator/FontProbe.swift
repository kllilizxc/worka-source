import SwiftUI
import WebKit
import CoreText

// Read-only diagnostics of a fixed Chinese fixture and an explicitly configured
// owned loopback Workbench. No page input, bridge, credential read or model call.
@main
private struct FontProbe: App {
    var body: some Scene { WindowGroup {
        #if targetEnvironment(simulator)
        FontProbeView()
        #else
        Text("拒绝在真机执行字体探针")
        #endif
    } }
}
private struct FontProbeView: View {
    @State private var url: URL?
    var body: some View {
        VStack(spacing: 8) {
            NativeChineseLabel().frame(height: 52)
            FontWebView(url: nil).frame(height: 300)
            if let url { FontWebView(url: url) }
        }.task {
            #if targetEnvironment(simulator)
            guard let directory = try? FileManager.default.url(for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true),
                  let data = try? Data(contentsOf: directory.appendingPathComponent("font-fixture.json")),
                  let value = try? JSONDecoder().decode([String:String].self, from: data), let address = value["url"],
                  let candidate = URL(string: address), candidate.scheme == "http", candidate.host == "127.0.0.1",
                  URLComponents(url: candidate, resolvingAgainstBaseURL: false)?.percentEncodedPath == "/workbench/",
                  candidate.query == nil, candidate.fragment == nil else { return }
            url = candidate
            #endif
        }
    }
}
private struct NativeChineseLabel: UIViewRepresentable {
    func makeUIView(context: Context) -> UILabel {
        let label = UILabel();label.text = "原生 UILabel：中文日历、提醒事项";label.font = .systemFont(ofSize: 18)
        label.textAlignment = .center;label.numberOfLines = 2
        return label
    }
    func updateUIView(_ view: UILabel, context: Context) {}
}
private struct FontWebView: UIViewRepresentable {
    let url: URL?
    func makeCoordinator() -> Coordinator { Coordinator(name: url == nil ? "inline" : "workbench") }
    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration();config.websiteDataStore = .nonPersistent()
        let view = WKWebView(frame: .zero, configuration: config);view.navigationDelegate = context.coordinator
        if let url { view.load(URLRequest(url: url)) }
        else {
            view.loadHTMLString("""
            <!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
            <style>@font-face{font-family:'Worka CJK';src:local('PingFangSC-Regular');unicode-range:U+3000-303F,U+3400-4DBF,U+4E00-9FFF,U+F900-FAFF,U+FF00-FFEF}</style><body>
            <p style="font-family:-apple-system">WK system：中文日历、提醒事项</p>
            <p style="font-family:'PingFang SC'">WK PingFang：中文日历、提醒事项</p>
            <p style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif">WK Worka fonts：中文日历、提醒事项</p>
            <p>WK default：中文日历、提醒事项</p>
            <p style="font-family:'Worka CJK',-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif">WK CJK-only：中文日历、提醒事项</p></body></html>
            """, baseURL: nil)
        }
        return view
    }
    func updateUIView(_ view: WKWebView, context: Context) {}
    final class Coordinator: NSObject, WKNavigationDelegate {
        let name: String
        init(name: String) { self.name = name }
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            let probe = name == "inline" ? "Array.from(document.querySelectorAll('p')).map(p=>({text:p.textContent,font:getComputedStyle(p).fontFamily}))" : "Array.from(document.querySelectorAll('button')).map(p=>({text:p.getAttribute('aria-label'),font:getComputedStyle(p).fontFamily})).filter(p=>['切换主题','搜索','远程访问'].includes(p.text))"
            webView.evaluateJavaScript("JSON.stringify({charset:document.characterSet,language:document.documentElement.lang,bodyFont:getComputedStyle(document.body).fontFamily,workaFont:getComputedStyle(document.body).getPropertyValue('--wb-font-family'),rows:" + probe + "})") { [name] value, error in
                let base = CTFontCreateWithName("Helvetica" as CFString, 18, nil)
                let chars = Array("中文".utf16), fallback = CTFontCreateForString(base, "中文" as CFString, CFRange(location:0,length:2))
                var glyphs = [CGGlyph](repeating:0,count:2)
                let covered = CTFontGetGlyphsForCharacters(fallback,chars,&glyphs,2)
                let result: [String: Any] = ["dom":value as? String ?? "","error":error.map(String.init(describing:)) ?? "",
                    "fallbackFont":CTFontCopyPostScriptName(fallback) as String,"cjkGlyphsPresent":covered,
                    "pingFangFamilies":UIFont.familyNames.filter{$0.contains("PingFang")},"simulatorOnly":true]
                if let directory = try? FileManager.default.url(for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true),
                   let data = try? JSONSerialization.data(withJSONObject: result,options:[.prettyPrinted,.sortedKeys]) {
                    try? data.write(to: directory.appendingPathComponent("font-" + name + ".json"),options:[.atomic,.completeFileProtection])
                }
            }
        }
    }
}
