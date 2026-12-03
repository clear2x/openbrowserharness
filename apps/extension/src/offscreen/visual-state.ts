/**
 * visual-state: the screenshot→local-OCR→caption channel shared by the
 * sentinel's visual mode and the game agent's canvas games. Frames arrive as
 * JPEG data URLs captured SW-side (captureVisibleTab — debugger-free);
 * decoding runs local OCR (+ optional caption) and degrades honestly: an
 * uninstalled model or a blocked adapter just yields fewer fields — the
 * caller composes what it got.
 *
 * @module chrome-visual-state
 */
import { captionInWorker, ocrInWorker } from './ai-runtime/worker-bridge.ts'
import { modelInstalled, opfsModelStore, OCR_PPOCR_MOBILE_SPEC } from './ai-runtime/models.ts'

/** One captured page's visual state. */
export interface VisualState {
  /** The OCR lines (burned-in text, chart labels, prices). */
  ocrLines: string[]
  /** The local caption (WebGPU tier only; absent otherwise). */
  caption?: string
  /** The composed state text fed to hash/decision (OCR lines + caption). */
  text: string
}

/** Decode a data URL into RGBA pixels for the OCR worker. */
async function pixelsFromDataUrl(dataUrl: string): Promise<{ data: Uint8ClampedArray; width: number; height: number } | undefined> {
  try {
    const blob = await (await fetch(dataUrl)).blob()
    const bitmap = await createImageBitmap(blob)
    try {
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
      const context = canvas.getContext('2d')
      if (context === null) return undefined
      context.drawImage(bitmap, 0, 0)
      const imageData = context.getImageData(0, 0, bitmap.width, bitmap.height)
      return { data: imageData.data, width: bitmap.width, height: bitmap.height }
    } finally {
      bitmap.close()
    }
  } catch {
    return undefined
  }
}

/** Run local OCR over a frame; empty when the model is missing or fails. */
async function ocrFrame(dataUrl: string): Promise<string[]> {
  try {
    if (!(await modelInstalled(OCR_PPOCR_MOBILE_SPEC, opfsModelStore()))) return []
    const pixels = await pixelsFromDataUrl(dataUrl)
    if (pixels === undefined) return []
    const outcome = await ocrInWorker(pixels.data, pixels.width, pixels.height) as { lines?: string[] }
    return outcome.lines ?? []
  } catch {
    return []
  }
}

/** Describe the frame with the local caption model; absent when unavailable. */
async function captionFrame(dataUrl: string): Promise<string | undefined> {
  try {
    const outcome = await captionInWorker(dataUrl) as { caption?: string }
    return outcome.caption
  } catch {
    return undefined
  }
}

/**
 * Compose one page's visual state from a captured frame: local OCR (+ caption
 * when the tier allows). The composed text is what the sentinel hash gate and
 * the decision model read, so a chart page works like a text page.
 * @param dataUrl - the captured JPEG data URL (captureVisibleTab quality 90).
 * @param withCaption - include the caption model (WebGPU tier; default off —
 *   the caption needs a real GPU and the OCR text usually suffices).
 * @returns the visual state.
 */
export async function captureVisualFromDataUrl(dataUrl: string, withCaption = false): Promise<VisualState> {
  const ocrLines = await ocrFrame(dataUrl)
  const caption = withCaption ? await captionFrame(dataUrl) : undefined
  const parts: string[] = []
  if (ocrLines.length > 0) parts.push(ocrLines.join('\n'))
  if (caption !== undefined && caption !== '') parts.push(`画面描述：${caption}`)
  return { ocrLines, ...(caption === undefined ? {} : { caption }), text: parts.join('\n') }
}
