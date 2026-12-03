import Capacitor
import SafariServices
import UIKit
import WebKit

/// Where each link goes, decided before the web view moves (walk 12-02):
/// - the owner app (/app), sign-in (/login, /logout, /forgot, /reset, /auth) and the API stay in the app's web view;
/// - every other web page (Terms, Privacy, the marketing site, sign-up, any other site) opens in the in-app browser
///   sheet, which has its own Done button, so the app never strands the owner on a page with no way back;
/// - a file (the calls spreadsheet, anything sent as an attachment or that isn't a web page) goes to the share sheet;
/// - "app-settings:" opens this app's notification settings, not the top of the Settings app.
///
/// - a money page (a callotto.co handoff or billing page, or any Stripe page) never shows inside the app: it opens in
///   Safari (phase 3, App Review 3.1.1).
///
/// From JavaScript, `OttoShell.openInSafari({ url, kind })` opens Checkout or billing in real Safari (phase 3: never
/// inside the app, never a sheet). It keeps one pending opening (SafariOpening: a random state added to the URL as
/// `?state=`, its kind, 30 minutes, single use); a callotto://checkout or callotto://billing link carrying that state
/// reaches the page as the "safariReturn" event, and any other is ignored. `pendingSafari()` says whether an opening is
/// still pending (the page asks when the app comes back by hand); `endSafari()` drops it.
@MainActor
@objc(OttoShellPlugin)
public class OttoShellPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "OttoShellPlugin"
    public let jsName = "OttoShell"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "openInSafari", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pendingSafari", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "endSafari", returnType: CAPPluginReturnPromise),
    ]

    /// Paths on the app's own server that belong inside the app: the owner app, sign-in, sign-up (so the new
    /// account's sign-in lands in the app) and the API.
    static let appPaths = ["/app", "/login", "/logout", "/forgot", "/reset", "/auth", "/api", "/signup", "/start"]

    let downloads = DownloadCoordinator()

    /// Same origin (scheme, host and port) as the app, and one of its paths. Host alone isn't enough:
    /// https://callotto.co:8443 is another origin (Codex review of #190).
    static func staysInApp(_ url: URL, trusted: [Origin]) -> Bool {
        guard let origin = Origin(url), trusted.contains(origin) else { return false }
        let path = url.path.isEmpty ? "/" : url.path
        return appPaths.contains { path == $0 || path.hasPrefix($0 + "/") }
    }

    static func isAppRoute(_ url: URL?, trusted: [Origin]) -> Bool {
        guard let url = url, let origin = Origin(url), trusted.contains(origin) else { return false }
        return url.path == "/app" || url.path.hasPrefix("/app/")
    }

    var trusted: [Origin] { AppOrigins.trusted(serverURL: bridge?.config.serverURL) }

    @objc override public func shouldOverrideLoad(_ navigationAction: WKNavigationAction) -> NSNumber? {
        guard let url = navigationAction.request.url else { return nil }
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == "app-settings" {
            openOwnSettings()
            return true
        }
        if navigationAction.shouldPerformDownload, let webView = bridge?.webView {
            downloads.presenter = bridge?.viewController
            downloads.start(navigationAction.request, in: webView)
            return true
        }
        // New windows and frames (Stripe's card form, a map preview) keep Capacitor's own rules.
        guard scheme == "http" || scheme == "https", navigationAction.targetFrame?.isMainFrame == true else { return nil }
        if SafariOpening.isMoneyPage(url, trusted: trusted) {
            DispatchQueue.main.async { UIApplication.shared.open(url) }
            return true
        }
        if Self.staysInApp(url, trusted: trusted) { return false }
        openInAppBrowser(url)
        return true
    }

    override public func load() {
        NotificationCenter.default.addObserver(self, selector: #selector(openedURL(_:)), name: .capacitorOpenURL, object: nil)
    }

    /// A callotto:// link (Safari's "Open Call Otto"): passed to the page only when it is the pending opening's own
    /// return (its kind and its state, within 30 minutes, once). Anything else is ignored.
    @objc func openedURL(_ note: Notification) {
        guard let object = note.object as? [String: Any], let url = object["url"] as? URL, url.scheme?.lowercased() == SecureSheet.scheme else { return }
        guard SafariOpening.take(matching: url) != nil else { return }
        notifyListeners("safariReturn", data: ["url": url.absoluteString], retainUntilConsumed: true)
    }

    @objc func openInSafari(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            // Only the app's own top-level page asks (MainFrameGate already drops calls from frames).
            guard SecureSheet.callerAllowed(self.bridge?.webView?.url, trusted: self.trusted) else {
                call.reject("Not available on this page", "NOT_ALLOWED")
                return
            }
            guard let raw = call.getString("url"), let target = URL(string: raw), SafariOpening.destinationAllowed(target, trusted: self.trusted) else {
                call.reject("That address can't open here", "BAD_URL")
                return
            }
            guard let kind = call.getString("kind"), SecureSheet.returnHosts.contains(kind) else {
                call.reject("That address can't open here", "BAD_KIND")
                return
            }
            let state = SecureSheet.newState()
            SafariOpening.save(state: state, kind: kind)
            UIApplication.shared.open(SecureSheet.adding(state: state, to: target), options: [:]) { opened in
                if !opened { SafariOpening.clear() }
                call.resolve(["opened": opened])
            }
        }
    }

    @objc func pendingSafari(_ call: CAPPluginCall) {
        if let pending = SafariOpening.current() { call.resolve(["kind": pending.kind]) } else { call.resolve(["kind": NSNull()]) }
    }

    @objc func endSafari(_ call: CAPPluginCall) {
        SafariOpening.clear()
        call.resolve()
    }

    func openInAppBrowser(_ url: URL) {
        DispatchQueue.main.async { [weak self] in
            guard let presenter = self?.topController() else { return }
            let configuration = SFSafariViewController.Configuration()
            configuration.entersReaderIfAvailable = false
            let sheet = SFSafariViewController(url: url, configuration: configuration)
            sheet.dismissButtonStyle = .done
            sheet.preferredControlTintColor = UIColor(red: 0x0B / 255, green: 0x25 / 255, blue: 0x45 / 255, alpha: 1)
            sheet.modalPresentationStyle = .pageSheet
            presenter.present(sheet, animated: true)
        }
    }

    /// The app's notification switches (where "Allow Notifications" lives); older iOS opens the app's settings page.
    func openOwnSettings() {
        DispatchQueue.main.async {
            let target: String
            if #available(iOS 16.0, *) { target = UIApplication.openNotificationSettingsURLString } else { target = UIApplication.openSettingsURLString }
            if let url = URL(string: target) { UIApplication.shared.open(url) }
        }
    }

    func topController() -> UIViewController? {
        var top = bridge?.viewController
        while let presented = top?.presentedViewController, !presented.isBeingDismissed { top = presented }
        return top
    }
}

