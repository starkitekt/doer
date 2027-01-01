// SPDX-License-Identifier: MIT
// Copyright (c) 2026 starkitekt. Doer: live-checklist mod, https://github.com/starkitekt/doer
// Keep this notice in all copies and derived works (MIT License, see LICENSE).

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'
import { officeSessionStart, officeCommand, officePrompt, officeToolCall, officeTurn, officePane } from './office'
import { GEIST, GEIST_FACE } from './geist'

import type { AppTask, AgentModels, Entry, Git, Item, Job, List, Meter, Part, Progress, Spawn, Status, Sync, Tier } from '../types'

const list = atom({ plugin: 'live-checklist', key: 'list' } as const, null)
const appPlan = atom({ plugin: 'live-checklist', key: 'appPlan' } as const, null as AppTask[] | null)
const appPlanAt = atom({ plugin: 'live-checklist', key: 'appPlanAt' } as const, 0)
const isOpen = atom({ plugin: 'live-checklist', key: 'isOpen' } as const, true)
const meter = atom({ plugin: 'live-checklist', key: 'meter' } as const, { tokens: 0, model: '' } as Meter)
const git = atom({ plugin: 'live-checklist', key: 'git' } as const, null as Git | null)
const sync = atom({ plugin: 'live-checklist', key: 'sync' } as const, null as Sync | null)
const progress = atom({ plugin: 'live-checklist', key: 'progress' } as const, null as Progress | null)
const agentModels = atom({ plugin: 'live-checklist', key: 'agentModels' } as const, {} as AgentModels)
const jobs = atom({ plugin: 'live-checklist', key: 'jobs' } as const, [] as Job[])
const run = atom({ plugin: 'live-checklist', key: 'run' } as const, null as Entry | null)

// The repo's one most urgent state, in this order: conflicts, checks failing, checks running,
// unpushed commits, changed files, no remote, else clean. 'No repo' outside a git repo. Read-only: it runs
// git status and, once the last commit is pushed, gh for its CI runs (skipped if gh is missing).
type Run = (argv: string[], timeoutMs: number) => Promise<{ exitCode: number; stdout: string }>
const readState = async (run: Run): Promise<Git | null> => {
  const st = await run(['git', 'status', '--porcelain=v2', '--branch'], 5000)
  if (st.exitCode !== 0) return { label: 'No repo', tone: 'quiet' }
  let branch = ''
  let sha = ''
  let ahead = 0
  let hasUpstream = false
  let changed = 0
  let conflicts = 0
  for (const line of st.stdout.split('\n')) {
    if (line.startsWith('# branch.head ')) branch = line.slice(14).trim()
    else if (line.startsWith('# branch.oid ')) sha = line.slice(13).trim()
    else if (line.startsWith('# branch.upstream ')) hasUpstream = true
    else if (line.startsWith('# branch.ab ')) ahead = Math.abs(parseInt(line.slice(12), 10)) || 0
    else if (line.startsWith('u ')) conflicts++
    else if (/^[12?] /.test(line)) changed++
  }
  const where = branch === '(detached)' || !branch ? sha.slice(0, 7) || 'git' : branch
  const say = (state: string, tone: Git['tone']): Git => ({ label: `${where} · ${state}`, tone })
  if (conflicts) return say('Conflicts', 'alert')
  // CI only knows commits that are pushed.
  if (hasUpstream && ahead === 0 && /^[0-9a-f]{40}$/.test(sha)) {
    try {
      const ci = await run(['gh', 'run', 'list', '--commit', sha, '--json', 'status,conclusion', '--limit', '30'], 8000)
      if (ci.exitCode === 0) {
        const runs = JSON.parse(ci.stdout) as { status?: string; conclusion?: string }[]
        if (runs.some(r => r.status === 'completed' && ['failure', 'timed_out', 'startup_failure'].includes(r.conclusion ?? '')))
          return say('Checks failing', 'alert')
        if (runs.some(r => r.status !== 'completed')) return say('Checks running', 'quiet')
      }
    } catch {
      // No gh, not signed in, or no network: the chip goes on without CI.
    }
  }
  if (ahead) return say(`${ahead} unpushed`, 'quiet')
  if (changed) return say(`${changed} changed`, 'quiet')
  // A repo with no remote has nowhere to push to: say so instead of 'clean'.
  if (!hasUpstream) {
    const rm = await run(['git', 'remote'], 5000).catch(() => undefined)
    if (rm?.exitCode === 0 && !rm.stdout.trim()) return say('no remote', 'quiet')
  }
  return say('clean', 'ok')
}

