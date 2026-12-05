import { GEIST, GEIST_FACE } from './geist'
import type { Register, AgentInfo } from 'claude-code'

type Role = 'main' | 'sub' | 'mate'
type Mood =
  | 'neutral'
  | 'happy'
  | 'focused'
  | 'thinking'
  | 'sad'
  | 'error'
  | 'surprised'
  | 'sleepy'
  | 'stuck'
type Kind = 'edit' | 'run' | 'read' | 'search' | 'web' | 'think' | 'team' | 'other' | 'none'
type Agent = {
  id: string
  name: string
  role: Role
  type: string
  task: string
  say: string
  tool: string
  status: string
  at: number
  start: number
  errAt: number
  busy: number
  calls: number
  parent?: string
}

const PANE = 'agent-office'
const ENDED = new Set(['done', 'stopped', 'failed', 'killed'])
// Short first names from around the world, handed out in order, so a subagent reads as a person, not a hex id.
// Lumon floor staff, in the order they join. Each has a voice for finishing and failing.
const POOL = ['Kofi', 'Mina', 'Sven', 'Ravi', 'Olga', 'Yuki', 'Diego', 'Amara', 'Omar', 'Ayla', 'Juan', 'Anya', 'Tariq', 'Hana', 'Ines', 'Ling']

const roster = new Map<string, Agent>()
const msgs: { from: string; to: string; at: number }[] = []
// A helper finishing hands its work up to whoever briefed it: shown as a flying envelope.
const reports: { from: string; at: number }[] = []
const STUCK_MS = 60000
const FLASH_MS = 4000
let lastSig = ''
let nameN = 0
let lastSpawn = 0

function mk(id: string, role: Role = 'sub'): Agent {
  const now = Date.now()
  return {
    id,
    name: role === 'main' ? 'Zara' : (POOL[nameN++ % POOL.length] as string),
    role,
    type: role === 'main' ? 'lead' : 'agent',
    task: role === 'main' ? 'Design manager' : 'Design support',
    say: '',
    tool: '',
    status: role === 'main' ? 'idle' : 'running',
    at: now,
    start: now,
    errAt: 0,
    busy: 0,
    calls: 0,
  }
}
roster.set('main', mk('main', 'main'))

const short = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
const base = (p: string) => p.split(/[\\/]/).pop() ?? p
const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const r1 = (n: number) => Math.round(n * 10) / 10

function describe(x: Record<string, unknown>): string {
  const t = String(x.tool)
  const s = (k: string) => (typeof x[k] === 'string' ? (x[k] as string) : '')
  const f = base(s('file_path'))
  switch (t) {
    case 'Read':
      return f ? 'Squinting at ' + short(f, 12) : 'Squinting hard'
    case 'Edit':
    case 'MultiEdit':
      return f ? 'Fussing over ' + short(f, 12) : 'Nudging pixels'
    case 'Write':
      return f ? 'Doodling ' + short(f, 12) : 'Doodling away'
    case 'Bash':
    case 'PowerShell':
      return 'Poking the build'
    case 'Grep':
      return 'Hunting clues'
    case 'Glob':
      return 'Snooping around'
    case 'WebSearch':
      return 'Down a rabbit hole'
    case 'WebFetch':
      return 'Peeking online'
    case 'Agent':
    case 'Task':
      return 'Rallying pals'
    case 'SendMessage':
      return 'Psst, ' + short(s('to'), 8)
    case 'TodoWrite':
      return 'Making a list'
    default:
      return 'Pondering it'
  }
}

function kind(t: string): Kind {
  if (!t) return 'none'
  if (/^(Edit|MultiEdit|Write|NotebookEdit)$/.test(t)) return 'edit'
  if (/^(Bash|PowerShell)$/.test(t)) return 'run'
  if (/^(Read|LS)$/.test(t)) return 'read'
  if (/^(Grep|Glob|WebSearch)$/.test(t)) return 'search'
  if (/^Web/.test(t)) return 'web'
  if (/^(Agent|Task|SendMessage)$/.test(t)) return 'team'
  return 'other'
}

// The face says how it is going; the screen says what kind of work it is.
function mood(a: Agent, now: number): Mood {
  switch (a.status) {
    case 'failed':
    case 'killed':
      return 'error'
    case 'stopped':
      return 'sad'
    case 'done':
      return now - a.at < 8000 ? 'happy' : 'sleepy'
    case 'idle':
      return 'sleepy'
    case 'pending':
      return 'surprised'
    case 'waiting':
      return 'thinking'
  }
  if (now - a.errAt < 8000) return 'sad'
  // A helper that has made no move for a minute looks stuck, not just thoughtful.
  if (a.role !== 'main' && now - a.at > STUCK_MS) return 'stuck'
  // Each kind of work gives a different face: curious when reading, intent when writing, wary when running, upbeat on the web or with the team.
  if (a.busy > 0) {
    const k = kind(a.tool)
    return k === 'read' || k === 'search' ? 'thinking' : k === 'web' || k === 'team' ? 'happy' : k === 'run' ? 'surprised' : 'focused'
  }
  if (now - a.at > 15000) return 'thinking'
  return 'neutral'
}

const DONE: Partial<Record<Kind, string>> = { read: 'Aha, got it!', edit: 'Nailed it!', run: 'It runs, phew!', search: 'Found a clue!', web: 'Ooh, found it!', team: 'Passed it on!' }

function bubbleText(a: Agent, m: Mood, now: number): string {
  if (m === 'sleepy') return a.status === 'idle' ? 'Tea break' : 'Clocked off'
  if (m === 'stuck') return `Send help ${ago(now - a.at)}`.trim()
  if (m === 'happy' && a.status !== 'running') return DONE[kind(a.tool)] ?? 'Ta-da!'
  if (m === 'error') return kind(a.tool) === 'run' ? 'Oh no, boom' : 'Yikes'
  if (a.status === 'stopped') return 'Pens down'
  if (m === 'sad') return 'Oof, again'
  if (a.status === 'waiting') return 'Your move?'
  if (a.status === 'pending') return 'Hi, I’m new!'
  if (a.busy === 0 && now - a.at > 15000) return 'Overthinking…'
  return a.say || 'Busy bee'
}

