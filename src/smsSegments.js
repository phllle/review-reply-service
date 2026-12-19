/**
 * SMS segment counting (GSM-7 vs UCS-2) and copy normalization.
 *
 * Replyr Pro meters SMS in credits, where 1 credit = 1 SMS segment — the
 * unit Twilio actually bills. A message's segment count depends on its
 * encoding:
 *   - GSM-7 (basic charset, extension chars count double):
 *     160 septets single-segment, 153 per concatenated segment.
 *   - UCS-2 (any character outside GSM-7, e.g. emoji or smart quotes):
 *     70 UTF-16 code units single, 67 per concatenated segment.
 * One stray smart quote can therefore triple a campaign's cost, which is
 * why normalizeForSms maps common typographic characters to GSM-safe
 * equivalents before counting/sending.
 */

// GSM 03.38 basic character set (1 septet each).
const GSM_BASIC = new Set(
  (
    "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ" +
    " !\"#¤%&'()*+,-./0123456789:;<=>?¡" +
    "ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿" +
    "abcdefghijklmnopqrstuvwxyzäöñüà"
  ).split("")
);

// GSM 03.38 extension table (escape + char = 2 septets each).
const GSM_EXTENSION = new Set(["^", "{", "}", "\\", "[", "]", "~", "|", "€", "\f"]);

/**
 * Map typographic characters that force UCS-2 to GSM-safe equivalents.
 * Only unambiguous substitutions; emoji and other scripts pass through
 * (they still send, just counted as UCS-2).
 */
export function normalizeForSms(body) {
  if (!body || typeof body !== "string") return "";
  return body
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[–—―]/g, "-")
    .replace(/…/g, "...")
    .replace(/ /g, " ");
}

/**
 * Count SMS segments for a message body.
 * @returns {{ segments: number, encoding: "gsm7"|"ucs2", units: number }}
 *   units = septets (GSM-7) or UTF-16 code units (UCS-2).
 */
export function countSmsSegments(body) {
  const text = typeof body === "string" ? body : "";
  if (!text) return { segments: 0, encoding: "gsm7", units: 0 };

  let septets = 0;
  let gsm = true;
  for (const ch of text) {
    if (GSM_BASIC.has(ch)) septets += 1;
    else if (GSM_EXTENSION.has(ch)) septets += 2;
    else {
      gsm = false;
      break;
    }
  }
  if (gsm) {
    return {
      segments: septets <= 160 ? 1 : Math.ceil(septets / 153),
      encoding: "gsm7",
      units: septets
    };
  }
  const units = text.length; // UTF-16 code units (surrogate pairs count 2)
  return {
    segments: units <= 70 ? 1 : Math.ceil(units / 67),
    encoding: "ucs2",
    units
  };
}
