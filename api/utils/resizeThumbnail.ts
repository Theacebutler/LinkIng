import sharp from "sharp";
import { config } from "../config";

export interface Thumbnail {
  /** base64-encoded image bytes */
  image: string;
  contentType: string;
  width: number;
  height: number;
}

/** Sniff an image's content type from its magic bytes. */
export function sniffContentType(buf: Buffer): string {
  if (
    buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 &&
    buf[2] === 0x4e && buf[3] === 0x47
  ) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) return "image/webp";
  if (buf.length >= 6 && buf.toString("ascii", 0, 3) === "GIF") return "image/gif";
  return "application/octet-stream";
}

/**
 * Resize an image to thumbnail width and re-encode as WebP.
 * Falls back to the original bytes (with sniffed type) if resizing fails,
 * so thumbnail processing never breaks resource creation.
 */
export async function toWebpThumbnail(input: Buffer): Promise<Thumbnail> {
  try {
    const { data, info } = await sharp(input)
      .rotate()
      .resize({ width: config.THUMBNAIL_WIDTH, withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer({ resolveWithObject: true });
    return {
      image: data.toString("base64"),
      contentType: "image/webp",
      width: info.width,
      height: info.height,
    };
  } catch {
    return {
      image: input.toString("base64"),
      contentType: sniffContentType(input),
      width: 0,
      height: 0,
    };
  }
}