/// Saves a download to a temporary folder, then offers it in the share sheet (Save to Files, Numbers, Mail...).
@MainActor
final class DownloadCoordinator: NSObject, WKDownloadDelegate {
    weak var presenter: UIViewController?
    private var destinations: [ObjectIdentifier: URL] = [:]

    func start(_ request: URLRequest, in webView: WKWebView) {
        webView.startDownload(using: request) { [weak self] download in download.delegate = self }
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("downloads/\(UUID().uuidString)", isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        } catch {
            completionHandler(nil)
            return
        }
        let cleaned = suggestedFilename.replacingOccurrences(of: "/", with: "-").trimmingCharacters(in: .whitespaces)
        let destination = folder.appendingPathComponent(cleaned.isEmpty ? "Call Otto download" : cleaned)
        destinations[ObjectIdentifier(download)] = destination
        completionHandler(destination)
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let file = destinations.removeValue(forKey: ObjectIdentifier(download)) else { return }
        guard let presenter = topPresenter() else { return }
        let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
        if let popover = sheet.popoverPresentationController {
            popover.sourceView = presenter.view
            popover.sourceRect = CGRect(x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 1, height: 1)
            popover.permittedArrowDirections = []
        }
        presenter.present(sheet, animated: true)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        destinations.removeValue(forKey: ObjectIdentifier(download))
        guard let presenter = topPresenter() else { return }
        let alert = UIAlertController(title: "Couldn’t download the file", message: "Check your connection and try again.", preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default))
        presenter.present(alert, animated: true)
    }

    private func topPresenter() -> UIViewController? {
        var top = presenter
        while let presented = top?.presentedViewController, !presented.isBeingDismissed { top = presented }
        return top
    }
}

/// Sits in front of Capacitor's navigation delegate: everything goes to Capacitor, plus three things it doesn't do.
/// A page that turns out to be a file (an attachment, or anything that isn't HTML) becomes a download instead of
/// replacing the app; the first finished load tells the app to lift its loading screen; and while the app is starting,
/// a server error from Call Otto (5xx: down, deploying) shows the app's own "can't reach" screen with Try again instead
/// of an error page (no connection at all already does: Capacitor's errorPath).
final class NavigationProxy: NSObject, WKNavigationDelegate {
    private weak var inner: WKNavigationDelegate?
    private let downloads: DownloadCoordinator
    var onLoaded: (() -> Void)?
    /// The app's own origins and its bundled offline screen (www/offline.html).
    var trusted: [Origin] = []
    var errorPage: URL?
    /// Until Call Otto has answered once with a page.
    private var starting = true
    private var serverFailed = false

