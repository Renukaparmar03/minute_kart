import { useEffect, useRef, useState } from "react"

// Two-line description with a "Show more" toggle, shown only when the text is actually cut off.
export default function ExpandableDescription({ text }) {
  const textRef = useRef(null)
  const [expanded, setExpanded] = useState(false)
  const [isClamped, setIsClamped] = useState(false)
  const value = String(text || "").trim()

  useEffect(() => {
    const node = textRef.current
    if (!node || expanded) return undefined
    const measure = () => setIsClamped(node.scrollHeight > node.clientHeight + 1)
    measure()
    window.addEventListener("resize", measure)
    return () => window.removeEventListener("resize", measure)
  }, [value, expanded])

  if (!value) return null

  return (
    <div className="mt-1">
      <p
        ref={textRef}
        className={`text-sm leading-snug text-gray-500 dark:text-gray-400 break-words ${expanded ? "" : "line-clamp-2"}`}
      >
        {value}
      </p>
      {(isClamped || expanded) && (
        <button
          type="button"
          className="text-xs font-semibold text-gray-800 dark:text-gray-200"
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            setExpanded((prev) => !prev)
          }}
        >
          {expanded ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  )
}
