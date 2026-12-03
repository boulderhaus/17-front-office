import type { Environment } from "../config/environment.js";

/**
 * The Call Otto phone app (products/owner-mobile) adds this to its web view's user agent. It only changes what is
 * shown or how long a sign-in lasts on this owner's own phone, never what they may do, so a spoofed one gains nothing.
 */
export const OWNER_APP_MARKER = "CallOttoApp";

export function isOwnerAppRequest(userAgent: string | undefined): boolean {
  return /\bCallOttoApp\/\d/.test(userAgent ?? "");
}

/** Which phone this is, for the app's sign-out (GET /logout revokes its alerts in the same request). Not secret. */
export const APP_DEVICE_COOKIE = "afo_app_device";

export function appDeviceCookie(deviceId: string, secure: boolean): string {
  return `${APP_DEVICE_COOKIE}=${deviceId}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 24 * 60 * 60}${secure ? "; Secure" : ""}`;
}

export function clearAppDeviceCookie(secure: boolean): string {
  return `${APP_DEVICE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
}

/**
 * Paths an installed app opens itself: the emailed sign-in link (so the sign-in lands in the app, where Google's
 * button is hidden) and a call's page. Everything else on callotto.co stays in the browser.
 */
export const APP_LINK_PATHS = ["/login/link", "/app/calls/*"] as const;

const APPLE_APP_ID = /^[A-Z0-9]{10}\.[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const ANDROID_PACKAGE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const SHA256_FINGERPRINTS = /^([0-9A-F]{2}(:[0-9A-F]{2}){31})(,[0-9A-F]{2}(:[0-9A-F]{2}){31})*$/;
type AppLinkEnv = Pick<Environment, "OWNER_APP_APPLE_ID" | "OWNER_APP_ANDROID_PACKAGE" | "OWNER_APP_ANDROID_SHA256">;

/** What's wrong with the app-link settings, for the start-up log. A wrong value serves nothing; it never stops the server. */
export function appLinkProblems(env: AppLinkEnv): string[] {
  const problems: string[] = [];
  if (env.OWNER_APP_APPLE_ID && !APPLE_APP_ID.test(env.OWNER_APP_APPLE_ID)) problems.push("OWNER_APP_APPLE_ID must look like TEAMID.co.callotto.app; apple-app-site-association is off");
  if (Boolean(env.OWNER_APP_ANDROID_PACKAGE) !== Boolean(env.OWNER_APP_ANDROID_SHA256)) problems.push("OWNER_APP_ANDROID_PACKAGE and OWNER_APP_ANDROID_SHA256 go together; assetlinks.json is off");
  else if (env.OWNER_APP_ANDROID_PACKAGE && (!ANDROID_PACKAGE.test(env.OWNER_APP_ANDROID_PACKAGE) || !SHA256_FINGERPRINTS.test(env.OWNER_APP_ANDROID_SHA256!))) problems.push("OWNER_APP_ANDROID_PACKAGE or OWNER_APP_ANDROID_SHA256 is malformed; assetlinks.json is off");
  return problems;
}

/** /.well-known/apple-app-site-association and assetlinks.json bodies, or null for a platform not (correctly) configured. */
export function appLinkFiles(env: AppLinkEnv): { apple: unknown | null; android: unknown | null } {
  const apple = env.OWNER_APP_APPLE_ID && APPLE_APP_ID.test(env.OWNER_APP_APPLE_ID)
    ? {
        applinks: { details: [{ appIDs: [env.OWNER_APP_APPLE_ID], components: APP_LINK_PATHS.map((path) => ({ "/": path })) }] },
        // Password AutoFill offers the owner's saved callotto.co password in the app's sign-in form.
        webcredentials: { apps: [env.OWNER_APP_APPLE_ID] },
      }
    : null;
  const android = env.OWNER_APP_ANDROID_PACKAGE && env.OWNER_APP_ANDROID_SHA256 && ANDROID_PACKAGE.test(env.OWNER_APP_ANDROID_PACKAGE) && SHA256_FINGERPRINTS.test(env.OWNER_APP_ANDROID_SHA256)
    ? [{
        relation: ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
        target: { namespace: "android_app", package_name: env.OWNER_APP_ANDROID_PACKAGE, sha256_cert_fingerprints: env.OWNER_APP_ANDROID_SHA256.split(",") },
      }]
    : null;
  return { apple, android };
}