    init(inner: WKNavigationDelegate?, downloads: DownloadCoordinator) {
        self.inner = inner
        self.downloads = downloads
    }

    override func responds(to aSelector: Selector!) -> Bool {
        super.responds(to: aSelector) || (inner?.responds(to: aSelector) ?? false)
    }

    override func forwardingTarget(for aSelector: Selector!) -> Any? {
        if inner?.responds(to: aSelector) == true { return inner }
        return super.forwardingTarget(for: aSelector)
    }

    static func isFile(_ response: URLResponse) -> Bool {
        if let http = response as? HTTPURLResponse,
           let disposition = http.value(forHTTPHeaderField: "Content-Disposition")?.lowercased(),
           disposition.contains("attachment") {
            return true
        }
        let mime = response.mimeType?.lowercased() ?? "text/html"
        return mime != "text/html" && mime != "application/xhtml+xml"
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if navigationResponse.isForMainFrame, let http = navigationResponse.response as? HTTPURLResponse, trusted.contains(Origin(http.url) ?? Origin(scheme: "", host: "", port: 0)) {
            if starting, http.statusCode >= 500 {
                serverFailed = true
                decisionHandler(.cancel)
                return
            }
            if http.statusCode < 500 { starting = false }
        }
        if navigationResponse.isForMainFrame, let url = navigationResponse.response.url, url.scheme?.hasPrefix("http") == true,
           Self.isFile(navigationResponse.response) {
            decisionHandler(.download)
            return
        }
        decisionHandler(.allow)
    }

    /// A start-up page cancelled above for a server error: the offline screen, saying it's our side. Anything else goes
    /// to Capacitor, which shows the same screen for no connection.
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if serverFailed, let page = errorPage, var parts = URLComponents(url: page, resolvingAgainstBaseURL: false) {
            serverFailed = false
            parts.queryItems = [URLQueryItem(name: "reason", value: "server")]
            webView.load(URLRequest(url: parts.url ?? page))
            return
        }
        inner?.webView?(webView, didFailProvisionalNavigation: navigation, withError: error)
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        downloads.presenter = webView.window?.rootViewController
        download.delegate = downloads
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        downloads.presenter = webView.window?.rootViewController
        download.delegate = downloads
    }

    // swiftlint:disable:next implicitly_unwrapped_optional
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        inner?.webView?(webView, didFinish: navigation)
        onLoaded?()
    }
}

/// The rules for an opening's return:
/// - it returns only to callotto://checkout/... or callotto://billing/... (the scheme is fixed, never the caller's);
/// - the return must carry `state`, a random value made for this one opening and sent to the page as `?state=`
///   (the server echoes it into the return link), so no other page or app can fake a return;
/// - only the app's own top-level page (an /app or /signup page at https://callotto.co) may make an opening.
enum SecureSheet {
    static let scheme = "callotto"
    static let returnHosts: Set<String> = ["checkout", "billing"]

    static func callerAllowed(_ page: URL?, trusted: [Origin]) -> Bool {
        guard let page = page, let origin = Origin(page), trusted.contains(origin) else { return false }
        return ["/app", "/signup"].contains { page.path == $0 || page.path.hasPrefix($0 + "/") }
    }

    static func newState() -> String {
        var bytes = [UInt8](repeating: 0, count: 16)
        if SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) != errSecSuccess {
            bytes = (0..<16).map { _ in UInt8.random(in: 0...255) }
        }
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    static func adding(state: String, to url: URL) -> URL {
        guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return url }
        parts.queryItems = (parts.queryItems ?? []).filter { $0.name != "state" } + [URLQueryItem(name: "state", value: state)]
        return parts.url ?? url
    }

    static func validReturn(_ url: URL, state: String) -> Bool {
        guard url.scheme?.lowercased() == scheme, let host = url.host?.lowercased(), returnHosts.contains(host),
              let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let echoed = parts.queryItems?.first(where: { $0.name == "state" })?.value else { return false }
        // Same length and same bytes, compared without stopping early.
        let a = Array(echoed.utf8), b = Array(state.utf8)
        guard a.count == b.count else { return false }
        return zip(a, b).reduce(0) { $0 | ($1.0 ^ $1.1) } == 0
    }
}

/// The one pending Safari opening (phase 3): its state, its kind (checkout or billing) and when it was made, kept in
/// UserDefaults so a return still matches after iOS closed the app. 30 minutes, one at a time (a new opening replaces
/// it), used once.
enum SafariOpening {
    static let key = "otto.safariOpening"
    static let lifetime: TimeInterval = 30 * 60
    struct Pending { let state: String; let kind: String; let at: Date }

