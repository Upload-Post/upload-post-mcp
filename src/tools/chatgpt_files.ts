import axios from "axios";
import { z } from "zod";
import type { UploadPostMcpClient } from "../client.js";
import { downloadPublicUrl } from "../hosted_guard.js";

/**
 * Files of the ChatGPT conversation as tool arguments. A top-level field
 * listed in `_meta["openai/fileParams"]` reaches this server as
 * `{ download_url, file_id, mime_type?, file_name? }`, where `download_url` is
 * a temporary link this server and the API can read (a `/mnt/data` path is not).
 * It expires about 5 minutes after the call, so nothing that runs later may keep it.
 * https://developers.openai.com/apps-sdk/reference
 */
export interface ChatGptFile {
  download_url: string;
  file_id: string;
  mime_type?: string;
  file_name?: string;
}

/**
 * OpenAI's scanner wants exactly these four properties declared, with only
 * `download_url` and `file_id` required. A new object per field: a shared one
 * would be sent as a `$ref` to the first field that uses it.
 */
export function chatGptFileSchema() {
  return z
    .object({
      download_url: z.string().describe("Temporary download URL, filled in by ChatGPT."),
      file_id: z.string().describe("ChatGPT file id, filled in by ChatGPT."),
      mime_type: z.string().optional(),
      file_name: z.string().optional(),
    })
    .passthrough();
}

/** The file's link, refused unless it is https. */
export function chatGptFileUrl(file: ChatGptFile, field: string): string {
  if (!/^https:\/\//i.test(file.download_url)) {
    throw new Error(
      `\`${field}\`: ChatGPT did not provide a download link for that file. Call open_upload_studio so the user can select it instead.`
    );
  }
  return file.download_url;
}

/**
 * The arguments without the temporary links, for the idempotency key: ChatGPT
 * may sign a new link on every call, while `file_id` names the same file.
 */
export function withoutDownloadUrls(args: unknown): unknown {
  if (Array.isArray(args)) return args.map(withoutDownloadUrls);
  if (!args || typeof args !== "object") return args;
  const entries = Object.entries(args as Record<string, unknown>);
  const isFile = typeof (args as { file_id?: unknown }).file_id === "string";
  return Object.fromEntries(
    entries.filter(([key]) => !(isFile && key === "download_url")).map(([key, value]) => [key, withoutDownloadUrls(value)])
  );
}

const SUBTITLE_TYPES: Record<string, string> = {
  srt: "application/x-subrip",
  vtt: "text/vtt",
  sbv: "text/plain",
  sub: "text/x-subviewer",
  ass: "text/x-ass",
  ssa: "text/x-ssa",
  ttml: "application/ttml+xml",
  dfxp: "application/ttml+xml",
  lrc: "application/x-subtitle-lrc",
};

const EXTENSION_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

function extensionOf(name: string | undefined): string {
  return /\.([a-z0-9]+)$/i.exec(name ?? "")?.[1].toLowerCase() ?? "";
}

/**
 * Copy a conversation file into Upload-Post's staging storage and return its
 * media_url. Needed for the document of a scheduled or queued post: the API
 * parks its own copy only when it comes from our staging, and ChatGPT's link
 * would be dead by the time the post runs.
 * (Videos and photos are always copied when the post is created.)
 * Subtitles always go this way: the API tells their format from the file name
 * in the URL, which ChatGPT's links do not carry.
 */
export async function stageChatGptFile(
  client: UploadPostMcpClient,
  file: ChatGptFile,
  mediaType: "document" | "subtitle",
  field: string
): Promise<string> {
  const downloaded = await downloadPublicUrl(chatGptFileUrl(file, field), field);
  const generic = (type: string | undefined) => !type || type === "application/octet-stream" || type === "binary/octet-stream";
  const known = [
    file.mime_type,
    EXTENSION_TYPES[extensionOf(file.file_name)],
    downloaded.contentType,
    EXTENSION_TYPES[extensionOf(downloaded.filename)],
  ].find((type) => !generic(type));
  if (mediaType === "subtitle") return stage(client, downloaded.buffer, subtitleName(file), field, mediaType);
  const contentType = known ?? "application/pdf";
  const extension = Object.keys(EXTENSION_TYPES).find((ext) => EXTENSION_TYPES[ext] === contentType);
  const filename =
    file.file_name && extensionOf(file.file_name) ? file.file_name : `chatgpt-${mediaType}${extension ? `.${extension}` : ""}`;

  return stage(client, downloaded.buffer, { filename, contentType }, field, mediaType);
}

