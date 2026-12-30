import { useEffect, useRef, useState } from "react"
import { Camera, Loader2, X } from "lucide-react"
import { toast } from "sonner"

/**
 * Full-screen front-camera capture, so the photo is always taken live.
 * Calls onUnavailable when the camera cannot be opened inside the page.
 */
export default function LiveSelfieCamera({ onCapture, onClose, onUnavailable }) {
  const videoRef = useRef(null)
  const onUnavailableRef = useRef(onUnavailable)
  const [isReady, setIsReady] = useState(false)

  useEffect(() => {
    onUnavailableRef.current = onUnavailable
  })

  useEffect(() => {
    let stream = null
    let isCancelled = false

    const start = async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 1280 } },
          audio: false,
        })
        if (isCancelled) {
          stream.getTracks().forEach((track) => track.stop())
          return
        }
        videoRef.current.srcObject = stream
      } catch (error) {
        if (!isCancelled) onUnavailableRef.current(error)
      }
    }
    start()

    return () => {
      isCancelled = true
      stream?.getTracks().forEach((track) => track.stop())
    }
  }, [])

  const handleCapture = () => {
    const video = videoRef.current
    const size = Math.min(video.videoWidth, video.videoHeight)
    if (!size) return

    // Crop to the centre square, matching the preview circle.
    const canvas = document.createElement("canvas")
    canvas.width = size
    canvas.height = size
    canvas
      .getContext("2d")
      .drawImage(
        video,
        (video.videoWidth - size) / 2,
        (video.videoHeight - size) / 2,
        size,
        size,
        0,
        0,
        size,
        size,
      )
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          toast.error("Could not capture selfie. Please try again.")
          return
        }
        onCapture(new File([blob], `selfie-${Date.now()}.jpg`, { type: "image/jpeg" }))
      },
      "image/jpeg",
      0.9,
    )
  }

  return (
    <div className="fixed inset-0 z-[1000] bg-black flex flex-col items-center justify-between px-6 py-12">
      <div className="w-full flex items-center justify-between text-white">
        <h2 className="text-lg font-bold">Take a live selfie</h2>
        <button type="button" onClick={onClose} aria-label="Close" className="p-2 rounded-full bg-white/15">
          <X className="w-5 h-5" />
        </button>
      </div>

      <div className="relative w-full max-w-xs aspect-square rounded-full overflow-hidden border-4 border-[#86bf24] bg-gray-900">
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted
          onLoadedMetadata={() => setIsReady(true)}
          className="w-full h-full object-cover -scale-x-100"
        />
        {!isReady && (
          <div className="absolute inset-0 flex items-center justify-center">
            <Loader2 className="w-8 h-8 text-white animate-spin" />
          </div>
        )}
      </div>

      <div className="flex flex-col items-center gap-4">
        <p className="text-sm text-white/80">Keep your face inside the circle</p>
        <button
          type="button"
          onClick={handleCapture}
          disabled={!isReady}
          aria-label="Capture selfie"
          className="w-16 h-16 rounded-full bg-white flex items-center justify-center disabled:opacity-40 active:scale-95 transition-transform"
        >
          <Camera className="w-7 h-7 text-gray-900" />
        </button>
      </div>
    </div>
  )
}