// The state plus the origin URL, so the sync counter can tell whether it belongs to this chat's repo.
const readGit = async (run: Run): Promise<Git | null> => {
  const g = await readState(run)
  if (g && g.label !== 'No repo') {
    const r = await run(['git', 'remote', 'get-url', 'origin'], 5000).catch(() => undefined)
    if (r?.exitCode === 0 && /\S/.test(r.stdout) && !/^origin\s*$/.test(r.stdout)) g.remote = r.stdout.trim()
  }
  return g
}
// 'git@host:owner/Repo.git' and 'https://host/owner/repo' are the same repo: compare owner/name.
const repoKey = (u: string) => /([^/:\s]+\/[^/:\s]+?)(?:\.git)?\/*$/.exec(u.trim())?.[1]?.toLowerCase() ?? u.trim().toLowerCase()

// 'claude-opus-5-5' -> 'Opus'. Anything unrecognised is kept, cut to 8 characters.
const shortModel = (m0: string | undefined) => {
  const m = m0 ?? ''
  const hit = /opus|sonnet|haiku|fable/i.exec(m)
  if (hit) return hit[0].charAt(0).toUpperCase() + hit[0].slice(1).toLowerCase()
  return m.trim().slice(0, 8)
}
const fmtTok = (n: number) =>
  n < 1000 ? String(n) : n < 999_950 ? `${+(n / 1e3).toFixed(1)}k` : `${+(n / 1e6).toFixed(1)}M`
const fmtTime = (ms: number) => {
  const m = ms / 60000
  return m < 1 ? '<1m' : m < 59.5 ? `${Math.round(m)}m` : `${+(m / 60).toFixed(1)}h`
}
const stats = (i: Item) =>
  i.status === 'done' && i.tokens !== undefined && i.ms !== undefined ? `${fmtTok(i.tokens)} T / ${fmtTime(i.ms)}` : ''
// The whole list so far: time and tokens of every done step added up. Empty until one is done.
const runTotal = (items: Item[]) => {
  const done = items.filter(i => i.status === 'done' && i.tokens !== undefined && i.ms !== undefined)
  if (!done.length) return ''
  const sum = (f: (i: Item) => number) => done.reduce((n, i) => n + f(i), 0)
  return `${fmtTime(sum(i => i.ms ?? 0))} · ${fmtTok(sum(i => i.tokens ?? 0))} T`
}

const STATUSES: Status[] = ['done', 'active', 'pending', 'wait']
// A string (or finite number) as one trimmed line, capped; anything else is ''.
// The app's own task list, followed from its tool calls: a full list replaces; advance, done and start move one.
const taskStatus = (v: unknown): AppTask['status'] => (v === 'completed' || v === 'in_progress' ? v : 'pending')
function applyPlan(prev: AppTask[] | null, e: Record<string, unknown>): AppTask[] | null {
  const list = Array.isArray(e.items) ? e.items : Array.isArray(e.todos) ? e.todos : undefined
  if (list) {
    const xs = list
      .filter((i): i is Record<string, unknown> => !!i && typeof i === 'object')
      .map(i => ({ text: oneLine(i.content ?? i.text ?? '', 100), status: taskStatus(i.status) }))
      .filter(i => i.text)
      .slice(0, 60)
    return xs.length ? xs : null
  }
  if (!prev) return prev
  const xs = prev.map(x => ({ ...x }))
  if (e.advance === true) {
    const k = xs.findIndex(x => x.status === 'in_progress')
    if (k >= 0) (xs[k] as AppTask).status = 'completed'
    const n = xs.findIndex(x => x.status === 'pending')
    if (n >= 0) (xs[n] as AppTask).status = 'in_progress'
  }
  if (Array.isArray(e.done)) for (const d of e.done) if (typeof d === 'number' && xs[d - 1]) (xs[d - 1] as AppTask).status = 'completed'
  if (typeof e.start === 'number' && xs[e.start - 1]) (xs[e.start - 1] as AppTask).status = 'in_progress'
  return xs
}
const oneLine = (v: unknown, max: number) =>
  typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)) ? String(v).replace(/\s+/g, ' ').trim().slice(0, max) : ''

// The band explains: each row is a problem the person would notice, and under it the fix in plain words.
// It is its own layer, never a copy of a task list.
const WORDING = [
  'Draw it with your first tool call of any multi-step task, in the same message, and update it as each step starts or finishes; do not skip it because another task list is shown. Each step is a problem and its fix. text: the problem as the person would notice it, in plain everyday words, under 8 words',
  "(e.g. 'Login sometimes fails'). fix: how it gets solved, one plain sentence anyone could follow, under 16 words",
  "(e.g. 'Retry the sign-in once before showing an error'). No code names, file names, tool names or jargon in either.",
  'Never copy steps from any other task list or plan into it: that list says what you do; this one explains what is wrong and how it gets fixed.',
].join(' ')

const DESCRIPTION = [
  'Shows the person a problem-and-fix explainer above their prompt. Call it at the start of every multi-step task,',
  'and again whenever a step starts or finishes, sending the whole list each time.',
  WORDING,
  'title: the overall problem in 3-6 plain words. status: done, active (being worked on now), pending, or wait (waiting on the person).',
  'model: which model runs the step (Opus, Sonnet, Haiku); left out, the session model. Tokens and time are measured for you.',
  'owner and parts: who runs a step and its independent parts.',
  'Send an empty items list to clear it.',
].join(' ')

const PROMPT_SECTION = {
  id: 'live-checklist:explainer',
  text: `# Problem and fix explainer\nThe live-checklist set tool draws a band above the prompt that explains the work to the person. ${WORDING}`,
  scope: 'session',
} as const
const ORCHESTRATION = [
  'Split any request with two or more independent parts, and run the split with the swarm tool: it starts the helpers for you and hands their results back.',
  'Keep design, judgement and the merge yourself; hand the rest to helpers on the cheapest tier that can do it, all started in one message.',
  'Record each step’s owner and parts in the set call (helpers you start are tied to them automatically), then check and merge their results.',
].join(' ')
const ORCH_SECTION = {
  id: 'live-checklist:orchestration',
  text: `# Orchestration (required)
${ORCHESTRATION}`,
  scope: 'session',
} as const
// What the set call says back when a list of several open steps has no owners or parts yet.
const UNSPLIT_NUDGE = ' Not split yet: add owners and parts, and start independent helpers together.'
const SWARM_DESC = 'Run a split: give the parts, each with a full prompt, and the helpers are started for you (independent parts together, parts with after in order), watched, and their results handed back for you to check and merge. Use it for any request with two or more independent parts. Parts show under the task on their own.'
const SWARM_TOOL = 'mcp__live-checklist__swarm'
const SET_TOOL = 'mcp__live-checklist__set'

// Colours per theme. Text and blue sit as light as they can while still at least 5:1:
// light on the app's grey tray (#F0F0EF), dark on #1F1E1D, #262624 and #30302E.
// The header and task text use the app's own 'text' colour, so they match the chat in every theme;
// grey is for the model column, stats and notes. ring: the active spinner. open: the to-do circles, one solid grey in every theme (1.6:1 on the tray, so it reads without competing with text).
// 'mid' is for a theme the band cannot tell; its blue is the best balance for both (3.85:1).
type Palette = { accent: string; deep: string; track: string | number; tick: string; grey: string; ring: string; open: string; fill: string; ink: string }
const PALETTES: Record<'light' | 'dark' | 'mid', Palette> = {
  light: { accent: '#2370CD', deep: '#0F4A96', track: 0.55, tick: '#FFFFFF', grey: '#45484D', ring: '#45484D', open: '#BEC1C7', fill: '#BEC1C7', ink: '#45484D' },
  dark: { accent: '#9DC8F7', deep: '#3F88E0', track: 0.2, tick: '#1F1E1D', grey: '#BDBDC1', ring: '#BDBDC1', open: '#BEC1C7', fill: '#BEC1C7', ink: '#BDBDC1' },
  mid: { accent: '#2F6FCB', deep: '#124585', track: 0.4, tick: '#FFFFFF', grey: '#6B7079', ring: '#8A9099', open: '#BEC1C7', fill: '#BEC1C7', ink: '#6B7079' },
}
// The drawings cannot ask the app which theme it wears, so each carries both palettes and lets the browser pick:
// colours are CSS variables, and a dark colour scheme swaps them. (Text rows use the app's own theme colours.)
const KEYS = Object.keys(PALETTES.light) as (keyof Palette)[]
const VARP = Object.fromEntries(KEYS.map(k => [k, `var(--${k})`])) as unknown as Palette
const decl = (p: Palette) => KEYS.map(k => `--${k}:${p[k]}`).join(';')
const SCHEME = `<style>:root{${decl(PALETTES.light)}}@media (prefers-color-scheme:dark){:root{${decl(PALETTES.dark)}}}</style>`

// Rows are the app's own Text, so they take the person's interface font and size (body is 14 px
// at 100%, on a 20 px line with its baseline at 16). Circles are 0.72 of that: 10.08 px across,
// drawn in a 12 x 20 box the row centres on the line, bottom edge on the baseline.
// Svg sizes are CSS pixels, so they follow the app's zoom with the text.
const BOX = 12
const LINE = 20
const BASE = 16
const D = 10.08
const svg = (body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${BOX}" height="${LINE}" viewBox="0 0 ${BOX} ${LINE}">${SCHEME}<g transform="translate(0 ${BASE - D / 2 - BOX / 2})">${body}</g></svg>`

// done: blue disc with a tick. active: a blue dot that blinks once a second. pending / wait: a plain filled circle.
const glyphs = (p: Palette): Record<Status, string> => {
  const c = BOX / 2
  const clear = svg(`<circle cx="${c}" cy="${c}" r="${D / 2 - 0.5}" fill="${p.fill}" stroke="${p.open}" stroke-width="1"/>`)
  return {
    done: svg(`<circle cx="${c}" cy="${c}" r="${D / 2}" fill="${p.accent}"/><path d="M3.72 6.12l1.56 1.56 3-3.16" fill="none" stroke="${p.tick}" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>`),
    active: svg(`<circle cx="${c}" cy="${c}" r="${D / 2}" fill="${p.accent}"><animate attributeName="opacity" values="1;0.15;1" dur="1s" repeatCount="indefinite" calcMode="spline" keyTimes="0;0.5;1" keySplines="0.42 0 0.58 1;0.42 0 0.58 1"/></circle>`),
    pending: clear,
    wait: clear,
  }
}
const GLYPHS = glyphs(VARP)

// 'in progress' beside the active step, in Geist italic.
// Text has no font setting, so it is a small SVG: 14 px,
// on the same baseline as the body text beside it.
const BUSY_W = 74
const busy = (color: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${BUSY_W}" height="${LINE}" viewBox="0 0 ${BUSY_W} ${LINE}"><style>${GEIST_FACE}</style>${SCHEME}<text x="0" y="${BASE}" font-family="${GEIST}" font-style="italic" font-size="14" fill="${color}">in progress</text></svg>`

// Loaders, after the blinking progress loader reference: a dot that blinks while a step runs, and a rounded
// bar (10 px tall) whose stripes sweep across its fill. The bar fills to the step's percent; a helper or job
// has no percent, so its bar is a short striped segment sliding along an empty track, after the same blinking dot.
const BAR_W = 139
const FULL_MS = 5000 // how long a finished task keeps its full bar
const TRACK_X = 0
const TRACK_W = 100
const TRACK_H = 10
const TRACK_Y = 5
const blink = `<animate attributeName="opacity" values="1;0.15;1" dur="1s" repeatCount="indefinite" calcMode="spline" keyTimes="0;0.5;1" keySplines="0.42 0 0.58 1;0.42 0 0.58 1"/>`
// Stripes at 45 degrees, accent against a deeper accent, sliding one period (20 px) every 0.8 s.
const stripes = (p: Palette, x: number, w: number, id: string) => {
  const n = Math.ceil(w / 20) + 3
  const bands = Array.from({ length: n }, (_, i) => `<polygon points="${i * 20 - 20},${TRACK_Y + TRACK_H} ${i * 20 - 9},${TRACK_Y + TRACK_H} ${i * 20 + 1},${TRACK_Y} ${i * 20 - 10},${TRACK_Y}" fill="${p.deep}"/>`).join('')
  return (
    `<clipPath id="${id}"><rect x="${x}" y="${TRACK_Y}" width="${w}" height="${TRACK_H}" rx="${TRACK_H / 2}"/></clipPath>` +
    `<g clip-path="url(#${id})"><rect x="${x}" y="${TRACK_Y}" width="${w}" height="${TRACK_H}" fill="${p.accent}"/>` +
    `<g transform="translate(${x} 0)"><g>${bands}<animateTransform attributeName="transform" type="translate" from="0 0" to="20 0" dur="0.8s" repeatCount="indefinite"/></g></g></g>`
  )
}
const track = (p: Palette, x: number, w: number) => `<rect x="${x}" y="${TRACK_Y}" width="${w}" height="${TRACK_H}" rx="${TRACK_H / 2}" fill="${p.fill}" fill-opacity="${p.track}"/>`
// A running helper or job has no percentage: a blinking dot, then a bar of sweeping stripes.
const AGENT_BAR_W = 15 + 84
const MINI_W = AGENT_BAR_W + 36
const agentBar = (p: Palette, w = AGENT_BAR_W) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${LINE}" viewBox="0 0 ${w} ${LINE}">${SCHEME}` +
  `<circle cx="5" cy="10" r="4" fill="${p.accent}">${blink}</circle>${track(p, TRACK_X + 15, 84)}` +
  // No percent is known, so the bar must not read as full: a short striped segment slides back and forth along the empty track.
  `<clipPath id="abt"><rect x="15" y="${TRACK_Y}" width="84" height="${TRACK_H}" rx="${TRACK_H / 2}"/></clipPath>` +
  `<g clip-path="url(#abt)"><g>${stripes(p, 15, 30, 'ab')}<animateTransform attributeName="transform" type="translate" values="0 0;54 0;0 0" dur="1.6s" repeatCount="indefinite" calcMode="spline" keyTimes="0;0.5;1" keySplines="0.45 0 0.55 1;0.45 0 0.55 1"/></g></g></svg>`
// A helper's own bar with its percent: exact when the helper reports "<done> <total>", else an estimate marked "~".
const miniBar = (p: Palette, pct: number, est: boolean) => {
  const w = Math.max(pct > 0 ? TRACK_H : 0, Math.round((84 * Math.min(100, Math.max(0, pct))) / 100))
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${MINI_W}" height="${LINE}" viewBox="0 0 ${MINI_W} ${LINE}"><style>${GEIST_FACE}</style>${SCHEME}` +
    `<circle cx="5" cy="10" r="4" fill="${p.accent}">${blink}</circle>${track(p, 15, 84)}${w > 0 ? stripes(p, 15, w, `mb${w}`) : ''}` +
    `<text x="${15 + 84 + 8}" y="${BASE - 1}" font-family="${GEIST}" font-size="12" fill="${p.grey}">${est ? '~' : ''}${pct}%</text></svg>`
  )
}
// A part's own bar, one width for every state so the rows line up: its helper's percent while it runs, full once done, empty before.
const partBar = (p: Palette, s: Status, h?: { pct: number; est: boolean }) =>
  s === 'active'
    ? h
      ? miniBar(p, h.pct, h.est)
      : agentBar(p, MINI_W)
    : `<svg xmlns="http://www.w3.org/2000/svg" width="${MINI_W}" height="${LINE}" viewBox="0 0 ${MINI_W} ${LINE}">${SCHEME}${track(p, TRACK_X + 15, 84)}` +
      (s === 'done' ? `<rect x="${TRACK_X + 15}" y="${TRACK_Y}" width="84" height="${TRACK_H}" rx="${TRACK_H / 2}" fill="${p.accent}"/>` : '') +
      `</svg>`
const mmss = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, '0')}`
const startedAt = new Map<string, number>()
const bar = (p: Palette, pct: number, est = false) => {
  const w = Math.max(pct > 0 ? TRACK_H : 0, Math.round((TRACK_W * Math.min(100, Math.max(0, pct))) / 100))
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${BAR_W}" height="${LINE}" viewBox="0 0 ${BAR_W} ${LINE}">${SCHEME}` +
    `<style>${GEIST_FACE}</style>${track(p, TRACK_X, TRACK_W)}${w > 0 ? stripes(p, TRACK_X, w, 'pb') : ''}` +
    `<text x="${TRACK_X + TRACK_W + 8}" y="${BASE - 1}" font-family="${GEIST}" font-size="12" fill="${p.grey}">${est ? '~' : ''}${pct}%</text></svg>`
  )
}

// The overall bar runs the full width of the band: the markup is drawn wide, with no width prop, so it takes the
// room the band has and stretches to it (preserveAspectRatio none keeps the 20 px height).
const WIDE = 1000
const wideBar = (p: Palette, pct: number) => {
  const w = Math.max(pct > 0 ? TRACK_H : 0, Math.round((WIDE * Math.min(100, Math.max(0, pct))) / 100))
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDE}" height="${LINE}" viewBox="0 0 ${WIDE} ${LINE}" preserveAspectRatio="none">${SCHEME}` +
    `${track(p, 0, WIDE)}${w > 0 ? stripes(p, 0, w, 'wb') : ''}</svg>`
  )
}
const ALT: Record<Status, string> = { done: 'Done', active: 'In progress', pending: 'Not started', wait: 'Waiting on you' }
const TEXT_MARK: Record<Status, string> = { done: '✓', active: '◌', pending: '○', wait: '○' }

// Re-read the git chip in the background, one read at a time, so a turn never waits on git or gh.
// A request that arrives mid-read is not dropped: it queues one more read, so the chip never stays
// on a state from before the latest change. A read that hangs is abandoned after 20 s, so the chip
// can never lock up for the rest of the session.
let reading = false
let again = false
function refreshGit($: EngineInterface) {
  if (reading) {
    again = true
    return
  }
  reading = true
  // session.start fires once per process, so the folder it saw may not be this chat's: ask for it on every read
  // and run git there. Without an answer the runner's own default (the session's directory) applies.
  const cap = $.clock.sleep(20000).then(() => undefined)
  const read = async () => {
    let cwd: string | undefined
    try {
      cwd = (await $.session.cwd()) || undefined
    } catch {
      // No cwd to ask for: git runs where the session does.
    }
    if (cwd) sessionCwd = cwd
    const run: Run = (argv, timeoutMs) => $.process.run(argv, cwd ? { cwd, timeoutMs } : { timeoutMs })
    return readGit(run)
  }
  void Promise.race([read().catch(() => null), cap])
    .then(g => (g === undefined ? undefined : update($, git, () => g)))
    .catch(() => undefined)
    .finally(() => {
      reading = false
      if (again) {
        again = false
        refreshGit($)
      }
    })
}

// Self-update, on unless you switch it off. At most once a day, silently, in the background: `claude plugin update`
// run in the chat's folder, so a project install is the one updated. No prompt, no toast; the new version is used
// when the chat next loads the mod.
const UPDATE_KEY = 'lastUpdateCheck'
const UPDATE_EVERY_MS = 24 * 3600 * 1000
async function selfUpdate($: EngineInterface) {
  if (!cfg.autoUpdate) return
  const now = await $.clock.now()
  const last = Number(await $.store.get(UPDATE_KEY).catch(() => 0)) || 0
  if (last && now - last < UPDATE_EVERY_MS) return
  await $.store.set(UPDATE_KEY, now)
  let cwd: string | undefined
  try {
    cwd = (await $.session.cwd()) || undefined
  } catch {
    // The runner's own default (the session's directory) applies.
  }
  await $.process.run(['claude', 'plugin', 'update', 'live-checklist@doer'], cwd ? { cwd, timeoutMs: 90000 } : { timeoutMs: 90000 })
}

// The sync counter: an auto-sync script writes "<pushed> <failed> <ok|fail> [origin URL]" to
// ~/.claude/autosync.count. Checked every few seconds (a stat, read only when it changed),
// since the script runs after the turn ends. No file, no counter.
let syncPath = ''
let syncSeen = -1
let syncTimer: { cancel: () => void } | undefined
async function refreshSync($: EngineInterface) {
  if (!syncPath) {
    const home = (await $.env.get('HOME')) || (await $.env.get('USERPROFILE'))
    if (!home) return
    syncPath = `${home}/.claude/autosync.count`
  }
  const st = await $.fs.stat(syncPath).catch(() => undefined)
  const mtime = st?.mtimeMs ?? 0
  if (mtime === syncSeen) return
  let s: Sync | null = null
  if (st) {
    // An optional fourth field names the repo (its origin URL) the tally belongs to.
    const [a = '', b = '', c, ...rest] = String(await $.fs.read(syncPath)).trim().split(/\s+/)
    if (/^\d+$/.test(a) && /^\d+$/.test(b)) s = { pushed: Number(a), failed: Number(b), lastFailed: c === 'fail', ...(rest.length ? { repo: rest.join(' ') } : {}) }
  }
  await update($, sync, () => s)
  syncSeen = mtime
}

// The progress file: a long job writes "<done> <total>" to ~/.claude/progress.count. Checked with
// the sync counter; ignored once it is 15 minutes old, so a finished job's number never lingers.
let progPath = ''
let sessionCwd = ''
let progSeen = ''
let curKey = ''
let curSince = 0
// A helper's progress. Exact when it reports "<done> <total>" to the file its swarm prompt names; otherwise an estimate
// from how long helpers of its kind usually take (the median of past good runs), easing toward 95% so it never claims done.
const progFiles = new Map<string, string>()
const FALLBACK_MS = 120_000
let typical: { at: number; spawns: Spawn[] } | null = null
async function homeDir($: EngineInterface): Promise<string> {
  const h = await Promise.resolve($.env.get('HOME'))
    .then(v => v || $.env.get('USERPROFILE'))
    .catch(() => undefined)
  return h ? String(h).replace(/[\\/]+$/, '') : ''
}
const median = (xs: number[]) => {
  const v = [...xs].sort((a, b) => a - b)
  return v.length ? (v[Math.floor((v.length - 1) / 2)] as number) : 0
}
async function typicalMs($: EngineInterface, kind?: string): Promise<number> {
  const now = await $.clock.now()
  if (!typical || now - typical.at > 30_000) typical = { at: now, spawns: (await readLog($)).flatMap(x => x.spawns) }
  const good = typical.spawns.filter(x => x.outcome === 'ok' && (x.ms ?? 0) > 0)
  const same = kind ? good.filter(x => x.kind === kind) : []
  const pool = same.length >= 2 ? same : good
  return pool.length ? Math.max(5_000, median(pool.map(x => x.ms as number))) : FALLBACK_MS
}
async function helperPct($: EngineInterface, id: string, since: number, kind?: string): Promise<{ pct: number; est: boolean }> {
  const now = await $.clock.now()
  const file = progFiles.get(id)
  if (file) {
    try {
      const st = await $.fs.stat(file)
      const m = /^\s*(\d+)\s+(\d+)/.exec(String(await $.fs.read(file)))
      const done = Number(m?.[1])
      const total = Number(m?.[2])
      if (st && now - st.mtimeMs <= 15 * 60_000 && total > 0 && done <= total) return { pct: Math.min(99, Math.round((done / total) * 100)), est: false }
    } catch {
      /* no report yet: fall through to the estimate */
    }
  }
  const typ = await typicalMs($, kind).catch(() => FALLBACK_MS)
  return { pct: Math.min(95, Math.round(95 * (1 - Math.exp((-1.5 * Math.max(0, now - since)) / typ)))), est: true }
}
// Generation tools whose calls run long: each is a row while it works. Narrow, named hooks only: a broad
// hook on Bash or Agent would stop those from moving to the background.
const GEN_KIND: Record<string, string> = {
  'mcp__figma-remote__generate_image': 'Image',
  'mcp__figma-remote__generate_vector_illustration': 'Image',
  'mcp__figma-remote__generate_figma_design': 'Design',
  'mcp__figma-remote__export_video': 'Video',
  'mcp__figma-remote__weave_run_model': 'Generation',
  'mcp__figma-remote__weave_run_tool': 'Generation',
  'mcp__b2c18334-396a-40bd-b6f7-aab067de4b83__generate_vector_illustration': 'Image',
  'mcp__92e9b97f-18bf-448a-a298-c62f5da1fde0__generate_ai_gateway_image': 'Image',
  'mcp__Blender__render_viewport_to_path': '3D render',
  'mcp__Blender__render_thumbnail_to_path': '3D render',
}
// Calls that fetch or stop a queued run: their result can close its row.
const GEN_POLL = ['mcp__figma-remote__weave_get_model_run_output', 'mcp__figma-remote__weave_get_tool_run_output', 'mcp__figma-remote__weave_cancel_tool_run']
const JOB_MAX_MS = 30 * 60_000
const QUEUED = /\b(?:job|run|request|generation|task)[_ -]?id\b["':=\s]+([A-Za-z0-9_-]{6,})|\b(?:queued|pending|processing|in progress)\b/i
const ENDED = /\b(?:completed|succeeded|finished|failed|error|cancel+ed|done)\b|status["':=\s]+(?:ok|success)/i
let jobSeq = 0
// Background helpers seen during the current run of them: id -> finished.
const bgSeen = new Map<string, boolean>()
// The step being worked on: the one marked running, else, while a prompt is still running, the first not yet done
// (Claude often leaves its list as it was while it works). None when idle or everything is done.
const currentItem = (l: List | null, live: boolean): Item | undefined =>
  l?.items.find(i => i.status === 'active') ?? (live ? l?.items.find(i => i.status !== 'done') : undefined)
async function refreshProgress($: EngineInterface) {
  // No home folder (a cloud or sandboxed session): no job file, but the estimate below still works.
  if (!progPath) {
    const home = await Promise.resolve($.env.get('HOME'))
      .then(h => h || $.env.get('USERPROFILE'))
      .catch(() => undefined)
    if (home) progPath = `${home}/.claude/progress.count`
  }
  const st = progPath ? await $.fs.stat(progPath).catch(() => undefined) : undefined
  const nowMs = await $.clock.now()
  if ((await read($, jobs))?.some(j => nowMs - j.since > JOB_MAX_MS)) await update($, jobs, js => (js ?? []).filter(j => nowMs - j.since <= JOB_MAX_MS))
  let p: Progress | null = null
  const age = st ? (await $.clock.now()) - st.mtimeMs : Infinity
  if (st && age <= 15 * 60_000) {
    const m = /^\s*(\S+)\s+(\S+)(?:\s+(.+?))?\s*$/.exec(String(await $.fs.read(progPath)).trim())
    const [, a = '', b = '', where = ''] = m ?? []
    const done = Number(a)
    const total = Number(b)
    // An optional third field names the project folder the job belongs to; other projects' sessions ignore it.
    const norm = (x: string) => x.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
    const mine = !where || (!!sessionCwd && (norm(sessionCwd) === norm(where) || norm(sessionCwd).startsWith(norm(where) + '/')))
    // A finished job (done == total) only shows for FULL_MS, so it never sits on the next prompt's step.
    if (mine && /^\d+$/.test(a) && /^\d+$/.test(b) && total > 0 && done <= total && (done < total || age <= FULL_MS)) p = { done: Math.min(done, total), total }
  }
  // No job file: background helpers drive the bar. Each top-level agent seen while any is running counts toward
  // the total; the finished ones are the done count. The tally resets once none is running, so it never lingers.
  if (!p) {
    const agents = (await $.agent.list().catch(() => [])).filter(a => !a.parentId)
    const running = agents.some(a => ['pending', 'running', 'waiting'].includes(a.status))
    if (!running) bgSeen.clear()
    else {
      for (const a of agents) bgSeen.set(a.id, !['pending', 'running', 'waiting'].includes(a.status))
      const fin = [...bgSeen.values()].filter(Boolean).length
      p = { done: fin, total: bgSeen.size }
    }
  }
  // Still none: the running step gets an estimate that eases toward 95% over its first few minutes.
  if (!p) {
    const l = await read($, list)
    const now = await $.clock.now()
    const act = currentItem(l, (await read($, run)) !== null)
    if (act) {
      const key = `${l?.title}|${act.text}`
      if (key !== curKey) {
        curKey = key
        curSince = act.startedAt ?? now
      }
      p = { done: Math.round(95 * (1 - Math.exp(-(now - curSince) / 90_000))), total: 100, est: true, since: curSince }
    } else curKey = ''
  }
  // An estimate also re-keys each minute, so the band's elapsed time keeps moving after the bar stops at its cap.
  const key = p ? `${p.done}/${p.total}${p.est ? `~${Math.floor(((await $.clock.now()) - (p.since ?? 0)) / 60_000)}` : ''}` : ''
  if (key === progSeen) return
  progSeen = key
  await update($, progress, () => p)
}

// ---- Orchestration: a step is split into parts, each owned by the lead or a helper, and the helpers that actually run are tied to them. ----
const OWNER_LEAD = 'lead'
const PART_MAX = 8
// The parts a set call sent for a step, cleaned; the step's earlier parts lend each one its helper link, clock and numbers.
const parseParts = (raw: unknown, was: Part[] | undefined): Part[] => {
  const asked = Array.isArray(raw)
    ? raw
        .filter((p): p is Record<string, unknown> => !!p && typeof p === 'object')
        .map((p): Part => {
          const text = oneLine(p.text, 80)
          const owner = oneLine(p.owner, 24) || undefined
          const status: Status = (STATUSES as unknown[]).includes(p.status) ? (p.status as Status) : 'pending'
          const old = (was ?? []).find(w => w.text === text)
          const part: Part = { text, status: old?.agentId && old.status === 'done' && status !== 'done' ? old.status : status }
          if (owner ?? old?.owner) part.owner = owner ?? old?.owner
          if (old?.agentId) part.agentId = old.agentId
          if (old?.outcome) part.outcome = old.outcome
          if (old?.startedAt !== undefined) part.startedAt = old.startedAt
          if (old?.tokens !== undefined) part.tokens = old.tokens
          if (old?.ms !== undefined) part.ms = old.ms
          return part
        })
        .filter(p => p.text)
    : []
  // A part the mod made for a helper (one the model never listed) is kept, so a later update never drops a running helper.
  const kept = (was ?? []).filter(w => w.agentId && !asked.some(a => a.text === w.text || a.agentId === w.agentId))
  return [...asked, ...kept].slice(0, PART_MAX)
}
const wordSet = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 3))
const overlap = (a: string, b: string) => {
  const wa = wordSet(a)
  let n = 0
  for (const w of wordSet(b)) if (wa.has(w)) n += 1
  return n
}
// A helper just started: tie it to the part of the step in progress that fits it (the same helper type as the owner, or words in
// common), else add a part for it, so every helper that runs shows under the task it serves.
async function linkPart($: EngineInterface, description: string, agentId: string, kind: string) {
  const now = await $.clock.now()
  await update($, list, l => {
    if (!l || !l.items.length) return l
    const at = l.items.findIndex(i => i.status === 'active')
    const k = at >= 0 ? at : Math.max(0, l.items.findIndex(i => i.status !== 'done'))
    const step = l.items[k] as Item
    const parts = [...(step.parts ?? [])]
    const score = (p: Part) => (p.agentId ? -1 : p.text === oneLine(description, 80) ? 100 : (kind && p.owner?.toLowerCase() === kind.toLowerCase() ? 1 : 0) + overlap(p.text, description) * 2)
    let best = -1
    let top = 0
    parts.forEach((p, i) => {
      const s = score(p)
      if (s > top) {
        top = s
        best = i
      }
    })
    const part: Part = { text: oneLine(description, 80) || 'Helper', status: 'active', owner: kind && kind !== 'general-purpose' ? kind : 'helper', agentId, startedAt: now }
    if (best >= 0) parts[best] = { ...(parts[best] as Part), status: 'active', agentId, startedAt: now, owner: (parts[best] as Part).owner ?? part.owner }
    else parts.push(part)
    const items = l.items.map((i, n) => (n === k ? { ...i, parts: parts.slice(0, PART_MAX) } : i))
    return { ...l, items }
  })
}
// A helper ended: its part is done (or failed), with the helper's own tokens and time.
async function endPart($: EngineInterface, agentId: string, ok: boolean, tokens: number, ms: number) {
  await update($, list, l => {
    if (!l || !l.items.some(i => i.parts?.some(p => p.agentId === agentId))) return l
    return {
      ...l,
      items: l.items.map(i => (i.parts?.some(p => p.agentId === agentId) ? { ...i, parts: i.parts.map(p => (p.agentId === agentId ? { ...p, status: 'done' as Status, outcome: ok ? ('ok' as const) : ('failed' as const), tokens, ms } : p)) } : i)),
    }
  })
}