const IMAGE_TYPES: Array<{ extension: string; contentType: string; matches: (b: Buffer) => boolean }> = [
  { extension: "png", contentType: "image/png", matches: (b) => b.subarray(1, 4).toString("latin1") === "PNG" },
  { extension: "jpg", contentType: "image/jpeg", matches: (b) => b[0] === 0xff && b[1] === 0xd8 },
  {
    extension: "webp",
    contentType: "image/webp",
    matches: (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP",
  },
];

const IMAGE_NAMES: Record<string, string> = { jpg: "JPEG", png: "PNG", webp: "WebP" };

/**
 * Copy an image of the conversation into Upload-Post's staging storage. Its
 * type is read from the bytes: ChatGPT's links and names do not always say it.
 * `limits` is what the destination takes, when it is less than we can store.
 */
export async function stageChatGptImage(
  client: UploadPostMcpClient,
  file: ChatGptFile,
  field: string,
  limits: { extensions?: string[]; maxBytes?: number } = {}
): Promise<string> {
  const bytes = await readChatGptFile(file, field);
  const extensions = limits.extensions ?? ["jpg", "png", "webp"];
  const type = IMAGE_TYPES.find(({ extension, matches }) => extensions.includes(extension) && matches(bytes));
  if (!type) {
    const names = extensions.map((extension) => IMAGE_NAMES[extension]);
    throw new Error(`\`${field}\` must be a ${names.slice(0, -1).join(", ")} or ${names.at(-1)} image.`);
  }
  if (limits.maxBytes && bytes.length > limits.maxBytes) {
    throw new Error(`\`${field}\`: each image can be up to ${limits.maxBytes / (1024 * 1024)} MB.`);
  }
  return stage(client, bytes, { filename: `chatgpt-image.${type.extension}`, contentType: type.contentType }, field, "image");
}

function subtitleName(file: ChatGptFile): { filename: string; contentType: string } {
  const extension = extensionOf(file.file_name);
  if (SUBTITLE_TYPES[extension]) return { filename: file.file_name as string, contentType: SUBTITLE_TYPES[extension] };
  return /vtt/i.test(file.mime_type ?? "")
    ? { filename: "subtitles.vtt", contentType: SUBTITLE_TYPES.vtt }
    : { filename: "subtitles.srt", contentType: SUBTITLE_TYPES.srt };
}

async function stage(
  client: UploadPostMcpClient,
  bytes: Buffer,
  { filename, contentType }: { filename: string; contentType: string },
  field: string,
  mediaType: "document" | "subtitle" | "image"
): Promise<string> {
  const created = await client.request<{ upload_id?: string; upload_url?: string; headers?: Record<string, string> }>(
    "POST",
    "/uploadposts/media-uploads",
    {
      body: {
        filename,
        content_type: contentType,
        content_length: bytes.length,
        media_type: mediaType,
        source: "mcp_chatgpt_file",
      },
    }
  );
  if (!created?.upload_url || !created.upload_id) throw new Error(`\`${field}\`: could not store the file in Upload-Post.`);
  try {
    await axios.put(created.upload_url, bytes, {
      headers: { "Content-Type": contentType, ...(created.headers ?? {}) },
      timeout: 120_000,
      maxBodyLength: Infinity,
      maxRedirects: 0,
    });
  } catch {
    // The axios error carries the signed upload URL: keep it out of the answer.
    throw new Error(`\`${field}\`: could not store the file in Upload-Post. Try again.`);
  }
  const done = await client.request<{ media_url?: string }>("POST", `/uploadposts/media-uploads/${created.upload_id}/complete`);
  if (!done?.media_url) throw new Error(`\`${field}\`: could not store the file in Upload-Post.`);
  return done.media_url;
}

/** The bytes of a conversation file, for the fields the API takes as an upload. */
export async function readChatGptFile(file: ChatGptFile, field: string): Promise<Buffer> {
  return (await downloadPublicUrl(chatGptFileUrl(file, field), field)).buffer;
}

/** Whether the post runs later than this call. */
export function runsLater(args: { scheduledDate?: unknown; addToQueue?: unknown }): boolean {
  return Boolean(args.scheduledDate) || args.addToQueue === true;
}