    static func save(state: String, kind: String, now: Date = Date()) {
        UserDefaults.standard.set(["state": state, "kind": kind, "at": now.timeIntervalSince1970], forKey: key)
    }

    static func current(now: Date = Date()) -> Pending? {
        guard let saved = UserDefaults.standard.dictionary(forKey: key), let state = saved["state"] as? String,
              let kind = saved["kind"] as? String, let at = saved["at"] as? Double else { return nil }
        let made = Date(timeIntervalSince1970: at)
        guard now.timeIntervalSince(made) < lifetime, now >= made else {
            clear()
            return nil
        }
        return Pending(state: state, kind: kind, at: made)
    }

    static func clear() { UserDefaults.standard.removeObject(forKey: key) }

    /// The pending opening, used up, when `url` is its own return; else nil and nothing changes.
    static func take(matching url: URL, now: Date = Date()) -> Pending? {
        guard let pending = current(now: now), url.host?.lowercased() == pending.kind, SecureSheet.validReturn(url, state: pending.state) else { return nil }
        clear()
        return pending
    }

    /// Safari opens only Call Otto's own https://callotto.co (a Debug build may also open the server it loads, for
    /// local tests; a Release build never does).
    static func destinationAllowed(_ url: URL, trusted: [Origin]) -> Bool {
        guard let origin = Origin(url) else { return false }
        if origin == AppOrigins.production { return true }
        #if DEBUG
        return trusted.contains(origin)
        #else
        return false
        #endif
    }

    /// Pages that take or show money: Call Otto's handoff and billing pages, and Stripe's. They go to Safari, never the
    /// app's web view or its in-app browser.
    static let stripeHosts: Set<String> = ["checkout.stripe.com", "billing.stripe.com", "invoice.stripe.com", "pay.stripe.com"]
    static func isMoneyPage(_ url: URL, trusted: [Origin]) -> Bool {
        guard let origin = Origin(url) else { return false }
        if origin.scheme == "https", stripeHosts.contains(origin.host) { return true }
        guard trusted.contains(origin) else { return false }
        return url.path == "/handoff" || url.path.hasPrefix("/handoff/") || url.path.hasPrefix("/app/sheet/")
    }
}

/// Capacitor's message channel is reachable from every frame on the page (its JavaScript is only injected into the
/// top frame, but the channel itself isn't). This gate sits in front of it and passes on only messages from the top
/// frame of the app's own origin (exactly https://callotto.co on the default port) or the bundled offline page's
/// origin, so no frame and no other origin can call a plugin.
final class MainFrameGate: NSObject, WKScriptMessageHandler {
    private weak var inner: WKScriptMessageHandler?
    private let allowed: [Origin]

    init(inner: WKScriptMessageHandler, trusted: [Origin], bundled: URL?) {
        self.inner = inner
        self.allowed = trusted + [Origin(bundled)].compactMap { $0 }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, allowed.contains(Origin(message.frameInfo.securityOrigin)) else { return }
        inner?.userContentController(userContentController, didReceive: message)
    }
}

/// A web origin: scheme, host and port (the scheme's default port filled in), compared exactly.
struct Origin: Equatable {
    let scheme: String
    let host: String
    let port: Int

    init(scheme: String, host: String, port: Int) {
        self.scheme = scheme.lowercased()
        self.host = host.lowercased()
        self.port = port
    }

    init?(_ url: URL?) {
        guard let url = url, let scheme = url.scheme, let host = url.host, !host.isEmpty else { return nil }
        self.init(scheme: scheme, host: host, port: url.port ?? Origin.defaultPort(scheme))
    }

    init(_ origin: WKSecurityOrigin) {
        // WebKit reports a scheme's default port as 0.
        self.init(scheme: origin.protocol, host: origin.host, port: origin.port == 0 ? Origin.defaultPort(origin.protocol) : origin.port)
    }

    static func defaultPort(_ scheme: String) -> Int {
        switch scheme.lowercased() {
        case "https": return 443
        case "http": return 80
        default: return 0
        }
    }
}

/// The origins the app trusts as itself. A Release build trusts exactly https://callotto.co; a Debug build also
/// trusts the server it was synced to (npm run sync:local), for simulator tests. The exception is compiled out of
/// Release, so no archive can carry it.
enum AppOrigins {
    static let production = Origin(scheme: "https", host: "callotto.co", port: 443)

    static func trusted(serverURL: URL?) -> [Origin] {
        #if DEBUG
        if let configured = Origin(serverURL), configured != production { return [production, configured] }
        #endif
        return [production]
    }
}