function ago(ms: number): string {
  const s = Math.floor(ms / 1000)
  if (s < 10) return ''
  if (s < 60) return `${Math.floor(s / 10) * 10}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  return `${Math.floor(s / 3600)}h`
}

function chipText(a: Agent, now: number): string {
  const name = (a.role === 'main' ? '★ ' : '') + short(a.name, 8)
  if (a.status === 'done') return name + ' ✓'
  if (ENDED.has(a.status) || a.status === 'idle') return name
  const t = ago(now - a.start)
  return t ? `${name} ${t}` : name
}

const EMOJI: Record<Mood, string> = {
  neutral: '(o_o)',
  happy: '(^_^)',
  focused: '(>_<)',
  thinking: '(o_O)?',
  sad: '(T_T)',
  error: '(x_x)',
  surprised: '(O_O)',
  sleepy: '(-.-)zz',
  stuck: '(-_-;)',
}

const SKIN = '#f2c9a0'
const EYE = '#2a2a2a'
const BROWN = '#3a2a1a'
const HAIRS = ['#3a2a1a', '#6b3a1a', '#222222', '#b5462b', '#8a5a8a', '#2f6f5e', '#e0b84a', '#5a5f6b']
const SHIRT: Record<Role, string> = { main: '#5b8def', sub: '#a98bea', mate: '#3fbf85' }
const TOOLC: Record<Kind, string> = {
  edit: '#6bd68a',
  run: '#ffb347',
  read: '#4aa8ff',
  search: '#4fd1c5',
  web: '#ff8fc8',
  think: '#ffe45c',
  team: '#b48bff',
  other: '#9adfe0',
  none: '#2a3550',
}
const KEY: Kind[] = ['edit', 'run', 'read', 'search', 'web', 'think', 'team']
// Plain-language legend words for each kind of work.
const KEYWORD: Record<string, string> = { edit: 'write', run: 'build', read: 'read', search: 'research', web: 'web', think: 'overthink', team: 'help' }
const REP = '#b0763f'
const CHAT = '#1f9d63'
const GOLD = '#ffd84d'

// Themed parts take a class so one stylesheet repaints them in dark mode.
const STYLE =
  '<style>' +
  GEIST_FACE +
  '.bg{fill:#ffffff}.f1{fill:#f8e5ca}.f2{fill:#f4dbb9}.wl,.wr{fill:#cfeae2}.bs{fill:#b4d6ce}' +
  '.t{stroke-width:.8}.t.f1{stroke:#f8e5ca}.t.f2{stroke:#f4dbb9}.t.wl,.t.wr{stroke:#cfeae2}' +
  '.wn{fill:#a9d6f2}.bd{fill:#ffffff}.el{fill:#c9a97e}.er{fill:#b8956a}.ch{fill:#fffaf0}.ct{fill:#5a4630}.ink{fill:#3a2a1a}' +
  '@media (prefers-color-scheme:dark){' +
  '.bg{fill:#1d2030}.f1{fill:#6c687c}.f2{fill:#666376}.wl{fill:#61747c}.wr{fill:#677d84}.bs{fill:#596a6f}' +
  '.t.f1{stroke:#6c687c}.t.f2{stroke:#666376}.t.wl{stroke:#61747c}.t.wr{stroke:#677d84}' +
  '.wn{fill:#4d7395}.bd{fill:#d9e1ec}.el{fill:#29253d}.er{fill:#221f33}.ch{fill:#2a2d40}.ct{fill:#efe4d2}.ink{fill:#efe4d2}}' +
  '</style>'

const SPRITE = ['..hhhh..', '.hhhhhh.', '.ssssss.', '.ssssss.', '.ssssss.', '..bbbb..', '.bbbbbb.', 'sbbbbbbs', '..bbbb..']

// Severance staff, kept cute: a hair colour, a few extra pixels ([col, row, colour]) and sometimes a suit.
const SMILE: [number, number][] = [[3, 4], [4, 4]]
const LOOK: Record<string, { hair?: string; shirt?: string; extra?: [number, number, string][]; smile?: boolean }> = {
  Zara: { hair: '#7a4a22', shirt: '#2f3e5c', smile: true, extra: [[3, 5, '#ffffff'], [4, 5, '#ffffff'], [3, 6, '#e0b84a'], [4, 6, '#e0b84a'], [1, 1, '#7a4a22']] },
  Kofi: { hair: '#9a7a46', extra: [[1, 1, '#9a7a46'], [6, 1, '#9a7a46']] },
  Mina: { hair: '#2a1a14', extra: [[0, 2, '#2a1a14'], [0, 3, '#2a1a14'], [7, 2, '#2a1a14'], [7, 3, '#2a1a14']] },
  Sven: { hair: '#a8a8b4', extra: [[1, 2, '#a8a8b4'], [6, 2, '#a8a8b4']] },
  Ravi: { hair: '#c4572f', extra: [[1, 0, '#c4572f'], [6, 0, '#c4572f'], [3, -1, '#c4572f']] },
  Olga: { hair: '#ececf2', extra: [[1, 3, '#555566'], [3, 3, '#555566'], [4, 3, '#555566'], [6, 3, '#555566']] },
}

// Face pixels per mood on the sprite grid, [col, row]. Rows 2 to 4 are the face.
const FACES: Record<Mood, { dark: [number, number][]; pink?: [number, number][]; blue?: [number, number][] }> = {
  neutral: { dark: [[2, 3], [5, 3]] },
  happy: { dark: [[2, 3], [5, 3], [3, 4], [4, 4]], pink: [[1, 4], [6, 4]] },
  focused: { dark: [[1, 2], [2, 2], [5, 2], [6, 2], [2, 3], [5, 3]] },
  thinking: { dark: [[2, 2], [5, 2], [5, 4]] },
  sad: { dark: [[2, 3], [5, 3]], blue: [[2, 4]] },
  error: { dark: [[3, 2], [4, 2], [2, 3], [5, 3], [2, 4], [3, 4], [4, 4], [5, 4]] },
  surprised: { dark: [[2, 2], [2, 3], [5, 2], [5, 3], [3, 4], [4, 4]] },
  sleepy: { dark: [[1, 3], [2, 3], [5, 3], [6, 3]] },
  stuck: { dark: [[2, 3], [5, 3], [3, 4], [4, 4]], blue: [[6, 2]] },
}

// A small symbol beside the head, so the mood reads at a glance.
const EMOTE: Record<Mood, [string, string] | undefined> = {
  neutral: undefined,
  focused: undefined,
  happy: ['♪', '#e0457b'],
  thinking: ['?', '#9a6400'],
  surprised: ['!', '#e0457b'],
  sad: ['…', '#2f62bd'],
  error: ['!!', '#c42f2f'],
  sleepy: ['z', '#7a7ad0'],
  stuck: ['?!', '#9a6400'],
}

// Comic lettering for the speech bubbles only, falling back through common comic faces.
const FONT = "'Comic Sans MS','Comic Neue','Chalkboard SE',cursive"
const BUBBLE_MAX = 11
const W = 480
const OX = 240
const OY = 92
const TW = 92
const TH = 46
const N = 5
const WALL = 78
const SCENE_H = 362
// Tiles for everyone but the lead, who sits in the back corner. Found by search:
// with the bubble to the right of each head, no bubble lands on a neighbour.
const SLOTS: [number, number][] = [[2, 1], [1, 3], [3, 0], [0, 4], [4, 3], [3, 4]]

type Pt = [number, number]

function pt(x: number, y: number): Pt {
  return [OX + ((x - y) * TW) / 2, OY + ((x + y) * TH) / 2]
}

// A fill starting with '.' is a theme class; anything else is a fixed colour.
function paint(fill: string): string {
  return fill.startsWith('.') ? `class="${fill.slice(1)}"` : `fill="${fill}"`
}

function poly(ps: Pt[], fill: string): string {
  return `<polygon points="${ps.map(p => `${r1(p[0])},${r1(p[1])}`).join(' ')}" ${paint(fill)}/>`
}

function block(cx: number, cy: number, w: number, h: number, d: number, top: string, left: string, right: string): string {
  return (
    poly([[cx, cy - h / 2], [cx + w / 2, cy], [cx, cy + h / 2], [cx - w / 2, cy]], top) +
    poly([[cx - w / 2, cy], [cx, cy + h / 2], [cx, cy + h / 2 + d], [cx - w / 2, cy + d]], left) +
    poly([[cx + w / 2, cy], [cx, cy + h / 2], [cx, cy + h / 2 + d], [cx + w / 2, cy + d]], right)
  )
}

function wallPanel(side: 'l' | 'r', t0: number, t1: number, v0: number, v1: number, fill: string): string {
  const at = (t: number): Pt => (side === 'r' ? pt(N * t, 0) : pt(0, N * t))
  const a = at(t0)
  const b = at(t1)
  return poly([[a[0], a[1] - v0], [b[0], b[1] - v0], [b[0], b[1] - v1], [a[0], a[1] - v1]], fill)
}

// The room never changes, so it is drawn once and reused on every frame.
let ROOM = ''
function room(): string {
  if (ROOM) return ROOM
  let o =
    wallPanel('l', 0, 1, 0, WALL, '.wl') +
    wallPanel('r', 0, 1, 0, WALL, '.wr') +
    wallPanel('l', 0, 1, 0, 6, '.bs') +
    wallPanel('r', 0, 1, 0, 6, '.bs') +
    wallPanel('l', 0.2, 0.45, 28, 62, '.wn') +
    wallPanel('r', 0.2, 0.4, 28, 62, '.wn') +
    wallPanel('r', 0.5, 0.85, 26, 60, '.bd') +
    wallPanel('r', 0.55, 0.62, 46, 56, GOLD) +
    wallPanel('r', 0.67, 0.74, 36, 46, '#ff8fa8')
  for (let x = 0; x < N; x++)
    for (let y = 0; y < N; y++)
      o += poly([pt(x, y), pt(x + 1, y), pt(x + 1, y + 1), pt(x, y + 1)], (x + y) % 2 ? '.f1' : '.f2')
  const L = pt(0, N)
  const B = pt(N, N)
  const R = pt(N, 0)
  o += poly([L, B, [B[0], B[1] + 10], [L[0], L[1] + 10]], '.el')
  o += poly([R, B, [B[0], B[1] + 10], [R[0], R[1] + 10]], '.er')
  ROOM = o
  return o
}

// Pixels are merged into one path per colour, run by run along each row.
type Pose = 'cheer' | 'smoke' | 'hand' | undefined
function person(cx: number, by: number, i: number, a: Agent, m: Mood, fs: number, pose?: Pose): string {
  const s = 2.6
  const x0 = cx - 4 * s
  const y0 = by - SPRITE.length * s
  const lk = LOOK[a.name]
  const hair = lk?.hair ?? (HAIRS[i % HAIRS.length] as string)
  const grid = SPRITE.map(row =>
    [...row].map(ch => (ch === '.' ? '' : ch === 'h' ? hair : ch === 's' ? SKIN : lk?.shirt ?? SHIRT[a.role])),
  )
  const f = FACES[m]
  const set = (ps: [number, number][] | undefined, col: string) => {
    for (const [c, r] of ps ?? []) (grid[r] as string[])[c] = col
  }
  const cute = m === 'neutral' || m === 'focused' || m === 'thinking' || m === 'sleepy'
  set(f.pink ?? (cute ? [[1, 4], [6, 4]] : undefined), '#ff9a9a')
  if (lk?.smile && (m === 'neutral' || m === 'focused' || m === 'thinking')) set(SMILE, EYE)
  for (const [c, r, col] of lk?.extra ?? []) if (r >= 0 && grid[r]) (grid[r] as string[])[c] = col
  set(f.blue, '#6ec1ff')
  set(f.dark, EYE)
  const sh = lk?.shirt ?? SHIRT[a.role]
  const arm = (c: number, up: boolean) => {
    if (up) {
      ;(grid[5] as string[])[c] = SKIN
      ;(grid[6] as string[])[c] = SKIN
      ;(grid[7] as string[])[c] = sh
    }
  }
  if (pose === 'cheer') {
    arm(0, true)
    arm(7, true)
  } else if (pose === 'hand') arm(7, true)
  const runs = new Map<string, string>()
  grid.forEach((row, r) => {
    let c = 0
    while (c < row.length) {
      const col = row[c] as string
      let e = c + 1
      while (e < row.length && row[e] === col) e++
      if (col) runs.set(col, (runs.get(col) ?? '') + `M${r1(x0 + c * s)} ${r1(y0 + r * s)}h${r1((e - c) * s)}v${s}h${r1(-(e - c) * s)}z`)
      c = e
    }
  })
  let o = ''
  for (const [col, d] of runs) o += `<path d="${d}" fill="${col}"/>`
  const em = EMOTE[m]
  if (em) {
    const tx = `<text x="${r1(cx - 17)}" y="${r1(y0 + 4 * s)}" text-anchor="middle" style="font:bold ${r1(fs * 1.3)}px ${GEIST};fill:${em[1]}">${em[0]}</text>`
    // Sleepers' z drifts up and fades, over and over.
    o += m === 'sleepy'
      ? `<g>${tx}<animateTransform attributeName="transform" type="translate" values="0 0;3 -8" dur="2.2s" repeatCount="indefinite"/><animate attributeName="opacity" values="1;0" dur="2.2s" repeatCount="indefinite"/></g>`
      : tx
  }
  if (m === 'stuck')
    o += `<rect x="${r1(x0 + 7.4 * s)}" y="${r1(y0 + 1 * s)}" width="2" height="3" fill="#6ec1ff" opacity="0"><animate attributeName="y" values="${r1(y0 + 1 * s)};${r1(y0 + 1 * s + 12)}" dur="1.1s" repeatCount="indefinite"/><animate attributeName="opacity" values="1;0" dur="1.1s" repeatCount="indefinite"/></rect>`
  if (pose === 'smoke') {
    const gx = x0 + 6.4 * s
    const gy = y0 + 4.2 * s
    o += `<rect x="${r1(gx)}" y="${r1(gy)}" width="6" height="1.8" fill="#ffffff" stroke="#999" stroke-width=".4"/><rect x="${r1(gx + 6)}" y="${r1(gy)}" width="2" height="1.8" fill="#ff5a1f"><animate attributeName="fill" values="#ff5a1f;#ffb347;#ff5a1f" dur=".7s" repeatCount="indefinite"/></rect>`
    for (let k = 0; k < 3; k++)
      o += `<circle cx="${r1(gx + 8)}" cy="${r1(gy)}" r="1.8" fill="#d6d6df" opacity="0"><animate attributeName="cy" values="${r1(gy)};${r1(gy - 16)}" dur="1.5s" begin="${-k * 0.5}s" repeatCount="indefinite"/><animate attributeName="cx" values="${r1(gx + 8)};${r1(gx + 13)}" dur="1.5s" begin="${-k * 0.5}s" repeatCount="indefinite"/><animate attributeName="opacity" values="0.9;0" dur="1.5s" begin="${-k * 0.5}s" repeatCount="indefinite"/><animate attributeName="r" values="1.4;3.2" dur="1.5s" begin="${-k * 0.5}s" repeatCount="indefinite"/></circle>`
  }
  return m === 'sleepy' ? `<g opacity="0.8">${o}</g>` : o
}

// Rough advance widths for comic lettering, in ems, so boxes hug their text.
function textW(s: string, fs: number, bold = true): number {
  let w = 0
  for (const ch of s)
    w += /[il.,'!|:;]/.test(ch) ? 0.3 : /[mwMW]/.test(ch) ? 0.85 : /[A-Z★✓]/.test(ch) ? 0.68 : ch === ' ' ? 0.32 : 0.56
  return w * fs * (bold ? 1.04 : 1)
}

type Box = { x: number; y: number; w: number; h: number }

// Bubbles sit to the right of their owner; one that would leave the room or cover
// a bubble already placed slides left, then climbs, and its tail stretches to follow.
function bubble(cx: number, ty: number, txt: string, fs: number, placed: Box[], limit = W): string {
  const w = textW(txt, fs) + 14
  const h = fs + 9
  const r = h / 2 - 1
  const x = Math.max(2, Math.min(limit - 2 - w, cx - w / 2))
  let y = ty - 24 - h
  const hit = (b: Box) => x < b.x + b.w + 3 && b.x < x + w + 3 && y < b.y + b.h + 2 && b.y < y + h + 2
  for (let n = 0; n < 6 && placed.some(hit); n++) y -= h + 3
  placed.push({ x, y, w, h })
  const tx = cx
  const b1 = Math.min(x + w - r, Math.max(x + r + 10, cx + 5))
  const b0 = b1 - 10
  const tyy = ty - 18
  const d =
    `M${r1(x + r)},${r1(y)} H${r1(x + w - r)} Q${r1(x + w)},${r1(y)} ${r1(x + w)},${r1(y + r)} V${r1(y + h - r)} ` +
    `Q${r1(x + w)},${r1(y + h)} ${r1(x + w - r)},${r1(y + h)} H${r1(b1)} L${r1(tx)},${r1(tyy)} L${r1(b0)},${r1(y + h)} ` +
    `H${r1(x + r)} Q${r1(x)},${r1(y + h)} ${r1(x)},${r1(y + h - r)} V${r1(y + r)} Q${r1(x)},${r1(y)} ${r1(x + r)},${r1(y)} Z`
  return (
    `<path d="${d}" fill="#ffffff" stroke="${BROWN}" stroke-width="1.5" stroke-linejoin="round" shape-rendering="geometricPrecision"/>` +
    `<text x="${r1(x + w / 2)}" y="${r1(y + h / 2 + fs * 0.36)}" text-anchor="middle" style="font:bold ${r1(fs)}px ${FONT};fill:${BROWN}">${esc(txt)}</text>`
  )
}

function chip(cx: number, y: number, txt: string, fs: number, lead: boolean): string {
  const w = textW(txt, fs, false) + 10
  const h = fs + 4
  return (
    `<rect x="${r1(cx - w / 2)}" y="${y}" width="${r1(w)}" height="${r1(h)}" ${lead ? `fill="${GOLD}"` : 'class="ch"'}/>` +
    `<text x="${cx}" y="${r1(y + h - 4)}" text-anchor="middle" ${lead ? `fill="${BROWN}"` : 'class="ct"'} style="font:${r1(fs)}px ${GEIST}">${esc(txt)}</text>`
  )
}

function screen(a: Agent, m: Mood): string {
  if (m === 'error' || m === 'sad') return '#ff6b6b'
  // Stuck, or quiet for a while mid-task: overthinking.
  if (a.status === 'running' && (m === 'stuck' || (m === 'thinking' && a.busy === 0))) return TOOLC.think
  if (m === 'sleepy' || m === 'happy' || ENDED.has(a.status)) return TOOLC.none
  return TOOLC[kind(a.tool)]
}

const r3 = (n: number) => Math.round(n * 1000) / 1000
// A timeline plays from its start however late the frame is drawn: a negative begin fast-forwards it.
function tl(frames: [number, string][], total: number, t: number): string {
  const vals = frames.map(f => f[1]).join(';')
  const times = frames.map(f => r3(f[0] / total)).join(';')
  return `values="${vals}" keyTimes="${times}" dur="${total}s" begin="${r3(-t / 1000)}s" fill="freeze"`
}

const T_EXIT = 5.0
const T_ARRIVE = 2.8
const DOOR_DX = -32
const smoker = (n: string) => [...n].reduce((s, c) => s + c.charCodeAt(0), 0) % 3 === 0

type Phase = 'none' | 'exit' | 'arrive' | 'gone'
// A helper that finishes celebrates and walks out; a new one walks in. Only the strip plays this.
function phase(a: Agent, now: number): Phase {
  if (a.role === 'main') return 'none'
  if (a.status === 'done') return now - a.at >= T_EXIT * 1000 ? 'gone' : 'exit'
  if (!ENDED.has(a.status) && a.status !== 'idle' && now - a.start < T_ARRIVE * 1000) return 'arrive'
  return 'none'
}

function door(x: number, by: number, frames: [number, string][], total: number, t: number, sign: boolean): string {
  return (
    `<g transform="translate(${r1(x)} ${r1(by)})"><g transform="scale(1 0)"><animateTransform attributeName="transform" type="scale" ${tl(frames, total, t)}/>` +
    `<rect x="-8" y="-28" width="16" height="28" fill="#6b4a2b" stroke="${BROWN}" stroke-width="1"/>` +
    `<rect x="-6" y="-26" width="12" height="26" fill="#a97a49"/>` +
    `<rect x="-6" y="-26" width="12" height="3" fill="#c79a63"/>` +
    `<circle cx="3.5" cy="-13" r="1.3" fill="${GOLD}"/>` +
    (sign ? `<rect x="-5" y="-33" width="10" height="4" fill="#1f9d63" stroke="${BROWN}" stroke-width=".8"/>` : '') +
    `</g></g>`
  )
}

const CONFETTI = ['#e0457b', '#ffd84d', '#4aa8ff', '#6bd68a', '#b48bff', '#ff8a3d']
function confetti(px: number, by: number, t: number): string {
  let o = ''
  for (let k = 0; k < 9; k++) {
    const x = px - 15 + ((k * 37) % 31)
    const d = 0.9 + (k % 3) * 0.2
    const begin = r3(-(t / 1000) + k * 0.13)
    o +=
      `<rect x="${r1(x)}" y="${r1(by - 38)}" width="2.4" height="2.4" fill="${CONFETTI[k % CONFETTI.length]}" opacity="0">` +
      `<animate attributeName="y" values="${r1(by - 38)};${r1(by - 6)}" dur="${d}s" begin="${begin}s" repeatCount="3"/>` +
      `<animate attributeName="opacity" values="1;1;0" dur="${d}s" begin="${begin}s" repeatCount="3"/></rect>`
  }
  return o
}

function station(i: number, cx: number, cy: number, a: Agent, now: number, fs: number, fx = false): string {
  const m = mood(a, now)
  const ty = cy - 7
  const dw = 48
  const px = cx - 11
  const by = ty + 2
  const ph = fx ? phase(a, now) : 'none'
  const sm = smoker(a.name)
  const flick =
    m === 'error' ? '<animate attributeName="fill" values="#ff6b6b;#7a2a2a;#ff6b6b" dur="0.5s" repeatCount="6"/>' : ''
  const desk =
    block(cx, ty, dw, dw / 2, 10, '#d99a66', '#b97b49', '#a06a3b') +
    `<rect x="${cx + 6}" y="${ty - 15}" width="12" height="9" fill="#222222"/>` +
    `<rect x="${cx + 7.5}" y="${ty - 13.5}" width="9" height="6" fill="${screen(a, m)}">${flick}</rect>` +
    `<rect x="${cx + 10.5}" y="${ty - 6}" width="3" height="2" fill="#222222"/>` +
    chip(cx, ty + 22, chipText(a, now), fs * 0.95, a.role === 'main')
  const pose: Pose = m === 'happy' && a.status === 'done' && !sm ? 'cheer' : sm && a.status === 'done' ? 'smoke' : a.status === 'waiting' ? 'hand' : undefined
  let who = ''
  let front = ''
  let back = ''
  let deskG = desk
  if (ph === 'exit') {
    const t = Math.max(0, now - a.at)
    const T = T_EXIT
    const hops: [number, string][] = [[0, '0 0']]
    if (!sm) for (let k = 0; k < 4; k++) hops.push([0.3 + k * 0.7, '0 -4'], [0.6 + k * 0.7, '0 0'])
    hops.push([3.6, '0 0'], [3.85, `${DOOR_DX / 4} -1.5`], [4.1, `${DOOR_DX / 2} 0`], [4.35, `${(DOOR_DX * 3) / 4} -1.5`], [4.6, `${DOOR_DX} 0`], [T, `${DOOR_DX} 0`])
    back = door(px + DOOR_DX, by, [[0, '1 0'], [2.8, '1 0'], [3.6, '1 1'], [4.3, '1 1'], [4.9, '1 0'], [T, '1 0']], T, t, true)
    const walker = person(px, by, i, a, m, fs, sm ? 'smoke' : undefined)
    const cheer = person(px, by, i, a, m, fs, 'cheer')
    who =
      `<g><animateTransform attributeName="transform" type="translate" ${tl(hops, T, t)}/>` +
      `<animate attributeName="opacity" ${tl([[0, '1'], [4.4, '1'], [4.8, '0'], [T, '0']], T, t)}/>` +
      (sm
        ? walker
        : `<g><animate attributeName="opacity" calcMode="discrete" ${tl([[0, '1'], [2.8, '0'], [T, '0']], T, t)}/>${cheer}</g>` +
          `<g opacity="0"><animate attributeName="opacity" calcMode="discrete" ${tl([[0, '0'], [2.8, '1'], [T, '1']], T, t)}/>${walker}</g>`) +
      `</g>`
    if (!sm) front = confetti(px, by, t)
    deskG = `<g><animate attributeName="opacity" ${tl([[0, '1'], [4.5, '1'], [T, '0']], T, t)}/>${desk}</g>`
  } else if (ph === 'arrive') {
    const t = Math.max(0, now - a.start)
    const T = T_ARRIVE
    back = door(px + DOOR_DX, by, [[0, '1 0'], [0.6, '1 1'], [1.9, '1 1'], [2.6, '1 0'], [T, '1 0']], T, t, false)
    const mv: [number, string][] = [[0, `${DOOR_DX} 0`], [0.7, `${DOOR_DX} 0`], [0.95, `${(DOOR_DX * 3) / 4} -1.5`], [1.2, `${DOOR_DX / 2} 0`], [1.45, `${DOOR_DX / 4} -1.5`], [1.7, '0 0'], [T, '0 0']]
    who =
      `<g opacity="0"><animateTransform attributeName="transform" type="translate" ${tl(mv, T, t)}/>` +
      `<animate attributeName="opacity" ${tl([[0, '0'], [0.7, '0'], [0.8, '1'], [T, '1']], T, t)}/>` +
      person(px, by, i, a, m, fs) +
      `</g>`
  } else {
    const inner = person(px, by, i, a, m, fs, pose)
    if (m === 'error')
      who = `<g><animateTransform attributeName="transform" type="translate" values="0 0;-1.2 0;1.2 0;0 0" dur="0.22s" repeatCount="10"/>${inner}</g>`
    else if (m === 'focused' && a.busy > 0)
      who = `<g><animateTransform attributeName="transform" type="translate" values="0 0;0 -1;0 0" dur="0.5s" repeatCount="indefinite"/>${inner}</g>`
    else if (m === 'sad') who = `<g transform="translate(0 1.5)">${inner}</g>`
    else who = inner
  }
  return `<g><title>${esc(a.name)}: ${esc(a.task)}</title>${back}${who}${deskG}${front}</g>`
}

type Spot = { a: Agent; cx: number; cy: number; g: number; i: number }

// Who is drawn first when seats run out: live work before finished work, then longest running.
function rank(a: Agent): number {
  return a.role === 'main' ? 0 : ENDED.has(a.status) || a.status === 'idle' ? 2 : 1
}

function ordered(): Agent[] {
  return [...roster.values()].sort((p, q) => rank(p) - rank(q) || p.start - q.start)
}

function layout(): { spots: Spot[]; extra: number } {
  const lead = roster.get('main') as Agent
  const others = ordered().filter(a => a.id !== 'main')
  const shown = others.slice(0, SLOTS.length)
  const at = (a: Agent, x: number, y: number, i: number): Spot => {
    const c = pt(x + 0.5, y + 0.5)
    return { a, cx: c[0], cy: c[1], g: x + y, i }
  }
  const spots = [at(lead, 0, 0, 0)]
  shown.forEach((a, n) => {
    const [x, y] = SLOTS[n] as [number, number]
    spots.push(at(a, x, y, n + 1))
  })
  return { spots, extra: others.length - shown.length }
}

function edgeLine(p: Pt, q: Pt, col: string, dash: boolean, both: boolean, hot: boolean, faint = false): string {
  const dx = q[0] - p[0]
  const dy = q[1] - p[1]
  const len = Math.hypot(dx, dy) || 1
  const k = 30
  const ux = dx / len
  const uy = dy / len
  const anim = hot
    ? '<animate attributeName="stroke-dashoffset" values="0;-18" dur="0.8s" repeatCount="indefinite"/>'
    : ''
  return (
    `<line x1="${r1(p[0] + ux * k)}" y1="${r1(p[1] + uy * k)}" x2="${r1(q[0] - ux * k)}" y2="${r1(q[1] - uy * k)}" ` +
    `stroke="${col}" stroke-width="${hot ? 3 : faint ? 1.5 : 2}" ${faint && !hot ? 'stroke-opacity="0.5" ' : ''}` +
    `${dash || hot ? 'stroke-dasharray="5 4" ' : ''}` +
    `marker-end="url(#ao)" ${both ? 'marker-start="url(#ao)"' : ''}>${anim}</line>`
  )
}

function talked(a: Agent, b: Agent | undefined, now: number): boolean {
  const is = (who: string, x: Agent) => who === x.id || who === x.name
  return msgs.some(
    m =>
      now - m.at < 10000 &&
      (b ? (is(m.from, a) && is(m.to, b)) || (is(m.from, b) && is(m.to, a)) : is(m.from, a) || is(m.to, a)),
  )
}

// A little letter that travels up the reporting line when a helper hands its work in.
function envelope(p: Pt, q: Pt): string {
  const dx = q[0] - p[0]
  const dy = q[1] - p[1]
  const len = Math.hypot(dx, dy) || 1
  const k = 30
  const x1 = r1(p[0] + (dx / len) * k)
  const y1 = r1(p[1] + (dy / len) * k)
  const x2 = r1(q[0] - (dx / len) * k)
  const y2 = r1(q[1] - (dy / len) * k)
  return (
    `<g><rect x="-7" y="-5" width="14" height="10" fill="#ffffff" stroke="${BROWN}" stroke-width="1.5"/>` +
    `<path d="M-7 -5L0 1L7 -5" fill="none" stroke="${BROWN}" stroke-width="1.5"/>` +
    `<animateMotion dur="1.2s" repeatCount="indefinite" path="M${x1},${y1} L${x2},${y2}"/></g>`
  )
}

// Reporting lines (subagents up to whoever briefed them) and chat lines (teammates).
function links(spots: Spot[], now: number): string {
  const byId = new Map(spots.map(s => [s.a.id, s]))
  const lead = spots[0] as Spot
  const mid = (s: Spot): Pt => [s.cx, s.cy]
  const mates = spots.filter(s => s.a.role === 'mate')
  let lines = ''
  for (let x = 0; x < mates.length; x++)
    for (let y = x + 1; y < mates.length; y++) {
      const p = mates[x] as Spot
      const q = mates[y] as Spot
      lines += edgeLine(mid(p), mid(q), CHAT, false, true, talked(p.a, q.a, now), true)
    }
  for (const s of spots) {
    if (s.a.id === 'main') continue
    if (s.a.role === 'sub') {
      const par = (s.a.parent && byId.get(s.a.parent)) || lead
      const hot = reports.some(r => r.from === s.a.id && now - r.at < FLASH_MS)
      lines += edgeLine(mid(s), mid(par), REP, true, false, hot)
      if (hot) lines += envelope(mid(s), mid(par))
    } else {
      lines += edgeLine(mid(lead), mid(s), CHAT, false, true, talked(s.a, undefined, now))
    }
  }
  return lines
}

// Rounded corners along a polyline, so the cables read as wires, not rulers.
function wire(pts: Pt[], r = 5): string {
  let d = `M${r1(pts[0]![0])},${r1(pts[0]![1])}`
  for (let k = 1; k < pts.length - 1; k++) {
    const p = pts[k - 1] as Pt
    const c = pts[k] as Pt
    const n = pts[k + 1] as Pt
    const l1 = Math.hypot(c[0] - p[0], c[1] - p[1]) || 1
    const l2 = Math.hypot(n[0] - c[0], n[1] - c[1]) || 1
    const a = Math.min(r, l1 / 2)
    const b = Math.min(r, l2 / 2)
    d += ` L${r1(c[0] - ((c[0] - p[0]) / l1) * a)},${r1(c[1] - ((c[1] - p[1]) / l1) * a)} Q${r1(c[0])},${r1(c[1])} ${r1(c[0] + ((n[0] - c[0]) / l2) * b)},${r1(c[1] + ((n[1] - c[1]) / l2) * b)}`
  }
  const e = pts[pts.length - 1] as Pt
  return d + ` L${r1(e[0])},${r1(e[1])}`
}

// The strip's links run as cables under the desks: out the desk's right side, down to a rail below
// the name tags, along it, then up into the other desk. Reports-to and chats keep to their own rail.
const RAIL_REP = 94
const RAIL_CHAT = 98
function cable(from: Spot, to: Spot, col: string, dash: boolean, both: boolean, hot: boolean, faint: boolean): { d: string; svg: string } {
  const lane = col === REP ? 42 : 54
  const rail = col === REP ? RAIL_REP : RAIL_CHAT
  const ty = from.cy - 7
  const ky = to.cy - 7
  const d = wire([
    [from.cx + 25, ty + 5],
    [from.cx + lane, ty + 5],
    [from.cx + lane, rail],
    [to.cx + lane, rail],
    [to.cx + lane, ky + 5],
    [to.cx + 26, ky + 5],
  ])
  const anim = hot ? '<animate attributeName="stroke-dashoffset" values="0;-18" dur="0.8s" repeatCount="indefinite"/>' : ''
  const svg =
    `<path d="${d}" fill="none" stroke="${col}" stroke-width="${hot ? 3 : faint ? 1.5 : 2}" ${faint && !hot ? 'stroke-opacity="0.5" ' : ''}` +
    `${dash || hot ? 'stroke-dasharray="5 4" ' : ''}marker-end="url(#ao)" ${both ? 'marker-start="url(#ao)"' : ''} shape-rendering="geometricPrecision">${anim}</path>`
  return { d, svg }
}

function bus(spots: Spot[], now: number): string {
  const byId = new Map(spots.map(s => [s.a.id, s]))
  const lead = spots[0] as Spot
  const mates = spots.filter(s => s.a.role === 'mate')
  let lines = ''
  for (let x = 0; x < mates.length; x++)
    for (let y = x + 1; y < mates.length; y++) {
      const p = mates[x] as Spot
      const q = mates[y] as Spot
      lines += cable(p, q, CHAT, false, true, talked(p.a, q.a, now), true).svg
    }
  for (const s of spots) {
    if (s.a.id === 'main') continue
    if (s.a.role === 'sub') {
      const par = (s.a.parent && byId.get(s.a.parent)) || lead
      const hot = reports.some(r => r.from === s.a.id && now - r.at < FLASH_MS)
      const c = cable(s, par, REP, true, false, hot, false)
      lines += c.svg
      if (hot)
        lines +=
          `<g><rect x="-7" y="-5" width="14" height="10" fill="#ffffff" stroke="${BROWN}" stroke-width="1.5"/>` +
          `<path d="M-7 -5L0 1L7 -5" fill="none" stroke="${BROWN}" stroke-width="1.5"/>` +
          `<animateMotion dur="1.6s" repeatCount="indefinite" path="${c.d}"/></g>`
    } else {
      lines += cable(lead, s, CHAT, false, true, talked(s.a, undefined, now), false).svg
    }
  }
  return lines
}

// The band above the prompt is wide and short, so it gets a row of desks, not the
// corner room: the lettering stays near 12px at the width it is drawn.
const SW = 880
const SCENE = 100
// One text row above the room holds the legend, clear of the bubbles.
const LEGEND_ROW = 14
const SH = SCENE + LEGEND_ROW
const DROP = 0
function strip(now: number): { svg: string; extra: number } {
  const fs = 12
  const others = ordered().filter(a => a.id !== 'main' && phase(a, now) !== 'gone')
  const shown = others.slice(0, SLOTS.length)
  const extra = others.length - shown.length
  const seat = (a: Agent, n: number, i: number): Spot => ({ a, cx: 70 + n * 124, cy: 61, g: n, i })
  const spots = [seat(roster.get('main') as Agent, 0, 0), ...shown.map((a, n) => seat(a, n + 1, n + 1))]
  const body = spots.map(s => station(s.i, s.cx, s.cy, s.a, now, fs, true)).join('')
  const placed: Box[] = []
  const talk = [...spots]
    .filter(s => !(s.a.status === 'done' && s.a.role !== 'main' && now - s.a.at >= 3600))
    .sort((p, q) => q.cx - p.cx)
    .map(s => bubble(s.cx, s.cy - 7, short(bubbleText(s.a, mood(s.a, now), now), BUBBLE_MAX + 3), fs, placed, SW))
    .join('')
  // Wall and floor are isometric diamond tiles, staggered rows, clipped to their band.
  const tiles = (y0: number, y1: number, tw: number, th: number, a: string, b: string) => {
    let o = ''
    for (let r = 0, y = y0; y < y1 + th; r++, y += th / 2)
      for (let c = 0; c * tw - tw < SW; c++) {
        const x = c * tw + (r % 2 ? tw / 2 : 0)
        o += `<path class="t ${r % 2 ? b : a}" d="M${x} ${y - th / 2}L${x + tw / 2} ${y}L${x} ${y + th / 2}L${x - tw / 2} ${y}Z"/>`
      }
    return o
  }
  const floor =
    `<clipPath id="fc"><rect x="0" y="62" width="${SW}" height="${SCENE - 62}"/></clipPath><g clip-path="url(#fc)" shape-rendering="geometricPrecision">${tiles(62, SCENE, 48, 24, 'f1', 'f2')}</g>`
  const wall =
    `<clipPath id="wc"><rect x="0" y="22" width="${SW}" height="40"/></clipPath><g clip-path="url(#wc)" shape-rendering="geometricPrecision">${tiles(22, 62, 32, 16, 'wl', 'wr')}</g>`
  const ink = (x: number, y: number, t: string, anchor = 'start') =>
    `<text x="${x}" y="${y}" text-anchor="${anchor}" class="ink" style="font:${fs - 1}px ${GEIST}">${t}</text>`
  // The colour key sits right-aligned beside the line key, clear of the bubbles that grow from the left.
  const kw = textW('Now:', fs - 1, false) + 6 + KEY.reduce((s, kd) => s + 13 + textW(KEYWORD[kd] as string, fs - 1, false) + 10, 0)
  const k0 = SW - 300 - kw
  let key = ink(k0, 12, 'Now:')
  let kx = k0 + textW('Now:', fs - 1, false) + 6
  for (const kd of KEY) {
    key += `<circle cx="${r1(kx + 4.5)}" cy="8.5" r="4.5" fill="${TOOLC[kd]}" stroke="#222" stroke-width="1"/>` + ink(r1(kx + 13), 12, KEYWORD[kd] as string)
    kx += 13 + textW(KEYWORD[kd] as string, fs - 1, false) + 10
  }
  const ln = (x: number, col: string, dash: boolean, t: string) =>
    `<line x1="${x}" y1="8" x2="${x + 26}" y2="8" stroke="${col}" stroke-width="2"${dash ? ' stroke-dasharray="5 4"' : ''}/>` + ink(x + 32, 12, t)
  key += ln(SW - 285, REP, true, 'reports to') + ln(SW - 180, CHAT, false, 'chats')
  if (extra > 0) {
    const t = `+${extra} more`
    const w = textW(t, fs) + 14
    key +=
      `<rect x="${r1(SW - 12 - w)}" y="${SH - 24}" width="${r1(w)}" height="${fs + 8}" rx="4" fill="${GOLD}" stroke="${BROWN}" stroke-width="1.2"/>` +
      `<text x="${r1(SW - 12 - w / 2)}" y="${SH - 24 + fs + 1}" text-anchor="middle" style="font:bold ${fs}px ${GEIST};fill:${BROWN}">${t}</text>`
  }
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SW} ${SH}" width="${SW}" height="${SH}" shape-rendering="crispEdges">` +
    STYLE +
    `<defs><marker id="ao" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="4" markerHeight="4" orient="auto-start-reverse"><path d="M2 1L8 5L2 9" fill="none" stroke="context-stroke" stroke-width="1.8"/></marker></defs>` +
    `<rect width="${SW}" height="${SH}" class="bg"/>` +
    `<g transform="translate(0 ${LEGEND_ROW})">` +
    wall +
    floor +
    bus(spots, now) +
    body +
    talk +
    `</g>` +
    key +
    `</svg>`
  return { svg, extra }
}

