import Capacitor
import MessageUI
import UIKit

/// "Text them" on a call: the iOS Messages sheet with the caller's number and a drafted reply. The owner taps Send,
/// so the text goes from their own phone. Nothing is ever sent without that tap.
@objc(SmsComposerPlugin)
public class SmsComposerPlugin: CAPPlugin, CAPBridgedPlugin, MFMessageComposeViewControllerDelegate {
    public let identifier = "SmsComposerPlugin"
    public let jsName = "SmsComposer"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "canSend", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "compose", returnType: CAPPluginReturnPromise),
    ]
    private var pending: CAPPluginCall?

    /// False on the simulator, an iPad without Messages, or a phone with iMessage and SMS both off.
    @objc func canSend(_ call: CAPPluginCall) {
        call.resolve(["value": MFMessageComposeViewController.canSendText()])
    }

    @objc func compose(_ call: CAPPluginCall) {
        guard MFMessageComposeViewController.canSendText() else {
            call.reject("Texting isn't available on this device", "UNAVAILABLE")
            return
        }
        let to = call.getString("to") ?? ""
        let body = call.getString("body") ?? ""
        DispatchQueue.main.async {
            let sheet = MFMessageComposeViewController()
            sheet.messageComposeDelegate = self
            sheet.recipients = to.isEmpty ? [] : [to]
            sheet.body = body
            self.pending?.resolve(["status": "cancelled"])
            self.pending = call
            self.bridge?.viewController?.present(sheet, animated: true)
        }
    }

    public func messageComposeViewController(_ controller: MFMessageComposeViewController, didFinishWith result: MessageComposeResult) {
        controller.dismiss(animated: true)
        let status: String
        switch result {
        case .sent: status = "sent"
        case .cancelled: status = "cancelled"
        default: status = "failed"
        }
        pending?.resolve(["status": status])
        pending = nil
    }
}
