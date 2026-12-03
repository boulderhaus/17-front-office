// Decides whether Apple has finished processing the screenshots asc-screenshots.mjs just uploaded. Pure, so it can be
// tested without App Store Connect.
//   result: the { ok, status, json } of GET /v1/appScreenshotSets/{id}/appScreenshots
//   ids:    the screenshot ids this run uploaded, in order
// Returns { state, lines }: "complete" only when the read succeeded and every uploaded id is listed as COMPLETE;
// "failed" when one of them FAILED; otherwise "pending" (a failed read, a missing id, or still processing). The caller
// polls on "pending" and treats running out of attempts as a failure.
export function screenshotVerdict(result, ids) {
  if (!result?.ok || !Array.isArray(result.json?.data)) return { state: "pending", lines: [`status read failed (${result?.status ?? "no response"})`] };
  if (!ids.length) return { state: "failed", lines: ["nothing was uploaded"] };
  const byId = new Map(result.json.data.map((item) => [item.id, item]));
  const lines = ids.map((id) => {
    const item = byId.get(id);
    if (!item) return `${id} missing from the set`;
    const delivery = item.attributes?.assetDeliveryState;
    return [item.attributes?.fileName ?? id, delivery?.state ?? "UNKNOWN", (delivery?.errors ?? []).map((e) => e.description ?? e.code).join(" | ")].join(" ").trim();
  });
  const states = ids.map((id) => byId.get(id)?.attributes?.assetDeliveryState?.state);
  if (states.includes("FAILED")) return { state: "failed", lines };
  if (states.every((state) => state === "COMPLETE")) return { state: "complete", lines };
  return { state: "pending", lines };
}
