// Detects "the model never saw the image" answers to image-bearing requests.
//
// Proton Lumo intermittently drops the image part of a request (observed
// 2026-12-07: identical requests succeed ~50% of the time; failures answer with
// variations of "I can't see the image / no image was included"). The gateway
// cannot fix upstream, but it can retry: for SSE responses to requests that
// carried an image, buffer the stream, test the answer, and retry the request
// (up to N times) when the answer is a blind-image reply. Vision requests are
// rare and small, so full buffering does not affect the hot path.
//
// Detection is deliberately conservative: it requires BOTH
//  - the request carried an image_url/file part, and
//  - the answer matches a blind-image phrase AND does not look like a real
//    answer that merely mentions missing images generically.
// Only the blind-image verdict and retry count are ever logged, never content.

export const IMAGE_BLIND_RETRIES = 2;

/** True when the request body carries any image part (image_url, image, file). */
export function carriesImage(body) {
  let d;
  try { d = JSON.parse(body); } catch { return false; }
  const msgs = Array.isArray(d?.messages) ? d.messages : [];
  for (const m of msgs) {
    if (!Array.isArray(m?.content)) continue;
    for (const p of m.content) {
      if (p?.type === "image_url" || p?.type === "image" || p?.type === "input_image") return true;
      if (p?.type === "file" && String(p?.file?.format || "").startsWith("image/")) return true;
    }
  }
  return false;
}

// Phrases observed from Lumo on a dropped image. Matched lowercase.
const BLIND_PHRASES = [
  "can't see the image",
  "cannot see the image",
  "don't see the image",
  "no image",
  "wasn't included",
  "weren't included",
  "not included",
  "came through empty",
  "come through empty",
  "hasn't come through",
  "doesn't appear to have come through",
  "no visual content",
  "unable to see",
  "not able to see",
  "image reference appears",
  "placeholder",
  "image did not",
  "didn't load",
  "unable to view",
  "text reference",
];

/** True when the answer text is a blind-image reply (model never saw the image). */
export function isBlindImageAnswer(text) {
  if (!text || text.length > 4000) return false;
  const t = text.toLowerCase();
  let hits = 0;
  for (const p of BLIND_PHRASES) if (t.includes(p)) hits++;
  // Single weak phrase is not enough: require either a strong image-specific
  // pattern or two hits (e.g. "not able to see" + "the image").
  if (hits >= 2) return true;
  return /(?:can(?:'|no)?t|unable to|not able to) (?:actually |really |genuinely |directly |properly |simply |just )?(?:see|view|access|render)[^.]{0,40}(?:image|photo|picture|visual)/.test(t)
    || /(?:image|photo|picture)[^.]{0,40}(?:was(?:n'?t| not)|did(?:n'?t| not)|has(?:n'?t| not)|does(?:n'?t| not)|(?:do|did) not)[^.]{0,60}(?:included|come through|load|appear|received|show up|seem to)/.test(t);
}

/** Assistant visible content from a chat response: SSE text (data: lines) or
 *  non-SSE JSON (stream:false) — reasoning is never included. */
export function extractSseContent(sseText) {
  if (!sseText) return "";
  if (!sseText.includes("data:")) {
    try {
      const d = JSON.parse(sseText);
      const c = d?.choices?.[0]?.message?.content;
      return typeof c === "string" ? c : "";
    } catch { return ""; }
  }
  let out = "";
  for (const line of sseText.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const d = JSON.parse(payload);
      const c = d?.choices?.[0]?.delta;
      // Only visible content counts: reasoning often muses "I can't render
      // images directly" right before a CORRECT visual answer (observed
      // 2026-12-07); classifying on reasoning would retry good turns.
      if (c?.content) out += String(c.content);
      if (d?.choices?.[0]?.message?.content) out += String(d.choices[0].message.content);
    } catch { /* partial/keepalive line */ }
  }
  return out;
}
