// What kind of failure an engine reason is, so a message can say something a person can act on. Kept in its own
// module because both the adapter and the processor callback path classify the same strings.
export type EngineReasonKind = "unsupported" | "login" | "private" | "unavailable" | "forbidden" | "other";

export function classifyEngineReason(reason: string): EngineReasonKind {
  const r = String(reason || "").toLowerCase();
  if (/unsupported url|no video|not a video|unable to extract/.test(r)) return "unsupported";
  if (/registered users|log ?in|sign in|cookies|requires authentication|not a bot|confirm you/.test(r)) return "login";
  if (/private/.test(r)) return "private";
  if (/not available|unavailable|removed|deleted|no longer/.test(r)) return "unavailable";
  if (/403|forbidden|blocked|rate.?limit|too many requests/.test(r)) return "forbidden";
  return "other";
}
