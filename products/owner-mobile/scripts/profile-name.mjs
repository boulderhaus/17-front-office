// Which App Store profile to sign Call Otto with. Apple refuses a second profile with the same name, and adding a
// capability to the App ID turns every existing profile INVALID (that is what forced "Call Otto App Store 2"). So a
// new profile gets a dated name, and the name in use is written to ~/.cache/callotto-ios/profile-name for
// testflight.sh. Pure: no App Store Connect access here.
export const PROFILE_BASE = "Call Otto App Store";

/** { reuse } an ACTIVE profile of ours signed by this certificate, else { createName } a name no profile has. */
export function pickProfile(profiles, certId, today = new Date()) {
  const ours = profiles.filter((item) => String(item.attributes?.name ?? "").startsWith(PROFILE_BASE));
  const reuse = ours.find((item) => item.attributes.profileState === "ACTIVE" && (item.relationships?.certificates?.data ?? []).some((c) => c.id === certId)) ?? null;
  if (reuse) return { reuse, createName: null };
  const taken = new Set(ours.map((item) => item.attributes.name));
  const base = `${PROFILE_BASE} ${today.toISOString().slice(0, 10)}`;
  let createName = base;
  for (let i = 0; taken.has(createName); i += 1) createName = `${base} ${String.fromCharCode(98 + i)}`;
  return { reuse: null, createName };
}
