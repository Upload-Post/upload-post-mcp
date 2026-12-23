import { basename, extname } from "node:path";
import { isOwnFile } from "./hosted_guard.js";

/**
 * Files read from the user's own machine (stdio server) are the media these
 * tools publish: photos, videos, audio, LinkedIn documents and subtitles. A
 * path to anything else is refused before a byte is sent, scheduled or not.
 */
const PUBLISHABLE = new Set([
  // photos
  ".jpg", ".jpeg", ".jfif", ".png", ".webp", ".gif", ".heic", ".heif", ".avif", ".bmp", ".tif", ".tiff",
  // videos
  ".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi", ".mpg", ".mpeg", ".wmv", ".flv", ".3gp", ".3g2", ".ts", ".mts", ".m2ts", ".ogv", ".hevc",
  // audio
  ".mp3", ".m4a", ".aac", ".wav", ".ogg", ".oga", ".opus", ".flac",
  // documents
  ".pdf", ".ppt", ".pptx", ".doc", ".docx",
  // subtitles
  ".srt", ".vtt", ".sbv", ".sub", ".ass", ".ssa", ".ttml", ".dfxp", ".lrc",
]);

/** Identity documents (phone numbers): what the carrier's review takes. */
export const IDENTITY_DOCUMENTS = new Set([".pdf", ".jpg", ".jpeg", ".png"]);

export function assertLocalFileType(path: string, allowed: ReadonlySet<string> = PUBLISHABLE): void {
  if (allowed.has(extname(path).toLowerCase())) return;
  throw new Error(
    `"${basename(path)}" was not sent: only ${
      allowed === PUBLISHABLE ? "photos, videos, audio, PDF / PPT / PPTX / DOC / DOCX documents and subtitles" : [...allowed].join(", ")
    } can be read from this machine, by file extension. If it is one of those, give the file its usual extension.`
  );
}

/**
 * Check every local file the SDK put in an upload form. Looking at the form,
 * not at the arguments, covers any field the SDK opens as a file, and never
 * mistakes a text for a path.
 */
export function assertLocalFilesInForm(form: unknown): void {
  const parts = (form as { _streams?: unknown } | null | undefined)?._streams;
  if (!Array.isArray(parts)) return;
  const files = parts
    .map((part) => (part as { source?: unknown } | null)?.source ?? part)
    .filter((part): part is { path: string; destroy?: () => void } => typeof (part as { path?: unknown } | null)?.path === "string");
  try {
    for (const file of files) if (!isOwnFile(file.path)) assertLocalFileType(file.path);
  } catch (err) {
    for (const file of files) file.destroy?.();
    throw err;
  }
}