/**
 * The office as one SVG. `width` is the width it will be drawn at: below the
 * 480 it is laid out for, lettering grows so it still reads at about 11px.
 */
function scene(now: number, width = W): { svg: string; extra: number } {
  const k = Math.max(1, Math.min(1.35, W / width))
  const fs = 11 * k
  const { spots, extra } = layout()
  const lines = links(spots, now)
  const body = [...spots]
    .sort((p, q) => p.g - q.g)
    .map(s => station(s.i, s.cx, s.cy, s.a, now, fs))
    .join('')
  const placed: Box[] = []
  const talk = [...spots]
    .sort((p, q) => q.cx - p.cx || p.cy - q.cy)
    .map(s => bubble(s.cx, s.cy - 7, short(bubbleText(s.a, mood(s.a, now), now), BUBBLE_MAX), fs, placed))
    .join('')
  // Line key in the empty top-right corner; screen key along the bottom.
  const lf = 10 * k
  const tr = (y: number, col: string, dash: boolean, label: string) =>
    `<line x1="${W - 112}" y1="${r1(y - lf * 0.35)}" x2="${W - 88}" y2="${r1(y - lf * 0.35)}" stroke="${col}" stroke-width="2"${dash ? ' stroke-dasharray="5 4"' : ''}/>` +
    `<text x="${W - 82}" y="${r1(y)}" class="ink" style="font:${r1(lf)}px ${GEIST}">${label}</text>`
  let legend = tr(16 + lf * 0.5, REP, true, 'reports to') + tr(16 + lf * 1.9, CHAT, false, 'chats')
  const ly = SCENE_H - 10
  let kx = 14
  legend += `<text x="${kx}" y="${r1(ly)}" class="ink" style="font:${r1(lf)}px ${GEIST}">Now:</text>`
  kx += textW('Now:', lf, false) + 6
  for (const kd of KEY) {
    legend += `<circle cx="${r1(kx + lf * 0.4)}" cy="${r1(ly - lf * 0.38)}" r="${r1(lf * 0.4)}" fill="${TOOLC[kd]}" stroke="#222" stroke-width="1"/>`
    legend += `<text x="${r1(kx + lf + 2)}" y="${r1(ly)}" class="ink" style="font:${r1(lf)}px ${GEIST}">${KEYWORD[kd]}</text>`
    kx += lf + 2 + textW(KEYWORD[kd] as string, lf, false) + 9
  }
  if (extra > 0) {
    const t = `+${extra} more`
    const w = textW(t, fs) + 14
    legend +=
      `<rect x="${r1(W - 12 - w)}" y="${r1(ly - fs - 2)}" width="${r1(w)}" height="${r1(fs + 7)}" rx="4" fill="${GOLD}" stroke="${BROWN}" stroke-width="1.2" shape-rendering="geometricPrecision"/>` +
      `<text x="${r1(W - 12 - w / 2)}" y="${r1(ly)}" text-anchor="middle" style="font:bold ${r1(fs)}px ${GEIST};fill:${BROWN}">${t}</text>`
  }
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${SCENE_H}" width="${W}" height="${SCENE_H}" shape-rendering="crispEdges">` +
    STYLE +
    `<defs><marker id="ao" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="4" markerHeight="4" orient="auto-start-reverse"><path d="M2 1L8 5L2 9" fill="none" stroke="context-stroke" stroke-width="1.8"/></marker></defs>` +
    `<rect width="${W}" height="${SCENE_H}" class="bg"/>` +
    room() +
    lines +
    body +
    talk +
    legend +
    `</svg>`
  return { svg, extra }
}

