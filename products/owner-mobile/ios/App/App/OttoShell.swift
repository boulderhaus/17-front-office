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
/// From JavaScript, `OttoShell.openSecure({ url, callbackScheme })` opens a page (Stripe Checkout, billing) in a
/// private sign-in sheet that closes itself when the page sends the browser to `callbackScheme://...`; it resolves
/// with that URL, or `{ cancelled: true }` when the owner closes the sheet. Private (ephemeral), so iOS never asks
/// "wants to use callotto.co to sign in" and nothing is left in Safari.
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

    static func staysInApp(_ url: URL, serverHost: String?) -> Bool {
        guard let host = url.host, host == serverHost else { return false }
        let path = url.path.isEmpty ? "/" : url.path
        return appPaths.contains { path == $0 || path.hasPrefix($0 + "/") }
    }

    static func isAppRoute(_ url: URL?, serverHost: String?) -> Bool {
        guard let url = url, let host = url.host, host == serverHost else { return false }
        return url.path == "/app" || url.path.hasPrefix("/app/")
    }

    var serverHost: String? { bridge?.config.serverURL.host }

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
        if Self.staysInApp(url, serverHost: serverHost) { return false }
        openInAppBrowser(url)
        return true
    }

    @objc func openSecure(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"), let url = URL(string: raw), url.scheme == "https" || url.host == serverHost else {
            call.reject("An https address is required", "BAD_URL")
            return
        }
        let scheme = call.getString("callbackScheme") ?? "callotto"
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            let session = ASWebAuthenticationSession(url: url, callbackURLScheme: scheme) { [weak self] callback, error in
                self?.secureSession = nil
                if let callback = callback {
                    call.resolve(["url": callback.absoluteString, "cancelled": false])
                } else if let error = error as? ASWebAuthenticationSessionError, error.code == .canceledLogin {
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