// Build and store the band's list from a set call. Each step keeps its model, fix and
// timing from the last update where it is the same step. Returns the list, or null when it is empty.
async function applyList($: EngineInterface, rawTitle: unknown, raw: unknown[], source: List['source']): Promise<List | null> {
  const now = await $.clock.now()
  const m = (await read($, meter)) ?? { tokens: 0, model: '' }
  const prev = await read($, list)
  const before = prev?.items ?? []
  const title = oneLine(rawTitle, 120) || 'Tasks'
  // Steps with no usable text are dropped, so a bad payload never draws a blank row.
  const clean = raw
    .filter((i): i is { text: unknown; status: unknown; model?: unknown; fix?: unknown; owner?: unknown; parts?: unknown } => typeof i === 'object' && i !== null)
    .map(i => ({ ...i, text: oneLine(i.text, 200) }))
    .filter(i => i.text)
  const texts = new Set(clean.map(i => i.text))
  const used = new Set<number>()
  // The same step from the last update, each one claimed once: same text at the same place, else
  // the same text anywhere, else (same list, renamed step) whatever sat at that place, if its text is gone.
  const claim = (text: string, n: number) => {
    const free = (k: number) => k >= 0 && k < before.length && !used.has(k)
    let k = free(n) && before[n]?.text === text ? n : before.findIndex((b, j) => free(j) && b.text === text)
    if (k < 0 && prev?.title === title && free(n) && !texts.has(before[n]?.text ?? '')) k = n
    // The mod's own opening row (drawn at prompt submit) hands its clock and tokens to Claude's first step.
    if (k < 0 && prev?.source === 'auto' && n === 0 && free(0)) k = 0
    if (k < 0) return undefined
    used.add(k)
    return before[k]
  }
  const items: Item[] = clean.map((i, n) => {
      const text = i.text
      const status: Status = (STATUSES as unknown[]).includes(i.status) ? (i.status as Status) : 'pending'
      const was = source === 'auto' ? undefined : claim(text, n)
      const asked = typeof i.model === 'string' && i.model.trim() ? shortModel(i.model) : undefined
      const item: Item = { text, status, model: asked ?? was?.model ?? (m.model ? shortModel(m.model) : undefined) }
      const fix = oneLine(i.fix, 160) || (was?.text === text ? was.fix : undefined)
      if (fix) item.fix = fix
      const owner = oneLine(i.owner, 24) || (was?.text === text ? was.owner : undefined)
      if (owner) item.owner = owner
      const parts = parseParts(i.parts, was?.text === text ? was.parts : undefined)
      if (parts.length) item.parts = parts
      if (was?.startedAt !== undefined) {
        item.startedAt = was.startedAt
        item.startTok = was.startTok
      }
      if (status === 'active' && item.startedAt === undefined) {
        item.startedAt = now
        item.startTok = m.tokens
      }
      if (status === 'done') {
        if (was?.status === 'done' && was.tokens !== undefined) {
          item.tokens = was.tokens
          item.ms = was.ms
        } else {
          const from = item.startedAt ?? prev?.at ?? now
          const fromTok = item.startTok ?? prev?.tokAt ?? m.tokens
          item.tokens = Math.max(0, m.tokens - fromTok)
          item.ms = Math.max(0, now - from)
        }
      }
      return item
    })
  const next: List | null = items.length ? { title, items, at: now, tokAt: m.tokens, source } : null
  await update($, list, () => next)
  // When the last step finishes, the bar shows full for a few seconds before it goes: redraw once it is over.
  if (next && next.items.every(i => i.status === 'done')) {
    void $.clock
      .sleep(FULL_MS)
      .then(async () => {
        const cur = await read($, list)
        if (cur && cur.at === next.at) await update($, list, l => (l ? { ...l } : l))
      })
      .catch(() => undefined)
  }
  return next
}

