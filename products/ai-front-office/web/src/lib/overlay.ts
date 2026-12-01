/**
 * Walk 12: after two swipes back in iPhone Safari the menu button did nothing. Safari can bring the page back from
 * memory exactly as it was left, including a menu or dialog that was mid-close, which leaves the page's tap blocker
 * behind (body pointer-events: none, the scroll lock). With nothing actually open, this takes them off again.
 */
const OPEN_LAYER = ['[role="dialog"][data-state="open"]', '[role="alertdialog"][data-state="open"]', '[role="menu"][data-state="open"]'].join(", ")

interface PageLike {
  querySelector: (selector: string) => unknown
  body: { style: { pointerEvents: string }; hasAttribute: (name: string) => boolean; removeAttribute: (name: string) => void }
}

/** True when it had to free the page. Never touches a page with a dialog or menu open. */
export function releaseStuckPage(page: PageLike): boolean {
  if (page.querySelector(OPEN_LAYER)) return false
  let freed = false
  if (page.body.style.pointerEvents === "none") {
    page.body.style.pointerEvents = ""
    freed = true
  }
  // The scroll lock of a dialog that is gone (react-remove-scroll keys its styles on this attribute).
  if (page.body.hasAttribute("data-scroll-locked")) {
    page.body.removeAttribute("data-scroll-locked")
    freed = true
  }
  return freed
}
