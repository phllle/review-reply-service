/**
 * Google Places API (New) — server-side only.
 *
 * Powers the pre-OAuth "sample replies" funnel: autocomplete a business,
 * fetch its recent reviews (Places returns at most 5), generate sample
 * owner replies with the real reply engine. The API key never reaches
 * the browser; all calls are proxied through our routes.
 *
 * Env: GOOGLE_PLACES_API_KEY (Places API enabled, billing on).
 * Without it every function throws PlacesNotConfiguredError and the
 * funnel routes degrade to the Connect CTA — never an error page.
 */

const PLACES_BASE = "https://places.googleapis.com/v1";

export class PlacesNotConfiguredError extends Error {
  constructor() {
    super("GOOGLE_PLACES_API_KEY is not set");
    this.name = "PlacesNotConfiguredError";
  }
}

export function isPlacesConfigured(env = process.env) {
  return Boolean(env.GOOGLE_PLACES_API_KEY?.trim());
}

function apiKey(env = process.env) {
  const key = env.GOOGLE_PLACES_API_KEY?.trim();
  if (!key) throw new PlacesNotConfiguredError();
  return key;
}

async function placesFetch(path, { method = "GET", body = null, fieldMask = null, fetchImpl = fetch } = {}) {
  const headers = {
    "X-Goog-Api-Key": apiKey(),
    "Content-Type": "application/json"
  };
  if (fieldMask) headers["X-Goog-FieldMask"] = fieldMask;
  const res = await fetchImpl(`${PLACES_BASE}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Places API ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.json();
}

/**
 * Autocomplete suggestions for a partial business name.
 * Returns [{ placeId, name, address }] (max 5).
 */
export async function autocompletePlaces(input, { sessionToken = null, fetchImpl } = {}) {
  const query = String(input || "").trim().slice(0, 120);
  if (query.length < 3) return [];
  const data = await placesFetch("/places:autocomplete", {
    method: "POST",
    body: {
      input: query,
      ...(sessionToken ? { sessionToken: String(sessionToken).slice(0, 64) } : {}),
      includedPrimaryTypes: ["establishment"]
    },
    fetchImpl
  });
  return (data.suggestions || [])
    .map((s) => s.placePrediction)
    .filter(Boolean)
    .slice(0, 5)
    .map((p) => ({
      placeId: p.placeId,
      name: p.structuredFormat?.mainText?.text || p.text?.text || "",
      address: p.structuredFormat?.secondaryText?.text || ""
    }))
    .filter((p) => p.placeId && p.name);
}

/** Free-text fallback search. Returns [{ placeId, name, address }] (max 5). */
export async function searchPlaces(textQuery, { fetchImpl } = {}) {
  const query = String(textQuery || "").trim().slice(0, 160);
  if (!query) return [];
  const data = await placesFetch("/places:searchText", {
    method: "POST",
    body: { textQuery: query, maxResultCount: 5 },
    fieldMask: "places.id,places.displayName,places.formattedAddress",
    fetchImpl
  });
  return (data.places || []).map((p) => ({
    placeId: p.id,
    name: p.displayName?.text || "",
    address: p.formattedAddress || ""
  })).filter((p) => p.placeId && p.name);
}

const STAR_ENUM = { 1: "ONE", 2: "TWO", 3: "THREE", 4: "FOUR", 5: "FIVE" };

/**
 * Adapt a Places review to the GBP review shape generateReplyWithClaude
 * expects: { starRating: "FIVE", comment, reviewer: { displayName } }.
 */
export function adaptPlacesReview(review) {
  const rating = Math.min(5, Math.max(1, Math.round(Number(review?.rating) || 5)));
  return {
    starRating: STAR_ENUM[rating],
    rating,
    comment: (review?.text?.text || review?.originalText?.text || "").trim(),
    reviewer: { displayName: (review?.authorAttribution?.displayName || "").trim() }
  };
}

/**
 * Place details + recent reviews (max 5, Google's "most relevant").
 * Returns { placeId, name, address, rating, reviewCount, reviews }
 * where reviews are adapted to the GBP shape and filtered to ones
 * with text (a star-only review makes a weak sample).
 */
export async function getPlaceWithReviews(placeId, { fetchImpl } = {}) {
  const id = String(placeId || "").trim();
  if (!id) throw new Error("Missing placeId");
  const data = await placesFetch(`/places/${encodeURIComponent(id)}`, {
    fieldMask: "id,displayName,formattedAddress,rating,userRatingCount,reviews",
    fetchImpl
  });
  const reviews = (data.reviews || [])
    .map(adaptPlacesReview)
    .filter((r) => r.comment.length > 0)
    .slice(0, 5);
  return {
    placeId: data.id || id,
    name: data.displayName?.text || "",
    address: data.formattedAddress || "",
    rating: typeof data.rating === "number" ? data.rating : null,
    reviewCount: typeof data.userRatingCount === "number" ? data.userRatingCount : null,
    reviews
  };
}
