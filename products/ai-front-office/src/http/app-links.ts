import type { Environment } from "../config/environment.js";

/**
 * The Call Otto phone app (products/owner-mobile) adds this to its web view's user agent. It only changes what is
 * shown or how long a sign-in lasts on this owner's own phone, never what they may do, so a spoofed one gains nothing.
 */
export const OWNER_APP_MARKER = "CallOttoApp";

export function isOwnerAppRequest(userAgent: string | undefined): boolean {
  return /\bCallOttoApp\/\d/.test(userAgent ?? "");
}

/**
 * Paths an installed app opens itself: the emailed sign-in link (so the sign-in lands in the app, where Google's
 * button is hidden) and a call's page. Everything else on callotto.co stays in the browser.
 */
export const APP_LINK_PATHS = ["/login/link", "/app/calls/*"] as const;

/** /.well-known/apple-app-site-association and assetlinks.json bodies, or null for a platform not configured. */
export function appLinkFiles(env: Pick<Environment, "OWNER_APP_APPLE_ID" | "OWNER_APP_ANDROID_PACKAGE" | "OWNER_APP_ANDROID_SHA256">): { apple: unknown | null; android: unknown | null } {
  const apple = env.OWNER_APP_APPLE_ID
    ? {
        applinks: { details: [{ appIDs: [env.OWNER_APP_APPLE_ID], components: APP_LINK_PATHS.map((path) => ({ "/": path })) }] },
        // Password AutoFill offers the owner's saved callotto.co password in the app's sign-in form.
        webcredentials: { apps: [env.OWNER_APP_APPLE_ID] },
      }
    : null;
  const android = env.OWNER_APP_ANDROID_PACKAGE && env.OWNER_APP_ANDROID_SHA256
    ? [{
        relation: ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
        target: { namespace: "android_app", package_name: env.OWNER_APP_ANDROID_PACKAGE, sha256_cert_fingerprints: env.OWNER_APP_ANDROID_SHA256.split(",") },
      }]
    : null;
  return { apple, android };
}