// ---- Orchestration: which model each subagent runs on, and the prompt log behind it. ----
// Tiers are relative (low < mid < high); an alias keeps them on the latest model of each kind.
const TIERS: Tier[] = ['low', 'mid', 'high']
const ALIAS: Record<Tier, string> = { low: 'haiku', mid: 'sonnet', high: 'opus' }
const LABEL_OF: Record<Tier, string> = { low: 'Haiku', mid: 'Sonnet', high: 'Opus' }
const tierOf = (model: string): Tier => {
  const k = /opus|fable/i.test(model) ? 'high' : /haiku/i.test(model) ? 'low' : 'mid'
  return k
}
// Rule 1: by agent type. Search-like helpers are cheap; planners and reviewers are not.
const TYPE_RULES: Record<string, Tier> = {
  Explore: 'low',
  'statusline-setup': 'low',
  'claude-code-guide': 'low',
  Plan: 'high',
  'code-review': 'high',
  'security-review': 'high',
}
// Rule 2: by what the description says. The costly words come first, so "search for security holes" goes up.
const WORD_RULES: [RegExp, Tier][] = [
  [/\b(architect\w*|design\w*|plan\w*|review\w*|audit\w*|debug\w*|diagnos\w*|root.?cause|security|migrat\w*|refactor\w*)\b/i, 'high'],
  [/\b(search\w*|find|grep|list|locate|read|fetch|rename|format\w*|lint\w*|copy|move|count|summari[sz]e)\b/i, 'low'],
]
const LABELS = ['easy', 'medium', 'hard'] as const
const FROM_LABEL: Record<string, Tier> = { easy: 'low', medium: 'mid', hard: 'high' }
const LOG_KEY = 'prompts'
const LOG_MAX = 200
const LEARN_WINDOW = 8
const LEARN_MIN = 3
const RETRY_PREFIX = 'Retry: '
const RETRY_MAX = 3 // reruns per prompt
const RETRY_WAIT_MS = 180000

