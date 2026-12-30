// Native share with the photo attached. Falls back to a link-only share when the
// browser cannot share files or the image cannot be downloaded.
const imageFiles = new Map()

// JPEG is what every share target handles; WebP is often treated as a sticker.
async function toJpegFile(blob) {
  const bitmap = await createImageBitmap(blob)
  const canvas = document.createElement("canvas")
  canvas.width = bitmap.width
  canvas.height = bitmap.height
  const context = canvas.getContext("2d")
  context.fillStyle = "#fff"
  context.fillRect(0, 0, canvas.width, canvas.height)
  context.drawImage(bitmap, 0, 0)
  bitmap.close?.()
  const jpeg = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.9))
  return jpeg ? new File([jpeg], "share.jpg", { type: "image/jpeg" }) : null
}

async function loadImageFile(imageUrl) {
  if (!imageUrl) return null
  if (!imageFiles.has(imageUrl)) {
    try {
      // cache: "reload" avoids reusing the copy cached by <img>, which lacks CORS headers.
      const response = await fetch(new URL(imageUrl, window.location.origin), { cache: "reload" })
      if (!response.ok) return null
      const file = await toJpegFile(await response.blob())
      if (!file) return null
      imageFiles.set(imageUrl, file)
    } catch {
      return null
    }
  }
  return imageFiles.get(imageUrl)
}

/** Returns "shared", "cancelled" or "unsupported". `text` should not contain the url. */
export async function shareWithImage({ title, text, url, imageUrl }) {
  if (typeof navigator === "undefined" || !navigator.share) return "unsupported"

  const file = navigator.canShare ? await loadImageFile(imageUrl) : null
  const attempts = []
  if (file && navigator.canShare({ files: [file] })) {
    // The link goes inside the text: several apps drop `url` when a file is attached.
    attempts.push({ title, text: `${text} ${url}`, files: [file] })
  }
  attempts.push({ title, text, url })

  for (const data of attempts) {
    try {
      await navigator.share(data)
      return "shared"
    } catch (error) {
      if (error?.name === "AbortError") return "cancelled"
    }
  }
  return "unsupported"
}
