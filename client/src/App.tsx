import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  Activity,
  ArrowUpRight,
  Check,
  ChevronDown,
  CircleHelp,
  Crown,
  LockKeyhole,
  LogOut,
  MessageCircle,
  Radio,
  Send,
  ShieldCheck,
  Sparkles,
  Trophy,
  X,
  Zap,
} from 'lucide-react'

type User = {
  id: number
  email: string
  name: string
  role: 'fan' | 'admin'
}

type Session = {
  token: string
  user: User
}

type Match = {
  id: string
  name: string
  teamA: string
  teamB: string
  status: string
  innings: number
  lastSeq: number
  score: number
  wickets: number
  overs: number
  runRate: number
}

type Ball = {
  type: 'ball'
  matchId: string
  seq: number
  innings: number
  over: number
  ball: number
  batter: string
  bowler: string
  runs: number
  batterRuns: number
  extras: number
  isWicket: boolean
  wicketType: string | null
  score: number
  wickets: number
  overs: number
  runRate: number
  timestamp: string
}

type ChatMessage = {
  type: 'chat'
  matchId: string
  userId: number
  userName: string
  text: string
  timestamp: string
}

type LeaderboardEntry = {
  userId: number
  name: string
  points: number
}

type ApiError = Error & { status: number }

const MATCH_ID = 'demo'
const SESSION_KEY = 'krikbuzz.session'
const API_BASE = import.meta.env.PROD
  ? ''
  : (import.meta.env.VITE_API_URL ?? '').replace(/\/+$/, '')
const buckets = ['0-5', '6-10', '11+'] as const
type Bucket = (typeof buckets)[number]

function readSession(): Session | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY)
    if (!raw) return null
    const value: unknown = JSON.parse(raw)
    if (
      typeof value === 'object' &&
      value !== null &&
      'token' in value &&
      typeof value.token === 'string' &&
      'user' in value &&
      typeof value.user === 'object' &&
      value.user !== null &&
      'id' in value.user &&
      typeof value.user.id === 'number' &&
      'name' in value.user &&
      typeof value.user.name === 'string' &&
      'email' in value.user &&
      typeof value.user.email === 'string' &&
      'role' in value.user &&
      (value.user.role === 'admin' || value.user.role === 'fan')
    ) {
      return value as Session
    }
    localStorage.removeItem(SESSION_KEY)
  } catch (error) {
    console.error('Could not restore the saved session:', error)
  }
  return null
}

async function api<T>(
  path: string,
  options: { method?: string; body?: unknown; token?: string } = {},
): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  })
  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const message =
      typeof payload === 'object' && payload !== null && 'error' in payload && typeof payload.error === 'string'
        ? payload.error
        : `Request failed (${response.status})`
    throw Object.assign(new Error(message), { status: response.status }) as ApiError
  }
  return payload as T
}

function initials(name: string) {
  return name
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('')
}

function ballLabel(ball: Ball) {
  if (ball.isWicket) return 'W'
  return String(ball.runs)
}

function ballCommentary(ball: Ball) {
  const outcome = ball.isWicket
    ? `wicket${ball.wicketType ? ` (${ball.wicketType})` : ''}`
    : `${ball.runs} run${ball.runs === 1 ? '' : 's'}`
  return `${ball.over + 1}.${ball.ball}: ${ball.batter} - ${outcome}; ${ball.score}/${ball.wickets}.`
}

function formatTime(timestamp: string) {
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(
    new Date(timestamp),
  )
}

