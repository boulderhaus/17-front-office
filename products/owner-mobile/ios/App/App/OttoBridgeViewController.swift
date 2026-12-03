import Capacitor
import UIKit

/// The app's web view, plus the plugins that live in this app rather than in npm packages.
class OttoBridgeViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(SmsComposerPlugin())
    }
}
