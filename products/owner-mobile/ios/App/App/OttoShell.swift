import AuthenticationServices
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
/// From JavaScript, `OttoShell.openSecure({ url })` opens Checkout or billing in a private sign-in sheet (ephemeral,
/// so iOS never asks "wants to use callotto.co to sign in" and nothing is left in Safari). Locked down (Codex review
/// of #188): see SecureSheet. It resolves `{ url, cancelled: false }` for a valid return and `{ cancelled: true }`
/// for anything else.
@objc(OttoShellPlugin)
public class OttoShellPlugin: CAPPlugin, CAPBridgedPlugin, ASWebAuthenticationPresentationContextProviding {
    public let identifier = "OttoShellPlugin"
    public let jsName = "OttoShell"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "openSecure", returnType: CAPPluginReturnPromise),
    ]

    /// Paths on the app's own server that belong inside the app: the owner app, sign-in, sign-up (so the new
    /// account's sign-in lands in the app) and the API.
    static let appPaths = ["/app", "/login", "/logout", "/forgot", "/reset", "/auth", "/api", "/signup", "/start"]
    private var secureSession: ASWebAuthenticationSession?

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
        if Self.staysInApp(url, trusted: trusted) { return false }
        openInAppBrowser(url)
        return true
    }

    @objc func openSecure(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            // Only the app's own top-level page asks (MainFrameGate already drops calls from frames).
            guard SecureSheet.callerAllowed(self.bridge?.webView?.url, trusted: self.trusted) else {
                call.reject("Not available on this page", "NOT_ALLOWED")
                return
            }
            guard self.secureSession == nil else {
                call.reject("A page is already open", "BUSY")
                return
            }
            guard let raw = call.getString("url"), let target = URL(string: raw), SecureSheet.destinationAllowed(target, trusted: self.trusted) else {
                call.reject("That address can't open here", "BAD_URL")
                return
            }
            let state = SecureSheet.newState()
            let url = SecureSheet.adding(state: state, to: target)
            let session = ASWebAuthenticationSession(url: url, callbackURLScheme: SecureSheet.scheme) { [weak self] callback, error in
                self?.secureSession = nil
                if let callback = callback, SecureSheet.validReturn(callback, state: state) {
                    call.resolve(["url": callback.absoluteString, "cancelled": false])
                } else if callback != nil || (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin {
                    // A return that isn't ours (wrong place or wrong state) counts as closing the sheet.
                    call.resolve(["cancelled": true])
                } else {
                    call.reject(error?.localizedDescription ?? "The page couldn't open", "FAILED")
                }
            }
            session.prefersEphemeralWebBrowserSession = true
            session.presentationContextProvider = self
            self.secureSession = session
            if !session.start() {
                self.secureSession = nil
                call.reject("The page couldn't open", "FAILED")
            }
        }
    }

    public func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        bridge?.viewController?.view.window ?? ASPresentationAnchor()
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

/// Sits in front of Capacitor's navigation delegate: everything goes to Capacitor, plus two things it doesn't do.
/// A page that turns out to be a file (an attachment, or anything that isn't HTML) becomes a download instead of
/// replacing the app, and the first finished load tells the app to lift its loading screen.
final class NavigationProxy: NSObject, WKNavigationDelegate {
    private weak var inner: WKNavigationDelegate?
    private let downloads: DownloadCoordinator
    var onLoaded: (() -> Void)?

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
        if navigationResponse.isForMainFrame, let url = navigationResponse.response.url, url.scheme?.hasPrefix("http") == true,
           Self.isFile(navigationResponse.response) {
            decisionHandler(.download)
            return
        }
        decisionHandler(.allow)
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

/// The rules for the private Checkout and billing sheet:
/// - it opens only callotto.co, checkout.stripe.com or billing.stripe.com, over https on the default port (a Debug
///   build may also open the server it loads, for local tests; a Release build never does);
/// - it returns only to callotto://checkout/... or callotto://billing/... (the scheme is fixed, never the caller's);
/// - the return must carry `state`, a random value made for this one opening and sent to the page as `?state=`
///   (the server echoes it into the return link), so no other page or app can fake a return;
/// - only the app's own top-level page (an /app or /signup page at https://callotto.co) may open it.
enum SecureSheet {
    static let scheme = "callotto"
    static let hosts: Set<String> = ["callotto.co", "checkout.stripe.com", "billing.stripe.com"]
    static let returnHosts: Set<String> = ["checkout", "billing"]

    static func destinationAllowed(_ url: URL, trusted: [Origin]) -> Bool {
        guard let origin = Origin(url) else { return false }
        if origin.scheme == "https", origin.port == 443, hosts.contains(origin.host) { return true }
        #if DEBUG
        // Debug only: the server this build loads (a local test server). Compiled out of every Release build.
        return trusted.contains(origin)
        #else
        return false
        #endif
    }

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
