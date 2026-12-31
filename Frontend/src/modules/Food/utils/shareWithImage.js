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

async function fetchImageFile(imageUrl) {
  try {
    // cache: "reload" avoids reusing the copy cached by <img>, which lacks CORS headers.
    const response = await fetch(new URL(imageUrl, window.location.origin), { cache: "reload" })
    return response.ok ? await toJpegFile(await response.blob()) : null
  } catch {
    return null
  }
}

async function loadImageFile(imageUrl) {
  if (!imageUrl) return null
  if (!imageFiles.has(imageUrl)) imageFiles.set(imageUrl, fetchImageFile(imageUrl))
  const file = await imageFiles.get(imageUrl)
  if (!file) imageFiles.delete(imageUrl) // allow a retry
  return file
}

/** Call before the share tap: browsers reject the share if the download outlasts the tap. */
export function preloadShareImage(imageUrl) {
  if (typeof navigator === "undefined" || !navigator.share || !navigator.canShare) return
  loadImageFile(imageUrl)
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

/** Backend page whose Open Graph tags give chat apps a photo preview; it redirects to the dish. */
export function getDishShareUrl(dishId) {
  return `${window.location.origin}/api/v1/food/share/dish/${encodeURIComponent(dishId)}`
}

/** Same as getDishShareUrl, for a restaurant. */
export function getRestaurantShareUrl(idOrSlug) {
  return `${window.location.origin}/api/v1/food/share/restaurant/${encodeURIComponent(idOrSlug)}`
}