function alt(now: number): string {
  const rows = ordered()
  return `Office with ${rows.length} agents: ` + rows.map(a => `${a.name} ${mood(a, now)}, ${bubbleText(a, mood(a, now), now)}`).join('; ')
}

function sig(now: number): string {
  return (
    ordered()
      .map(
        a =>
          `${a.id}|${a.name}|${a.role}|${mood(a, now)}|${bubbleText(a, mood(a, now), now)}|${a.status}|${kind(a.tool)}|${chipText(a, now)}|${a.parent}|${a.task}|${a.calls}|${phase(a, now)}|${a.status === 'done' && now - a.at >= 3600 ? 'x' : ''}`,
      )
      .join(';') +
    '#' +
    msgs.filter(m => now - m.at < 10000).length +
    '#' +
    reports.filter(r => now - r.at < FLASH_MS).length
  )
}

// Redraws come at most every 400ms; a burst of tool calls folds into one frame.
let draw: (() => void) | undefined
let wait: ((ms: number, fn: () => void) => void) | undefined
let poll: { cancel(): void } | undefined
let lastDraw = 0
let queued = false
function redraw(): void {
  const s = sig(Date.now())
  if (s === lastSig || !draw) return
  lastSig = s
  const gap = 400 - (Date.now() - lastDraw)
  if (gap <= 0 || !wait) {
    lastDraw = Date.now()
    draw()
  } else if (!queued) {
    queued = true
    wait(gap, () => {
      queued = false
      lastDraw = Date.now()
      draw?.()
    })
  }
}

