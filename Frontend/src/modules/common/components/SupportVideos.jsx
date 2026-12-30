import { useEffect, useState } from "react"
import { Loader2 } from "lucide-react"
import { API_BASE_URL } from "@food/api/config"
import { normalizeImageUrl } from "@food/utils/imageUtils"

export const toVideoSrc = (url) => normalizeImageUrl(url, API_BASE_URL)

/** Read-only list of admin-uploaded help videos. */
export default function SupportVideos({ fetchVideos }) {
  const [videos, setVideos] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")

  useEffect(() => {
    let active = true
    fetchVideos()
      .then((response) => {
        if (active) setVideos(response?.data?.data?.videos || [])
      })
      .catch((err) => {
        if (active) setError(err?.response?.data?.message || "Failed to load videos")
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [fetchVideos])

  if (loading) return <Loader2 className="w-6 h-6 animate-spin text-slate-500 mx-auto my-4" />
  if (error) return <p className="text-center text-sm text-red-600">{error}</p>
  if (videos.length === 0) return <p className="text-center text-sm text-slate-500">No help videos yet</p>

  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {videos.map((video) => (
        <div key={video._id} className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
          <video src={toVideoSrc(video.url)} controls playsInline preload="metadata" className="w-full aspect-video bg-black" />
          <p className="p-3 text-sm font-semibold text-slate-900 break-words">{video.title}</p>
        </div>
      ))}
    </div>
  )
}
