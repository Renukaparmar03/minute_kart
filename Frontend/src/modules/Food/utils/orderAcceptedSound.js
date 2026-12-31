import orderPlacedSound from "@food/assets/audio/zomato_sms.mp3"

// Short "magic" chime played when a restaurant or delivery partner accepts the order.
// Synthesised with Web Audio so no audio file is needed.

const playedKeys = new Set()
let audioContext = null

function getAudioContext() {
  const AudioContextClass = window.AudioContext || window.webkitAudioContext
  if (!AudioContextClass) return null
  audioContext = audioContext || new AudioContextClass()
  return audioContext
}

// Browsers keep sound blocked until the customer touches the page, but the restaurant or
// rider may accept minutes later, so the context is unlocked on every tap.
if (typeof window !== "undefined") {
  const unlock = () => {
    try {
      const context = getAudioContext()
      if (context && context.state !== "running") context.resume().catch(() => {})
    } catch {
      // Sound is optional.
    }
  }
  window.addEventListener("pointerup", unlock, { passive: true })
  window.addEventListener("touchend", unlock, { passive: true })
}

export function playOrderPlacedSound() {
  const audio = new Audio(orderPlacedSound)
  audio.volume = 0.8
  audio.play().catch(() => {})
}

export function playOrderAcceptedSound(key) {
  // Several hook instances receive the same socket event; play once per order + acceptor.
  if (playedKeys.has(key)) return
  playedKeys.add(key)

  try {
    if (!getAudioContext()) return
    audioContext.resume?.().catch(() => {})

    const start = audioContext.currentTime + 0.05
    // Rising sparkle: C6, E6, G6, C7
    const notes = [1046.5, 1318.5, 1568, 2093]
    notes.forEach((frequency, index) => {
      const at = start + index * 0.11
      const oscillator = audioContext.createOscillator()
      const gain = audioContext.createGain()
      oscillator.type = "sine"
      oscillator.frequency.value = frequency
      gain.gain.setValueAtTime(0.0001, at)
      gain.gain.exponentialRampToValueAtTime(0.4, at + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.7)
      oscillator.connect(gain).connect(audioContext.destination)
      oscillator.start(at)
      oscillator.stop(at + 0.75)
    })
  } catch (error) {
    if (import.meta.env.DEV) console.warn("Order accepted sound failed:", error)
  }
}
