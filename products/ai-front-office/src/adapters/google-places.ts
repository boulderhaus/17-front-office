/**
 * Google Places API (New) Text Search, for find_address (voice/find-address.ts): a caller's landmark, cross streets,
 * business name or partial address to a real street address. One request, an allowlisted field mask (Pro fields only,
 * never ratings, phones or hours), and a hard timeout. Nothing here logs: the query is the caller's own words.
 */

export const PLACES_TEXT_SEARCH_URL = "https://places.googleapis.com/v1/places:searchText";

/** The only fields ever requested (Text Search Pro SKU). Nothing else is billed or returned. */
export const PLACES_FIELD_MASK = "places.displayName,places.formattedAddress,places.addressComponents";

/** How long one search may take before the caller is asked for the street address instead. */
export const PLACES_TIMEOUT_MS = 1_500;

export interface PlaceAddressComponent {
  longText: string;
  shortText: string;
  types: string[];
}

export interface PlaceHit {
  name: string;
  formattedAddress: string;
  components: PlaceAddressComponent[];
}

export type PlacesSearchResult =
  | { ok: true; places: PlaceHit[] }
  /** timeout, http_<status> (403 bad key, 429 over the daily cap), invalid (unreadable answer) or error (network). */
  | { ok: false; reason: string };

export async function searchPlacesText(input: {
  apiKey: string;
  textQuery: string;
  fetcher: typeof fetch;
  maxResults?: number;
  timeoutMs?: number;
  signal?: AbortSignal | undefined;
}): Promise<PlacesSearchResult> {
  const timeout = AbortSignal.timeout(input.timeoutMs ?? PLACES_TIMEOUT_MS);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  try {
    const response = await input.fetcher(PLACES_TEXT_SEARCH_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": input.apiKey, "x-goog-fieldmask": PLACES_FIELD_MASK },
      body: JSON.stringify({ textQuery: input.textQuery, pageSize: input.maxResults ?? 2, regionCode: "us", languageCode: "en" }),
      signal,
    });
    if (!response.ok) {
      // The body can echo the request; it is never read or kept.
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, reason: `http_${response.status}` };
    }
    const json = await response.json() as unknown;
    if (!json || typeof json !== "object") return { ok: false, reason: "invalid" };
    const raw = (json as { places?: unknown }).places;
    if (raw === undefined) return { ok: true, places: [] };
    if (!Array.isArray(raw)) return { ok: false, reason: "invalid" };
    return { ok: true, places: raw.flatMap((place) => toHit(place)) };
  } catch {
    return { ok: false, reason: timeout.aborted ? "timeout" : input.signal?.aborted ? "aborted" : "error" };
  }
}

function toHit(place: unknown): PlaceHit[] {
  if (!place || typeof place !== "object") return [];
  const value = place as { displayName?: { text?: unknown }; formattedAddress?: unknown; addressComponents?: unknown };
  if (typeof value.formattedAddress !== "string" || !value.formattedAddress.trim()) return [];
  const components = Array.isArray(value.addressComponents)
    ? value.addressComponents.flatMap((component): PlaceAddressComponent[] => {
      if (!component || typeof component !== "object") return [];
      const { longText, shortText, types } = component as { longText?: unknown; shortText?: unknown; types?: unknown };
      if (typeof longText !== "string") return [];
      return [{ longText, shortText: typeof shortText === "string" ? shortText : longText, types: Array.isArray(types) ? types.filter((type): type is string => typeof type === "string") : [] }];
    })
    : [];
  return [{ name: typeof value.displayName?.text === "string" ? value.displayName.text : "", formattedAddress: value.formattedAddress.trim(), components }];
}