const ensure = (id: string): Agent => {
  let a = roster.get(id)
  if (!a) {
    a = mk(id)
    roster.set(id, a)
  }
  return a
}

export async function officeSessionStart($: any, e: any, next: any) {
  draw = () => void Promise.resolve($.ui.invalidate('ui.render')).catch(() => {})
  wait = (ms, fn) => void $.clock.after(ms, fn)
  try {
    await $.command.register({
      name: 'office',
      description: 'Open the agent office pane',
    })
  } catch {
    // already registered by an earlier session.start
  }
  void Promise.resolve($.ui.open({ id: PANE, title: 'Agent Office' })).catch(() => {})
  let tick = 0
  poll?.cancel()
  poll = $.clock.every(1500, () => {
    void (async () => {
      const now = Date.now()
      // Ask the engine for agents only while some are live or one was just briefed;
      // otherwise every fifth tick, to catch teammates started some other way.
      const live = [...roster.values()].some(a => a.id !== 'main' && !ENDED.has(a.status))
      if (live || now - lastSpawn < 15000 || tick++ % 5 === 0) {
        let list: AgentInfo[] = []
        try {
          list = await $.agent.list()
        } catch {
          list = []
        }
        const seen = new Set<string>(['main'])
        for (const i of list) {
          seen.add(i.id)
          const a = ensure(i.id)
          if (i.name) a.name = i.name
          a.type = i.type
          a.role = i.teammateId || i.type === 'teammate' ? 'mate' : 'sub'
          a.task = i.description || a.task
          a.parent = i.parentId
          const st = i.status === 'completed' ? 'done' : (i.status as string)
          if (a.status !== st) {
            if (st === 'done' && a.role === 'sub') reports.push({ from: i.id, at: now })
            if (st === 'running' && a.status !== 'waiting') a.start = now
            a.status = st
            a.at = now
          }
        }
        for (const [id, a] of roster)
          if (id !== 'main' && !seen.has(id) && now - a.at > 60000) roster.delete(id)
        while (reports.length && now - (reports[0] as { at: number }).at > 60000) reports.shift()
      }
      redraw()
    })()
  })
  return next(e)
}

