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
/// The keyboard's form bar (the arrows and checkmark that covered the field being typed in) is hidden by
/// @capacitor/keyboard, which does it by default when it loads.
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
        proxy.onLoaded = { [weak self] in
            self?.cover.finish()
            self?.routeChanged()
        }
        navigationProxy = proxy
        webView.navigationDelegate = proxy
    }

    override open func viewDidLoad() {
        super.viewDidLoad()
        guard let webView = webView else { return }
        view.backgroundColor = Self.paper
        webView.backgroundColor = Self.paper
        webView.scrollView.backgroundColor = Self.paper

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
