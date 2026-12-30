import { useEffect, useState } from "react"
import { useNavigate } from "react-router-dom"
import { ArrowLeft, Loader2, Mail, Phone, UserRound } from "lucide-react"

/** Read-only manager contacts, shared by the restaurant and seller panels. */
export default function ManagerDetails({ fetchManagers, backPath }) {
  const navigate = useNavigate()
  const [managers, setManagers] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")

  useEffect(() => {
    let active = true
    fetchManagers()
      .then((response) => {
        if (active) setManagers(response?.data?.data?.managers || [])
      })
      .catch((err) => {
        if (active) setError(err?.response?.data?.message || "Failed to load manager details")
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [fetchManagers])

  return (
    <div className="min-h-screen bg-gray-100 pb-24">
      <div className="bg-white px-4 py-3 sticky top-0 z-40 border-b border-gray-200 flex items-center gap-3">
        <button
          type="button"
          onClick={() => navigate(backPath)}
          className="p-1.5 hover:bg-gray-100 rounded-lg"
          aria-label="Go back"
        >
          <ArrowLeft className="w-6 h-6 text-gray-900" />
        </button>
        <h1 className="text-base font-bold text-gray-900">Manager details</h1>
      </div>

      <div className="p-4 space-y-3 max-w-xl mx-auto">
        {loading ? (
          <Loader2 className="w-6 h-6 animate-spin text-gray-500 mx-auto mt-8" />
        ) : error ? (
          <p className="text-center text-sm text-red-600 mt-8">{error}</p>
        ) : managers.length === 0 ? (
          <p className="text-center text-sm text-gray-500 mt-8">No manager details added yet</p>
        ) : (
          managers.map((manager) => (
            <div key={manager._id} className="bg-white rounded-xl border border-gray-200 p-4 space-y-3">
              <div className="flex items-center gap-3">
                <UserRound className="w-5 h-5 text-gray-600 shrink-0" />
                <p className="text-sm font-semibold text-gray-900 break-words">{manager.name}</p>
              </div>
              <a href={`tel:${manager.mobile}`} className="flex items-center gap-3 text-sm text-gray-700">
                <Phone className="w-5 h-5 text-gray-600 shrink-0" />
                {manager.mobile}
              </a>
              <a href={`mailto:${manager.email}`} className="flex items-center gap-3 text-sm text-gray-700 break-all">
                <Mail className="w-5 h-5 text-gray-600 shrink-0" />
                {manager.email}
              </a>
            </div>
          ))
        )}
      </div>
    </div>
  )
}
