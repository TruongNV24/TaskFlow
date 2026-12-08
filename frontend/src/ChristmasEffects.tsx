import { useEffect, useRef, type CSSProperties } from 'react'
import christmasMusic from '../../Jingle-Bells-3(chosic.com).mp3'

const lights = Array.from({ length: 18 }, (_, index) => index)
const treeLights = [
  { left: '50%', top: '9%' },
  { left: '34%', top: '27%' },
  { left: '67%', top: '31%' },
  { left: '22%', top: '48%' },
  { left: '49%', top: '45%' },
  { left: '78%', top: '51%' },
  { left: '13%', top: '68%' },
  { left: '37%', top: '65%' },
  { left: '63%', top: '68%' },
  { left: '87%', top: '69%' },
  { left: '28%', top: '83%' },
  { left: '53%', top: '81%' },
  { left: '74%', top: '84%' },
]
const snowflakes = Array.from({ length: 64 }, (_, index) => ({
  left: `${(index * 47 + 9) % 100}%`,
  top: `${(index * 37 + 5) % 94}%`,
  delay: `${-((index * 7) % 17)}s`,
  duration: `${11 + (index * 11) % 10}s`,
  size: `${10 + (index * 5) % 10}px`,
}))

function SideTree({ side }: { side: 'left' | 'right' }) {
  return (
    <div className={`christmas-side-tree christmas-side-tree--${side}`}>
      <span className="christmas-tree-star">★</span>
      <div className="christmas-tree-foliage">
        <span className="christmas-tree-tier christmas-tree-tier--top" />
        <span className="christmas-tree-tier christmas-tree-tier--middle" />
        <span className="christmas-tree-tier christmas-tree-tier--bottom" />
        {treeLights.map((light, index) => (
          <i
            className="christmas-tree-bulb"
            key={`${side}-${index}`}
            style={{
              left: light.left,
              top: light.top,
              animationDelay: `${-((index * 3) % 12) / 10}s`,
            } satisfies CSSProperties}
          />
        ))}
      </div>
      <span className="christmas-tree-trunk" />
    </div>
  )
}

export default function ChristmasEffects() {
  const audioRef = useRef<HTMLAudioElement>(null)

  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return

    audio.volume = 0.22
    let active = true
    const removeInteractionListeners = () => {
      window.removeEventListener('pointerdown', retryPlayback)
      window.removeEventListener('keydown', retryPlayback)
    }
    const retryPlayback = () => {
      removeInteractionListeners()
      startPlayback()
    }
    const startPlayback = () => {
      void audio.play().then(() => {
        removeInteractionListeners()
      }).catch((error: unknown) => {
        if (!active) return
        if (error instanceof DOMException && error.name === 'NotAllowedError') {
          window.addEventListener('pointerdown', retryPlayback, { once: true })
          window.addEventListener('keydown', retryPlayback, { once: true })
          return
        }
        console.error('Không thể phát nhạc Giáng Sinh.', error)
      })
    }

    startPlayback()

    return () => {
      active = false
      removeInteractionListeners()
      audio.pause()
      audio.currentTime = 0
    }
  }, [])

  return (
    <>
      <audio ref={audioRef} src={christmasMusic} loop preload="none" aria-hidden="true" />
      <div className="christmas-effects" aria-hidden="true">
        <div className="christmas-garland">
          {lights.map((light) => (
            <span className="christmas-light" key={light}>
              <i className="christmas-light-bulb" />
            </span>
          ))}
        </div>
        <div className="christmas-moon">
          <i className="christmas-moon-crater christmas-moon-crater--one" />
          <i className="christmas-moon-crater christmas-moon-crater--two" />
          <i className="christmas-moon-crater christmas-moon-crater--three" />
        </div>
        <SideTree side="left" />
        <SideTree side="right" />
        <div className="christmas-snowfall">
          {snowflakes.map((flake, index) => (
            <span
              className="christmas-snowflake"
              key={index}
              style={{
                left: flake.left,
                top: flake.top,
                animationDelay: flake.delay,
                animationDuration: flake.duration,
                fontSize: flake.size,
              } satisfies CSSProperties}
            >
              ❄
            </span>
          ))}
        </div>
      </div>
    </>
  )
}