export async function officeCommand($: any) {
  await $.ui.open({ id: PANE, title: 'Agent Office' })
  return { text: 'Agent Office opened.' }
}

export async function officePrompt($: any, e: any, next: any) {
  const a = ensure('main')
  const now = Date.now()
  a.status = 'running'
  a.tool = ''
  a.say = 'Ooh, a brief!'
  a.at = now
  a.start = now
  redraw()
  return next(e)
}

export async function officeToolCall($: any, e: any, next: any) {
  const x = e as unknown as Record<string, unknown>
  const id = typeof x.agentId === 'string' ? x.agentId : 'main'
  const a = ensure(id)
  const now = Date.now()
  // The lead's status is ours to keep; a helper's comes from the engine's poll.
  if (id === 'main' || a.status === 'pending') {
    if (a.status !== 'running') a.start = now
    a.status = 'running'
  }
  a.tool = String(x.tool)
  a.say = describe(x)
  a.at = now
  a.calls += 1
  a.busy += 1
  if (kind(a.tool) === 'team' && a.tool !== 'SendMessage') lastSpawn = now
  if (x.tool === 'SendMessage') msgs.push({ from: id, to: String(x.to ?? ''), at: now })
  if (msgs.length > 50) msgs.splice(0, msgs.length - 50)
  redraw()
  try {
    const r = await next(e)
    if (r && (('isError' in r && r.isError === true) || 'deny' in r)) a.errAt = Date.now()
    return r
  } catch (err) {
    a.errAt = Date.now()
    throw err
  } finally {
    a.busy = Math.max(0, a.busy - 1)
    a.at = Date.now()
    redraw()
  }
}

