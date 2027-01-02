import { useEffect, useState } from "react"
import { userAPI } from "@food/api"
import { hasModuleSession } from "@food/utils/auth"

// Rounds down so the badge never shows more money than the user has
const formatBalance = (balance) => {
  const amount = Math.max(0, Number(balance) || 0)
  if (amount >= 100000) return `₹${Math.floor(amount / 10000) / 10}L`
  if (amount >= 1000) return `₹${Math.floor(amount / 100) / 10}K`
  return `₹${Math.floor(amount)}`
}

/** Wallet amount pill shown over the bottom of a wallet icon. The parent must be `relative`. */
export default function WalletBalanceBadge({ className = "" }) {
  const [balance, setBalance] = useState(null)

  useEffect(() => {
    let cancelled = false

    const loadBalance = async () => {
      if (!hasModuleSession("user")) {
        setBalance(null)
        return
      }
      try {
        const response = await userAPI.getWallet()
        const nextBalance = response?.data?.data?.wallet?.balance
        if (!cancelled && nextBalance != null) setBalance(nextBalance)
      } catch {
        // Keep the last known amount; the icon still opens the wallet page
      }
    }

    const refreshWhenVisible = () => {
      if (!document.hidden) void loadBalance()
    }

    void loadBalance()
    window.addEventListener("userAuthChanged", loadBalance)
    window.addEventListener("order-placed", loadBalance)
    document.addEventListener("visibilitychange", refreshWhenVisible)
    return () => {
      cancelled = true
      window.removeEventListener("userAuthChanged", loadBalance)
      window.removeEventListener("order-placed", loadBalance)
      document.removeEventListener("visibilitychange", refreshWhenVisible)
    }
  }, [])

  if (balance === null) return null

  return (
    <span
      className={`pointer-events-none absolute -bottom-1.5 left-1/2 z-10 -translate-x-1/2 whitespace-nowrap rounded-full bg-[#E8FFF1] px-1.5 py-[3px] text-[10px] font-bold leading-none text-[#0A9F4B] shadow-sm ${className}`}
    >
      {formatBalance(balance)}
    </span>
  )
}