function App() {
  const [session, setSession] = useState<Session | null>(readSession)
  const [match, setMatch] = useState<Match | null>(null)
  const [balls, setBalls] = useState<Ball[]>([])
  const [commentary, setCommentary] = useState<Record<number, string>>({})
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([])
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([])
  const [connection, setConnection] = useState<'connecting' | 'live' | 'reconnecting'>('connecting')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [authOpen, setAuthOpen] = useState(false)
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('login')
  const [authBusy, setAuthBusy] = useState(false)
  const [authError, setAuthError] = useState('')
  const [chatText, setChatText] = useState('')
  const [chatBusy, setChatBusy] = useState(false)
  const [askQuestion, setAskQuestion] = useState('')
  const [askAnswer, setAskAnswer] = useState('')
  const [askBusy, setAskBusy] = useState(false)
  const [simulateBusy, setSimulateBusy] = useState(false)
  const [selectedBucket, setSelectedBucket] = useState<Bucket | null>(null)
  const lastSeq = useRef(0)
  const chatEndRef = useRef<HTMLDivElement>(null)
  const predictionOver = Math.floor(match?.overs ?? 0) + 2
  const predictionKey =
    session && match
      ? `krikbuzz.prediction.${session.user.id}.${match.innings}.${predictionOver}`
      : null
  const submittedBucket: Bucket | 'submitted' | null = (() => {
    if (!predictionKey) return null
    try {
      const saved = localStorage.getItem(predictionKey)
      if (saved === 'submitted') return saved
      return saved && buckets.includes(saved as Bucket) ? (saved as Bucket) : null
    } catch (storageError) {
      console.error('Could not restore prediction state:', storageError)
      return null
    }
  })()
  const socketUrl = useMemo(() => {
    const base = API_BASE ? new URL(API_BASE, window.location.href) : new URL(window.location.origin)
    base.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:'
    base.pathname = '/ws'
    base.search = ''
    base.searchParams.set('matchId', MATCH_ID)
    return base
  }, [])
  const matchLoaded = match !== null

  useEffect(() => {
    let cancelled = false
    async function load() {
      try {
        setError('')
        const matches = await api<Match[]>('/api/matches')
        const current = matches.find((item) => item.id === MATCH_ID)
        if (!current) throw new Error('The demo match could not be found.')
        const [ballResult, boardResult] = await Promise.all([
          api<{ balls: Ball[] }>(`/api/matches/${MATCH_ID}/balls?since=${Math.max(0, current.lastSeq - 11)}`),
          api<{ leaderboard: LeaderboardEntry[] }>(`/api/matches/${MATCH_ID}/leaderboard`),
        ])
        if (cancelled) return
        const latestBall = ballResult.balls.at(-1)
        const newestSeq = Math.max(current.lastSeq, latestBall?.seq ?? 0)
        lastSeq.current = newestSeq
        setMatch({
          ...current,
          lastSeq: newestSeq,
          ...(latestBall
            ? {
                innings: latestBall.innings,
                score: latestBall.score,
                wickets: latestBall.wickets,
                overs: latestBall.overs,
                runRate: latestBall.runRate,
              }
            : {}),
        })
        setBalls(ballResult.balls.slice(-12))
        setLeaderboard(boardResult.leaderboard)
      } catch (loadError) {
        if (!cancelled) setError(loadError instanceof Error ? loadError.message : 'Could not load the match.')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!matchLoaded) return
    let stopped = false
    let socket: WebSocket | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined
    let retry = 0

    function connect() {
      if (stopped) return
      const url = new URL(socketUrl)
      url.searchParams.set('since', String(lastSeq.current))
      socket = new WebSocket(url)
      socket.onopen = () => {
        retry = 0
        setConnection('live')
      }
      socket.onmessage = (event) => {
        try {
          const data: unknown = JSON.parse(String(event.data))
          if (typeof data !== 'object' || data === null || !('type' in data)) return
          if (data.type === 'ball' && 'seq' in data && typeof data.seq === 'number') {
            const ball = data as Ball
            lastSeq.current = Math.max(lastSeq.current, ball.seq)
            setMatch((current) =>
              current
                ? {
                    ...current,
                    lastSeq: Math.max(current.lastSeq, ball.seq),
                    innings: ball.innings,
                    score: ball.score,
                    wickets: ball.wickets,
                    overs: ball.overs,
                    runRate: ball.runRate,
                  }
                : current,
            )
            setBalls((current) => {
              if (current.some((item) => item.seq === ball.seq)) return current
              return [...current, ball].sort((a, b) => a.seq - b.seq).slice(-12)
            })
          } else if (
            data.type === 'commentary' &&
            'seq' in data &&
            typeof data.seq === 'number' &&
            'text' in data &&
            typeof data.text === 'string'
          ) {
            setCommentary((current) => ({ ...current, [data.seq as number]: data.text as string }))
          } else if (data.type === 'leaderboard' && 'leaderboard' in data) {
            setLeaderboard(data.leaderboard as LeaderboardEntry[])
          } else if (
            data.type === 'chat' &&
            'userId' in data &&
            'userName' in data &&
            'text' in data &&
            'timestamp' in data
          ) {
            const message = data as ChatMessage
            setChatMessages((current) =>
              current.some(
                (item) =>
                  item.userId === message.userId &&
                  item.timestamp === message.timestamp &&
                  item.text === message.text,
              )
                ? current
                : [...current, message].slice(-80),
            )
          }
        } catch (messageError) {
          console.error('Could not process a live match update:', messageError)
          setError('A live update could not be read. Reconnecting…')
        }
      }
      socket.onclose = () => {
        if (stopped) return
        setConnection('reconnecting')
        const delay = Math.min(1000 * 2 ** retry, 15000)
        retry += 1
        reconnectTimer = setTimeout(connect, delay)
      }
      socket.onerror = () => socket?.close()
    }

    connect()
    return () => {
      stopped = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      socket?.close()
    }
  }, [matchLoaded, socketUrl])

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }, [chatMessages])

  useEffect(() => {
    if (!authOpen) return
    const focusFrame = window.requestAnimationFrame(() => {
      document.querySelector<HTMLInputElement>('.auth-modal input')?.focus()
    })
    function keepDialogAccessible(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setAuthOpen(false)
        return
      }
      if (event.key !== 'Tab') return
      const dialog = document.querySelector<HTMLElement>('.auth-modal')
      const focusable = dialog?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )
      if (!focusable?.length) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', keepDialogAccessible)
    return () => {
      window.cancelAnimationFrame(focusFrame)
      window.removeEventListener('keydown', keepDialogAccessible)
    }
  }, [authOpen])

  function saveSession(value: Session) {
    try {
      localStorage.setItem(SESSION_KEY, JSON.stringify(value))
      setSession(value)
      setAuthOpen(false)
      setAuthError('')
      setNotice(`Welcome, ${value.user.name}.`)
    } catch (storageError) {
      setAuthError(storageError instanceof Error ? storageError.message : 'Could not save your session.')
    }
  }

  async function login(email: string, password: string) {
    return api<Session>('/api/auth/login', { method: 'POST', body: { email, password } })
  }

  async function handleAuth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setAuthBusy(true)
    setAuthError('')
    const data = new FormData(event.currentTarget)
    const email = String(data.get('email') ?? '')
    const password = String(data.get('password') ?? '')
    const name = String(data.get('name') ?? '')
    try {
      const value =
        authMode === 'signup'
          ? await api<Session>('/api/auth/signup', { method: 'POST', body: { name, email, password } })
          : await login(email, password)
      saveSession(value)
    } catch (authFailure) {
      setAuthError(authFailure instanceof Error ? authFailure.message : 'Authentication failed.')
    } finally {
      setAuthBusy(false)
    }
  }

  async function quickLogin(kind: 'fan' | 'admin') {
    setAuthBusy(true)
    setAuthError('')
    try {
      if (kind === 'admin') {
        saveSession(await login('admin@krikbuzz.com', 'admin123'))
      } else {
        try {
          const fan = await api<Session>('/api/auth/signup', {
            method: 'POST',
            body: { name: 'Demo Fan', email: 'fan@krikbuzz.com', password: 'fan12345' },
          })
          saveSession(fan)
        } catch (signupError) {
          if ((signupError as ApiError).status !== 409) throw signupError
          saveSession(await login('fan@krikbuzz.com', 'fan12345'))
        }
      }
    } catch (loginError) {
      setAuthError(loginError instanceof Error ? loginError.message : 'Could not sign in.')
    } finally {
      setAuthBusy(false)
    }
  }

  function logout() {
    try {
      localStorage.removeItem(SESSION_KEY)
      setSession(null)
      setSelectedBucket(null)
      setNotice('You have been signed out.')
    } catch (storageError) {
      setError(storageError instanceof Error ? storageError.message : 'Could not sign out.')
    }
  }

  async function submitPrediction(bucket: Bucket) {
    if (!session || !match) {
      setAuthOpen(true)
      setAuthMode('login')
      return
    }
    const over = Math.floor(match.overs) + 2
    setSelectedBucket(bucket)
    setError('')
    try {
      await api(`/api/matches/${MATCH_ID}/predictions`, {
        method: 'POST',
        token: session.token,
        body: { innings: match.innings, over, bucket },
      })
      setSelectedBucket(null)
      localStorage.setItem(`krikbuzz.prediction.${session.user.id}.${match.innings}.${over}`, bucket)
      setNotice(`Prediction locked for over ${over}.`)
    } catch (predictionError) {
      const failure = predictionError as ApiError
      if (failure.status === 409) {
        setSelectedBucket(null)
        try {
          localStorage.setItem(`krikbuzz.prediction.${session.user.id}.${match.innings}.${over}`, 'submitted')
        } catch (storageError) {
          setError(storageError instanceof Error ? storageError.message : failure.message)
          return
        }
        setError('A prediction has already been submitted for this over.')
      } else if (failure.status === 400) {
        setSelectedBucket(null)
        setError('That over has started. The next-over prediction is locked.')
      } else {
        setSelectedBucket(null)
        setError(failure.message)
      }
    }
  }

  async function sendChat(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!session || !chatText.trim()) return
    setChatBusy(true)
    setNotice('')
    setError('')
    try {
      await api(`/api/matches/${MATCH_ID}/chat`, {
        method: 'POST',
        token: session.token,
        body: { text: chatText.trim() },
      })
      setChatText('')
    } catch (chatError) {
      const failure = chatError as ApiError
      if (failure.status === 429) setError('Chat limit reached — you can send up to 5 messages every 10 seconds.')
      else if (failure.status === 422) setError('That message was blocked by chat moderation. Keep it friendly.')
      else setError(failure.message)
    } finally {
      setChatBusy(false)
    }
  }

  async function askMatch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!askQuestion.trim()) return
    setAskBusy(true)
    setAskAnswer('')
    setError('')
    try {
      const result = await api<{ answer: string }>(`/api/matches/${MATCH_ID}/ask`, {
        method: 'POST',
        body: { question: askQuestion.trim() },
      })
      setAskAnswer(result.answer)
    } catch (askError) {
      setError(askError instanceof Error ? askError.message : 'Could not ask the match.')
    } finally {
      setAskBusy(false)
    }
  }

  async function simulate(action: 'start' | 'reset') {
    if (!session) return
    if (action === 'reset' && !window.confirm('Reset the demo innings and start a fresh one?')) return
    setSimulateBusy(true)
    setError('')
    try {
      const result = await api<{ match: Match }>(`/api/matches/${MATCH_ID}/simulate`, {
        method: 'POST',
        token: session.token,
        body: { action },
      })
      setMatch(result.match)
      setNotice(action === 'reset' ? 'A new innings has started.' : 'Next ball simulated.')
    } catch (simulationError) {
      setError(simulationError instanceof Error ? simulationError.message : 'Could not simulate the match.')
    } finally {
      setSimulateBusy(false)
    }
  }

  const recentBalls = balls.slice(-5)

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="#" aria-label="Krikbuzz Live home">
          <span className="brand-mark"><Zap size={19} fill="currentColor" /></span>
          <span>KRIK<span className="brand-accent">BUZZ</span><small>LIVE</small></span>
        </a>
        <div className="header-right">
          <span className={`connection-pill ${connection}`} aria-live="polite">
            <span className="connection-dot" />
            {connection === 'live' ? 'Live now' : connection === 'connecting' ? 'Connecting' : 'Reconnecting'}
          </span>
          {session ? (
            <div className="account-chip">
              <span className="avatar">{initials(session.user.name)}</span>
              <span className="account-name">{session.user.name}</span>
              {session.user.role === 'admin' && <span className="admin-tag">ADMIN</span>}
              <button className="icon-button signout" onClick={logout} aria-label="Sign out" title="Sign out">
                <LogOut size={16} />
              </button>
            </div>
          ) : (
            <button className="button button-quiet header-login" onClick={() => { setAuthOpen(true); setAuthMode('login') }}>
              Sign in <ArrowUpRight size={15} />
            </button>
          )}
        </div>
      </header>

      <main className="main-content">
        <div className="eyebrow page-eyebrow"><span /> THE MATCH CENTRE <span className="eyebrow-line" /></div>
        {error && (
          <div className="alert alert-error" role="alert">
            <span>{error}</span>
            <button className="icon-button" onClick={() => setError('')} aria-label="Dismiss error"><X size={16} /></button>
          </div>
        )}
        {notice && (
          <div className="alert alert-success" role="status">
            <Check size={16} /><span>{notice}</span>
            <button className="icon-button" onClick={() => setNotice('')} aria-label="Dismiss notice"><X size={16} /></button>
          </div>
        )}

        <section className="scoreboard-card" aria-labelledby="match-title">
          <div className="scoreboard-top">
            <div>
              <div className="eyebrow match-eyebrow"><span className="live-pulse" /> {match?.status?.toUpperCase() ?? 'LIVE'} MATCH <span className="match-separator">/</span> {match ? `INNINGS ${match.innings}` : 'DEMO'}
              </div>
              <h1 id="match-title">{loading ? 'Loading match…' : match?.name ?? 'India vs Australia'}</h1>
            </div>
            {session?.user.role === 'admin' && (
              <div className="admin-actions">
                <button className="button button-outline" onClick={() => void simulate('start')} disabled={simulateBusy}>
                  <Activity size={15} /> Simulate ball
                </button>
                <button className="button button-danger" onClick={() => void simulate('reset')} disabled={simulateBusy}>
                  Reset
                </button>
              </div>
            )}
          </div>

          {loading ? (
            <div className="score-skeleton" aria-label="Loading scoreboard" aria-busy="true">
              <div className="skeleton skeleton-score" />
              <div className="skeleton skeleton-meta" />
            </div>
          ) : (
            <>
              <div className="score-main">
                <div className="team-flag" aria-hidden="true">🇮🇳</div>
                <div className="score-numbers">
                  <div className="score-total">{match?.score ?? 0}<span className="score-divider">/</span><span className="wicket-count">{match?.wickets ?? 0}</span></div>
                  <div className="score-details">
                    <span>{match?.teamA ?? 'India'}</span>
                    <span className="detail-dot">·</span>
                    <span>{match?.overs?.toFixed(1) ?? '0.0'} overs</span>
                    <span className="detail-dot">·</span>
                    <span>CRR <b>{(match?.runRate ?? 0).toFixed(2)}</b></span>
                  </div>
                </div>
                <div className="versus-block"><span>VS</span><i /></div>
                <div className="team-opponent">
                  <div className="team-flag aus-flag" aria-hidden="true">🇦🇺</div>
                  <span>{match?.teamB ?? 'Australia'}</span>
                </div>
                <div className="score-status"><span className="live-pulse" /> IN PLAY</div>
              </div>
              <div className="score-bottom">
                <div className="recent-overs">
                  <span className="subtle-label">LAST BALLS</span>
                  <div className="ball-strip" aria-label="Recent ball results">
                    {recentBalls.length ? recentBalls.map((ball) => (
                      <span
                        key={ball.seq}
                        className={`ball-chip ${ball.isWicket ? 'ball-wicket' : ball.runs === 4 || ball.runs === 6 ? 'ball-boundary' : ''}`}
                        title={`${ball.batter}: ${ball.isWicket ? `wicket, ${ball.wicketType}` : `${ball.runs} run${ball.runs === 1 ? '' : 's'}`}`}
                      >
                        {ballLabel(ball)}
                      </span>
                    )) : <span className="ball-empty">Waiting for first ball</span>}
                  </div>
                </div>
                <div className="commentary-feed" aria-label="Recent ball commentary" aria-live="polite">
                  {recentBalls.length ? recentBalls.slice(-3).reverse().map((ball) => (
                    <div className="commentary-entry" key={ball.seq}>
                      <span className="commentary-icon"><Sparkles size={13} /></span>
                      <span className="commentary-over">{ball.over + 1}.{ball.ball}</span>
                      <span className="commentary-text">{commentary[ball.seq] ?? ballCommentary(ball)}</span>
                    </div>
                  )) : (
                    <div className="commentary-entry commentary-empty">
                      <span className="commentary-icon"><Sparkles size={13} /></span>
                      <span>Ball-by-ball updates appear here live.</span>
                    </div>
                  )}
                </div>
              </div>
            </>
          )}
        </section>

        <div className="content-grid">
          <div className="left-column">
            <section className="panel prediction-panel" aria-labelledby="prediction-title">
              <div className="panel-heading">
                <div className="panel-icon prediction-icon"><Zap size={17} /></div>
                <div>
                  <p className="section-kicker">CALL THE NEXT OVER</p>
                  <h2 id="prediction-title">How many runs?</h2>
                </div>
                <span className="over-chip">OVER {predictionOver}</span>
              </div>
              <p className="panel-description">Pick a runs range for the next over. Lock in before the first ball.</p>
              <div className="prediction-options" role="group" aria-label={`Predict runs in over ${predictionOver}`}>
                {buckets.map((bucket) => {
                  const locked = Boolean(submittedBucket)
                  const selected = submittedBucket === bucket || (!submittedBucket && selectedBucket === bucket)
                  return (
                    <button
                      key={bucket}
                      className={`prediction-option ${selected ? 'selected' : ''} ${locked && submittedBucket !== bucket ? 'dimmed' : ''}`}
                      onClick={() => !locked && void submitPrediction(bucket)}
                      disabled={locked || Boolean(selectedBucket)}
                      aria-pressed={selected}
                      aria-label={locked ? submittedBucket === 'submitted' ? 'Prediction submitted; over is locked' : `Prediction ${submittedBucket}; over is locked` : `Predict ${bucket} runs`}
                    >
                      <span className="prediction-range">{bucket}</span>
                      <span className="prediction-unit">RUNS</span>
                      {selected && <Check size={15} className="prediction-check" />}
                    </button>
                  )
                })}
              </div>
              <div className={`prediction-status ${submittedBucket ? 'is-submitted' : ''}`} aria-live="polite">
                {submittedBucket ? (
                  <><LockKeyhole size={14} /> Locked in: <strong>{submittedBucket === 'submitted' ? 'Prediction submitted' : `${submittedBucket} runs`}</strong> for over {predictionOver}</>
                ) : (
                  <><span className="lock-dot" /> {session ? 'Your prediction locks when the next over starts' : 'Sign in to lock your prediction'}</>
                )}
              </div>
            </section>

            <section className="panel leaderboard-panel" aria-labelledby="leaderboard-title">
              <div className="panel-heading">
                <div className="panel-icon trophy-icon"><Trophy size={17} /></div>
                <div>
                  <p className="section-kicker">PREDICT. COMPETE.</p>
                  <h2 id="leaderboard-title">Leaderboard</h2>
                </div>
                <span className="live-mini"><span className="live-pulse" /> LIVE</span>
              </div>
              {loading ? (
                <div className="leaderboard-skeleton" aria-busy="true" aria-label="Loading leaderboard">
                  <div className="skeleton" /><div className="skeleton" /><div className="skeleton" />
                </div>
              ) : leaderboard.length ? (
                <ol className="leaderboard-list">
                  {leaderboard.slice(0, 6).map((entry, index) => (
                    <li className={`leaderboard-row ${session?.user.id === entry.userId ? 'is-you' : ''}`} key={entry.userId}>
                      <span className={`rank-number ${index === 0 ? 'rank-first' : ''}`}>{String(index + 1).padStart(2, '0')}</span>
                      <span className={`leader-avatar avatar-color-${index % 4}`}>{initials(entry.name)}</span>
                      <span className="leader-name">{entry.name}{session?.user.id === entry.userId && <small>YOU</small>}</span>
                      {index === 0 && <Crown size={15} className="leader-crown" />}
                      <strong className="leader-points">{entry.points}<small> pts</small></strong>
                    </li>
                  ))}
                </ol>
              ) : (
                <div className="empty-state compact-empty">
                  <span className="empty-icon"><Trophy size={19} /></span>
                  <p>No scores yet</p>
                  <span>Make a prediction to claim the top spot.</span>
                </div>
              )}
            </section>

            <section className="panel ask-panel" aria-labelledby="ask-title">
              <div className="panel-heading">
                <div className="panel-icon ask-icon"><CircleHelp size={17} /></div>
                <div>
                  <p className="section-kicker">GROUNDED IN MATCH DATA</p>
                  <h2 id="ask-title">Ask the Match</h2>
                </div>
                <span className="ai-badge"><Sparkles size={12} /> AI</span>
              </div>
              <p className="panel-description">Get answers from the scorecard and ball-by-ball record.</p>
              <form className="ask-form" onSubmit={(event) => void askMatch(event)}>
                <label htmlFor="match-question" className="sr-only">Ask a question about the match</label>
                <input
                  id="match-question"
                  value={askQuestion}
                  onChange={(event) => setAskQuestion(event.target.value)}
                  placeholder="Who scored the most runs?"
                  maxLength={500}
                />
                <button className="button button-primary ask-submit" type="submit" disabled={askBusy || !askQuestion.trim()} aria-label="Ask the match">
                  {askBusy ? <span className="spinner" /> : <ArrowUpRight size={17} />}
                </button>
              </form>
              {askBusy && <div className="answer-loading" role="status"><span className="spinner" /> Checking the match record…</div>}
              {askAnswer && !askBusy && <div className="answer-card" role="status"><Sparkles size={15} /><p>{askAnswer}</p></div>}
              {!askAnswer && !askBusy && <div className="grounded-note"><ShieldCheck size={14} /> Answers only use verified match stats.</div>}
            </section>
          </div>

          <div className="right-column">
            <section className="panel chat-panel" aria-labelledby="chat-title">
              <div className="panel-heading chat-heading">
                <div className="panel-icon chat-icon"><MessageCircle size={17} /></div>
                <div>
                  <p className="section-kicker">THE CROWD IS HERE</p>
                  <h2 id="chat-title">Fan Chat</h2>
                </div>
                <span className="chat-online"><span className="live-pulse" /> {connection === 'live' ? 'LIVE' : 'CONNECTING'}</span>
              </div>
              <div className="chat-rules"><ShieldCheck size={13} /> Keep it respectful. Messages are moderated.</div>
              <div className="chat-messages" role="log" aria-label="Fan chat messages" aria-live="polite" aria-relevant="additions">
                {chatMessages.length ? chatMessages.map((message, index) => (
                  <article className={`chat-message ${session?.user.id === message.userId ? 'own-message' : ''}`} key={`${message.userId}-${message.timestamp}-${index}`}>
                    <span className={`chat-avatar avatar-color-${message.userId % 4}`}>{initials(message.userName)}</span>
                    <div className="chat-message-body">
                      <div className="chat-message-meta"><strong>{message.userName}{session?.user.id === message.userId ? ' · YOU' : ''}</strong><time dateTime={message.timestamp}>{formatTime(message.timestamp)}</time></div>
                      <p>{message.text}</p>
                    </div>
                  </article>
                )) : (
                  <div className="empty-state chat-empty">
                    <span className="empty-icon"><MessageCircle size={20} /></span>
                    <p>It’s quiet in here</p>
                    <span>Be the first to react to the match.</span>
                  </div>
                )}
                <div ref={chatEndRef} />
              </div>
              {session ? (
                <form className="chat-compose" onSubmit={(event) => void sendChat(event)}>
                  <label htmlFor="chat-input" className="sr-only">Write a chat message</label>
                  <input
                    id="chat-input"
                    value={chatText}
                    onChange={(event) => setChatText(event.target.value)}
                    placeholder="Say something nice…"
                    maxLength={500}
                    disabled={chatBusy}
                  />
                  <button type="submit" className="send-button" disabled={chatBusy || !chatText.trim()} aria-label="Send message">
                    {chatBusy ? <span className="spinner" /> : <Send size={16} />}
                  </button>
                </form>
              ) : (
                <button className="chat-login-prompt" onClick={() => { setAuthOpen(true); setAuthMode('login') }}>
                  Sign in to join the chat <ArrowUpRight size={15} />
                </button>
              )}
              <div className="chat-footer"><LockKeyhole size={12} /> 5 messages per 10 seconds</div>
            </section>

            <section className="panel match-info-panel" aria-label="Match information">
              <div className="match-info-row">
                <span className="info-icon"><Radio size={15} /></span>
                <span className="info-label">MATCH STATUS</span>
                <span className="info-value"><i className="live-pulse" /> {connection === 'live' ? 'Connected live' : 'Reconnecting'}</span>
              </div>
              <div className="match-info-row">
                <span className="info-icon"><Zap size={15} /></span>
                <span className="info-label">BALL UPDATES</span>
                <span className="info-value">Every 3 seconds</span>
              </div>
              <div className="info-footnote"><span /> Powered by Krikbuzz Live match engine <ChevronDown size={13} /></div>
            </section>
          </div>
        </div>
      </main>

      <footer className="site-footer">
        <a className="brand footer-brand" href="#" aria-label="Krikbuzz Live home">
          <span className="brand-mark"><Zap size={15} fill="currentColor" /></span>
          <span>KRIK<span className="brand-accent">BUZZ</span><small>LIVE</small></span>
        </a>
        <span>Every ball has a story.</span>
        <span className="footer-right">MATCH CENTRE <span>·</span> 2026</span>
      </footer>

      {authOpen && (
        <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setAuthOpen(false) }}>
          <section className="auth-modal" role="dialog" aria-modal="true" aria-labelledby="auth-title">
            <button className="icon-button modal-close" onClick={() => setAuthOpen(false)} aria-label="Close sign in dialog"><X size={19} /></button>
            <div className="auth-brand-mark"><Zap size={22} fill="currentColor" /></div>
            <p className="section-kicker">YOUR SEAT IS WAITING</p>
            <h2 id="auth-title">{authMode === 'login' ? 'Welcome back' : 'Join the match'}</h2>
            <p className="auth-subtitle">{authMode === 'login' ? 'Sign in to predict, chat, and climb the leaderboard.' : 'Create your fan account and get in on the action.'}</p>
            {authError && <div className="alert alert-error auth-alert" role="alert">{authError}</div>}
            <form className="auth-form" onSubmit={(event) => void handleAuth(event)}>
              {authMode === 'signup' && (
                <label>
                  Your name
                  <input name="name" placeholder="e.g. Alex Morgan" autoComplete="name" required maxLength={60} />
                </label>
              )}
              <label>
                Email address
                <input name="email" type="email" placeholder="you@example.com" autoComplete="email" required />
              </label>
              <label>
                Password
                <input name="password" type="password" placeholder="At least 6 characters" autoComplete={authMode === 'login' ? 'current-password' : 'new-password'} required minLength={6} />
              </label>
              <button className="button button-primary auth-submit" type="submit" disabled={authBusy}>
                {authBusy ? <span className="spinner" /> : authMode === 'login' ? 'Sign in' : 'Create account'}
              </button>
            </form>
            <div className="auth-switch">
              {authMode === 'login' ? 'New to the match?' : 'Already have an account?'}
              <button onClick={() => { setAuthMode(authMode === 'login' ? 'signup' : 'login'); setAuthError('') }}>
                {authMode === 'login' ? 'Create account' : 'Sign in'}
              </button>
            </div>
            <div className="auth-divider"><span /> QUICK ACCESS <span /></div>
            <div className="quick-login-grid">
              <button className="quick-login-button" onClick={() => void quickLogin('fan')} disabled={authBusy}>
                <span className="quick-avatar">F</span>
                <span><strong>Demo Fan Login</strong><small>Try predictions & chat</small></span>
                <ArrowUpRight size={15} />
              </button>
              <button className="quick-login-button" onClick={() => void quickLogin('admin')} disabled={authBusy}>
                <span className="quick-avatar admin-avatar"><Crown size={15} /></span>
                <span><strong>Admin Login</strong><small>Manage the live match</small></span>
                <ArrowUpRight size={15} />
              </button>
            </div>
          </section>
        </div>
      )}
      <div className="sr-only" role="status" aria-live="polite">{connection === 'live' ? 'Live match connection established' : 'Live match connection reconnecting'}</div>
    </div>
  )
}

export default App
