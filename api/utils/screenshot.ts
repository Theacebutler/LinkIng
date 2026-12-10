import { db } from "../db";
import { config } from "../config";
import { screenshotsTable } from "../db/schema";
import formatMemoryUsage, { highCPUload } from "./formatMemoryUsage";
import handleFaildScreenshots from "./screenshotsRetry";
import { screenshotLogger } from "./logger";
import { toWebpThumbnail } from "./resizeThumbnail";

export type ScreenshotJob = { timeAdded: number, url: string, resourceId: number, isDone: boolean, timesTried: number }
export const screenshotStack: ScreenshotJob[] = []
let PROCESSING: boolean = false

export default function addToScreenshotStack(url: string | null | undefined, resourceId: number | undefined, timesTried: number = 0) {
  if (!url || !resourceId) return
  const newJob: ScreenshotJob = {
    url,
    resourceId,
    isDone: false,
    timeAdded: Date.now(),
    timesTried: timesTried
  }
  screenshotStack.push(newJob)
  screenshotLogger.trace({ action: 'add screenshot to queue', id: resourceId, screenshotMethod: "puppeteer", queueLength: screenshotStack.length })
  if (!PROCESSING) handleNextScreenshot()
}

async function handleNextScreenshot() {
  // handle the next screenshot in the queue
  PROCESSING = true
  while (PROCESSING) {
    if (screenshotStack.length <= 0) {
      PROCESSING = false
      // if the CPU is high, don't handle screenshots and exit, else we are able to handle failed screenshots
      if (highCPUload()) {
        screenshotLogger.trace({ action: 'high cpu load, exiting' })
        return
      }
      screenshotLogger.trace({ action: 'no screenshots in queue, retrying failed screenshots' })
      handleFaildScreenshots()
      return
    }
    const curr = screenshotStack.shift()
    if (!curr) return // if the stack is empty, exit
    if (curr.timesTried > config.MAX_SCREENSHOT_TRIES) {
      screenshotLogger.trace({
        message: "screenshot failed too many times",
        limit: config.MAX_SCREENSHOT_TRIES,
        resourceId: curr.resourceId,
        age: new Date(curr.timeAdded)
      })
      continue
    }
    try {
      await screenshot(curr.url, curr.resourceId)
    } catch (e) {
      // re-add to stack if it fails
      addToScreenshotStack(curr.url, curr.resourceId, curr.timesTried + 1)
      screenshotLogger.trace({
        Error: e,
        Memory: formatMemoryUsage(),
        resourceId: curr.resourceId,
        age: new Date(curr.timeAdded)
      })
    }
  }
}
async function getBrowser() {
  if (!BROWSER || !BROWSER.connected) {
    BROWSER = await puppeteer.launch({
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        // "--disable-gpu",
        '--max-old-space-size=512', // Limits V8 memory in MB
        '--memory-pressure-off', // Prevents browser from aggressively trying to swap
        // "--single-process",    // reduces total processes
        "--no-zygote",         // prevents extra process fork
      ]
    });
    screenshotLogger.info({ action: 'created new browser', pid: BROWSER.process()?.pid || 'no pid', memory: formatMemoryUsage() })
  }
  return BROWSER
}


async function screenshot(url: string, resourceId: number): Promise<void> {
  const view = new Bun.WebView({
    backend: "chrome",
    width: 1820,
    height: 720,
    url: url
  });
  let image: string
  try {
    image = await view.screenshot({
      encoding: "base64",
      format: "png"

    })
  } catch (e) {
    screenshotLogger.trace({
      action: 'screenshot failed',
      resourceId: resourceId,
      age: new Date(Date.now()),
      Error: e,
      Memory: formatMemoryUsage(),
    })
    throw e
  } finally {
    view.close()
  }
  const thumb = await toWebpThumbnail(Buffer.from(image, "base64"))
  try {
    await db.insert(screenshotsTable).values({
      resourceId,
      image: thumb.image,
      contentType: thumb.contentType,
      width: thumb.width || undefined,
      height: thumb.height || undefined,
      hasImage: thumb.image ? 0 : 1,
      methodUsed: "puppeteer"
    })
  } catch (err) {
    screenshotLogger.trace({
      action: 'screenshot failed',
      resourceId: resourceId,
      age: new Date(Date.now()),
      Error: err,
      Memory: formatMemoryUsage(),
    })
    throw err
  }
} 
