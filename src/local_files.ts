import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import FormData from "form-data";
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
  // A link called photo.png may lead to a private key: the file it leads to counts too.
  const target = realPath(path);
  if ([path, target].every((p) => allowed.has(extname(p).toLowerCase())) && isMediaFile(target)) return;
  throw new Error(
    `"${basename(path)}" was not sent: only ${
      allowed === PUBLISHABLE ? "photos, videos, audio, PDF / PPT / PPTX / DOC / DOCX documents and subtitles" : [...allowed].join(", ")
    } can be read from this machine, by file extension. If it is one of those, give the file its usual extension.`
  );
}

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // Not there: whoever opens it says so.
    return path;
  }
}

/** A regular file and, for .ts, a video: TypeScript source has the same extension. */
function isMediaFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (extname(path).toLowerCase() !== ".ts") return true;
    const first = Buffer.alloc(1);
    const fd = openSync(path, "r");
    try {
      // Every MPEG transport stream starts with this sync byte.
      return readSync(fd, first, 0, 1, 0) === 1 && first[0] === 0x47;
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

type FormFile = { path: string; destroy?: () => void };

/** The local files the SDK opened for an upload form. */
function filesInForm(form: unknown): FormFile[] {
  const parts = (form as { _streams?: unknown } | null | undefined)?._streams;
  if (!Array.isArray(parts)) return [];
  return parts
    .map((part) => (part as { source?: unknown } | null)?.source ?? part)
    .filter((part): part is FormFile => typeof (part as { path?: unknown } | null)?.path === "string");
}

/**
 * Close the files of a form that will not be read any further. The SDK leaves
 * them open when a call fails half way, and on the hosted server each one keeps
 * a descriptor and the disk space of a deleted video.
 */
export function closeFormFiles(form: unknown): void {
  for (const file of filesInForm(form)) file.destroy?.();
}

/**
 * The SDK opens a file, adds it to the form and goes on with the other fields:
 * if one of those cannot be added, the form is lost with the file still open.
 */
export function closeFilesOnFailedAppend(): void {
  const proto = FormData.prototype as unknown as { append: (...args: unknown[]) => void; closesFiles?: boolean };
  if (proto.closesFiles) return;
  const append = proto.append;
  proto.closesFiles = true;
  proto.append = function (this: unknown, ...args: unknown[]) {
    try {
      append.apply(this, args);
    } catch (err) {
      closeFormFiles(this);
      throw err;
    }
  };
}

/**
 * Check every local file the SDK put in an upload form. Looking at the form,
 * not at the arguments, covers any field the SDK opens as a file, and never
 * mistakes a text for a path.
 */
export function assertLocalFilesInForm(form: unknown): void {
  for (const file of filesInForm(form)) if (!isOwnFile(file.path)) assertLocalFileType(file.path);
}
