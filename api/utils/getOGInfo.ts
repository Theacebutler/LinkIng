import * as cheerio from 'cheerio';
import screenshotLogger from './logger';
import { toWebpThumbnail, type Thumbnail } from './resizeThumbnail';

interface OGimage {
  imageData?: string | void
  contentType?: string
  title?: string
  description?: string
  width?: number,
  height?: number,
}

export default async function getOGinfo(resourceUrl: string): Promise<OGimage> {
  const res = await fetch(resourceUrl).then((d) => d.text())
  const doc = cheerio.load(res)
  const imageUrl = doc('meta[property="og:image"]').attr('content') || doc('meta[name="twitter:image"]').attr('content')
  const title = doc('meta[property="og:title"]').attr('content') || doc('meta[name="twitter:title"]').attr('content')
  const height = doc('meta[property="og:image:height"]').attr('content') || doc('meta[name="twitter:image:height"]').attr('content')
  const width = doc('meta[property="og:image:width"]').attr('content') || doc('meta[name="twitter:image:width"]').attr('content')
  // TODO: description is not being used yet
  const description = doc('meta[property="og:description"]').attr('content') || doc('meta[name="twitter:description"]').attr('content')
  if (imageUrl) {
    let thumb: Thumbnail | undefined
    try {
      const res = await fetch(imageUrl as string)
      if (!res.ok) throw new Error("Image fetch failed")
      const buff = Buffer.from(await res.arrayBuffer())
      thumb = await toWebpThumbnail(buff)
      screenshotLogger.info({ action: 'fetched image with og:image', resourceId: resourceUrl })
    } catch (e) {
      screenshotLogger.error(e)
    }
    return {
      imageData: thumb?.image,
      contentType: thumb?.contentType,
      height: thumb?.height || Number(height) || 240,
      width: thumb?.width || Number(width) || 600,
      title,
      description
    }
  }
  return {
    title,
    description
  }
}
