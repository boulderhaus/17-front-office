import Capacitor
import UIKit
import WebKit

/// The app's web view, plus the plugins that live in this app rather than in npm packages, and the native chrome
/// around it (walk 12-02):
/// - a loading screen (the launch art and a spinner) until the first page has loaded, never a blank screen;
/// - a paper-coloured band behind the status bar, so pages never scroll under the clock;
/// - the back swipe between the app's own screens, and only there;
/// - pull to refresh on Calls, Jobs and Calendar;
/// - plugin calls only from the top frame of the app's own pages (MainFrameGate).
/// - no form bar (the arrows and checkmark) over the keyboard, which covered the field being typed in.
class OttoBridgeViewController: CAPBridgeViewController {
    static let paper = UIColor(red: 0xFA / 255, green: 0xF8 / 255, blue: 0xF1 / 255, alpha: 1)
    static let ink = UIColor(red: 0x0B / 255, green: 0x25 / 255, blue: 0x45 / 255, alpha: 1)
    /// Screens where pulling down reloads the list.
    static let refreshablePaths: Set<String> = ["/app", "/app/", "/app/jobs", "/app/calendar"]

    private let shell = OttoShellPlugin()
    private var navigationProxy: NavigationProxy?
    private var messageGate: MainFrameGate?
    private let statusBand = UIView()
    private let cover = LoadingCover()
    private let refresh = UIRefreshControl()
    private var observations: [NSKeyValueObservation] = []

    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(SmsComposerPlugin())
        bridge?.registerPluginInstance(shell)
        // Capacitor's "bridge" channel answers every frame; put the top-frame gate in front of it.
        if let handler = (bridge as? CapacitorBridge)?.webViewDelegationHandler {
            let gate = MainFrameGate(inner: handler, trusted: AppOrigins.trusted(serverURL: bridge?.config.serverURL), bundled: bridge?.config.localURL)
            handler.contentController.removeScriptMessageHandler(forName: "bridge")
            handler.contentController.add(gate, name: "bridge")
            messageGate = gate
        }
        // Capacitor keeps its own delegate; the proxy forwards everything to it and adds downloads and the first-load signal.
        guard let webView = webView else { return }
        let proxy = NavigationProxy(inner: webView.navigationDelegate, downloads: shell.downloads)
        proxy.trusted = trusted
        proxy.errorPage = bridge?.config.errorPathURL
        proxy.onLoaded = { [weak self] in
            self?.cover.finish()
            self?.routeChanged()
        }
        navigationProxy = proxy
        webView.navigationDelegate = proxy
        webView.configuration.userContentController.addUserScript(WKUserScript(source: Self.revealScript, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
    }

    override open func viewDidLoad() {
        super.viewDidLoad()
        guard let webView = webView else { return }
        view.backgroundColor = Self.paper
        webView.backgroundColor = Self.paper
        webView.scrollView.backgroundColor = Self.paper
        hideFormBar(webView)
        // Without the form bar's checkmark, dragging the page puts the keyboard away; and a field focused by the page
        // itself (the next sign-up field) is scrolled above the keyboard, which iOS only does for a tapped one.
        webView.scrollView.keyboardDismissMode = .interactive
        NotificationCenter.default.addObserver(self, selector: #selector(keyboardShown(_:)), name: UIResponder.keyboardWillShowNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(keyboardHidden), name: UIResponder.keyboardWillHideNotification, object: nil)

        statusBand.backgroundColor = Self.paper
        statusBand.isUserInteractionEnabled = false
        view.addSubview(statusBand)

        refresh.tintColor = Self.ink
        refresh.addTarget(self, action: #selector(pulled), for: .valueChanged)

        cover.frame = view.bounds
        cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(cover)
        cover.start()

        observations = [
            webView.observe(\.url, options: [.initial, .new]) { [weak self] _, _ in self?.routeChanged() },
            webView.observe(\.canGoBack, options: [.new]) { [weak self] _, _ in self?.routeChanged() },
            // Pulling down reveals the band's area: let the spinner show there.
            webView.scrollView.observe(\.contentOffset, options: [.new]) { [weak self] scrollView, _ in
                self?.statusBand.isHidden = scrollView.contentOffset.y < 0
            },
        ]
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        statusBand.frame = CGRect(x: 0, y: 0, width: view.bounds.width, height: view.safeAreaInsets.top)
        view.bringSubviewToFront(statusBand)
        view.bringSubviewToFront(cover)
    }

    private var trusted: [Origin] { AppOrigins.trusted(serverURL: bridge?.config.serverURL) }

    /// Back swipe only from one app screen to another (never back into sign-in or a finished page), and pull to
    /// refresh only on the lists.
    private func routeChanged() {
        guard let webView = webView else { return }
        let here = webView.url
        let back = webView.backForwardList.backItem?.url
        webView.allowsBackForwardNavigationGestures = OttoShellPlugin.isAppRoute(here, trusted: trusted)
            && OttoShellPlugin.isAppRoute(back, trusted: trusted)
        let listed = OttoShellPlugin.isAppRoute(here, trusted: trusted) && Self.refreshablePaths.contains(here?.path ?? "")
        // Capacitor turns the web view's bounce off; the lists need it for the pull.
        if listed, webView.scrollView.refreshControl == nil {
            webView.scrollView.bounces = true
            webView.scrollView.alwaysBounceVertical = true
            webView.scrollView.refreshControl = refresh
        } else if !listed, webView.scrollView.refreshControl != nil {
            refresh.endRefreshing()
            webView.scrollView.refreshControl = nil
            webView.scrollView.alwaysBounceVertical = false
            webView.scrollView.bounces = false
        }
    }

    /// The web app reloads its calls on "otto:refresh" (the same event a push or coming back to the app sends).
    /// The keyboard's form bar sat over the field being typed in. WebKit has no switch for it, so the web view's
    /// content view gets a subclass whose inputAccessoryView is nil. @capacitor/keyboard does the same to WebKit's
    /// content view, but its keyboard handling then zeroes the web view's own keyboard inset (resize "none") or
    /// resizes a frame UIKit owns here (resize "native"), and fields stayed under the keyboard (phase 2 walk 12-03).
    private func hideFormBar(_ webView: WKWebView) {
        guard let content = webView.scrollView.subviews.first(where: { String(describing: type(of: $0)).hasPrefix("WKContent") }) else { return }
        let original: AnyClass = type(of: content)
        let name = "\(original)_OttoNoFormBar"
        var subclass: AnyClass? = NSClassFromString(name)
        if subclass == nil, let made = objc_allocateClassPair(original, name, 0) {
            let block: @convention(block) (AnyObject) -> AnyObject? = { _ in nil }
            class_addMethod(made, #selector(getter: UIResponder.inputAccessoryView), imp_implementationWithBlock(block), "@@:")
            objc_registerClassPair(made)
            subclass = made
        }
        if let subclass = subclass { object_setClass(content, subclass) }
    }

    /// The keyboard's height goes to the page (Self.revealScript): room under the page so its last field can scroll
    /// above the keyboard, and the focused field moved into the space left above it.
    @objc private func keyboardShown(_ note: Notification) {
        let height = Int((note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect)?.height ?? 0)
        webView?.evaluateJavaScript("window.__ottoKb=\(height);document.body.style.paddingBottom='\(height)px';window.__ottoReveal&&window.__ottoReveal()", completionHandler: nil)
    }

    @objc private func keyboardHidden() {
        webView?.evaluateJavaScript("window.__ottoKb=0;document.body.style.paddingBottom=''", completionHandler: nil)
    }

    /// In every page: whenever a field gets focus while the keyboard is up (the next sign-up field, an error moving
    /// focus), it's scrolled into the space above the keyboard. iOS does that only for a field the owner tapped.
    static let revealScript = """
    (function(){function reveal(){var kb=window.__ottoKb||0,e=document.activeElement;if(!kb||!e||e===document.body||!e.getBoundingClientRect)return;
    var r=e.getBoundingClientRect(),room=window.innerHeight-kb;if(r.bottom>room-16||r.top<64){window.scrollBy({top:r.top-(room-r.height)/2,behavior:'smooth'})}}
    window.__ottoReveal=function(){setTimeout(reveal,60)};document.addEventListener('focusin',function(){setTimeout(reveal,320)},true)})();
    """

    @objc private func pulled() {
        webView?.evaluateJavaScript("window.dispatchEvent(new Event('otto:refresh'))", completionHandler: nil)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.9) { [weak self] in self?.refresh.endRefreshing() }
    }
}

/// The launch art (the same image as the launch screen, so the hand-over is seamless) with a spinner, shown until
/// the first page has loaded. After 8 seconds it says it's still connecting.
final class LoadingCover: UIView {
    private let art = UIImageView(image: UIImage(named: "Splash"))
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let note = UILabel()
    private var finished = false

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = OttoBridgeViewController.paper
        art.contentMode = .scaleAspectFill
        art.clipsToBounds = true
        art.translatesAutoresizingMaskIntoConstraints = false
        spinner.color = OttoBridgeViewController.ink
        spinner.translatesAutoresizingMaskIntoConstraints = false
        note.text = "Still connecting…"
        note.font = .preferredFont(forTextStyle: .subheadline)
        note.textColor = OttoBridgeViewController.ink.withAlphaComponent(0.75)
        note.alpha = 0
        note.translatesAutoresizingMaskIntoConstraints = false
        addSubview(art)
        addSubview(spinner)
        addSubview(note)
        NSLayoutConstraint.activate([
            art.leadingAnchor.constraint(equalTo: leadingAnchor), art.trailingAnchor.constraint(equalTo: trailingAnchor),
            art.topAnchor.constraint(equalTo: topAnchor), art.bottomAnchor.constraint(equalTo: bottomAnchor),
            spinner.centerXAnchor.constraint(equalTo: centerXAnchor),
            spinner.topAnchor.constraint(equalTo: centerYAnchor, constant: 150),
            note.centerXAnchor.constraint(equalTo: centerXAnchor),
            note.topAnchor.constraint(equalTo: spinner.bottomAnchor, constant: 12),
        ])
        isAccessibilityElement = true
        accessibilityLabel = "Loading Call Otto"
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    func start() {
        spinner.startAnimating()
        DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
            guard let self = self, !self.finished else { return }
            UIView.animate(withDuration: 0.3) { self.note.alpha = 1 }
        }
    }

    /// The first page is in: a short pause for it to paint, then fade out. Later loads never bring the cover back.
    func finish() {
        guard !finished else { return }
        finished = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
            UIView.animate(withDuration: 0.25, animations: { self?.alpha = 0 }, completion: { _ in
                self?.spinner.stopAnimating()
                self?.removeFromSuperview()
            })
        }
    }
}