export async function officeTurn($: any, e: any, next: any) {
  const x = e as unknown as { agentId?: string; reason: string }
  const a = ensure(x.agentId ?? 'main')
  // Helpers' end states come from the poll, so the Done bubble doesn't flicker.
  if (!x.agentId) a.status = x.reason === 'answer' ? 'done' : x.reason === 'aborted' ? 'stopped' : 'failed'
  a.busy = 0
  a.at = Date.now()
  redraw()
  return next(e)
}

export async function officeAbove($: any, e: any, next: any) {
  if (e.props.hasSurvey) return next(e)
  const ui = $.ui.resolve(e)
  const Svg = 'Svg' in ui ? ui.Svg : undefined
  const { Box, Text } = ui
  const now = Date.now()
  // Tasks first, office below with a line of space between.
  const office = !Svg ? (
    <Text key="office">
      Office: {ordered().map(a => `${a.name} ${EMOJI[mood(a, now)]}`).join('  ')}
    </Text>
  ) : (
    <Box key="office" marginTop={1}>
      <Svg key="svg" source={strip(now).svg} alt={alt(now)} width={SW} height={SH} isInteractive />
    </Box>
  )
  // The band holds one tree on this engine: draw the office, then whatever the mods beneath draw.
  const others = await next(e)
  if (others == null) return office
  return (
    <Box flexDirection="column">
      <Box key="others">{others}</Box>
      {office}
    </Box>
  )
}

