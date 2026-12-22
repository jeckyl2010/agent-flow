import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { Z } from '@/lib/agent-types'
import { COLORS } from '@/lib/colors'
import { FRAME_RATE } from '@/lib/canvas-constants'
import { frameLimiter } from '@/lib/frame-limiter'
import { byUrgency, findClashes, toStar, type Clash, type SkySession, type SkyStatus, type Star } from '@/lib/session-sky'
import { formatCost } from '@/lib/session-costs'
import { formatDuration } from '@/lib/time-horizon'
import { truncatePath } from '@/lib/utils'
import { createSkyScene, STATUS_COLOR, type SkyInput, type SkyScene } from './sky-scene'

/** How often the summaries are read again; the canvas moves in between */
const REFRESH_MS = 500
/** The relay lets a session go after as long; Codex's stay listed */
const SHOWN_FOR_MS = 2 * 60 * 60_000

const GROUPS: { label: string; statuses: SkyStatus[] }[] = [
  { label: 'NEEDS YOU', statuses: ['needs'] },
  { label: 'YOUR TURN', statuses: ['done'] },
  { label: 'MAYBE WAITING', statuses: ['maybe'] },
  { label: 'WORKING', statuses: ['working'] },
  { label: 'QUIET', statuses: ['idle'] },
]

interface SkyViewProps {
  sessions: ReadonlyMap<string, SkySession>
  /** The session you came from: the view opens flying out of it */
  selectedSessionId: string | null
  /** Called as the flight starts, so the canvas has the session ready when it lands */
  onSelect: (id: string) => void
  onLand: () => void
}

export const SkyView = memo(function SkyView({ sessions, selectedSessionId, onSelect, onLand }: SkyViewProps) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), REFRESH_MS)
    return () => clearInterval(timer)
  }, [])

  const { stars, clashes } = useMemo(() => {
    const shown = [...sessions.values()].filter(s => s.wait || now - s.lastAt < SHOWN_FOR_MS)
    return { stars: shown.map(s => toStar(s, now)).sort(byUrgency), clashes: findClashes(shown, now) }
  }, [sessions, now])
  const [hoverId, setHoverId] = useState<string | undefined>()

  const lightRef = useRef<HTMLCanvasElement>(null)
  const wordsRef = useRef<HTMLCanvasElement>(null)
  const sceneRef = useRef<SkyScene | null>(null)
  const inputRef = useRef<SkyInput>({ stars, clashes })
  inputRef.current = { stars, clashes, hoverId }
  const cameFromRef = useRef(selectedSessionId)

  useEffect(() => {
    const light = lightRef.current, words = wordsRef.current
    if (!light || !words) return
    const scene = createSkyScene(light, words, window.matchMedia('(prefers-reduced-motion: reduce)').matches)
    if (!scene) return
    sceneRef.current = scene
    if (cameFromRef.current) scene.fly(cameFromRef.current, false)
    const limit = frameLimiter()
    let raf = 0
    const frame = (at: number) => {
      raf = requestAnimationFrame(frame)
      if (!limit(at, scene.isLively() ? FRAME_RATE.active : FRAME_RATE.horizon)) return
      scene.draw(inputRef.current, at, Date.now(), words.clientWidth, words.clientHeight, window.devicePixelRatio || 1)
    }
    raf = requestAnimationFrame(frame)
    return () => { cancelAnimationFrame(raf); scene.dispose() }
  }, [])

  const [isLeaving, setIsLeaving] = useState(false)
  const flyInto = (id: string) => {
    if (isLeaving) return
    setIsLeaving(true)
    onSelect(id)
    sceneRef.current?.fly(id, true, onLand)
  }
  const starUnder = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const box = e.currentTarget.getBoundingClientRect()
    return sceneRef.current?.starAt(e.clientX - box.left, e.clientY - box.top)
  }

  return (
    <div className="absolute inset-0" onClick={e => e.stopPropagation()} style={{
      zIndex: Z.horizon, opacity: isLeaving ? 0 : 1, transition: isLeaving ? 'opacity 0.35s ease-in 0.6s' : undefined,
      background: COLORS.void,
    }}>
      <div className="absolute inset-0">
        <canvas ref={lightRef} className="absolute inset-0 w-full h-full" aria-hidden="true" />
        <canvas
          ref={wordsRef}
          className="absolute inset-0 w-full h-full"
          aria-hidden="true"
          style={{ cursor: hoverId ? 'pointer' : 'default' }}
          onMouseMove={e => setHoverId(starUnder(e))}
          onMouseLeave={() => setHoverId(undefined)}
          onClick={e => { const id = starUnder(e); if (id) flyInto(id) }}
        />
        {stars.length === 0 && (
          <div className="absolute left-0 bottom-1/4 text-center font-mono pointer-events-none" style={{ right: 316 }}>
            <div className="text-sm" style={{ color: COLORS.textDim }}>AN EMPTY SKY</div>
            <div className="mt-2 text-xs" style={{ color: COLORS.textMuted }}>Start a Claude Code or Codex session anywhere, and it lights up here</div>
          </div>
        )}
      </div>

      <nav aria-label="Sessions" className="glass-card absolute font-mono overflow-y-auto" style={{ top: 48, right: 16, bottom: 16, width: 292, padding: 14 }}>
        {clashes.map(c => <ClashNote key={`${c.a} ${c.b}`} clash={c} stars={stars} />)}
        {GROUPS.map(({ label, statuses }) => {
          const own = stars.filter(s => statuses.includes(s.status))
          if (own.length === 0) return null
          return (
            <section key={label} className="mb-4">
              <h2 className="mb-1 text-[9px] tracking-[0.2em]" style={{ color: STATUS_COLOR[statuses[0]] }}>{label} · {own.length}</h2>
              {own.map(s => (
                <SessionRow key={s.id} star={s} now={now} isHovered={s.id === hoverId} onHover={setHoverId} onOpen={flyInto} />
              ))}
            </section>
          )
        })}
      </nav>
    </div>
  )
})