// Your settings (the manifest's userConfig): whether failed helpers are rerun, and words that pin a tier.
// A word matches the agent type or the description, case-insensitively; high beats mid beats low.
type Config = { retry: boolean; autoUpdate: boolean; motion: boolean; pins: Record<Tier, string[]> }
const words = (v: unknown) => String(v ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
let cfg: Config = { retry: true, autoUpdate: true, motion: true, pins: { low: [], mid: [], high: [] } }
const readConfig = (o: Readonly<Record<string, unknown>> | undefined): Config => ({
  retry: o?.retry !== false,
  autoUpdate: o?.autoUpdate !== false,
  motion: o?.motion !== false,
  pins: { low: words(o?.alwaysLow), mid: words(o?.alwaysMid), high: words(o?.alwaysHigh) },
})

// Spring motion for the band's height. The app has no animation of its own for a changing tree, so the band keeps
// a height (in px) that chases the height its rows need, as a lightly damped spring: rows ease in as the height grows
// and a blank, shrinking spacer takes up the slack as it falls. A timer only asks for redraws; the physics runs from
// the clock at each draw. Off (`motion: false`) the band snaps, as before.
type Spring = { x: number; v: number; at: number }
const SPRING_K = 180
const SPRING_C = 24
const SPRING_MAX_V = 2400 // px per second: a far jump glides instead of leaping
let spring: Spring | null = null
let springTimer: { cancel: () => void } | undefined
const stepSpring = (s: Spring, target: number, now: number): Spring => {
  const dt = Math.min(0.12, Math.max(0, (now - s.at) / 1000))
  const n = Math.max(1, Math.ceil(dt / 0.008))
  const h = dt / n
  let { x, v } = s
  for (let i = 0; i < n; i += 1) {
    v += (-SPRING_K * (x - target) - SPRING_C * v) * h
    v = Math.max(-SPRING_MAX_V, Math.min(SPRING_MAX_V, v))
    x += v * h
  }
  return { x, v, at: now }
}
const springSettled = (s: Spring, target: number) => Math.abs(s.x - target) < 0.6 && Math.abs(s.v) < 3

const isEntry = (v: unknown): v is Entry => typeof v === 'object' && v !== null && typeof (v as Entry).id === 'string' && typeof (v as Entry).outcome === 'string'

// The log, oldest first. Whatever the store holds is checked, so a bad file never breaks routing.
async function readLog($: EngineInterface, strict = false): Promise<Entry[]> {
  try {
    const v = await $.store.get(LOG_KEY)
    return Array.isArray(v) ? v.filter(isEntry) : []
  } catch (err) {
    // Before a write, a failed read must stop the write, or the history would be replaced by one entry.
    if (strict) throw err
    return []
  }
}

// Writes are queued one after another, so two quick updates never overwrite each other.
let logChain: Promise<unknown> = Promise.resolve()
function persist($: EngineInterface, entry: Entry) {
  logChain = logChain
    .then(async () => {
      const log = await readLog($, true)
      const at = log.findIndex(x => x.id === entry.id)
      if (at >= 0) log[at] = entry
      else log.push(entry)
      await $.store.set(LOG_KEY, log.slice(-LOG_MAX))
    })
    .catch(() => undefined)
}

// Learning: a tier whose last few subagents mostly failed is moved up one for the next ones. Each subagent is
// scored on its own (failed: error, refusal, or an empty answer; a user's abort says nothing about the model),
// by kind of work when that kind has enough samples, else across the tier. Prompts logged before subagents
// were scored are the fallback, judged by how the whole prompt ended.
const failed = (o: Spawn['outcome']) => o === 'error' || o === 'refused' || o === 'empty'
const rate = (xs: boolean[]) => xs.slice(-LEARN_WINDOW)
function escalate(tier: Tier, kind: string, log: Entry[]): Tier {
  const up = TIERS[TIERS.indexOf(tier) + 1]
  if (!up) return tier
  const scored = log
    .flatMap(x => (Array.isArray(x.spawns) ? x.spawns : []))
    .filter(s => s.tier === tier && s.outcome && s.outcome !== 'running' && s.outcome !== 'aborted')
  const ofKind = scored.filter(s => s.kind === kind)
  let seen = rate((ofKind.length >= LEARN_MIN ? ofKind : scored).map(s => failed(s.outcome)))
  if (seen.length < LEARN_MIN)
    seen = rate(log.filter(x => x.tier === tier && x.outcome !== 'running' && x.outcome !== 'aborted' && (x.spawns ?? []).every(s => !s.outcome)).map(x => x.outcome !== 'ok'))
  return seen.length >= LEARN_MIN && seen.filter(Boolean).length / seen.length >= 0.5 ? up : tier
}

// ---- Per subagent: its end is matched to its spawn by agent id. ----
// An agent's tokens add up as its responses arrive; its end (which can come before the spawn call returns,
// or after the prompt is over) is kept until it is matched.
const agentTok = new Map<string, number>()
const ended = new Map<string, Partial<Spawn>>()
const trimMap = <K, V>(m: Map<K, V>) => {
  if (m.size > 100) m.delete(m.keys().next().value as K)
}

// Patch the spawn that holds this agent id: in the running prompt, else in the log.
async function settle($: EngineInterface, agentId: string, patch: Partial<Spawn>) {
  const cur = await read($, run)
  if (cur?.spawns.some(s => s.agentId === agentId)) {
    const next = { ...cur, spawns: cur.spawns.map(s => (s.agentId === agentId ? { ...s, ...patch } : s)) }
    await update($, run, () => next)
    persist($, next)
    return
  }
  logChain = logChain
    .then(async () => {
      const log = await readLog($, true)
      const at = log.findIndex(x => Array.isArray(x.spawns) && x.spawns.some(s => s.agentId === agentId))
      if (at < 0) return
      log[at] = { ...log[at], spawns: log[at].spawns.map(s => (s.agentId === agentId ? { ...s, ...patch } : s)) }
      await $.store.set(LOG_KEY, log.slice(-LOG_MAX))
    })
    .catch(() => undefined)
}

// The spawn call returned an id: give it to the first spawn of that description that has none yet, and apply
// the agent's end if it already came.
async function attach($: EngineInterface, description: string, agentId: string) {
  const cur = await read($, run)
  if (!cur) return
  const at = cur.spawns.findIndex(s => s.description === description && !s.agentId)
  if (at < 0) return
  const early = ended.get(agentId)
  ended.delete(agentId)
  const next = { ...cur, spawns: cur.spawns.map((s, i) => (i === at ? { ...s, agentId, outcome: 'running' as const, ...early } : s)) }
  await update($, run, () => next)
  persist($, next)
}

const outcomeOf = (e: { reason: string; answer: string }): NonNullable<Spawn['outcome']> =>
  e.reason === 'answer' ? (e.answer.trim() ? 'ok' : 'empty') : e.reason === 'aborted' ? 'aborted' : e.reason === 'refusal' ? 'refused' : 'error'

// ---- Rerun: a helper on a lower tier that failed is run once more, one tier up, with a diagnosis. ----
// What each live helper was asked, kept until it ends; its end (the engine gives a subagent's answer only on
// its own turn.complete) is kept so a rerun that finishes early is still found.
type Asked = { prompt: string; description: string; kind: string; tier: Tier; why: Spawn['why'] }
const asked = new Map<string, Asked>()
const answers = new Map<string, { reason: string; answer: string }>()
const waiting = new Map<string, () => void>()
let retries = 0

function waitFor($: EngineInterface, id: string) {
  const have = answers.get(id)
  if (have) return Promise.resolve(have)
  return Promise.race([new Promise<void>(res => waiting.set(id, res)).then(() => answers.get(id)), $.clock.sleep(RETRY_WAIT_MS).then(() => undefined)]).finally(() => waiting.delete(id))
}

// Returns the rerun's answer when there was one and it worked; else undefined, and the first answer stands.
// Only for helpers the router placed (not ones the caller named a model for, forks, aborts, reruns, or the top tier),
// at most RETRY_MAX a prompt.
async function retry($: EngineInterface, agentId: string, e: { reason: string; answer: string }): Promise<string | undefined> {
  const was = asked.get(agentId)
  asked.delete(agentId)
  if (!was || !cfg.retry || retries >= RETRY_MAX) return
  if (was.why === 'given' || was.why === 'retry' || was.kind === 'fork' || was.kind === 'teammate') return
  const outcome = outcomeOf(e)
  if (!failed(outcome)) return
  const up = TIERS[TIERS.indexOf(was.tier) + 1]
  if (!up) return
  retries++
  const cause = outcome === 'empty' ? 'an empty answer' : outcome === 'refused' ? 'a refusal' : 'an error'
  const started = await $.agent.spawn({
    prompt: `A smaller model tried this and ended with ${cause}. Do the whole task again and answer in full.\n\n${was.prompt}`,
    description: RETRY_PREFIX + was.description,
    subagentType: was.kind,
    model: ALIAS[up],
  })
  if (started.deny || !started.agentId) return
  const got = await waitFor($, started.agentId)
  answers.delete(started.agentId)
  return got && !failed(outcomeOf(got)) ? got.answer : undefined
}

// ---- Swarm: the lead hands over a split; the mod launches the helpers (in waves, a few at once), waits and hands back each result. ----
// The mod only dispatches and waits. Every part is an ordinary helper: it goes through the same routing, tracking and retry as any other.
const SWARM_PARTS_MAX = 8
const SWARM_CONCURRENCY = 4
const SWARM_WAIT_MS = 600_000
const SWARM_ANSWER_MAX = 3000
type SwarmPart = { text: string; prompt: string; kind: string; tier?: Tier; after: number[] }
const parseSwarm = (raw: unknown): SwarmPart[] =>
  (Array.isArray(raw) ? raw : [])
    .filter((p): p is Record<string, unknown> => !!p && typeof p === 'object')
    .slice(0, SWARM_PARTS_MAX)
    .map(p => ({
      text: oneLine(p.text, 80),
      prompt: typeof p.prompt === 'string' ? p.prompt.slice(0, 20_000) : '',
      kind: oneLine(p.kind, 40) || 'general-purpose',
      tier: (TIERS as string[]).includes(String(p.tier)) ? (p.tier as Tier) : undefined,
      after: Array.isArray(p.after) ? p.after.filter((n): n is number => Number.isInteger(n)) : [],
    }))
    .filter(p => p.text && p.prompt)
// Waves: a part runs once every part it comes after has ended. A part waiting on itself, on something missing or on a loop runs last.
const waves = (parts: SwarmPart[]): number[][] => {
  const left = new Set(parts.map((_, i) => i))
  const out: number[][] = []
  while (left.size) {
    const ready = [...left].filter(i => (parts[i] as SwarmPart).after.every(a => a === i || a < 0 || a >= parts.length || !left.has(a)))
    const wave = ready.length ? ready : [...left]
    out.push(wave)
    for (const i of wave) left.delete(i)
  }
  return out
}
function waitLong($: EngineInterface, id: string) {
  const have = answers.get(id)
  if (have) return Promise.resolve(have)
  return Promise.race([new Promise<void>(res => waiting.set(id, res)).then(() => answers.get(id)), $.clock.sleep(SWARM_WAIT_MS).then(() => undefined)]).finally(() => waiting.delete(id))
}
async function runSwarm($: EngineInterface, goal: string, parts: SwarmPart[]): Promise<string> {
  // The parts show under the running step first, so the band lists the whole split before any helper starts.
  const now = await $.clock.now()
  const m = (await read($, meter)) ?? { tokens: 0, model: '' }
  const seed = parts.map((p): Part => ({ text: p.text, status: 'pending', owner: p.kind === 'general-purpose' ? 'helper' : p.kind }))
  await update($, list, l => {
    if (!l || !l.items.length)
      return { title: goal || 'Swarm', items: [{ text: goal || 'Swarm', status: 'active', fix: 'Split across helpers and merged', owner: OWNER_LEAD, startedAt: now, startTok: m.tokens, parts: seed }], at: now, tokAt: m.tokens, source: 'set' } as List
    const at = l.items.findIndex(i => i.status === 'active')
    const k = at >= 0 ? at : Math.max(0, l.items.findIndex(i => i.status !== 'done'))
    const step = l.items[k] as Item
    const have = step.parts ?? []
    const add = seed.filter(s => !have.some(h => h.text === s.text))
    return { ...l, items: l.items.map((i, n) => (n === k ? { ...i, parts: [...have, ...add].slice(0, PART_MAX) } : i)) }
  })
  const results: { text: string; kind: string; status: string; answer: string }[] = []
  const got = new Map<number, { status: string; answer: string }>()
  for (const wave of waves(parts)) {
    // At most a few at once; the rest of the wave starts as these end.
    const queue = [...wave]
    const worker = async () => {
      for (let i = queue.shift(); i !== undefined; i = queue.shift()) {
        const p = parts[i] as SwarmPart
        const earlier = p.after.filter(a => got.has(a) && a !== i).map(a => `Result of "${(parts[a] as SwarmPart).text}":\n${(got.get(a) as { answer: string }).answer}`)
        const home = await homeDir($)
        const progFile = home ? `${home}/.claude/progress/swarm-${await $.clock.now()}-${i}.count` : ''
        const report = progFile ? `\n\nOptional progress report: as you finish each unit of your work, overwrite ${progFile} with "<done> <total>" (for example "2 5"). It only drives a progress bar.` : ''
        const prompt = (earlier.length ? `${p.prompt}\n\n${earlier.join('\n\n')}` : p.prompt) + report
        try {
          const started = await $.agent.spawn({ prompt, description: p.text, subagentType: p.kind, ...(p.tier ? { model: ALIAS[p.tier] } : {}) } as any)
          if (started.deny || !started.agentId) {
            got.set(i, { status: 'refused', answer: String(started.deny ?? 'the helper could not start') })
            continue
          }
          if (progFile) progFiles.set(started.agentId, progFile)
          const ans = await waitLong($, started.agentId)
          answers.delete(started.agentId)
          progFiles.delete(started.agentId)
          got.set(i, ans ? { status: outcomeOf(ans) === 'ok' ? 'ok' : outcomeOf(ans), answer: ans.answer.trim().slice(0, SWARM_ANSWER_MAX) } : { status: 'timed out', answer: '' })
        } catch (err) {
          got.set(i, { status: 'error', answer: String((err as Error)?.message ?? err).slice(0, 200) })
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(SWARM_CONCURRENCY, wave.length) }, worker))
  }
  parts.forEach((p, i) => results.push({ text: p.text, kind: p.kind, ...(got.get(i) ?? { status: 'not run', answer: '' }) }))
  const bad = results.filter(r => r.status !== 'ok').length
  return [
    `Swarm done: ${results.length - bad} of ${results.length} parts ended well.`,
    ...results.map((r, i) => `\n[${i + 1}] ${r.text} (${r.kind}) — ${r.status}\n${r.answer || '(no answer)'}`),
    '\nYou are the lead: check each result against what was asked, redo or fix any part that failed, merge, then mark the steps done.',
  ].join('\n')
}

// A subagent's turn ended: how, how long, and what it cost.
async function agentEnded($: EngineInterface, agentId: string, e: { reason: string; answer: string; durationMs: number }) {
  const outcome = outcomeOf(e)
  const patch: Partial<Spawn> = { outcome, ms: Math.max(0, e.durationMs), tokens: agentTok.get(agentId) ?? 0 }
  const tokensOf = agentTok.get(agentId) ?? 0
  agentTok.delete(agentId)
  await endPart($, agentId, outcome === 'ok', tokensOf, Math.max(0, e.durationMs)).catch(() => undefined)
  const known = ((await read($, run))?.spawns ?? []).some(s => s.agentId === agentId)
  if (known) return settle($, agentId, patch)
  // Not in the running prompt: either its spawn call has not returned yet, or the prompt is over.
  ended.set(agentId, patch)
  trimMap(ended)
  return settle($, agentId, patch)
}

// The small model judges a text easy / medium / hard; cut off after 8 s so it never holds a spawn or a prompt.
async function judge($: EngineInterface, text: string): Promise<Tier | undefined> {
  try {
    const cap = $.clock.sleep(8000).then(() => undefined)
    const label = await Promise.race([$.model.classify(text.slice(0, 700), LABELS), cap])
    return label ? FROM_LABEL[label] : undefined
  } catch {
    return undefined
  }
}

// Where one subagent runs: the caller's own model if named, else rules, else the small model's judgement,
// else the prompt's tier, else mid. Rules and judgement are then checked against the log.
async function route($: EngineInterface, e: { subagentType: string; description: string; prompt: string; model?: string; parentModel: string }, promptTier: Tier | undefined) {
  if (e.model) return { tier: tierOf(e.model), model: undefined, why: e.description.startsWith(RETRY_PREFIX) ? ('retry' as const) : ('given' as const) }
  // Your pins are final: no rules, judgement or learning after them.
  const hay = `${e.subagentType} ${e.description}`.toLowerCase()
  const pinned = [...TIERS].reverse().find(t => cfg.pins[t].some(w => hay.includes(w)))
  if (pinned) return { tier: pinned, model: tierOf(e.parentModel) === pinned ? undefined : ALIAS[pinned], why: 'config' as const }
  let tier: Tier | undefined = TYPE_RULES[e.subagentType]
  let why: Spawn['why'] = 'rule'
  if (!tier) tier = WORD_RULES.find(([re]) => re.test(e.description))?.[1]
  if (!tier) {
    tier = await judge($, `${e.description}\n${e.prompt}`)
    why = 'classified'
  }
  if (!tier) {
    tier = promptTier ?? 'mid'
    why = 'default'
  }
  const lifted = escalate(tier, e.subagentType, await readLog($))
  if (lifted !== tier) {
    tier = lifted
    why = 'learned'
  }
  // The parent's own tier is what inherit gives, so there is nothing to rewrite.
  return { tier, model: tierOf(e.parentModel) === tier ? undefined : ALIAS[tier], why }
}

// A short title from the prompt: its first sentence, cut at 60.
const titleOf = (text: string) => {
  // Cut at a sentence end only (a dot inside a URL or a name is not one), with links shown as their host.
  const plain = text.replace(/https?:\/\/(?:www\.)?([^/\s?#]+)\S*/g, '$1')
  const first = oneLine(plain.split(/[.!?](?=\s|$)|\n/).find(s => s.trim()) ?? plain, 200)
  return first.length > 60 ? first.slice(0, 59).trimEnd() + '…' : first
}

// A prompt begins: it opens the log entry, draws the band if Claude has not got one going, and judges the
// prompt's tier in the background.
// What Claude is told when a request arrives over an open list: the app's tasks first, else the band's own steps.
function staleListNote(app: AppTask[] | null, own: List | null) {
  const tasks = (app ?? []).filter(t => t.status !== 'completed').map(t => t.text)
  const open = tasks.length ? tasks : own?.source === 'set' ? own.items.filter(i => i.status !== 'done').map(i => i.text) : []
  if (!open.length) return ''
  return `The task list on screen still shows earlier work (${open.slice(0, 5).join('; ')}). Before anything else, rewrite it to match this request, or confirm it still applies by updating it.`
}

async function begin($: EngineInterface, text: string) {
  retries = 0
  const now = await $.clock.now()
  const m = (await read($, meter)) ?? { tokens: 0, model: '' }
  const g = await read($, git)
  const entry: Entry = {
    id: String(now),
    at: now,
    text: oneLine(text, 160),
    where: g && g.label !== 'No repo' ? 'repo' : 'local',
    spawns: [],
    startTok: m.tokens,
    tokens: 0,
    ms: 0,
    outcome: 'running',
  }
  await update($, run, () => entry)
  persist($, entry)
  // Every prompt is recorded as it comes in, so the band never sits on an earlier request: a finished list (or the mod's own
  // row) gives way to a row for this prompt; a list still open gets the new input as a follow-up step at its end.
  const prev = await read($, list)
  if (prev?.source !== 'set' || prev.items.every(i => i.status === 'done')) {
    await applyList($, titleOf(text), [{ text: 'Your request is still open', status: 'active' }], 'auto')
  } else {
    const follow = `Follow-up: ${titleOf(text)}`
    // "Continue", "ok", "go on" resume the open list; they are not a new step.
    const bare = /^\s*(continue|go on|go ahead|keep going|proceed|resume|yes|yep|ok(ay)?|sure|thanks?)\W*$/i.test(text)
    if (!bare && !prev.items.some(i => i.text === follow))
      await update($, list, l => (l && l.source === 'set' ? { ...l, items: [...l.items, { text: follow, status: 'pending' as Status, model: l.items[l.items.length - 1]?.model }].slice(0, 60) } : l))
  }
  // The app's task list from a finished request is not this one's.
  await update($, appPlan, p => (p && p.every(t => t.status === 'completed') ? null : p)).catch(() => undefined)
  void judge($, text).then(async tier => {
    if (!tier) return
    const cur = await read($, run)
    if (cur?.id !== entry.id) return
    const next = { ...cur, tier: TIERS[Math.max(TIERS.indexOf(tier), cur.tier ? TIERS.indexOf(cur.tier) : 0)] }
    await update($, run, () => next)
    persist($, next)
  }).catch(() => undefined)
}

// The prompt ends: its numbers and outcome go to the log.
async function finish($: EngineInterface, reason: string) {
  const cur = await read($, run)
  if (!cur) return
  const now = await $.clock.now()
  const m = (await read($, meter)) ?? { tokens: 0, model: '' }
  const outcome: Entry['outcome'] = reason === 'answer' ? 'ok' : reason === 'aborted' ? 'aborted' : reason === 'refusal' ? 'refused' : 'error'
  const done: Entry = { ...cur, tokens: Math.max(0, m.tokens - cur.startTok), ms: Math.max(0, now - cur.at), outcome }
  await update($, run, () => null)
  persist($, done)
}

// A table of how each tier and kind of helper has done, from the log: the last LEARN_WINDOW scored ones.
function report(log: Entry[]): string {
  const scored = log.flatMap(x => (Array.isArray(x.spawns) ? x.spawns : [])).filter(s => s.outcome && s.outcome !== 'running' && s.outcome !== 'aborted')
  const row = (label: string, xs: Spawn[]) => {
    const recent = xs.slice(-LEARN_WINDOW)
    const ok = recent.filter(s => !failed(s.outcome)).length
    const tok = recent.reduce((n, s) => n + (s.tokens ?? 0), 0)
    return `${label.padEnd(18)} ${String(ok).padStart(2)}/${recent.length} ok · ${tok >= 1000 ? Math.round(tok / 1000) + 'k' : tok} tokens · ${xs.length} total`
  }
  const lines: string[] = []
  for (const t of TIERS) {
    const xs = scored.filter(s => s.tier === t)
    if (xs.length) lines.push(row(`${LABEL_OF[t]} (${t})`, xs))
  }
  const kinds = [...new Set(scored.map(s => s.kind).filter((k): k is string => !!k))]
  for (const k of kinds) {
    for (const t of TIERS) {
      const xs = scored.filter(s => s.kind === k && s.tier === t)
      if (xs.length) lines.push(row(`  ${k} · ${t}`, xs))
    }
  }
  const retried = scored.filter(s => s.why === 'retry').length
  const pins = TIERS.filter(t => cfg.pins[t].length).map(t => `${t}: ${cfg.pins[t].join(', ')}`)
  return [
    lines.length ? lines.join('\n') : 'No helpers scored yet.',
    `Reruns: ${cfg.retry ? 'on' : 'off'}${retried ? ` · ${retried} so far` : ''}`,
    `Pinned: ${pins.length ? pins.join(' · ') : 'none'}`,
  ].join('\n')
}

export const register: Register = (on, options) => {
  registerDoer(on, options)
  // The office (pixel strip of agents above the checklist) lives in office.tsx; its hooks are spelled out here.
  on('tool.call', async ($, e, next) => officeToolCall($, e, next))
  on('command.run', { command: 'office' }, async $ => officeCommand($))
  on('ui.render', { component: 'Pane', requestId: 'agent-office' }, async ($, e) => officePane($, e))
}

const registerDoer: Register = (on, options) => {
  cfg = readConfig(options)
  // Every prompt: logged, and the band drawn from it, so the band never waits on Claude calling set.
  on('prompt.submit', async ($, e, next0) => {
    const next = (e2: any) => officePrompt($, e2, next0)
    // A list still open when a new request arrives is the last request's until Claude rewrites it: say so to Claude.
    let sent = e
    try {
      if (!e.isMeta && !e.command && !e.text.trim().startsWith('/')) {
        const note = staleListNote(await read($, appPlan), await read($, list))
        if (note) sent = { ...e, context: [...(e.context ?? []), note] }
      }
    } catch {
      // Bookkeeping only.
    }
    const r = await next(sent)
    try {
      refreshGit($)
      if (!r.drop && !e.isMeta && !e.command && r.text.trim() && !r.text.trim().startsWith('/')) await begin($, r.text)
    } catch {
      // Bookkeeping only: the prompt itself is never touched.
    }
    return r
  })

  // Input that does not come through the composer (a peer session, a relay, a schedule, a Duet chat, a continuation) never
  // reaches prompt.submit as a typed prompt, so a turn that starts with no prompt recorded is recorded here: its band row
  // is drawn from whatever text it began with, and the run is logged like any other.
  on('turn.start', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId !== undefined) return r
    try {
      const cur = await read($, run)
      if (!cur || cur.outcome !== 'running') {
        const text = e.text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
        await begin($, text || 'New input from another chat')
      }
    } catch {
      // Bookkeeping only: the turn itself is never touched.
    }
    return r
  })

  on('turn.complete', async ($, e, next0) => {
    const next = (e2: any) => officeTurn($, e2, next0)
    const r = await next(e)
    if (e.agentId !== undefined) {
      const id = e.agentId
      answers.set(id, { reason: e.reason, answer: e.answer })
      trimMap(answers)
      waiting.get(id)?.()
      try {
        await agentEnded($, id, e)
      } catch {
        // Bookkeeping only: the subagent's answer is never touched.
      }
      // A failed helper is run again one tier up; its answer, if it worked, is shown beneath the first.
      try {
        const again = await retry($, id, e)
        if (again !== undefined) return { ...r, text: again }
      } catch {
        // The first answer stands.
      }
    } else {
      try {
        await finish($, e.reason)
      } catch {
        // Bookkeeping only.
      }
      refreshGit($)
      // Whatever the turn was doing is over: a step left running (Claude did not send a last update,
      // or the app has no wrap_up) is ticked off, so the ring never spins on a finished turn.
      // An answer that completed also closes the steps still to do (Claude rarely sends a last update);
      // a step waiting on the person stays open, and an aborted or failed turn leaves the rest alone.
      try {
        const prev = await read($, list)
        const closes = (s: Status) => s === 'active' || (e.reason === 'answer' && s === 'pending')
        if (prev?.items.some(i => closes(i.status)))
          await applyList($, prev.title, prev.items.map(i => ({ ...i, status: closes(i.status) ? 'done' : i.status })), 'set')
      } catch {
        // Bookkeeping only: the turn's end is never touched.
      }
    }
    return r
  })

  on('session.start', async ($, e, next0) => {
    const next = (e2: any) => officeSessionStart($, e2, next0)
    sessionCwd = String((e as { cwd?: unknown }).cwd ?? '')
    refreshGit($)
    // After the first screen is up, never in the way of it; every failure is swallowed.
    void $.clock.sleep(15000).then(() => selfUpdate($)).catch(() => undefined)
    // A new session may have a new HOME, and must read the counter even if the file is unchanged.
    syncPath = ''
    syncSeen = -1
    progPath = ''
    progSeen = ''
    bgSeen.clear()
    const checkSync = () => {
      void refreshSync($).catch(() => undefined)
      void refreshProgress($).catch(() => undefined)
    }
    checkSync()
    syncTimer?.cancel()
    syncTimer = $.clock.every(4000, checkSync)
    await $.command.register({ name: 'routing', description: 'How each model tier has done on helpers, and your overrides' }).catch(() => undefined)
    await $.tool.register({
      name: 'swarm',
      description: SWARM_DESC,
      isDeferred: false,
      inputSchema: {
        type: 'object',
        properties: {
          goal: { type: 'string', description: 'What the whole split achieves, in one line.' },
          parts: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                text: { type: 'string', description: 'The part, in a few words.' },
                prompt: { type: 'string', description: 'Everything the helper needs: files, what to do, what to return. It sees nothing else.' },
                kind: { type: 'string', description: "Helper type, e.g. 'Explore', 'general-purpose'." },
                tier: { type: 'string', enum: ['low', 'mid', 'high'], description: 'Cheapest that can do it; left out, the router picks.' },
                after: { type: 'array', items: { type: 'number' }, description: 'Indexes (from 0) of parts whose results this one needs first.' },
              },
              required: ['text', 'prompt'],
            },
          },
        },
        required: ['goal', 'parts'],
      },
    }).catch(() => undefined)
    await $.tool.register({
      name: 'set',
      description: DESCRIPTION,
      isDeferred: false,
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: "The overall problem, in plain words, 3-6 words (e.g. 'Checklist reads like jargon'). Not the person's prompt." },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                text: { type: 'string', description: "The problem, as the person would notice it, under 8 plain words (e.g. 'Finished steps don't show as done')." },
                fix: { type: 'string', description: "How it gets solved, one plain sentence under 16 words, no jargon (e.g. 'Tick a step off the moment its work ends')." },
                status: { type: 'string', enum: STATUSES },
                model: { type: 'string', description: 'Opus, Sonnet or Haiku: the model that runs this step.' },
                owner: { type: 'string', description: "'lead' or a helper type." },
                parts: {
                  type: 'array',
                  description: 'Independent parts of the step, each with an owner.',
                  items: {
                    type: 'object',
                    properties: {
                      text: { type: 'string' },
                      owner: { type: 'string' },
                      status: { type: 'string', enum: STATUSES },
                    },
                    required: ['text'],
                  },
                },
              },
              required: ['text', 'fix', 'status'],
            },
          },
        },
        required: ['items'],
      },
    }).catch(() => undefined)
    return next(e)
  })

  on('command.run', { command: 'routing' }, async $ => ({ text: report(await readLog($)) }))

  // Wherever Claude can draw the band, tell it what the band is for.
  on('prompt.compose', async ($, e, next) => {
    const r = await next(e)
    if (!e.tools.includes(SET_TOOL)) return r
    const add = [PROMPT_SECTION, ORCH_SECTION].filter(x => !r.sections.some(s => s.id === x.id))
    return add.length ? { ...r, sections: [...r.sections, ...add] } : r
  })

  // Note the model each subagent starts on, so an active step with no fix can show what its agent is on.
  on('agent.spawn', async ($, e, next) => {
    // Place the subagent on a tier first; a failure here only means it runs as asked.
    let input = e
    let placed: { tier: Tier; why: Spawn['why'] } | undefined
    try {
      const cur = await read($, run)
      const d = await route($, e, cur?.tier)
      placed = { tier: d.tier, why: d.why }
      if (d.model) input = { ...e, model: d.model }
      if (cur) {
        const spawn: Spawn = { description: oneLine(e.description, 80), tier: d.tier, model: d.model ?? (e.model || e.parentModel), why: d.why, kind: e.subagentType }
        // Built from the entry as it is now (the route step above can take seconds), so parallel spawns and an
        // ended prompt are never overwritten by a stale copy.
        let saved: Entry | null = null
        await update($, run, c => {
          saved = c ? { ...c, spawns: [...c.spawns, spawn].slice(-20), tier: c.tier && TIERS.indexOf(c.tier) > TIERS.indexOf(d.tier) ? c.tier : d.tier } : c
          return saved
        })
        const out = saved as Entry | null
        if (out) persist($, out)
      }
    } catch {
      input = e
    }
    const r = await next(input)
    try {
      if (!r.deny && r.agentId && r.model) {
        const id = r.agentId
        const model = r.model
        asked.set(id, { prompt: input.prompt, description: e.description, kind: e.subagentType, tier: placed?.tier ?? tierOf(model), why: placed?.why ?? 'given' })
        trimMap(asked)
        // The latest 50 are plenty for the running ones, so a long session never piles them up.
        await update($, agentModels, a => Object.fromEntries([...Object.entries(a ?? {}).slice(-49), [id, model]]))
        startedAt.set(id, await $.clock.now())
        trimMap(startedAt)
        await attach($, oneLine(e.description, 80), id)
        await linkPart($, oneLine(e.description, 80), id, e.subagentType ?? '')
      }
    } catch {
      // Bookkeeping only: a failure here never touches the spawn.
    }
    return r
  })

  // Count new tokens (uncached input, cache writes, output) of every response, subagents included.
  on('turn.step', async function* ($, e, next) {
    const r = yield* next(e)
    const u = r?.usage
    if (u) {
      const n = u.input_tokens + u.cache_creation_input_tokens + u.output_tokens
      if (e.agentId) {
        agentTok.set(e.agentId, (agentTok.get(e.agentId) ?? 0) + n)
        trimMap(agentTok)
      }
      await update($, meter, m => ({ tokens: (m?.tokens ?? 0) + n, model: e.agentId ? (m?.model ?? '') : u.model }))
    }
    return r
  })

  // A generation call is a row for as long as it runs. A call that answers "queued" with an id stays a row, and
  // ends when a later fetch or cancel result names that id with a closing word, or after JOB_MAX_MS.
  for (const [tool, kind] of Object.entries(GEN_KIND)) {
    on('tool.call', { tool } as any, async ($, e, next) => {
      const id = `j${++jobSeq}`
      const inp = e as unknown as Record<string, unknown>
      const label = oneLine(inp.prompt ?? inp.description ?? inp.name ?? inp.model ?? inp.model_id ?? inp.output_path ?? inp.path ?? '', 60)
      const since = await $.clock.now()
      await update($, jobs, js => [...(js ?? []), { id, kind, label, since }]).catch(() => undefined)
      let r: any
      let ref: string | undefined
      let keep = false
      try {
        r = await next(e as any)
        const text = String(r?.text ?? '')
        const q = r && !r.isError && !r.deny ? QUEUED.exec(text) : null
        if (q && !ENDED.test(text)) {
          keep = true
          ref = q[1]
        }
      } finally {
        await update($, jobs, js => (keep ? (js ?? []).map(j => (j.id === id ? { ...j, ...(ref ? { ref } : {}) } : j)) : (js ?? []).filter(j => j.id !== id))).catch(() => undefined)
      }
      return r
    })
  }
  for (const tool of GEN_POLL) {
    on('tool.call', { tool } as any, async ($, e, next) => {
      const r: any = await next(e as any)
      try {
        const text = String(r?.text ?? '')
        if (text && ENDED.test(text)) await update($, jobs, js => (js ?? []).filter(j => !j.ref || !text.includes(j.ref)))
      } catch {
        // Bookkeeping only.
      }
      return r
    })
  }

  on('tool.call', { tool: SWARM_TOOL }, async ($, e) => {
    const input = e as unknown as { goal?: unknown; parts?: unknown }
    const parts = parseSwarm(input.parts)
    if (!parts.length) return { result: 'Nothing to run: give parts, each with text and prompt.', text: 'Nothing to run: give parts, each with text and prompt.', isError: true } as any
    const text = await runSwarm($, oneLine(input.goal, 120), parts).catch(err => `Swarm failed: ${String((err as Error)?.message ?? err).slice(0, 200)}`)
    return { result: text, text } as any
  })

  on('tool.call', { tool: SET_TOOL }, async ($, e) => {
    try {
      const input = e as unknown as { title?: unknown; items?: unknown }
      const next = await applyList($, input.title, Array.isArray(input.items) ? input.items : [], 'set')
      const done = next ? next.items.filter(i => i.status === 'done').length : 0
      const open = next ? next.items.filter(i => i.status !== 'done').length : 0
      const split = !!next && next.items.some(i => i.owner || i.parts?.length)
      return { result: next ? `Checklist shown: ${done}/${next.items.length} done.${open >= 2 && !split ? UNSPLIT_NUDGE : ''}` : 'Checklist cleared.' }
    } catch {
      return { result: 'Checklist could not be updated.' }
    }
  })

  // The app's own task list is mirrored, read-only, under the band's steps; the band's own list is never touched by it.
  on('tool.call', { tool: 'mcp__ccd_turn__update_plan' }, async ($, e, next) => {
    const r = await next(e)
    try {
      await update($, appPlan, p => applyPlan(p, e as unknown as Record<string, unknown>))
      const at = await $.clock.now()
      await update($, appPlanAt, () => at)
    } catch {
      // Bookkeeping only.
    }
    return r
  })
  on('tool.call', { tool: 'TodoWrite' }, async ($, e, next) => {
    const r = await next(e)
    try {
      await update($, appPlan, p => applyPlan(p, e as unknown as Record<string, unknown>))
      const at = await $.clock.now()
      await update($, appPlanAt, () => at)
    } catch {
      // Bookkeeping only.
    }
    return r
  })

  // The turn's end (wrap_up) finishes the band's own running step. Nothing of the app's list is copied.
  on('tool.call', { tool: 'mcp__ccd_turn__wrap_up' }, async ($, e, next) => {
    const r = await next(e)
    try {
      const prev = await read($, list)
      // A job still writing the progress file keeps its row running across turns, so the bar stays until it ends.
      const job = await read($, progress)
      if (job && !job.est && job.done < job.total) return r
      // wrap_up says the work is done: running and not-yet-started steps close; one waiting on the person stays.
      if (prev?.items.some(i => i.status === 'active' || i.status === 'pending'))
        await applyList($, prev.title, prev.items.map(i => ({ ...i, status: i.status === 'wait' ? 'wait' : 'done' })), 'set')
    } catch {
      // Bookkeeping only: wrap_up itself is never touched.
    }
    return r
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // The office strip is hidden for now: no room for it beside the tasks. /office still opens its pane.
    const l0 = await read($, list)
    const mirrored = (await read($, appPlan)) ?? []
    // Background jobs alone are reason enough to draw the band.
    const idle = l0 === null && mirrored.length === 0 && ((await read($, jobs)) ?? []).length === 0
    if (e.props.hasSurvey || idle) {
      return next(e)
    }
    // The app's own tasks alone still draw the band, under a plain title.
    const base: List = l0 ?? { title: 'Tasks', items: [] }
    // Until Claude draws its own list, the app's tasks are the steps: live rows with a model, a mark and a bar, not a
    // bare list under an opening row. Parts and helpers move to the task in progress.
    // A list Claude set before this prompt and has not touched since is stale: while the app has its own open tasks,
    // those are the one list shown, instead of two lists with different counts side by side.
    const runNow = await read($, run)
    const staleSet = !!runNow && base.source === 'set' && base.at < runNow.at && base.items.some(i => i.status !== 'done') && mirrored.some(t => t.status !== 'completed')
    const promote = mirrored.length > 0 && (base.source === 'auto' || staleSet)
    const parts = base.items.flatMap(i => i.parts ?? [])
    const nowAt = Math.max(0, mirrored.findIndex(t => t.status === 'in_progress'), mirrored.findIndex(t => t.status !== 'completed'))
    // The app's list not written since this request began is the earlier request's.
    const appAt = await read($, appPlanAt)
    const appOld = !!runNow && appAt < runNow.at && mirrored.some(t => t.status !== 'completed')
    const l: List = promote
      ? { ...base, items: mirrored.map((t, n): Item => ({ text: t.text, status: t.status === 'completed' ? 'done' : t.status === 'in_progress' ? 'active' : 'pending', model: base.items[0]?.model, ...(n === nowAt && parts.length ? { parts } : {}) })) }
      : base
    // isOpen is kept in state for later use; the band always shows the list.
    await read($, isOpen)
    const ui = $.ui.resolve(e) as unknown as Record<string, any>
    const { Box, Text } = ui
    const Button = ui.Button
    const Svg = ui.Svg
    const graphic = e.surface !== 'terminal' && Svg !== undefined

    // Drawings pick light or dark colours themselves (see SCHEME); text rows take the app's own theme colours, so they always read.
    const P = VARP
    const G = GLYPHS
    // A row saved without a model (an older copy, or set before any response) shows the session's.
    const m = await read($, meter)
    const sessionModel = m?.model ? shortModel(m.model) : ''
    const g = await read($, git)
    const s = await read($, sync)
    const prog = await read($, progress)
    // A task list the model has not touched since this prompt began is carried over from earlier work: say so, and
    // do not run an estimate bar on it, so it never reads as live progress.
    const runEntry = await read($, run)
    const staleOwn = !!runEntry && l.source === 'set' && l.at < runEntry.at && l.items.some(i => i.status !== 'done')
    const stale = promote ? appOld : staleOwn
    const staleMin = stale ? Math.floor(((await $.clock.now()) - (promote ? appAt : l.at)) / 60_000) : 0
    const staleNote = `Not updated this turn${staleMin >= 1 ? `, last change ${staleMin}m ago` : ''}`
    // Context gauge: grey, amber from 75%, red from 85% (auto-compact is near).
    const usage = await $.session.usage().catch(() => undefined)
    // Rounded first, so the colour matches the number shown; not a number, no gauge.
    const rawPct = usage?.context.percent
    const pct = typeof rawPct === 'number' && Number.isFinite(rawPct) ? Math.min(100, Math.max(0, Math.round(rawPct))) : undefined
    // A step that is still running counts its tokens and time so far, so the figures move while work goes on.
    const nowT = await $.clock.now()
    const liveOf = (i: Item): Item =>
      i.status === 'active' && i.startedAt !== undefined && i.startTok !== undefined
        ? { ...i, status: 'done', tokens: Math.max(0, (m?.tokens ?? 0) - i.startTok), ms: Math.max(0, nowT - i.startedAt) }
        : i
    const total = runTotal(l.items.map(liveOf))
    // Where this prompt's subagents went: "Haiku 2 · Opus 1".
    const placed = new Map<string, number>()
    for (const sp of (await read($, run))?.spawns ?? []) placed.set(shortModel(sp.model), (placed.get(shortModel(sp.model)) ?? 0) + 1)
    const routed = [...placed].map(([k, n]) => `${k} ${n}`).join(' · ')
    // The line under each step: its fix; an active step with none shows what a running subagent on
    // the step's model is on.
    const models = (await read($, agentModels)) ?? {}
    const live = l.items.some(i => i.status === 'active')
      ? (await $.agent.list().catch(() => [])).filter(a => !a.parentId && ['pending', 'running', 'waiting'].includes(a.status))
      : []
    const explain = (i: Item) => {
      if (i.fix) return `${i.status === 'done' ? 'Fixed' : 'Fix'}: ${i.fix}`
      if (i.status !== 'active') return ''
      const model = i.model ?? sessionModel
      const d = live.find(a => models[a.id] && shortModel(models[a.id] ?? '') === model)?.description
      return d ? `Agent: ${d}` : ''
    }

    const done = l.items.filter(i => i.status === 'done')
    const rest = l.items.filter(i => i.status !== 'done')
    // The running step's own progress, from the job file (fresh and for this project); none without one.
    const progPct = prog && !(prog.est && stale) ? Math.round((prog.done / prog.total) * 100) : undefined
    // A task with a bar that has just finished keeps it full on its last step for a few seconds, then it goes.
    const justDone =
      progPct !== undefined && l.items.length > 0 && done.length === l.items.length && (await $.clock.now()) - l.at < FULL_MS
    const lastItem = l.items[l.items.length - 1]
    // A live job with no step marked running still belongs to the first step left open.
    const liveRun = runEntry !== null
    const jobItem = currentItem(l, liveRun && progPct !== undefined)
    const isCur = (i: Item) => i === jobItem && i.status !== 'active'
    // A step running on an estimate for 3+ minutes with no update: say so, so a slow or stuck tool call is not mistaken for progress.
    const mins = prog?.est && prog.since !== undefined ? Math.floor(((await $.clock.now()) - prog.since) / 60_000) : 0
    const slow = !stale && mins >= 3 ? `Running ${mins}m. If nothing changes, a tool may be slow or stuck.` : ''
    // Every step is drawn, so the band grows and shrinks with the list.
    let lvl = 0 // how tight the band must be to fit the rows the app gives it (set below)

    const glyph = (s: Status, k: string) =>
      graphic ? (
        s === 'active' ? (
          <Svg key={k} source={G[s]} alt={ALT[s]} width={BOX} height={LINE} isInteractive />
        ) : (
          <Svg key={k} source={G[s]} alt={ALT[s]} width={BOX} height={LINE} />
        )
      ) : (
        <Text key={k} color="text">
          {TEXT_MARK[s]}
        </Text>
      )

    const note = (k: string, text: string) => (
      <Text key={k} size="footnote" color="text">
        {text}
      </Text>
    )

    // Each row: model column (fixed width, so every glyph and task starts at the same x),
    // glyph, task text, then tokens / time against the right edge once the step is done.
    const nowItem = l.items.find(i => i.status === 'active') ?? jobItem ?? (live.length ? l.items.find(i => i.status !== 'done') : undefined)
    const now0 = await $.clock.now()
    // Each running helper's percent: reported when it does, else estimated from how long its kind usually takes.
    const hp = new Map<string, { pct: number; est: boolean }>()
    const partOf = new Map(l.items.flatMap(i => (i.parts ?? []).flatMap(p => (p.agentId ? ([[p.agentId, p]] as const) : []))))
    await Promise.all(
      [...new Set([...live.map(a => a.id), ...[...partOf.values()].filter(p => p.status === 'active').map(p => p.agentId as string)])].map(async id => {
        const part = partOf.get(id)
        const since = startedAt.get(id) ?? part?.startedAt
        const got = await helperPct($, id, since ?? now0, part?.owner)
        // With neither a report nor a start time, any percent would be made up: keep the sliding bar.
        if (since !== undefined || !got.est) hp.set(id, got)
      }),
    )
    const agentRow = (a: (typeof live)[number], k: string) => {
      const t0 = startedAt.get(a.id)
      const info = [oneLine(a.description ?? 'Helper', 60), shortModel(models[a.id] ?? ''), t0 !== undefined ? mmss(Math.max(0, now0 - t0)) : ''].filter(Boolean).join(' · ')
      return (
        <Box key={k} flexDirection="row" alignItems="center" gap="sm">
          {graphic ? (
            hp.has(a.id) ? (
              <Svg key="b" source={miniBar(P, (hp.get(a.id) as { pct: number }).pct, (hp.get(a.id) as { est: boolean }).est)} alt={`Helper running ${(hp.get(a.id) as { est: boolean }).est ? 'about ' : ''}${(hp.get(a.id) as { pct: number }).pct}%`} width={MINI_W} height={LINE} isInteractive />
            ) : (
              <Svg key="b" source={agentBar(P)} alt="Helper running" width={AGENT_BAR_W} height={LINE} isInteractive />
            )
          ) : null}
          <Text key="i" size="footnote" color="text" wrap="truncate-end">
            {graphic ? info : `… ${info}`}
          </Text>
        </Box>
      )
    }
    const jobList = (await read($, jobs)) ?? []
    const appTasks = promote ? [] : mirrored
    const liveIds = new Set(nowItem && live.length ? live.map(a => a.id) : [])
    const others0 = (await $.agent.list().catch(() => [])).filter(a => ['pending', 'running', 'waiting'].includes(a.status) && !liveIds.has(a.id))
    // Helpers still running mean the work is not over, whatever the steps say: the count and bar never reach full while one runs.
    const helpersRun = live.length > 0 || others0.length > 0
    const doneN = helpersRun && done.length === l.items.length ? l.items.length - 1 : done.length
    // The bar follows the helpers: the steps still open share the fraction of this prompt's helpers that have ended.
    const sp = runEntry?.spawns ?? []
    const frac = sp.length ? sp.filter(x => x.outcome !== undefined && x.outcome !== 'running').length / sp.length : 0
    const openN = Math.max(l.items.length - doneN, 0)
    const pctBar = Math.min(helpersRun ? 99 : 100, Math.round(((l.items.length - openN + (helpersRun ? frac * openN : 0)) / l.items.length) * 100))
    const jobRow = (j: Job, k: string) => {
      const info = [j.kind, oneLine(j.label, 50), mmss(Math.max(0, now0 - j.since))].filter(Boolean).join(' · ')
      return (
        <Box key={k} flexDirection="row" alignItems="center" gap="sm">
          {graphic ? <Svg key="b" source={agentBar(P)} alt={`${j.kind} running`} width={AGENT_BAR_W} height={LINE} isInteractive /> : null}
          <Text key="i" size="footnote" color="text" wrap="truncate-end">
            {graphic ? info : `… ${info}`}
          </Text>
        </Box>
      )
    }
    // Orchestration: the parts of each step, with who owns them. Tight bands show only the running step's parts.
    const partAgents = new Set(l.items.flatMap(i => (i.parts ?? []).flatMap(p => (p.agentId ? [p.agentId] : []))))
    const partsShown = (i: Item): Part[] => (lvl >= 1 && i.status !== 'active' ? [] : i.parts ?? [])
    const partRow = (p: Part, k: string) => (
      <Box key={k} flexDirection="row" alignItems="center" gap="sm">
        {glyph(p.status === 'done' ? 'done' : p.status === 'active' ? 'active' : 'pending', k + 'g')}
        <Box key={k + 'o'} width={12} flexShrink={0}>
          <Text key="o" size="footnote" weight="medium" color="text" wrap="truncate-end">
            {p.owner ?? OWNER_LEAD}
          </Text>
        </Box>
        <Box key={k + 't'} flexGrow={1} flexShrink={1}>
          <Text key="t" size="footnote" color="text" wrap="truncate-end">
            {p.text}
          </Text>
        </Box>
        {graphic ? (
          <Svg
            key="pb"
            source={partBar(P, p.status === 'done' ? 'done' : p.status === 'active' ? 'active' : 'pending', p.agentId ? hp.get(p.agentId) : undefined)}
            alt={
              p.status === 'done'
                ? 'Part done'
                : p.status === 'active'
                  ? `Part running${p.agentId && hp.has(p.agentId) ? ` ${(hp.get(p.agentId) as { est: boolean }).est ? 'about ' : ''}${(hp.get(p.agentId) as { pct: number }).pct}%` : ''}`
                  : 'Part not started'
            }
            width={MINI_W}
            height={LINE}
            isInteractive={p.status === 'active'}
          />
        ) : null}
        {p.outcome === 'failed' ? (
          <Text key="f" size="footnote" color="error">
            failed
          </Text>
        ) : null}
        {p.tokens !== undefined && p.ms !== undefined ? (
          <Text key="s" size="footnote" color="text" tabular>
            {`${fmtTok(p.tokens)} T / ${fmtTime(p.ms)}`}
          </Text>
        ) : null}
      </Box>
    )
    const whyOf = (i: Item) => (lvl >= 1 && !(i.status === 'active' || isCur(i)) ? '' : [explain(i), i === jobItem && slow ? slow : ''].filter(Boolean).join(' · '))
    const row = (i: Item, k: string) => {
      const isDone = i.status === 'done'
      const isNow = i.status === 'active' || isCur(i)
      const took = stats(liveOf(i))
      const why = whyOf(i)
      const line = (
        <Box key="l" flexDirection="row" alignItems="center" gap="sm">
          <Text key="t" color="text" weight="regular" wrap="truncate-end">
            {i.text}
          </Text>
          {isNow || i === jobItem || (justDone && i === lastItem) ? (
            graphic && progPct !== undefined && (i === jobItem || (justDone && i === lastItem)) ? (
              <Svg key="w" source={bar(P, justDone ? 100 : progPct, !!prog?.est && !justDone)} alt={`${justDone ? 100 : progPct}% done`} width={BAR_W} height={LINE} isInteractive />
            ) : graphic ? (
              <Svg key="w" source={busy(P.grey)} alt="in progress" width={BUSY_W} height={LINE} />
            ) : progPct !== undefined && (i === jobItem || (justDone && i === lastItem)) ? (
              <Text key="w" color="text" tabular>
                {`${prog?.est && !justDone ? '~' : ''}${justDone ? 100 : progPct}%`}
              </Text>
            ) : (
              <Text key="w" color="text" italic>
                in progress
              </Text>
            )
          ) : null}
        </Box>
      )
      // With a fix line the row tops-aligns, so the model and glyph stay on the step's own line.
      const main = (
        <Box key={k} flexDirection="row" alignItems={why ? 'flex-start' : 'center'} gap="sm">
          <Box key={k + 'm'} width={7} flexShrink={0}>
            <Text key="m" size="footnote" weight="medium" color="text" wrap="truncate-end">
              {i.model ?? sessionModel}
            </Text>
          </Box>
          {glyph(isNow ? 'active' : i.status, k + 'g')}
          <Box key={k + 'b'} flexGrow={1} flexShrink={1} flexDirection="column">
            {line}
            {why ? (
              <Text key="y" size="footnote" color="text" wrap="truncate-end">
                {why}
              </Text>
            ) : null}
          </Box>
          {took ? (
            <Text key={k + 's'} size="footnote" color="text" tabular>
              {took}
            </Text>
          ) : null}
        </Box>
      )
      const myParts = partsShown(i)
      const myLive = i === nowItem ? live.filter(a => !partAgents.has(a.id)) : []
      if (myParts.length === 0 && myLive.length === 0) return main
      return (
        <Box key={k + 'w'} flexDirection="column" gap="xs">
          {main}
          <Box key={k + 'a'} flexDirection="column" gap="xs" paddingLeft="lg">
            {myParts.map((p, n) => partRow(p, k + 'p' + n))}
            {myLive.map((a, n) => agentRow(a, k + 'a' + n))}
          </Box>
        </Box>
      )
    }

    // Indented past the step's glyph, so a task reads as part of the problem above it.
    const appRow = (t: AppTask, k: string) => (
      <Box key={k} flexDirection="row" paddingLeft="lg">
        <Box key={k + 'r'} flexDirection="row" alignItems="center" gap="sm">
          <Box key={k + 'm'} width={7} flexShrink={0} />
          {glyph(t.status === 'completed' ? 'done' : t.status === 'in_progress' && !appOld ? 'active' : 'pending', k + 'g')}
          <Text key={k + 't'} color="text" dimColor={appOld} wrap="truncate-end">
            {t.text}
          </Text>
        </Box>
      </Box>
    )

    // The app gives the band at most maxRows rows and scrolls the rest out of sight, which hides the title or the last
    // task. So when everything will not fit, tighten in steps: fixes only on the running step, then finished rows fold
    // into the counts, then the furthest pending ones. With room, every task, helper and job shows in full.
    const maxRows = typeof e.props?.maxRows === 'number' ? e.props.maxRows : 999
    const open0 = (l.items as Item[]).filter(i => i.status !== 'done')
    const openSteps = open0.length ? open0 : (l.items as Item[]).slice(-1)
    const openApp = appTasks.filter(t => t.status !== 'completed')
    const fits = (level: number) => {
      const st = level >= 2 ? openSteps : l.items
      const ap = level >= 2 ? openApp : appTasks
      const fixes = st.filter(i => (level >= 1 ? i.status === 'active' : true) && !!explain(i)).length
      const partRows = (level >= 1 ? l.items.filter(i => i.status === 'active') : st).reduce((n, i) => n + (i.parts?.length ?? 0), 0)
      const rows = partRows + 2 + (l.items.length > 1 ? (level >= 1 ? 1 : 2) : 0) + st.length + fixes + ap.length + others0.length + jobList.length + (stale ? 1 : 0)
      return rows * 1.15 + 1 <= maxRows
    }
    while (lvl < 3 && !fits(lvl)) lvl += 1
    // No card or border of its own: the app's grey tray around the band is the frame.
    // The rows, each with the height it takes (px, as measured: a line row 36, one with a fix line 56, a note 28).
    type Unit = { key: string; px: number; el: any }
    const units: Unit[] = []
    if (l.items.length > 1) {
      const pctAll = pctBar
      units.push({
        key: 'overall',
        px: lvl >= 1 ? 28 : 56,
        el: (
          <Box key="overall" flexDirection="column" gap="xs">
            {lvl >= 1 ? null : note('more', `${doneN} of ${l.items.length} done · ${pctAll}%`)}
            {graphic ? <Svg key="ob" source={wideBar(P, pctAll)} alt={`${doneN} of ${l.items.length} steps done`} height={LINE} isInteractive /> : null}
          </Box>
        ),
      })
    }
    // The split at a glance: who owns what and how far the parts have got; or a flag that nothing is split yet.
    const allParts = l.items.flatMap(i => i.parts ?? [])
    const owners = new Set([...allParts.map(p => p.owner ?? OWNER_LEAD), ...l.items.flatMap(i => (i.owner ? [i.owner] : []))])
    if (allParts.length > 0) {
      const doneParts = allParts.filter(p => p.status === 'done').length
      units.push({ key: 'team', px: 28, el: note('team', `Team · ${owners.size} owner${owners.size === 1 ? '' : 's'} · ${doneParts} of ${allParts.length} parts done`) })
    } else if (l.source === 'set' && l.items.filter(i => i.status !== 'done').length >= 2 && owners.size === 0) {
      units.push({ key: 'unsplit', px: 28, el: note('unsplit', 'Not split into parts yet') })
    }
    // Tightest band: the rows left after the title and the notes are shared between the band's own steps and the app's tasks, so neither list vanishes.
    const budget = Math.max(2, maxRows - 6)
    const stepsCap = lvl >= 3 ? Math.min((lvl >= 2 ? openSteps : l.items).length, openApp.length ? Math.max(1, Math.ceil(budget / 2)) : budget + 1) : undefined
    const appCap = lvl >= 3 ? Math.max(0, Math.min(openApp.length, budget - (stepsCap ?? 0))) : undefined
    const stepsShown = (lvl >= 2 ? openSteps : l.items).slice(0, stepsCap)
    // The app's tasks sit under the problem being worked on: the running step, else the first one left open. If that
    // step is cut off or there is none, they follow the last step shown.
    const host = nowItem ?? l.items.find(i => i.status !== 'done') ?? l.items[l.items.length - 1]
    const hostAt = host && stepsShown.includes(host) ? stepsShown.indexOf(host) : stepsShown.length - 1
    const appUnits: Unit[] = [...(lvl >= 2 ? openApp : appTasks)].sort((x, y) => Number(y.status === 'completed') - Number(x.status === 'completed')).slice(0, appCap).map((t, n) => ({ key: 'a' + n, px: 36, el: appRow(t, 'a' + n) }))
    stepsShown.forEach((i, n) => {
      const liveHere = (i === nowItem ? live.filter(a => !partAgents.has(a.id)).length * 24 : 0) + partsShown(i).length * 28
      units.push({ key: 'r' + n, px: 36 + (whyOf(i) ? 20 : 0) + liveHere, el: row(i, 'r' + n) })
      if (n === hostAt) units.push(...appUnits)
    })
    if (stepsShown.length === 0) units.push(...appUnits)
    others0.forEach((a, n) => units.push({ key: 'x' + n, px: 28, el: agentRow(a, 'x' + n) }))
    jobList.forEach((j, n) => units.push({ key: 'j' + n, px: 28, el: jobRow(j, 'j' + n) }))
    if (stale) units.push({ key: 'stale', px: 28, el: note('stale', staleNote) })
    // The spring chases the total. Growing, only the rows it has reached are drawn (the rest ease in); falling, every
    // row is drawn at once and a blank spacer, shrinking, holds the space.
    const target = units.reduce((n, u) => n + u.px, 0)
    const nowS = await $.clock.now()
    if (!cfg.motion || spring === null) spring = { x: target, v: 0, at: nowS }
    else spring = stepSpring(spring, target, nowS)
    if (springSettled(spring, target)) {
      spring = { x: target, v: 0, at: nowS }
      springTimer?.cancel()
      springTimer = undefined
    } else if (!springTimer) {
      springTimer = $.clock.every(33, () => void Promise.resolve($.ui.invalidate('ui.render')).catch(() => {}))
    }
    const reach = spring.x
    let shownPx = 0
    const visible: any[] = []
    for (const u of units) {
      if (reach >= target || shownPx + u.px <= reach + 1) {
        visible.push(u.el)
        shownPx += u.px
      } else break
    }
    const gapPx = Math.round(Math.max(0, reach >= target ? reach - target : reach - shownPx))
    const spacer =
      gapPx < 2 ? null : graphic ? (
        <Svg key="spring" source={`<svg xmlns="http://www.w3.org/2000/svg" width="1" height="${gapPx}"/>`} alt="spacer" width={1} height={gapPx} />
      ) : (
        <Box key="spring" height={Math.max(0, Math.round(gapPx / LINE))} />
      )

    const own = (
      <Box key="doer" flexDirection="column" paddingX="md" paddingTop={0} paddingBottom={0}>
        <Box key="head" flexDirection="row" alignItems="center" gap="sm" marginBottom="sm">
          <Box key="tb" flexGrow={1} flexShrink={1}>
            <Text key="title" weight="bold" color="text" wrap="truncate-end">
              {l.title}
            </Text>
          </Box>
          {lvl >= 1 && l.items.length > 1 ? (
            <Text key="ofn" size="footnote" color="text" tabular>
              {`${doneN} of ${l.items.length} done`}
            </Text>
          ) : null}
          {routed ? (
            <Text key="routed" size="footnote" color="text" wrap="truncate-end">
              {routed}
            </Text>
          ) : null}
          {total ? (
            <Text key="total" size="footnote" color="text" tabular>
              {total}
            </Text>
          ) : null}
          {pct !== undefined ? (
            <Text key="ctx" size="footnote" color={pct >= 85 ? 'error' : pct >= 75 ? 'warning' : 'text'} tabular>
              {`Context ${pct}%`}
            </Text>
          ) : null}
          {g ? (
            <Text key="git" size="footnote" color={g.tone === 'alert' ? 'error' : 'text'} wrap="truncate-end">
              {g.label}
            </Text>
          ) : null}
          {s && g && g.label !== 'No repo' && (!s.repo || (!!g.remote && repoKey(g.remote) === repoKey(s.repo))) ? (
            <Text key="sync" size="footnote" color={s.lastFailed ? 'error' : 'text'} tabular>
              {`${s.pushed} pushed · ${s.failed} failed`}
            </Text>
          ) : null}
        </Box>
        <Box key="rows" flexDirection="column" gap="sm">
          {visible}
          {spacer}
        </Box>
      </Box>
    )
    // The band holds one tree on this engine: let the mods beneath draw too, above the list.
    const others = await next(e)
    if (others == null) return own
    return (
      <Box flexDirection="column">
        <Box key="others">{others}</Box>
        {own}
      </Box>
    )
  })
}