export async function officePane($: any, e: any) {
  const ui = $.ui.resolve(e)
  const { Box, Text } = ui
  const Svg = 'Svg' in ui ? ui.Svg : undefined
  const now = Date.now()
  const { svg, extra } = scene(now)
  const role = (a: Agent) =>
    a.role === 'main'
      ? 'lead'
      : a.role === 'sub'
        ? a.type && a.type !== 'agent' ? `${a.type} subagent` : 'subagent'
        : 'teammate'
  const meta = (a: Agent) => {
    const t = ago(now - a.start)
    const up = a.role === 'sub' ? (a.parent && roster.get(a.parent)?.name) || 'Zara' : ''
    return [
      role(a),
      a.status,
      ENDED.has(a.status) ? '' : t,
      `${a.calls} calls`,
      up ? `reports to ${up}` : '',
    ]
      .filter(Boolean)
      .join(' · ')
  }
  return (
    <Box flexDirection="column">
      {Svg && <Svg source={svg} alt={alt(now)} isInteractive />}
      <Text dimColor>
        Subagents report only to whoever briefed them. Teammates can message the lead and each other.
      </Text>
      {extra > 0 && <Text dimColor>{extra} more are listed below but not drawn in the office.</Text>}
      <Box flexDirection="column">
        {ordered().map(a => {
          const m = mood(a, now)
          return (
            <Box key={a.id} flexDirection="column">
              <Text>
                <Text bold>
                  {EMOJI[m]} {a.name}
                </Text>{' '}
                <Text dimColor>{meta(a)}</Text>
              </Text>
              <Text dimColor>
                {'   '}
                {bubbleText(a, m, now)}
                {a.role === 'main' ? '' : ` · ${a.task}`}
              </Text>
            </Box>
          )
        })}
      </Box>
    </Box>
  )
}
