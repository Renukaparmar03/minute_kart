import { useEffect, useRef, useState } from "react"
import { adminAPI } from "@food/api"
import { toast } from "sonner"
import { Trash2 } from "lucide-react"
import { toVideoSrc } from "../../components/SupportVideos"

/** Admin upload/delete of help videos for one audience: "restaurant" or "seller". */
export default function SupportVideosManager({ audience }) {
  const [videos, setVideos] = useState([])
  const [title, setTitle] = useState("")
  const [file, setFile] = useState(null)
  const [uploading, setUploading] = useState(false)
  const fileInput = useRef(null)

  const load = async () => {
    try {
      const response = await adminAPI.getSupportVideos(audience)
      setVideos(response?.data?.data?.videos || [])
    } catch (error) {
      toast.error(error?.response?.data?.message || "Failed to load videos")
    }
  }

  useEffect(() => {
    load()
  }, [audience])

  const handleUpload = async (event) => {
    event.preventDefault()
    if (!file) return toast.error("Choose a video")
    const formData = new FormData()
    formData.append("title", title.trim())
    formData.append("audience", audience)
    formData.append("video", file)
    setUploading(true)
    try {
      await adminAPI.uploadSupportVideo(formData)
      toast.success("Video uploaded")
      setTitle("")
      setFile(null)
      if (fileInput.current) fileInput.current.value = ""
      await load()
    } catch (error) {
      toast.error(error?.response?.data?.message || "Failed to upload video")
    } finally {
      setUploading(false)
    }
  }

  const handleDelete = async (video) => {
    if (!window.confirm(`Delete video "${video.title}"?`)) return
    try {
      await adminAPI.deleteSupportVideo(video._id)
      toast.success("Video deleted")
      await load()
    } catch (error) {
      toast.error(error?.response?.data?.message || "Failed to delete video")
    }
  }

  return (
    <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6 mb-6 space-y-4">
      <div>
        <h2 className="text-lg font-semibold text-slate-900 capitalize">{audience} help videos</h2>
        <p className="text-sm text-slate-500">Shown on the {audience} app's Support screen. MP4 only, up to 100 MB.</p>
      </div>

      <form onSubmit={handleUpload} className="flex flex-col md:flex-row gap-3">
        <input
          type="text"
          required
          maxLength={120}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Video title"
          className="border border-slate-200 rounded-lg px-3 py-2 text-sm flex-1"
        />
        <input
          ref={fileInput}
          type="file"
          required
          accept="video/mp4"
          onChange={(e) => setFile(e.target.files?.[0] || null)}
          className="text-sm self-center"
        />
        <button type="submit" disabled={uploading} className="px-4 py-2 rounded-lg bg-blue-600 text-white text-sm font-semibold disabled:opacity-50">
          {uploading ? "Uploading..." : "Upload video"}
        </button>
      </form>

      {videos.length > 0 && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {videos.map((video) => (
            <div key={video._id} className="border border-slate-200 rounded-lg overflow-hidden">
              <video src={toVideoSrc(video.url)} controls preload="metadata" className="w-full aspect-video bg-black" />
              <div className="flex items-center justify-between gap-2 p-2">
                <p className="text-sm text-slate-900 truncate">{video.title}</p>
                <button type="button" aria-label="Delete video" onClick={() => handleDelete(video)} className="p-1.5 text-red-600 hover:bg-red-50 rounded">
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