function SessionRow({ star, now, isHovered, onHover, onOpen }: {
  star: Star
  now: number
  isHovered: boolean
  onHover: (id: string | undefined) => void
  onOpen: (id: string) => void
}) {
  return (
    <button
      className="block w-full text-left rounded px-2 py-1.5"
      style={{ background: isHovered ? COLORS.holoBg10 : 'transparent' }}
      onMouseEnter={() => onHover(star.id)}
      onMouseLeave={() => onHover(undefined)}
      onFocus={() => onHover(star.id)}
      onBlur={() => onHover(undefined)}
      onClick={() => onOpen(star.id)}
    >
      <span className="flex items-baseline gap-2 text-[11px]">
        <span className="flex-1 truncate" style={{ color: COLORS.textPrimary }}>{star.title}</span>
        <span className="tabular-nums text-[9px]" style={{ color: COLORS.textDim }}>{formatDuration(Math.max(0, now - star.since) / 1000)}</span>
      </span>
      <span className="block truncate text-[10px]" style={{ color: STATUS_COLOR[star.status] }}>{star.detail}</span>
      <span className="flex gap-2 text-[9px]" style={{ color: COLORS.textDim }}>
        <span className="flex-1 truncate">{star.project}{star.moons.length > 0 ? ` · ${star.moons.length} subagent${star.moons.length === 1 ? '' : 's'}` : ''}</span>
        <span className="tabular-nums">{Math.round(star.context * 100)}% ctx</span>
        <span className="tabular-nums">{formatCost(star.cost, 2)}</span>
      </span>
    </button>
  )
}

function ClashNote({ clash, stars }: { clash: Clash; stars: Star[] }) {
  const titleOf = (id: string) => stars.find(s => s.id === id)?.title ?? id
  return (
    <div className="mb-3 rounded px-2 py-1.5 text-[10px]" style={{ border: `1px solid ${COLORS.skyClash}55`, color: COLORS.textPrimary }}>
      <div style={{ color: COLORS.skyClash }}>⚡ Two sessions changed the same file{clash.files.length > 1 ? 's' : ''}</div>
      {clash.files.slice(0, 3).map(f => <div key={f} className="truncate" title={f}>{truncatePath(f, 2)}</div>)}
      {clash.files.length > 3 && <div>and {clash.files.length - 3} more</div>}
      <div className="truncate" style={{ color: COLORS.textDim }}>{titleOf(clash.a)}</div>
      <div className="truncate" style={{ color: COLORS.textDim }}>{titleOf(clash.b)}</div>
    </div>
  )
}
