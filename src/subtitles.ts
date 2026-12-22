/**
 * SRT and WebVTT, the two subtitle formats the networks take as text. LinkedIn
 * and X only read SRT, Bluesky only WebVTT: the same file serves the three.
 */

const TIME = /((?:\d+:)?\d{1,2}:\d{2})[.,](\d{3})/g;

function clean(text: string): string {
  return text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
}

function isVtt(text: string): boolean {
  return text.startsWith("WEBVTT");
}

/** Blocks of text that carry a timing line, from that line on. */
function cues(text: string): Array<{ timing: string; lines: string[] }> {
  return text.split(/\n{2,}/).flatMap((block) => {
    const lines = block.split("\n");
    const at = lines.findIndex((line) => line.includes("-->"));
    return at < 0 ? [] : [{ timing: lines[at], lines: lines.slice(at + 1) }];
  });
}

/** Hours are optional in WebVTT and required in SRT. */
function withHours(time: string): string {
  const parts = time.split(":");
  while (parts.length < 3) parts.unshift("00");
  return parts.map((part) => part.padStart(2, "0")).join(":");
}

export function isSrtOrVtt(raw: string): boolean {
  return cues(clean(raw)).length > 0;
}

export function toSrt(raw: string): string {
  const text = clean(raw);
  if (!isVtt(text)) return text;
  return cues(text)
    .map(({ timing, lines }, i) => {
      const [start, end] = [...timing.matchAll(TIME)].map((m) => `${withHours(m[1])},${m[2]}`);
      return [`${i + 1}`, `${start} --> ${end}`, ...lines].join("\n");
    })
    .join("\n\n");
}

export function toVtt(raw: string): string {
  const text = clean(raw);
  if (isVtt(text)) return text;
  return ["WEBVTT", ...cues(text).map(({ timing, lines }) => [timing.replace(TIME, "$1.$2"), ...lines].join("\n"))].join("\n\n");
}
