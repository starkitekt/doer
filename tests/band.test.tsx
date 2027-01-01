// SPDX-License-Identifier: MIT
// Copyright (c) 2026 starkitekt. Doer: live-checklist mod, https://github.com/starkitekt/doer
// Adversarial tests: garbage input, odd timing, failing engine calls, every surface.
// Run with `claude plugin test .` in the repo root.

import { expect, mock, test as baseTest } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

// Every test runs with the spring off, so a draw is the settled band; the motion tests turn it on.
const test: typeof baseTest = ((name: string, a: any, b?: any) =>
  typeof a === 'function' ? baseTest(name, { options: { motion: false } }, a) : baseTest(name, { ...a, options: { motion: false, ...(a.options ?? {}) } }, b)) as any
type $T = Parameters<TestBody>[0]
type OnT = Parameters<TestBody>[1]
type Surface = 'terminal' | 'desktop' | 'vscode' | 'mobile'
type Proc = { exitCode: number; stdout: string } | 'throw'

const SET = 'mcp__live-checklist__set'
const PLAN = 'mcp__ccd_turn__update_plan'
const WRAP = 'mcp__ccd_turn__wrap_up'
const PLUGIN = 'live-checklist'
const PROPS = { hasSurvey: false, isWorking: true, maxRows: 20, bodyColumns: 80, scroll: { offset: 0, bodyRows: 20 } } as any
const MIN = 60_000
const IMG = 'mcp__figma-remote__generate_image'
const POLL = 'mcp__figma-remote__weave_get_model_run_output'

type World = {
  theme?: unknown
  configThrows?: boolean
  usage?: { percent?: number } | 'throw'
  agents?: unknown[] | 'throw'
  spawn?: unknown
  seen?: any[]
  git?: (argv: readonly string[]) => Proc
  sync?: { text: string; mtime: number } | null
  progress?: { text: string; mtime: number } | null
  plan?: 'ok' | 'error' | 'deny'
  hold?: Promise<void>
  genText?: string
  pollText?: string
}

// The engine beneath the plugin, stubbed call by call. A stub that throws is skipped by the kit,
// so the plugin's call rejects, as a failing engine call would.
async function boot($: $T, on: OnT, w: World = {}) {
  const clock = mock.clock(on, { now: 1_000_000 })
  mock.env(on, { HOME: '/home/t' })
  const proc = (r: Proc) => {
    if (r === 'throw') throw new Error('spawn failed')
    return { value: { ...r, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  }
  on('tool.register', () => ({ value: { tool: SET } }) as any)
  on('session.start', (_, e) => ({ cwd: (e as any).cwd }) as any)
  on('process.run', (_, e) => proc((w.git ?? (() => 'throw' as const))((e as any).argv)) as any)
  const file = (e: unknown) => (String((e as any).path ?? '').endsWith('progress.count') ? w.progress : w.sync)
  on('fs.stat', (_, e) => {
    const f = file(e)
    if (!f) throw new Error('ENOENT')
    return { value: { kind: 'file', size: f.text.length, mtimeMs: f.mtime, isLink: false } } as any
  })
  on('fs.read', (_, e) => {
    const f = file(e)
    if (!f) throw new Error('ENOENT')
    return { value: f.text } as any
  })
  on('config.list', () => {
    if (w.configThrows) throw new Error('config down')
    return { value: [{ key: 'theme', label: 'Theme', kind: 'string', value: w.theme ?? 'light' }] } as any
  })
  on('session.usage', () => {
    if (w.usage === 'throw') throw new Error('usage down')
    return { value: { startedAt: 0, context: { window: 200_000, ...(w.usage ?? {}) }, rateLimits: [] } } as any
  })
  on('agent.list', () => {
    if (w.agents === 'throw') throw new Error('agents down')
    return { value: w.agents ?? [] } as any
  })
  on('agent.spawn', (_, e) => {
    w.seen?.push(e)
    return (w.spawn ?? (w.seen ? { model: (e as any).model ?? 'claude-opus-5-5', agentId: 'a' + w.seen.length } : { model: 'claude-haiku-5-5', agentId: 'a1' })) as any
  })

  // The app's own task list tools, answered as the app would.
  on('tool.call', { tool: PLAN } as any, () =>
    (w.plan === 'deny' ? { deny: 'no' } : w.plan === 'error' ? { result: 'bad', text: 'bad', isError: true } : { result: 'Plan shown.' }) as any)
  on('tool.call', { tool: IMG } as any, async () => {
    await w.hold
    return { result: 'x', text: w.genText ?? 'Image ready' } as any
  })
  on('tool.call', { tool: POLL } as any, () => ({ result: 'x', text: w.pollText ?? '' }) as any)
  on('tool.call', { tool: WRAP } as any, () => ({ result: 'Wrapped.' }) as any)
  // What the engine draws when the plugin hands the band back.
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e) as any
    return <Text>engine</Text>
  })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true } as any)
  await clock.settle()
  const set = async (input: object) => ((await $.tool.call({ tool: SET, ...input } as any)) as any)?.result as string
  const plan = async (input: object) => (await $.tool.call({ tool: PLAN, ...input } as any)) as any
  const wrap = async () => (await $.tool.call({ tool: WRAP, recap: 'r' } as any)) as any
  const draw = async (surface: Surface = 'desktop', props: object = {}) => {
    const ui = await $.ui.mount({ plugin: PLUGIN, surface, component: 'AbovePrompt', props: { ...PROPS, ...props } })
    const texts = (await ui.findAll({ type: 'Text' } as any)).map(t => ({ text: t.text, color: t.props.color }))
    const svgs = surface === 'terminal' ? [] : (await ui.findAll({ type: 'Svg' } as any)).map(s => String(s.props.alt)).filter(a => !a.startsWith('Office with') && !a.endsWith('steps done') && a !== 'spacer')
    await ui.unmount()
    const all = texts.map(t => t.text).filter(t => !t.startsWith('Office'))
    return { texts, svgs, all, color: (text: string) => texts.find(t => t.text === text)?.color }
  }
  return { clock, set, plan, wrap, draw }
}

const step = (text: string, status: string, extra: object = {}) => ({ text, status, ...extra })

// ---- Input ----------------------------------------------------------------------------------

test('payloads with no usable steps clear the band and never throw', async ($, on) => {
  const { set, draw } = await boot($, on)
  const junk: object[] = [
    {},
    { items: 'nope' },
    { items: null },
    { items: { 0: step('a', 'done') } },
    { items: [null, 1, 'str', [], true] },
    { items: [{}] },
    { items: [{ status: 'done' }] },
    { items: [step('   ', 'active')] },
    { items: [step('\n\t', 'done')] },
    { items: [{ text: { nested: 1 }, status: 'done' }] },
    { items: [{ text: ['a', 'b'], status: 'done' }] },
    { items: [{ text: null, status: 'pending' }] },
  ]
  for (const input of junk) {
    await set({ title: 'Seed', items: [step('seed', 'pending')] })
    expect(await set(input)).toBe('Checklist cleared.')
    expect((await draw()).all).toEqual(['engine'])
  }
})

test('a number as step text is kept as its digits', async ($, on) => {
  const { set, draw } = await boot($, on)
  await set({ title: 'T', items: [{ text: 42, status: 'pending' }] })
  expect((await draw()).all).toContain('42')
})

test('long text and titles are capped, and kept on one line', async ($, on) => {
  const { set, draw } = await boot($, on)
  await set({ title: 'Title\nwith\r\nbreaks ' + 'T'.repeat(5000), items: [step('line one\nline two\t' + 'x'.repeat(10_000), 'pending')] })
  const { all } = await draw()
  const title = all[0] ?? ''
  const row = all.find(t => t.startsWith('line')) ?? ''
  expect(title.length).toBeLessThanOrEqual(120)
  expect(row.length).toBeLessThanOrEqual(200)
  expect(title).toStartWith('Title with breaks')
  expect(row).toStartWith('line one line two x')
  for (const t of all) expect(t).not.toMatch(/[\r\n\t]/)
})

test('an empty, blank or non-text title reads Tasks; a number is kept', async ($, on) => {
  const { set, draw } = await boot($, on)
  for (const title of ['', '   ', NaN, null, { a: 1 }, ['x'], undefined]) {
    await set({ title, items: [step('a', 'pending')] })
    expect((await draw()).all[0]).toBe('Tasks')
  }
  await set({ title: 42, items: [step('a', 'pending')] })
  expect((await draw()).all[0]).toBe('42')
})

test('an unknown status counts as not started', async ($, on) => {
  const { set } = await boot($, on)
  const r = await set({ title: 'T', items: [step('a', 'DONE'), step('b', 'finished'), { text: 'c', status: 7 }, step('d', 'done')] })
  expect(r).toStartWith('Checklist shown: 1/4 done.')
})

test('a thousand steps: the band fits the rows it is given, finished ones fold into the count', async ($, on) => {
  const { set, draw } = await boot($, on)
  const items = [...Array.from({ length: 500 }, (_, n) => step(`done ${n}`, 'done')), ...Array.from({ length: 500 }, (_, n) => step(`todo ${n}`, 'pending'))]
  expect(await set({ title: 'Big', items })).toStartWith('Checklist shown: 500/1000 done.')
  const { all } = await draw()
  expect(all.some(t => t.startsWith('500 of 1000 done'))).toBe(true)
  const rows = all.filter(t => /^(done|todo) \d+$/.test(t))
  expect(rows.length).toBeLessThanOrEqual(20)
  expect(rows.some(t => t.startsWith('done'))).toBe(false)
  expect(rows[0]).toBe('todo 0')
})

test('the band grows to hold every task, in order', async ($, on) => {
  const { set } = await boot($, on)
  const items = Array.from({ length: 6 }, (_, n) => step(`t${n}`, n < 2 ? 'done' : 'pending'))
  await set({ title: 'P', items })
  const ui = await $.ui.mount({ plugin: PLUGIN, surface: 'desktop', component: 'AbovePrompt', props: { ...PROPS } })
  const rows = async () => (await ui.findAll({ type: 'Text' } as any)).map(t => t.text).filter(t => /^t\d$/.test(t))
  expect(await rows()).toEqual(['t0', 't1', 't2', 't3', 't4', 't5'])
  await ui.unmount()
})

test('model names shorten, and a blank one falls back', async ($, on) => {
  const { set, draw } = await boot($, on)
  await set({ title: 'T', items: [step('a', 'pending', { model: 'claude-sonnet-5-5' }), step('b', 'pending', { model: 'HAIKU' })] })
  const one = (await draw()).all
  for (const m of ['Sonnet', 'Haiku']) expect(one).toContain(m)
  await set({ title: 'T2', items: [step('c', 'pending', { model: '  some-very-long-model  ' }), step('d', 'pending', { model: '   ' }), step('e', 'pending', { model: 12 })] })
  expect((await draw()).all).toContain('some-ver')
})

test('a fix is trimmed, capped, single-line, and ignored when not a string', async ($, on) => {
  const { set, draw } = await boot($, on)
  await set({ title: 'T', items: [step('a', 'active', { fix: '  retry\nonce more ' + 'g'.repeat(500) })] })
  const fix = (await draw()).all.find(t => t.startsWith('Fix: ')) ?? ''
  expect(fix).toStartWith('Fix: retry once more g')
  expect(fix.length).toBeLessThanOrEqual('Fix: '.length + 160)
  await set({ title: 'T2', items: [step('b', 'active', { fix: { x: 1 } })] })
  expect((await draw()).all.some(t => t.startsWith('Fix: '))).toBe(false)
})

test('every step shows its fix, and a done one reads Fixed', async ($, on) => {
  const { set, draw } = await boot($, on)
  await set({ title: 'T', items: [step('a', 'done', { fix: 'f1' }), step('b', 'active', { fix: 'f2' }), step('c', 'pending', { fix: 'f3' }), step('d', 'wait')] })
  expect((await draw()).all.filter(t => /^Fix(ed)?: /.test(t))).toEqual(['Fixed: f1', 'Fix: f2', 'Fix: f3'])
  await set({ title: 'T2', items: [step('a', 'done', { fix: 'f1' }), step('b', 'done', { fix: 'f2' })] })
  expect((await draw()).all.filter(t => /^Fix(ed)?: /.test(t))).toEqual(['Fixed: f1', 'Fixed: f2'])
})

test('a fix stays with its step when a later update leaves it out, but not with a renamed one', async ($, on) => {
  const { set, draw } = await boot($, on)
  await set({ title: 'T', items: [step('a', 'active', { fix: 'keep me' }), step('b', 'pending', { fix: 'old b' })] })
  await set({ title: 'T', items: [step('a', 'done'), step('b2', 'done')] })
  const { all } = await draw()
  expect(all).toContain('Fixed: keep me')
  expect(all).not.toContain('Fix: old b')
  expect(all).not.toContain('Fixed: old b')
})

// ---- Step identity and timing ---------------------------------------------------------------

test('a new list does not inherit the old list fixes, models or timers', async ($, on) => {
  const { set, draw, clock } = await boot($, on)
  await set({ title: 'Alpha', items: [step('Find leak', 'active', { fix: 'old problem', model: 'Opus' })] })
  await clock.advance(10 * MIN)
  await set({ title: 'Beta', items: [step('Write docs', 'active')] })
  const during = await draw()
  expect(during.all).not.toContain('Fix: old problem')
  expect(during.all).not.toContain('Opus')
  await clock.advance(2 * MIN)
  await set({ title: 'Beta', items: [step('Write docs', 'done')] })
  expect((await draw()).all).toContain('0 T / 2m')
})

test('a renamed step in the same list keeps its start', async ($, on) => {
  const { set, draw, clock } = await boot($, on)
  await set({ title: 'T', items: [step('Fix bug', 'active')] })
  await clock.advance(3 * MIN)
  await set({ title: 'T', items: [step('Fix the bug', 'active')] })
  await clock.advance(2 * MIN)
  await set({ title: 'T', items: [step('Fix the bug', 'done')] })
  expect((await draw()).all).toContain('0 T / 5m')
})

test('steps with the same text keep their own times', async ($, on) => {
  const { set, draw, clock } = await boot($, on)
  await set({ title: 'T', items: [step('Run tests', 'active'), step('Run tests', 'pending')] })
  await clock.advance(1 * MIN)
  await set({ title: 'T', items: [step('Run tests', 'done'), step('Run tests', 'active')] })
  await clock.advance(3 * MIN)
  await set({ title: 'T', items: [step('Run tests', 'done'), step('Run tests', 'done')] })
  const stats = (await draw()).all.filter(t => t.includes(' T / '))
  expect(stats).toEqual(['0 T / 1m', '0 T / 3m'])
})

test('a reordered list keeps each step its own start', async ($, on) => {
  const { set, draw, clock } = await boot($, on)
  await set({ title: 'T', items: [step('X', 'active'), step('Y', 'pending')] })
  await clock.advance(2 * MIN)
  await set({ title: 'T', items: [step('Y', 'active'), step('X', 'done')] })
  await clock.advance(5 * MIN)
  await set({ title: 'T', items: [step('Y', 'done'), step('X', 'done')] })
  expect((await draw()).all.filter(t => t.includes(' T / '))).toEqual(['0 T / 5m', '0 T / 2m'])
})

test('a step done without going active times from the last update', async ($, on) => {
  const { set, draw, clock } = await boot($, on)
  await set({ title: 'T', items: [step('A', 'pending')] })
  await clock.advance(4 * MIN)
  await set({ title: 'T', items: [step('A', 'done')] })
  expect((await draw()).all).toContain('0 T / 4m')
})

test('resending a done step keeps its numbers, and the run total adds up', async ($, on) => {
  const { set, draw, clock } = await boot($, on)
  await set({ title: 'T', items: [step('A', 'active'), step('B', 'pending')] })
  await clock.advance(2 * MIN)
  await set({ title: 'T', items: [step('A', 'done'), step('B', 'active')] })
  await clock.advance(3 * MIN)
  await set({ title: 'T', items: [step('A', 'done'), step('B', 'done')] })
  await clock.advance(10 * MIN)
  await set({ title: 'T', items: [step('A', 'done'), step('B', 'done')] })
  const { all } = await draw()
  expect(all.filter(t => t.includes(' T / '))).toEqual(['0 T / 2m', '0 T / 3m'])
  expect(all).toContain('5m · 0 T')
})

// ---- Header: context gauge ------------------------------------------------------------------

test('the context gauge colour matches the number it shows', async ($, on) => {
  const cases: [number, string, string][] = [
    [0, 'Context 0%', 'grey'],
    [74.4, 'Context 74%', 'grey'],
    [74.6, 'Context 75%', 'warning'],
    [84.4, 'Context 84%', 'warning'],
    [84.5, 'Context 85%', 'error'],
    [100, 'Context 100%', 'error'],
    [250, 'Context 100%', 'error'],
    [-3, 'Context 0%', 'grey'],
  ]
  const world: World = {}
  const { set, draw } = await boot($, on, world)
  await set({ title: 'T', items: [step('a', 'pending')] })
  for (const [percent, label, tone] of cases) {
    world.usage = { percent }
    const d = await draw()
    expect(d.all).toContain(label)
    const c = d.color(label)
    if (tone === 'grey') expect(c).toBe('text')
    else expect(c).toBe(tone)
  }
})

test('no gauge when the percent is missing, not a number, or usage fails', async ($, on) => {
  const world: World = {}
  const { set, draw } = await boot($, on, world)
  await set({ title: 'T', items: [step('a', 'pending')] })
  for (const usage of [{}, { percent: NaN }, { percent: Infinity }, 'throw'] as World['usage'][]) {
    world.usage = usage
    const { all } = await draw()
    expect(all[0]).toBe('T')
    expect(all.some(t => t.startsWith('Context'))).toBe(false)
  }
})

// ---- Header: git chip -----------------------------------------------------------------------

const SHA = 'a'.repeat(40)
const porcelain = (lines: string[]) => ({ exitCode: 0, stdout: lines.join('\n') + '\n' })
const head = (extra: string[] = [], upstream = true) => [
  `# branch.oid ${SHA}`,
  '# branch.head main',
  ...(upstream ? ['# branch.upstream origin/main', '# branch.ab +0 -0'] : []),
  ...extra,
]
const gitWorld = (status: Proc, gh: Proc = 'throw', remote: Proc = { exitCode: 0, stdout: 'origin\n' }) => (argv: readonly string[]): Proc =>
  argv[0] === 'gh' ? gh : argv[1] === 'remote' ? remote : status

const GIT_CASES: { name: string; run: (argv: readonly string[]) => Proc; label: string | null; tone?: string }[] = [
  { name: 'not a repo', run: gitWorld({ exitCode: 128, stdout: '' }), label: 'No repo' },
  { name: 'git missing', run: () => 'throw', label: null },
  { name: 'conflicts beat everything', run: gitWorld(porcelain(head(['u UU N... 100644 100644 100644 100644 x y z f', '1 .M N... a']))), label: 'main · Conflicts', tone: 'error' },
  { name: 'unpushed', run: gitWorld(porcelain([`# branch.oid ${SHA}`, '# branch.head main', '# branch.upstream origin/main', '# branch.ab +2 -1'])), label: 'main · 2 unpushed' },
  { name: 'changed', run: gitWorld(porcelain(head(['1 .M N... a', '2 R. N... b', '? c', '! ignored']))), label: 'main · 3 changed' },
  { name: 'no remote', run: gitWorld(porcelain(head([], false)), 'throw', { exitCode: 0, stdout: '' }), label: 'main · no remote' },
  { name: 'fresh repo, no commits', run: gitWorld(porcelain(['# branch.oid (initial)', '# branch.head main']), 'throw', { exitCode: 0, stdout: '' }), label: 'main · no remote' },
  { name: 'local branch of a repo with a remote', run: gitWorld(porcelain(head([], false))), label: 'main · clean', tone: 'text' },
  { name: 'detached', run: gitWorld(porcelain([`# branch.oid ${SHA}`, '# branch.head (detached)'])), label: 'aaaaaaa · clean' },
  { name: 'CRLF output', run: gitWorld({ exitCode: 0, stdout: head(['1 .M N... a']).join('\r\n') + '\r\n' }), label: 'main · 1 changed' },
  { name: 'checks failing', run: gitWorld(porcelain(head()), { exitCode: 0, stdout: '[{"status":"completed","conclusion":"success"},{"status":"completed","conclusion":"failure"}]' }), label: 'main · Checks failing', tone: 'error' },
  { name: 'checks running', run: gitWorld(porcelain(head()), { exitCode: 0, stdout: '[{"status":"in_progress"}]' }), label: 'main · Checks running' },
  { name: 'gh not signed in', run: gitWorld(porcelain(head()), { exitCode: 1, stdout: '' }), label: 'main · clean' },
  { name: 'gh garbage', run: gitWorld(porcelain(head()), { exitCode: 0, stdout: '<html>rate limited' }), label: 'main · clean' },
  { name: 'gh an object', run: gitWorld(porcelain(head()), { exitCode: 0, stdout: '{"runs":[]}' }), label: 'main · clean' },
  { name: 'gh nulls', run: gitWorld(porcelain(head()), { exitCode: 0, stdout: '[null, 3, "x"]' }), label: 'main · clean' },
]

for (const c of GIT_CASES) {
  test(`git chip: ${c.name}`, async ($, on) => {
    const { set, draw } = await boot($, on, { git: c.run })
    await set({ title: 'T', items: [step('a', 'pending')] })
    const d = await draw()
    expect(d.all[0]).toBe('T')
    const chip = d.texts.find(t => / · |^No repo$/.test(t.text) && !t.text.includes(' T'))
    if (c.label === null) expect(chip).toBeUndefined()
    else {
      expect(chip?.text).toBe(c.label)
      if (c.tone) expect(chip?.color).toBe(c.tone)
    }
  })
}

// ---- Header: sync counter -------------------------------------------------------------------
// Every case uses the same mtime, so a counter cached from an earlier session would show up as a miss.

const IN_REPO = gitWorld(porcelain(head()))
const SYNC_CASES: { name: string; text: string | null; shows: string | null; alert?: boolean }[] = [
  { name: 'missing file', text: null, shows: null },
  { name: 'last sync failed', text: '3 1 fail', shows: '3 pushed · 1 failed', alert: true },
  { name: 'padding and newline', text: '  7 0 ok\n', shows: '7 pushed · 0 failed' },
  { name: 'garbage', text: 'hello world', shows: null },
  { name: 'empty', text: '', shows: null },
  { name: 'one number', text: '5', shows: null },
  { name: 'negative', text: '-2 -1 ok', shows: null },
]

for (const c of SYNC_CASES) {
  test(`sync counter: ${c.name}`, async ($, on) => {
    const { set, draw } = await boot($, on, { git: IN_REPO, sync: c.text === null ? null : { text: c.text, mtime: 5 } })
    await set({ title: 'T', items: [step('a', 'pending')] })
    const d = await draw()
    const counter = d.texts.find(t => t.text.includes('pushed'))
    if (c.shows === null) expect(counter).toBeUndefined()
    else {
      expect(counter?.text).toBe(c.shows)
      if (c.alert) expect(counter?.color).toBe('error')
    }
  })
}

test('outside a git repo the sync counter is hidden', async ($, on) => {
  const { set, draw } = await boot($, on, { git: gitWorld({ exitCode: 128, stdout: '' }), sync: { text: '11 0 ok', mtime: 5 } })
  await set({ title: 'T', items: [step('a', 'pending')] })
  const d = await draw()
  expect(d.all).toContain('No repo')
  expect(d.texts.find(t => t.text.includes('pushed'))).toBeUndefined()
})

// The tally belongs to the repo named by its optional fourth field (its origin URL): other repos' chats hide it.
const repoWorld = (url: string) => (argv: readonly string[]): Proc =>
  argv[2] === 'get-url' ? { exitCode: 0, stdout: url + '\n' } : IN_REPO(argv)

for (const [url, shown] of [
  ['git@github-starkitekt:starkitekt/doer.git', true],
  ['https://github.com/starkitekt/Doer.git', true],
  ['https://github.com/someone/other-project.git', false],
] as const) {
  test(`the sync counter ${shown ? 'shows' : 'is hidden'} in a chat whose origin is ${url}`, async ($, on) => {
    const text = '4 1 ok git@github-starkitekt:starkitekt/doer.git'
    const { set, draw } = await boot($, on, { git: repoWorld(url), sync: { text, mtime: 5 } })
    await set({ title: 'T', items: [step('a', 'pending')] })
    expect((await draw()).all.some(t => t.includes('4 pushed · 1 failed'))).toBe(shown)
  })
}

test('a tally that names a repo is hidden where the chat has no remote', async ($, on) => {
  const { set, draw } = await boot($, on, { git: IN_REPO, sync: { text: '4 1 ok git@github.com:a/b.git', mtime: 5 } })
  await set({ title: 'T', items: [step('a', 'pending')] })
  expect((await draw()).all.some(t => t.includes('pushed'))).toBe(false)
})

test('the sync counter follows the file as it changes', async ($, on) => {
  const world: World = { git: IN_REPO, sync: { text: '1 0 ok', mtime: 10 } }
  const { set, draw, clock } = await boot($, on, world)
  await set({ title: 'T', items: [step('a', 'pending')] })
  expect((await draw()).all).toContain('1 pushed · 0 failed')
  world.sync = { text: '2 0 ok', mtime: 20 }
  await clock.advance(4000)
  expect((await draw()).all).toContain('2 pushed · 0 failed')
  world.sync = null
  await clock.advance(4000)
  expect((await draw()).all.some(t => t.includes('pushed'))).toBe(false)
})

// ---- Progress bar on the active step ----------------------------------------------------------
// ~/.claude/progress.count holds "<done> <total>". The bar replaces 'in progress' on the active row only.

const FRESH = 1_000_000
// The running step's own bar, from the file; without a usable file the step reads 'in progress'.
const PROGRESS_CASES: { name: string; text: string | null; mtime?: number; pct: number | null }[] = [
  { name: 'missing file', text: null, pct: null },
  { name: 'half done', text: '5 10', pct: 50 },
  { name: 'padding and newline', text: '  1 4\n', pct: 25 },
  { name: 'finished', text: '280 280', pct: 100 },
  { name: 'over the total is ignored', text: '12 10', pct: null },
  { name: 'zero total', text: '3 0', pct: null },
  { name: 'garbage', text: 'hello world', pct: null },
  { name: 'one number', text: '5', pct: null },
  { name: 'negative', text: '-2 10', pct: null },
  { name: 'older than 15 minutes', text: '5 10', mtime: FRESH - 16 * MIN, pct: null },
]

for (const c of PROGRESS_CASES) {
  test(`progress bar: ${c.name}`, async ($, on) => {
    const { set, draw } = await boot($, on, { progress: c.text === null ? null : { text: c.text, mtime: c.mtime ?? FRESH } })
    await set({ title: 'T', items: [step('a', 'done'), step('b', 'active'), step('c', 'pending')] })
    const d = await draw()
    if (c.pct === null) {
      expect(d.svgs).toContain('in progress')
      expect(d.svgs.some(s => s.endsWith('% done'))).toBe(false)
    } else {
      expect(d.svgs).toContain(`${c.pct}% done`)
      expect(d.svgs).not.toContain('in progress')
      expect(d.svgs.filter(s => s.endsWith('% done'))).toHaveLength(1)
      expect(d.svgs).toContain('In progress')
    }
  })
}

test('the terminal shows the percentage as text', async ($, on) => {
  const { set, draw } = await boot($, on, { progress: { text: '3 4', mtime: FRESH } })
  await set({ title: 'T', items: [step('a', 'active')] })
  const d = await draw('terminal')
  expect(d.all).toContain('75%')
  expect(d.all).not.toContain('in progress')
})

test('the terminal keeps the old words without a progress file', async ($, on) => {
  const { set, draw } = await boot($, on)
  await set({ title: 'T', items: [step('a', 'active')] })
  expect((await draw('terminal')).all).toContain('in progress')
})

test('the bar follows the file as it changes, and goes when the file does', async ($, on) => {
  const world: World = { progress: { text: '1 4', mtime: FRESH } }
  const { set, draw, clock } = await boot($, on, world)
  await set({ title: 'T', items: [step('a', 'active')] })
  expect((await draw()).svgs).toContain('25% done')
  world.progress = { text: '2 4', mtime: FRESH + 1 }
  await clock.advance(4000)
  expect((await draw()).svgs).toContain('50% done')
  world.progress = null
  await clock.advance(4000)
  // The file is gone: the step falls back to its estimate bar, not the old 50%.
  const after = (await draw()).svgs
  expect(after).not.toContain('50% done')
  expect(after.some(x => x.endsWith('% done'))).toBe(true)
})

test('a finished task shows a full bar for a few seconds, then it goes', async ($, on) => {
  const { set, draw, clock } = await boot($, on, { progress: { text: '9 10', mtime: FRESH } })
  await set({ title: 'T', items: [step('a', 'done'), step('b', 'active')] })
  await set({ title: 'T', items: [step('a', 'done'), step('b', 'done')] })
  expect((await draw()).svgs).toContain('100% done')
  await clock.advance(6000)
  expect((await draw()).svgs.some(s => s.endsWith('% done'))).toBe(false)
})

test("a progress file for another project is ignored", async ($, on) => {
  const { set, draw } = await boot($, on, { progress: { text: '9 10 C:\Users\abhis\Downloads\Locomotive', mtime: FRESH } })
  await set({ title: 'T', items: [step('a', 'active')] })
  expect((await draw()).svgs).toContain('in progress')
})

test('a finished step shows no bar', async ($, on) => {
  const { set, draw } = await boot($, on, { progress: { text: '5 10', mtime: FRESH } })
  await set({ title: 'T', items: [step('a', 'done'), step('b', 'pending')] })
  expect((await draw()).svgs.some(s => s.endsWith('% done'))).toBe(false)
})

// ---- Agent line from subagents ------------------------------------------------------------

const agent = (id: string, description: string, extra: object = {}) => ({ id, description, type: 'general-purpose', status: 'running', ...extra })

test('an active step without a fix names a running subagent on the step model', async ($, on) => {
  const world: World = { spawn: { model: 'claude-haiku-5-5', agentId: 'a1' } }
  const { set, draw } = await boot($, on, world)
  await $.agent.spawn({ prompt: 'p', description: 'band misses steps' })
  world.agents = [agent('a1', 'band misses steps')]
  await set({ title: 'T', items: [step('x', 'active', { model: 'Haiku' }), step('y', 'active', { model: 'Opus' })] })
  expect((await draw()).all.filter(t => t.startsWith('Agent: '))).toEqual(['Agent: band misses steps'])
})

test('a running helper shows under the current step with a bar, its model and elapsed time', async ($, on) => {
  const world: World = { spawn: { model: 'claude-haiku-5-5', agentId: 'a1' } }
  const { set, draw, clock } = await boot($, on, world)
  await $.agent.spawn({ prompt: 'p', description: 'scan the repo' })
  world.agents = [agent('a1', 'scan the repo')]
  await clock.advance(42_000)
  await set({ title: 'T', items: [step('x', 'active', { fix: 'Look around' })] })
  const d = await draw()
  expect(d.svgs.some(a => /^Helper running about \d+%$/.test(a))).toBe(true)
  expect(d.all.some(t => t.includes('scan the repo') && t.includes('Haiku') && t.includes('0:4'))).toBe(true)
  world.agents = []
  expect((await draw()).svgs.some(a => a.startsWith('Helper running'))).toBe(false)
})

test('finished, nested and unknown subagents are not named', async ($, on) => {
  const world: World = { spawn: { model: 'claude-haiku-5-5', agentId: 'a1' } }
  const { set, draw } = await boot($, on, world)
  await $.agent.spawn({ prompt: 'p', description: 'd' })
  world.agents = [agent('a1', 'done one', { status: 'completed' }), agent('a1', 'nested', { parentId: 'p' }), agent('zz', 'stranger')]
  await set({ title: 'T', items: [step('x', 'active', { model: 'Haiku' })] })
  expect((await draw()).all.some(t => t.startsWith('Agent: '))).toBe(false)
})

test('a refused spawn passes through untouched and is not recorded', async ($, on) => {
  const world: World = { spawn: { deny: 'not allowed' } }
  const { set, draw } = await boot($, on, world)
  const r = await $.agent.spawn({ prompt: 'p', description: 'd' }).catch(err => ({ deny: String(err) }))
  expect(JSON.stringify(r)).toContain('not allowed')
  world.agents = [agent('a1', 'ghost')]
  await set({ title: 'T', items: [step('x', 'active', { model: 'Haiku' })] })
  expect((await draw()).all.some(t => t.startsWith('Agent: '))).toBe(false)
})

test('a failing agent list still draws the band', async ($, on) => {
  const { set, draw } = await boot($, on, { agents: 'throw' })
  await set({ title: 'T', items: [step('x', 'active')] })
  expect((await draw()).all).toContain('x')
})

// ---- Theme and surfaces ---------------------------------------------------------------------


test('every surface draws the band; the terminal uses text marks', async ($, on) => {
  const { set, draw } = await boot($, on)
  await set({ title: 'T', items: [step('a', 'done'), step('b', 'active'), step('c', 'pending'), step('d', 'wait')] })
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const d = await draw(surface)
    expect(d.all[0]).toBe('T')
    for (const t of ['b', 'c']) expect(d.all).toContain(t)
    if (surface === 'terminal') {
      for (const mark of ['◌', '○', 'in progress']) expect(d.all).toContain(mark)
    }
  }
  await set({ title: 'T', items: [step('a', 'done'), step('b', 'done')] })
  expect((await draw('terminal')).all).toContain('✓')
})

test('a survey or an empty list hands the band back to the engine', async ($, on) => {
  const { set, draw } = await boot($, on)
  expect((await draw()).all).toEqual(['engine'])
  await set({ title: 'T', items: [step('a', 'pending')] })
  expect((await draw('desktop', { hasSurvey: true })).all).toEqual(['engine'])
  expect(await set({ title: 'T', items: [] })).toBe('Checklist cleared.')
  expect((await draw()).all).toEqual(['engine'])
})

// ---- Never a copy of the app's task list ----------------------------------------------------

// Each row's state, read from its glyph: Done, In progress, Not started.
const states = (svgs: string[]) => svgs.filter(a => a !== 'in progress' && !a.endsWith('% done'))
const P = (content: string, status: string) => ({ content, status })

test("the app's task list is mirrored under the band's own steps, and never changes them", async ($, on) => {
  const { set, plan, draw } = await boot($, on)
  const r = await plan({ items: [P('Read code', 'completed'), P('Fix it', 'in_progress'), P('Ship it', 'pending')], scope: 'first_task' })
  expect(r.result).toBe('Plan shown.')
  let d = await draw()
  for (const t of ['Read code', 'Fix it', 'Ship it']) expect(d.all).toContain(t)
  await set({ title: 'Mine', items: [step('Login fails', 'active', { fix: 'Retry once' }), step('Slow page', 'pending', { fix: 'Cache it' })] })
  d = await draw()
  expect(d.all[0]).toBe('Mine')
  // The tasks sit under the problem being worked on, with no heading of their own.
  const at = (t: string) => d.all.indexOf(t)
  expect(at('Login fails')).toBeLessThan(at('Read code'))
  expect(at('Ship it')).toBeLessThan(at('Slow page'))
  expect(d.all.some(t => t.startsWith('Tasks ·'))).toBe(false)
  expect(states(d.svgs)).toEqual(['In progress', 'Done', 'In progress', 'Not started', 'Not started'])
  await plan({ advance: true })
  d = await draw()
  expect(states(d.svgs)).toEqual(['In progress', 'Done', 'Done', 'In progress', 'Not started'])
  await plan({ items: [P('Only one', 'pending')] })
  d = await draw()
  expect(d.all).not.toContain('Read code')
  expect(d.all).toContain('Only one')
  expect(d.all).toContain('Login fails')
})

test("wrap_up finishes the band's own running step, with its time", async ($, on) => {
  const { set, wrap, clock, draw } = await boot($, on)
  expect((await wrap()).result).toBe('Wrapped.')
  expect((await draw()).all).toEqual(['engine'])
  await set({ title: 'T', items: [step('a', 'done', { fix: 'f' }), step('b', 'active', { fix: 'g' })] })
  await clock.advance(2 * MIN)
  await wrap()
  const d = await draw()
  expect(states(d.svgs)).toEqual(['Done', 'Done'])
  expect(d.all).toContain('Fixed: g')
  expect(d.all.some(t => t.endsWith('/ 2m'))).toBe(true)
})

test('wrap_up leaves the step running while a job is still writing the progress file', async ($, on) => {
  const { set, wrap, draw } = await boot($, on, { progress: { text: '5 10', mtime: FRESH } })
  await set({ title: 'T', items: [step('a', 'active')] })
  await wrap()
  const d = await draw()
  expect(states(d.svgs)).toEqual(['In progress'])
  expect(d.svgs).toContain('50% done')
})

test('background helpers drive the bar: finished against total, kept across wrap_up, gone when none run', async ($, on) => {
  const world: World = {}
  const { set, wrap, draw, clock } = await boot($, on, world)
  world.agents = [agent('b1', 'one'), agent('b2', 'two', { status: 'completed' }), agent('b3', 'three'), agent('n', 'nested', { parentId: 'b1' })]
  await set({ title: 'T', items: [step('a', 'active')] })
  await clock.advance(5000)
  let d = await draw()
  expect(d.svgs).toContain('33% done')
  await wrap()
  d = await draw()
  expect(states(d.svgs).filter(s => s !== 'Helper running')).toEqual(['In progress'])
  world.agents = [agent('b1', 'one', { status: 'completed' }), agent('b2', 'two', { status: 'completed' }), agent('b3', 'three')]
  await clock.advance(5000)
  expect((await draw()).svgs).toContain('67% done')
  world.agents = []
  await clock.advance(5000)
  // With no helper left the bar falls back to the step's own estimate, not the helper tally.
  expect((await draw()).svgs).not.toContain('67% done')
})

test('generation jobs show a row while they run, queued ones until a result names them, and time out', async ($, on) => {
  let release = () => {}
  const world: World = { hold: new Promise<void>(r => (release = r)) }
  const { set, draw, clock } = await boot($, on, world)
  await set({ title: 'T', items: [step('a', 'active')] })
  const call = $.tool.call({ tool: IMG, prompt: 'a red fox' } as any)
  await clock.advance(5000)
  let d = await draw()
  expect(d.svgs).toContain('Image running')
  expect(d.all.some(t => t.startsWith('Image · a red fox'))).toBe(true)
  release()
  await call
  expect((await draw()).svgs).not.toContain('Image running')
  // A queued answer keeps the row; a fetch result that names its id and says completed ends it.
  world.hold = undefined
  world.genText = 'Started. job_id: abc12345 is queued'
  await $.tool.call({ tool: IMG, prompt: 'again' } as any)
  expect((await draw()).svgs).toContain('Image running')
  world.pollText = 'job abc99999 completed'
  await $.tool.call({ tool: POLL } as any)
  expect((await draw()).svgs).toContain('Image running')
  world.pollText = 'job abc12345 completed'
  await $.tool.call({ tool: POLL } as any)
  expect((await draw()).svgs).not.toContain('Image running')
  // One nothing ever closes goes after 30 minutes.
  await $.tool.call({ tool: IMG, prompt: 'lost' } as any)
  expect((await draw()).svgs).toContain('Image running')
  await clock.advance(31 * MIN)
  expect((await draw()).svgs).not.toContain('Image running')
})

// ---- Wording --------------------------------------------------------------------------------

test('only a prompt that can draw the band is told what it is for, once', async ($, on) => {
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'hi', scope: 'shared' }] }) as any)
  await boot($, on)
  const compose = async (tools: string[]) =>
    ((await $.prompt.compose({ model: 'claude-opus-5-5', promptModel: 'claude-opus-5-5', surfaces: ['desktop'], tools, outputStyle: null, traits: [] } as any)) as any).sections as { id: string; text: string }[]
  const ids = async (tools: string[]) => (await compose(tools)).map(s => s.id)
  expect(await ids([SET, PLAN])).toEqual(['intro', 'live-checklist:explainer', 'live-checklist:orchestration'])
  expect(await ids([PLAN])).toEqual(['intro'])
  expect(await ids(['Bash'])).toEqual(['intro'])
  const text = (await compose([SET]))[1]?.text ?? ''
  expect(text).toContain('Never copy steps')
  expect(text).toContain('fix:')
})

// ---- Consistency ----------------------------------------------------------------------------

const END = { reason: 'answer', answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1' } as any

test("the turn's end finishes a step left running, with or without wrap_up", async ($, on) => {
  on('turn.complete', () => ({ text: 'ok' }) as any)
  const { set, clock, draw } = await boot($, on)
  await set({ title: 'T', items: [step('a', 'active', { fix: 'f' })] })
  await clock.advance(MIN)
  await $.turn.complete(END)
  const d = await draw()
  expect(states(d.svgs)).toEqual(['Done'])
  expect(d.all.some(t => t.endsWith('/ 1m'))).toBe(true)
})

test('an answer that completed closes the steps still to do, and leaves a waiting step open', async ($, on) => {
  on('turn.complete', () => ({ text: 'ok' }) as any)
  const { set, draw } = await boot($, on)
  await set({ title: 'T', items: [step('a', 'done'), step('b', 'active'), step('c', 'pending'), step('d', 'wait')] })
  await $.turn.complete(END)
  const s = states((await draw()).svgs)
  expect(s).toHaveLength(4)
  expect(s.filter(x => x === 'Done')).toHaveLength(3)
  expect((await draw()).all.some(t => t.startsWith('3 of 4 done'))).toBe(true)
})

test('an aborted turn leaves steps still to do alone', async ($, on) => {
  on('turn.complete', () => ({ text: 'ok' }) as any)
  const { set, draw } = await boot($, on)
  await set({ title: 'T', items: [step('a', 'active'), step('b', 'pending')] })
  await $.turn.complete({ ...END, reason: 'aborted', isAborted: true })
  const d = await draw()
  expect(states(d.svgs)).toEqual(['Done', 'Not started'])
  expect(d.all.some(t => t.startsWith('1 of 2 done'))).toBe(true)
})

test('wrap_up closes steps still to do', async ($, on) => {
  const { set, wrap, draw } = await boot($, on)
  await set({ title: 'T', items: [step('a', 'active'), step('b', 'pending'), step('c', 'pending')] })
  await wrap()
  const d = await draw()
  expect(states(d.svgs)).toEqual(['Done', 'Done', 'Done'])
  expect(d.all.some(t => t.startsWith('3 of 3 done'))).toBe(true)
})

test('a finished list gives way to the next prompt, and an open list gets it as a follow-up', async ($, on) => {
  const w = orchestra($, on)
  const { set, draw, clock } = await boot($, on, { seen: w.seen })
  await set({ title: 'Old task', items: [step('a', 'done', { fix: 'f' }), step('b', 'done', { fix: 'g' })] })
  await clock.advance(2 * MIN)
  await $.prompt.submit({ text: 'Next thing' })
  const d = await draw()
  expect(d.all).toContain('Next thing')
  expect(d.all).not.toContain('Old task')
  await set({ title: 'Open job', items: [step('a', 'done', { fix: 'f' }), step('b', 'active', { fix: 'g' })] })
  await $.prompt.submit({ text: 'Also fix the footer' })
  const e = await draw()
  expect(e.all).toContain('Open job')
  expect(e.all).toContain('Follow-up: Also fix the footer')
})

// ---- Orchestration: auto-drawn band, prompt log, model router --------------------------------

type Orch = { prompts?: unknown[]; store: Record<string, unknown>; seen: any[]; labels: string | 'throw' }
// The engine beneath: a prompt that passes, an in-memory store, the small model's label, and the model each spawn got.
function orchestra($: $T, on: OnT, o: Partial<Orch> = {}) {
  const w: Orch = { store: {}, seen: [], labels: 'medium', ...o }
  on('prompt.submit', (_, e) => {
    w.prompts?.push(e)
    return { text: (e as any).text } as any
  })
  on('store.get', (_, e) => ({ value: w.store[(e as any).key] }) as any)
  on('store.set', (_, e) => {
    w.store[(e as any).key] = (e as any).value
    return { value: undefined } as any
  })
  on('model.classify', () => {
    if (w.labels === 'throw') throw new Error('model down')
    return { value: w.labels } as any
  })
  return w
}
const spawnOf = async ($: $T, description: string, subagentType = 'general-purpose', extra: object = {}) =>
  $.agent.spawn({ prompt: 'p', description, subagentType, ...extra } as any)

test('a prompt draws the band by itself, with a title from the prompt', async ($, on) => {
  const w = orchestra($, on)
  const { draw } = await boot($, on, { seen: w.seen })
  await $.prompt.submit({ text: 'Fix the login bug. It fails on Safari.' })
  const d = await draw()
  expect(d.all).toContain('Fix the login bug')
  expect(d.all).toContain('Your request is still open')
})

test('slash commands and empty prompts leave the band alone', async ($, on) => {
  const w = orchestra($, on)
  const { draw } = await boot($, on, { seen: w.seen })
  await $.prompt.submit({ text: '/help' })
  await $.prompt.submit({ text: '   ' })
  expect((await draw()).all).toEqual(['engine'])
})

test("Claude's own list replaces the auto row and keeps its clock", async ($, on) => {
  const w = orchestra($, on)
  const { set, clock, draw } = await boot($, on, { seen: w.seen })
  await $.prompt.submit({ text: 'Build the thing' })
  await clock.advance(MIN)
  await set({ title: 'T', items: [step('a', 'done', { fix: 'f' })] })
  const d = await draw()
  expect(d.all).toContain('a')
  expect(d.all).not.toContain('Your request is still open')
  expect(d.all.some(t => t.endsWith('/ 1m'))).toBe(true)
})

test('a carried-over list the model has not touched this turn says so, and shows no estimate bar', async ($, on) => {
  const w = orchestra($, on)
  const { set, draw, clock } = await boot($, on, { seen: w.seen })
  await set({ title: 'Old task', items: [step('a', 'active', { fix: 'f' }), step('b', 'pending', { fix: 'g' })] })
  await clock.advance(2 * MIN)
  await $.prompt.submit({ text: 'Try now' })
  const d = await draw()
  expect(d.all).toContain('Old task')
  expect(d.all).toContain('Not updated this turn, last change 2m ago')
  expect(d.svgs.some(a => /% done/.test(a))).toBe(false)
  await set({ title: 'Old task', items: [step('a', 'done', { fix: 'f' }), step('b', 'active', { fix: 'g' })] })
  expect((await draw()).all.some(t => t.startsWith('Not updated this turn'))).toBe(false)
})

test('a prompt sent while Claude runs a step keeps that list', async ($, on) => {
  const w = orchestra($, on)
  const { set, draw } = await boot($, on, { seen: w.seen })
  await set({ title: 'Mine', items: [step('a', 'active', { fix: 'f' })] })
  await $.prompt.submit({ text: 'also do this' })
  const d = await draw()
  expect(d.all).toContain('Mine')
  expect(d.all).not.toContain('also do this')
})

test('the log keeps the prompt, where it ran, its numbers and how it ended', async ($, on) => {
  on('turn.complete', () => ({ text: 'ok' }) as any)
  const w = orchestra($, on)
  const { clock } = await boot($, on, { seen: w.seen })
  await $.prompt.submit({ text: 'Do a thing' })
  await clock.advance(MIN)
  await $.turn.complete(END)
  await clock.settle()
  const log = w.store.prompts as any[]
  expect(log).toHaveLength(1)
  expect(log[0]).toMatchObject({ text: 'Do a thing', where: 'local', outcome: 'ok', ms: MIN })
  expect(log[0].tier).toBe('mid')
})

test('a bad store never breaks a prompt, and the log stays bounded', async ($, on) => {
  const w = orchestra($, on, { store: { prompts: 'garbage' } })
  const { draw } = await boot($, on, { seen: w.seen })
  await $.prompt.submit({ text: 'one' })
  expect((await draw()).all).toContain('one')
  w.store.prompts = Array.from({ length: 250 }, (_, i) => ({ id: 'x' + i, outcome: 'ok', spawns: [], text: '' }))
  await $.prompt.submit({ text: 'two' })
  await ($ as any).clock?.settle?.()
  expect((w.store.prompts as any[]).length).toBeLessThanOrEqual(200)
})

test('the router: agent type and wording first, then the small model, then the prompt', async ($, on) => {
  const w = orchestra($, on, { labels: 'hard' })
  await boot($, on, { seen: w.seen })
  await spawnOf($, 'look around', 'Explore')
  await spawnOf($, 'sketch it', 'Plan')
  await spawnOf($, 'find the config files')
  await spawnOf($, 'audit the auth code')
  await spawnOf($, 'make it nicer')
  const models = w.seen.map(s => s.model)
  expect(models[0]).toBe('haiku')
  expect(models[1]).toBe('opus')
  expect(models[2]).toBe('haiku')
  expect(models[3]).toBe('opus')
  expect(models[4]).toBe('opus')
})

test('the router: a model the caller named is kept; a down classifier falls back to mid', async ($, on) => {
  const w = orchestra($, on, { labels: 'throw' })
  await boot($, on, { seen: w.seen })
  await spawnOf($, 'make it nicer', 'general-purpose', { model: 'haiku' })
  await spawnOf($, 'make it nicer')
  expect(w.seen[0].model).toBe('haiku')
  expect(w.seen[1].model === undefined || w.seen[1].model === 'sonnet').toBe(true)
})

test('the router learns: a tier that kept failing is moved up', async ($, on) => {
  const bad = Array.from({ length: 4 }, (_, i) => ({ id: 'b' + i, tier: 'mid', outcome: 'error', spawns: [], text: '' }))
  const w = orchestra($, on, { store: { prompts: bad }, labels: 'medium' })
  await boot($, on, { seen: w.seen })
  await spawnOf($, 'make it nicer')
  expect(w.seen[0].model).toBe('opus')
})

test('the router never blocks a spawn when the store or the classifier fail', async ($, on) => {
  const w = orchestra($, on, { labels: 'throw', store: { prompts: 42 } })
  await boot($, on, { seen: w.seen })
  const r = await spawnOf($, 'whatever it is')
  expect(JSON.stringify(r)).toContain('agentId')
  expect(w.seen).toHaveLength(1)
})

test('the header says where the subagents went', async ($, on) => {
  const w = orchestra($, on)
  const { draw } = await boot($, on, { seen: w.seen })
  await $.prompt.submit({ text: 'Big job' })
  await spawnOf($, 'look around', 'Explore')
  await spawnOf($, 'look again', 'Explore')
  expect((await draw()).all).toContain('Haiku 2')
})

// ---- Per subagent: its end is matched to its spawn, and the router learns from each one -------------

const endOf = (agentId: string, extra: object = {}) => ({ ...END, agentId, ...extra }) as any
const bit = (tier: string, outcome: string, kind = 'general-purpose') => ({ tier, kind, outcome, description: 'x', model: 'm', why: 'rule' })
const prompt = (i: number, spawns: object[], extra: object = {}) => ({ id: 'p' + i, tier: 'high', outcome: 'ok', spawns, text: '', ...extra })

test("a subagent's end lands on its own spawn, with its kind, outcome and time", async ($, on) => {
  on('turn.complete', () => ({ text: 'ok' }) as any)
  const w = orchestra($, on)
  const { clock } = await boot($, on, { seen: w.seen })
  await $.prompt.submit({ text: 'Big job' })
  await spawnOf($, 'look around', 'Explore')
  await spawnOf($, 'sketch it', 'Plan')
  await $.turn.complete(endOf('a2', { durationMs: 7000 }))
  await clock.settle()
  const [first, second] = (w.store.prompts as any[])[0].spawns
  expect(first).toMatchObject({ agentId: 'a1', kind: 'Explore', outcome: 'running' })
  expect(second).toMatchObject({ agentId: 'a2', kind: 'Plan', outcome: 'ok', ms: 7000 })
})

test('an empty answer, an error and a refusal count as failed; an abort is its own outcome', { options: { retry: false } }, async ($, on) => {
  on('turn.complete', () => ({ text: 'ok' }) as any)
  const w = orchestra($, on)
  const { clock } = await boot($, on, { seen: w.seen })
  await $.prompt.submit({ text: 'Big job' })
  for (const d of ['one', 'two', 'three', 'four', 'five']) await spawnOf($, d)
  await $.turn.complete(endOf('a1', { answer: '  ' }))
  await $.turn.complete(endOf('a2', { reason: 'error' }))
  await $.turn.complete(endOf('a3', { reason: 'refusal', refusal: {} }))
  await $.turn.complete(endOf('a4', { reason: 'aborted', isAborted: true }))
  await $.turn.complete(endOf('a5'))
  await clock.settle()
  expect((w.store.prompts as any[])[0].spawns.map((s: any) => s.outcome)).toEqual(['empty', 'error', 'refused', 'aborted', 'ok'])
})

test('an end that arrives before the spawn call returns is kept and matched', async ($, on) => {
  on('turn.complete', () => ({ text: 'ok' }) as any)
  const w = orchestra($, on)
  const { clock } = await boot($, on, { seen: w.seen })
  await $.prompt.submit({ text: 'Big job' })
  await $.turn.complete(endOf('a1', { durationMs: 900 }))
  await spawnOf($, 'quick one')
  await clock.settle()
  expect((w.store.prompts as any[])[0].spawns[0]).toMatchObject({ agentId: 'a1', outcome: 'ok', ms: 900 })
})

test('an end that arrives after the prompt is over still reaches the log', async ($, on) => {
  on('turn.complete', () => ({ text: 'ok' }) as any)
  const w = orchestra($, on)
  const { clock } = await boot($, on, { seen: w.seen })
  await $.prompt.submit({ text: 'Big job' })
  await spawnOf($, 'background work')
  await $.turn.complete(END)
  await clock.settle()
  expect((w.store.prompts as any[])[0]).toMatchObject({ outcome: 'ok' })
  await $.turn.complete(endOf('a1', { reason: 'error' }))
  await clock.settle()
  expect((w.store.prompts as any[])[0].spawns[0]).toMatchObject({ agentId: 'a1', outcome: 'error' })
})

test("a failing low tier is judged on its own spawns, not charged to the prompt's highest tier", async ($, on) => {
  // Every prompt ended well at the high tier, but the mid-tier helpers inside them kept failing.
  const log = Array.from({ length: 4 }, (_, i) => prompt(i, [bit('mid', 'error'), bit('high', 'ok')]))
  const w = orchestra($, on, { store: { prompts: log }, labels: 'medium' })
  await boot($, on, { seen: w.seen })
  await spawnOf($, 'make it nicer')
  expect(w.seen[0].model).toBe('opus')
})

test('the router learns by kind of work when that kind has enough samples', async ($, on) => {
  const log = [
    ...Array.from({ length: 3 }, (_, i) => prompt(i, [bit('mid', 'error', 'Foo')])),
    ...Array.from({ length: 8 }, (_, i) => prompt(10 + i, [bit('mid', 'ok', 'Bar')])),
  ]
  const w = orchestra($, on, { store: { prompts: log }, labels: 'medium' })
  await boot($, on, { seen: w.seen })
  await spawnOf($, 'make it nicer', 'Foo')
  await spawnOf($, 'make it nicer', 'Baz')
  expect(w.seen[0].model).toBe('opus')
  expect(w.seen[1].model).not.toBe('opus')
})

test("a user's abort is not a miss, and a mostly good tier stays where it is", async ($, on) => {
  const aborted = Array.from({ length: 5 }, (_, i) => prompt(i, [bit('mid', 'aborted')]))
  const mixed = Array.from({ length: 4 }, (_, i) => prompt(20 + i, [bit('mid', i === 0 ? 'error' : 'ok')]))
  const w = orchestra($, on, { store: { prompts: [...aborted, ...mixed] }, labels: 'medium' })
  await boot($, on, { seen: w.seen })
  await spawnOf($, 'make it nicer')
  expect(w.seen[0].model).not.toBe('opus')
})

// ---- Rerun on failure, overrides and /routing ------------------------------------------------

// A helper the router placed on the low tier fails; the rerun's end is driven while the first end still waits.
async function failThenRerun($: $T, first: object, second: object = {}) {
  const a = $.turn.complete(endOf('a1', first))
  await $.turn.complete(endOf('a2', second))
  return (await a) as any
}

test('a failed low-tier helper is run once more, one tier up, with the diagnosis', async ($, on) => {
  on('turn.complete', () => ({ text: 'ok' }) as any)
  const w = orchestra($, on)
  const { clock } = await boot($, on, { seen: w.seen })
  await $.prompt.submit({ text: 'Big job' })
  await spawnOf($, 'look around', 'Explore')
  const r = await failThenRerun($, { answer: '' }, { answer: 'found it' })
  await clock.settle()
  expect(w.seen).toHaveLength(2)
  expect(w.seen[1]).toMatchObject({ model: 'sonnet', description: 'Retry: look around', subagent_type: 'Explore' })
  expect(w.seen[1].prompt).toContain('an empty answer')
  expect(r).toBeDefined()
  const spawns = (w.store.prompts as any[])[0].spawns
  expect(spawns.map((s: any) => s.why)).toEqual(['rule', 'retry'])
  expect(spawns[0].outcome).toBe('empty')
  expect(spawns[1]).toMatchObject({ tier: 'mid', outcome: 'ok' })
})

test('a rerun that fails too leaves the first answer, and is not run again', async ($, on) => {
  on('turn.complete', () => ({ text: 'first' }) as any)
  const w = orchestra($, on)
  const { clock } = await boot($, on, { seen: w.seen })
  await $.prompt.submit({ text: 'Big job' })
  await spawnOf($, 'look around', 'Explore')
  const r = await failThenRerun($, { reason: 'error' }, { reason: 'error' })
  await clock.settle()
  expect(w.seen).toHaveLength(2)
  expect(r.text).toBe('first')
})

test('no rerun for an abort, a model the caller named, a fork, the top tier, or a good answer', async ($, on) => {
  on('turn.complete', () => ({ text: 'ok' }) as any)
  const w = orchestra($, on)
  const { clock } = await boot($, on, { seen: w.seen })
  await $.prompt.submit({ text: 'Big job' })
  await spawnOf($, 'look around', 'Explore') // a1: aborted
  await spawnOf($, 'look again', 'Explore', { model: 'haiku' }) // a2: named by the caller
  await spawnOf($, 'branch off', 'fork') // a3
  await spawnOf($, 'audit it', 'security-review') // a4: high tier
  await spawnOf($, 'scan it', 'Explore') // a5: ok
  await $.turn.complete(endOf('a1', { reason: 'aborted', isAborted: true }))
  await $.turn.complete(endOf('a2', { answer: '' }))
  await $.turn.complete(endOf('a3', { answer: '' }))
  await $.turn.complete(endOf('a4', { answer: '' }))
  await $.turn.complete(endOf('a5'))
  await clock.settle()
  expect(w.seen).toHaveLength(5)
})

test('reruns stop at three a prompt, and a new prompt starts the count again', async ($, on) => {
  on('turn.complete', () => ({ text: 'ok' }) as any)
  const w = orchestra($, on)
  const { clock } = await boot($, on, { seen: w.seen })
  await $.prompt.submit({ text: 'Big job' })
  for (let i = 0; i < 4; i++) {
    await spawnOf($, 'look ' + i, 'Explore')
    const id = 'a' + w.seen.length
    const a = $.turn.complete(endOf(id, { answer: '' }))
    if (i < 3) await $.turn.complete(endOf('a' + (w.seen.length), { answer: 'fine' }))
    await a
  }
  await clock.settle()
  expect(w.seen.filter(s => String(s.description).startsWith('Retry: '))).toHaveLength(3)
})

test('retry off in the settings means no rerun', { options: { retry: false } }, async ($, on) => {
  on('turn.complete', () => ({ text: 'ok' }) as any)
  const w = orchestra($, on)
  const { clock } = await boot($, on, { seen: w.seen })
  await $.prompt.submit({ text: 'Big job' })
  await spawnOf($, 'look around', 'Explore')
  await $.turn.complete(endOf('a1', { answer: '' }))
  await clock.settle()
  expect(w.seen).toHaveLength(1)
})

test('a pinned word sets the tier, high over low, before the rules and the learning', { options: { alwaysHigh: 'audit', alwaysLow: 'search, audit' } }, async ($, on) => {
  const log = Array.from({ length: 4 }, (_, i) => prompt(i, [bit('high', 'error')]))
  const w = orchestra($, on, { store: { prompts: log }, labels: 'hard' })
  await boot($, on, { seen: w.seen })
  await spawnOf($, 'audit the search code', 'Explore')
  await spawnOf($, 'search the repo', 'Plan')
  expect(w.seen[0].model).toBe('opus')
  expect(w.seen[1].model).toBe('haiku')
})

test('/routing reports each tier, each kind, the reruns and the pins', { options: { alwaysLow: 'search' } }, async ($, on) => {
  const log = [prompt(1, [bit('low', 'ok', 'Explore'), bit('low', 'error', 'Explore'), bit('mid', 'ok')])]
  const w = orchestra($, on, { store: { prompts: log } })
  await boot($, on, { seen: w.seen })
  const r = (await $.command.run({ command: 'routing' } as any)) as any
  expect(r.text).toContain('Haiku (low)')
  expect(r.text).toContain('1/2 ok')
  expect(r.text).toContain('Sonnet (mid)')
  expect(r.text).toContain('Explore · low')
  expect(r.text).toContain('Reruns: on')
  expect(r.text).toContain('Pinned: low: search')
})

test('/routing says so when nothing has been scored', async ($, on) => {
  const w = orchestra($, on)
  await boot($, on, { seen: w.seen })
  const r = (await $.command.run({ command: 'routing' } as any)) as any
  expect(r.text).toContain('No helpers scored yet.')
  expect(r.text).toContain('Pinned: none')
})

// Self-update: on by default and silent; `claude plugin update` runs in the chat's folder.
const updateRuns = async ($: $T, on: OnT) => {
  const argvs: string[][] = []
  const git = (argv: string[]) => {
    if (argv[0] !== 'claude') return 'throw' as const
    argvs.push(argv)
    return { exitCode: 0, stdout: argv[2] === 'list' ? '[{"id":"live-checklist@doer","version":"9.9.9"}]' : 'ok' }
  }
  on('store.get', () => ({ value: undefined }) as any)
  on('store.set', () => ({ value: undefined }) as any)
  const { clock } = await boot($, on, { git })
  await clock.advance(30_000)
  await clock.settle()
  return argvs.map(a => a.slice(1).join(' '))
}

test('self-update does nothing when it is switched off', { options: { autoUpdate: false } }, async ($, on) => {
  expect(await updateRuns($, on)).toEqual([])
})

test('self-update runs on its own, once, with no prompt', async ($, on) => {
  expect(await updateRuns($, on)).toEqual(['plugin update live-checklist@doer'])
})

test('rows take the app theme colours, and drawings carry both palettes', async ($, on) => {
  const { set, draw } = await boot($, on)
  await set({ title: 'T', items: [step('finished', 'done'), step('running', 'active')] })
  const d = await draw()
  expect(d.color('finished')).toBe('text')
  const ui = await $.ui.mount({ plugin: PLUGIN, surface: 'desktop', component: 'AbovePrompt', props: { ...PROPS } })
  const svgs = await ui.findAll({ type: 'Svg' } as any)
  const src = svgs.map(s => String(s.props.source)).join('')
  expect(src).toContain('prefers-color-scheme:dark')
  expect(src).toContain('var(--accent)')
  await ui.unmount()
})

test('a short list shows in full, fixes included, when the rows allow', async ($, on) => {
  const { set, draw } = await boot($, on)
  await set({ title: 'S', items: [step('a', 'done', { fix: 'fa' }), step('b', 'pending', { fix: 'fb' })] })
  const { all } = await draw()
  expect(all).toContain('Fixed: fa')
  expect(all).toContain('Fix: fb')
})

test('a tight band keeps the running step fix and drops the others', async ($, on) => {
  const { set } = await boot($, on)
  const items = [step('one', 'done', { fix: 'f1' }), step('two', 'active', { fix: 'f2' }), ...Array.from({ length: 6 }, (_, n) => step(`p${n}`, 'pending', { fix: `g${n}` }))]
  await set({ title: 'T', items })
  const ui = await $.ui.mount({ plugin: PLUGIN, surface: 'desktop', component: 'AbovePrompt', props: { ...PROPS, maxRows: 12 } })
  const t = (await ui.findAll({ type: 'Text' } as any)).map(x => x.text)
  expect(t).toContain('Fix: f2')
  expect(t.some(x => x.startsWith('Fix: g'))).toBe(false)
  await ui.unmount()
})

test('extreme layout: any list in any number of rows keeps the title, the running step and the count in view', async ($, on) => {
  const { set } = await boot($, on)
  const shapes = [1, 2, 3, 5, 8, 13, 30, 80].flatMap(n => [0, 1, 2].map(kind => ({ n, kind })))
  let checked = 0
  for (const { n, kind } of shapes) {
    const items = Array.from({ length: n }, (_, i) => {
      const status = kind === 0 ? 'pending' : kind === 1 ? (i < n / 2 ? 'done' : i === Math.floor(n / 2) ? 'active' : 'pending') : i === n - 1 ? 'active' : 'done'
      return step(`s${n}x${kind}x${i}`, status, { fix: `fix for ${i}` })
    })
    await set({ title: `Title ${n}`, items })
    for (const maxRows of [3, 5, 6, 8, 10, 12, 15, 20, 30, 60, 200]) {
      const ui = await $.ui.mount({ plugin: PLUGIN, surface: 'desktop', component: 'AbovePrompt', props: { ...PROPS, maxRows } })
      const texts = (await ui.findAll({ type: 'Text' } as any)).map(x => String(x.text))
      expect(texts).toContain(`Title ${n}`)
      const rows = texts.filter(x => /^s\d+x\dx\d+$/.test(x))
      const active = items.find(i => i.status === 'active')
      if (active) expect(rows).toContain(active.text)
      if (n > 1) expect(texts.some(x => /^\d+ of \d+ done/.test(x))).toBe(true)
      if (rows.length === 0) throw new Error(`no rows: n=${n} kind=${kind} maxRows=${maxRows} texts=${texts.slice(0, 8).join('|')}`)
      expect(rows.length).toBeLessThanOrEqual(Math.max(1, maxRows >= 60 ? n : maxRows))
      // Nothing is ever drawn twice.
      expect(new Set(rows).size).toBe(rows.length)
      await ui.unmount()
      checked += 1
    }
  }
  expect(checked).toBe(shapes.length * 11)
})

test('motion: the band eases to a taller height as a spring, and settles on the full list', { options: { motion: true } }, async ($, on) => {
  const { set, clock } = await boot($, on)
  await set({ title: 'M', items: [step('m0', 'pending')] })
  const ui = await $.ui.mount({ plugin: PLUGIN, surface: 'desktop', component: 'AbovePrompt', props: { ...PROPS } })
  const rows = async () => (await ui.findAll({ type: 'Text' } as any)).map(x => String(x.text)).filter(x => /^m\d+$/.test(x))
  expect(await rows()).toEqual(['m0'])
  await set({ title: 'M', items: Array.from({ length: 6 }, (_, n) => step(`m${n}`, 'pending')) })
  const early = await rows()
  expect(early.length).toBeLessThan(6)
  for (let k = 0; k < 40; k += 1) await clock.advance(50)
  expect(await rows()).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5'])
  await ui.unmount()
})

test('motion: a falling band draws every row at once and holds the space with a shrinking spacer', { options: { motion: true } }, async ($, on) => {
  const { set, clock } = await boot($, on)
  await set({ title: 'M', items: Array.from({ length: 6 }, (_, n) => step(`m${n}`, 'pending')) })
  const ui = await $.ui.mount({ plugin: PLUGIN, surface: 'desktop', component: 'AbovePrompt', props: { ...PROPS } })
  await set({ title: 'M', items: [step('m0', 'pending')] })
  const spacers = async () => (await ui.findAll({ type: 'Svg' } as any)).filter(s => s.props.alt === 'spacer').length
  expect(await spacers()).toBe(1)
  for (let k = 0; k < 40; k += 1) await clock.advance(50)
  expect(await spacers()).toBe(0)
  await ui.unmount()
})

// ---- Orchestration: steps split into parts, owners, and helpers tied to the part they serve. ----
const teamLine = (all: string[]) => all.find(t => t.startsWith('Team ·'))

test('orchestration: a step shows its parts with their owners, and a team line counts them', async ($, on) => {
  const { set, draw } = await boot($, on)
  await set({
    title: 'Ship it',
    items: [
      { text: 'Pages are slow', fix: 'Cut the weight', status: 'active', owner: 'lead', parts: [{ text: 'Audit the images', owner: 'Explore' }, { text: 'Trim the scripts', owner: 'general-purpose' }, { text: 'Merge and check', owner: 'lead' }] },
      { text: 'Docs are stale', fix: 'Refresh them', status: 'pending' },
    ],
  })
  const d = await draw()
  expect(d.all).toContain('Audit the images')
  expect(d.all).toContain('Trim the scripts')
  expect(d.all).toContain('Explore')
  expect(teamLine(d.all)).toBe('Team · 3 owners · 0 of 3 parts done')
  expect(d.all).not.toContain('Not split into parts yet')
})

test('orchestration: several open steps with no owners are flagged, in the band and in the reply to set', async ($, on) => {
  const { set, draw } = await boot($, on)
  const said = await set({ title: 'Big job', items: [step('a', 'active', { fix: 'fa' }), step('b', 'pending', { fix: 'fb' }), step('c', 'pending', { fix: 'fc' })] })
  expect(said).toContain('Not split yet')
  expect((await draw()).all).toContain('Not split into parts yet')
  const fixed = await set({ title: 'Big job', items: [step('a', 'active', { fix: 'fa', owner: 'lead' }), step('b', 'pending', { fix: 'fb', owner: 'Explore' }), step('c', 'pending', { fix: 'fc' })] })
  expect(fixed).not.toContain('Not split yet')
  expect((await draw()).all).not.toContain('Not split into parts yet')
})

test('orchestration: a helper is tied to the listed part that fits it, and finishes it', async ($, on) => {
  const w = orchestra($, on)
  on('turn.complete', () => ({ text: 'ok' }) as any)
  const { set, draw } = await boot($, on, { seen: w.seen })
  await set({ title: 'Audit', items: [{ text: 'Auth is unchecked', fix: 'Review it', status: 'active', parts: [{ text: 'Audit the auth code', owner: 'Explore' }, { text: 'Write the summary', owner: 'lead' }] }] })
  await $.prompt.submit({ text: 'audit it' })
  await spawnOf($, 'audit the auth code', 'Explore')
  const mid = await draw()
  expect(teamLine(mid.all)).toBe('Team · 2 owners · 0 of 2 parts done')
  expect(mid.all.filter(t => t === 'Audit the auth code')).toHaveLength(1)
  await $.turn.complete({ ...END, agentId: 'a1' })
  const end = await draw()
  expect(teamLine(end.all)).toBe('Team · 2 owners · 1 of 2 parts done')
})

test('orchestration: a helper that matches no part gets one of its own, under the running step', async ($, on) => {
  const w = orchestra($, on)
  const { set, draw } = await boot($, on, { seen: w.seen })
  await set({ title: 'Work', items: [step('Step one', 'active', { fix: 'f1' }), step('Step two', 'pending', { fix: 'f2' })] })
  await $.prompt.submit({ text: 'go' })
  await spawnOf($, 'sketch the layout options', 'Plan')
  const d = await draw()
  expect(d.all).toContain('sketch the layout options')
  expect(d.all).toContain('Plan')
  expect(teamLine(d.all)).toBe('Team · 1 owner · 0 of 1 parts done')
})

test('orchestration: an update that leaves out a running helper keeps its part', async ($, on) => {
  const w = orchestra($, on)
  const { set, draw } = await boot($, on, { seen: w.seen })
  await set({ title: 'Work', items: [step('Step one', 'active', { fix: 'f1' })] })
  await $.prompt.submit({ text: 'go' })
  await spawnOf($, 'check the build output', 'Explore')
  await set({ title: 'Work', items: [step('Step one', 'active', { fix: 'f1', parts: [{ text: 'Plan it', owner: 'lead' }] })] })
  const d = await draw()
  expect(d.all).toContain('check the build output')
  expect(d.all).toContain('Plan it')
})

test('orchestration: the standing rule is told to every prompt that can draw the band', async ($, on) => {
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'hi', scope: 'shared' }] }) as any)
  await boot($, on)
  const r: any = await $.prompt.compose({ model: 'claude-opus-5-5', promptModel: 'claude-opus-5-5', surfaces: ['desktop'], tools: [SET, PLAN], outputStyle: null, traits: [] } as any)
  const rule = (r.sections ?? r).find((x: any) => x.id === 'live-checklist:orchestration')
  expect(rule?.text).toContain('Split any request')
  expect(rule?.text).toContain('one message')
  expect(rule?.text).toContain('owner')
})

test('steps all marked done while a helper still runs: the count and bar stay below full', async ($, on) => {
  const { set, draw } = await boot($, on, { agents: [{ id: 'a1', status: 'running', description: 'render frames' }] as any })
  await set({ title: 'Film', items: [step('a', 'done', { fix: 'fa' }), step('b', 'done', { fix: 'fb' }), step('c', 'done', { fix: 'fc' })] })
  const d = await draw()
  expect(d.all).toContain('2 of 3 done · 67%')
  expect(d.all).not.toContain('3 of 3 done · 100%')
})

test('the overall bar fills as each helper ends', async ($, on) => {
  const w = orchestra($, on)
  on('turn.complete', () => ({ text: 'ok' }) as any)
  const { set, draw } = await boot($, on, { seen: w.seen, agents: [{ id: 'a1', status: 'running', description: 'x' }] as any })
  await $.prompt.submit({ text: 'go' })
  await spawnOf($, 'one')
  await spawnOf($, 'two')
  await set({ title: 'Film', items: [step('a', 'done', { fix: 'fa' }), step('b', 'done', { fix: 'fb' })] })
  const pct = async () => (await draw()).all.find(t => / done · \d+%/.test(t))
  const before = await pct()
  await $.turn.complete({ ...END, agentId: 'a1' })
  const after = await pct()
  expect(before).toBe('1 of 2 done · 50%')
  expect(after).toBe('1 of 2 done · 75%')
})

// ---- Swarm: the mod launches the helpers and hands the results back. ----
// The test engine answers a plugin's own spawn without an agent id (only the real engine sets one), so a part here ends as
// "refused": these tests cover the split, the launch calls, the waves, the band and the reply, not the wait for a live helper.
const SWARM = 'mcp__live-checklist__swarm'

test('swarm: every part is launched as a helper with its type and tier, and the parts show in the band', async ($, on) => {
  const w = orchestra($, on)
  const { draw } = await boot($, on, { seen: w.seen })
  await $.prompt.submit({ text: 'do both' })
  const r = (await $.tool.call({ tool: SWARM, goal: 'Do both jobs', parts: [{ text: 'List the hooks', prompt: 'list them', kind: 'Explore', tier: 'low' }, { text: 'Count README lines', prompt: 'count' }] } as any)) as any
  expect(w.seen.map((s: any) => s.description)).toEqual(['List the hooks', 'Count README lines'])
  expect(w.seen[0]).toMatchObject({ model: 'haiku', subagent_type: 'Explore' })
  expect(w.seen[0].prompt.startsWith('list them\n\nOptional progress report:')).toBe(true)
  expect(r.result).toContain('Swarm done: 0 of 2 parts ended well.')
  expect(r.result).toContain('[1] List the hooks (Explore)')
  expect(r.result).toContain('check each result')
  const d = await draw()
  expect(d.all).toContain('List the hooks')
  expect(d.all).toContain('Count README lines')
})

test('swarm: a part that comes after another is launched second and is given the first result', async ($, on) => {
  const w = orchestra($, on)
  await boot($, on, { seen: w.seen })
  await $.prompt.submit({ text: 'chain' })
  const r = (await $.tool.call({ tool: SWARM, goal: 'Chain', parts: [{ text: 'Second', prompt: 'two', after: [1] }, { text: 'First', prompt: 'one' }] } as any)) as any
  expect(w.seen.map((s: any) => s.description)).toEqual(['First', 'Second'])
  expect(w.seen[1].prompt).toContain('Result of "First"')
  expect(r.result).toContain('[1] Second')
})

test('swarm: a loop of dependencies still runs every part, and empty input is refused', async ($, on) => {
  const w = orchestra($, on)
  await boot($, on, { seen: w.seen })
  await $.prompt.submit({ text: 'loop' })
  await $.tool.call({ tool: SWARM, goal: 'Loop', parts: [{ text: 'A', prompt: 'a', after: [1] }, { text: 'B', prompt: 'b', after: [0] }] } as any)
  expect(w.seen).toHaveLength(2)
  const none = (await $.tool.call({ tool: SWARM, goal: 'x', parts: [] } as any)) as any
  expect(none.result).toContain('Nothing to run')
})

test('a very tight band still shows the app tasks beside the band own row', async ($, on) => {
  const w = orchestra($, on)
  const { draw, plan } = await boot($, on, { seen: w.seen })
  await $.prompt.submit({ text: 'Continue' })
  await plan({ items: Array.from({ length: 7 }, (_, i) => ({ content: `Task ${i}`, status: i === 0 ? 'in_progress' : 'pending' })) })
  const d = await draw('desktop', { maxRows: 9 })
  expect(d.all.filter(t => t.startsWith('Task ')).length).toBeGreaterThanOrEqual(2)
  expect(d.all).not.toContain('Your request is still open')
})

test('before Claude draws a list, the app tasks are the live rows, and helpers sit under the one in progress', async ($, on) => {
  const w = orchestra($, on)
  const { draw, plan } = await boot($, on, { seen: w.seen })
  await $.prompt.submit({ text: 'Finish all three' })
  await plan({ items: [{ content: 'Study the code', status: 'completed' }, { content: 'Add prompts', status: 'in_progress' }, { content: 'Verify', status: 'pending' }] })
  await $.tool.call({ tool: 'mcp__live-checklist__swarm', goal: 'g', parts: [{ text: 'Write the drills', prompt: 'p' }] } as any)
  const d = await draw()
  expect(d.all).toContain('Add prompts')
  expect(d.all).toContain('Write the drills')
  expect(d.all).toContain('1 of 3 done · 33%')
  expect(d.all).not.toContain('Your request is still open')
  expect(d.all.some(t => t.startsWith('Tasks ·'))).toBe(false)
})

test('input that arrives without a typed prompt (another chat, a relay) is recorded when its turn starts', async ($, on) => {
  const w = orchestra($, on)
  on('turn.start', (_, e) => ({ turnId: (e as any).turnId }) as any)
  const { draw } = await boot($, on, { seen: w.seen })
  await $.turn.start({ text: '<message from="duet">Rebook the Delhi flight. It clashes.</message>', turnId: 't9' } as any)
  const d = await draw()
  expect(d.all).toContain('Rebook the Delhi flight')
})

// ---- Stress: single, multiple and parallel steps, each part with its own bar. ----

const partBars = (svgs: string[]) => svgs.filter(a => a.startsWith('Part ')).map(a => a.replace(/ (about )?\d+%$/, ''))
const partPcts = (svgs: string[]) => svgs.filter(a => /^Part running/.test(a)).map(a => /(\d+)%$/.exec(a)?.[1])
const teamOf = (all: string[]) => all.find(t => t.startsWith('Team ·'))

test('stress single: one step with one part draws one part bar that follows the part', async ($, on) => {
  const { set, draw } = await boot($, on)
  await set({ title: 'One', items: [{ text: 'Solo', status: 'active', fix: 'f', parts: [{ text: 'Only part', owner: 'lead' }] }] })
  expect(partBars((await draw()).svgs)).toEqual(['Part not started'])
  await set({ title: 'One', items: [{ text: 'Solo', status: 'active', fix: 'f', parts: [{ text: 'Only part', owner: 'lead', status: 'active' }] }] })
  expect(partBars((await draw()).svgs)).toEqual(['Part running'])
  await set({ title: 'One', items: [{ text: 'Solo', status: 'done', fix: 'f', parts: [{ text: 'Only part', owner: 'lead', status: 'done' }] }] })
  expect(partBars((await draw()).svgs)).toEqual(['Part done'])
})

test('stress parallel: every part of a wide swarm has its own bar in its own state', async ($, on) => {
  const { set, draw } = await boot($, on)
  const parts = Array.from({ length: 12 }, (_, n) => ({ text: `Part ${n}`, owner: n % 2 ? 'Explore' : 'general-purpose', status: n < 3 ? 'done' : n < 8 ? 'active' : 'pending' }))
  await set({ title: 'Swarm', items: [{ text: 'Wide', status: 'active', fix: 'f', parts }] })
  const bars = partBars((await draw('desktop', { maxRows: 60 })).svgs)
  // A step keeps its first 8 parts.
  expect(bars.length).toBe(8)
  expect(bars.filter(b => b === 'Part done').length).toBe(3)
  expect(bars.filter(b => b === 'Part running').length).toBe(5)
})

test('stress multiple: parts of several steps each keep their bars, and the team line counts all', async ($, on) => {
  const { set, draw } = await boot($, on)
  const mk = (n: number, status: string) => ({ text: `S${n}`, status, fix: 'f', parts: [{ text: `a${n}`, owner: 'Explore', status }, { text: `b${n}`, owner: 'lead', status }] })
  await set({ title: 'Many', items: [mk(1, 'done'), mk(2, 'active'), mk(3, 'pending')] })
  const d = await draw('desktop', { maxRows: 60 })
  expect(partBars(d.svgs).length).toBe(6)
  expect(teamOf(d.all)).toBe('Team · 2 owners · 2 of 6 parts done')
})

test('stress tight: a short band keeps the running step\'s part bars and never throws', async ($, on) => {
  const { set, draw } = await boot($, on)
  const mk = (n: number, status: string) => ({ text: `S${n}`, status, fix: 'f', parts: Array.from({ length: 4 }, (_, k) => ({ text: `p${n}${k}`, owner: 'Explore', status })) })
  await set({ title: 'Tight', items: [mk(1, 'done'), mk(2, 'active'), mk(3, 'pending'), mk(4, 'pending')] })
  for (const maxRows of [4, 6, 8, 12, 20]) {
    const d = await draw('desktop', { maxRows })
    expect(partBars(d.svgs).filter(b => b === 'Part running').length).toBe(4)
  }
})

test('stress surfaces: part bars are drawn only where graphics exist, and every surface survives a swarm', async ($, on) => {
  const { set, draw } = await boot($, on)
  const parts = Array.from({ length: 6 }, (_, n) => ({ text: `P${n}`, owner: 'Explore', status: n % 2 ? 'active' : 'pending' }))
  await set({ title: 'S', items: [{ text: 'Run', status: 'active', fix: 'f', parts }] })
  expect(partBars((await draw('terminal')).svgs)).toEqual([])
  for (const s of ['desktop', 'vscode', 'mobile'] as const) expect(partBars((await draw(s, { maxRows: 40 })).svgs).length).toBe(6)
})

test('progress: a running part shows a percent, always under 100 while it runs, and a done part is full', async ($, on) => {
  const w = orchestra($, on)
  const { set, draw } = await boot($, on, { seen: w.seen })
  await set({ title: 'P', items: [{ text: 'Run', status: 'active', fix: 'f', parts: [{ text: 'A', owner: 'Explore', status: 'active' }, { text: 'B', owner: 'lead', status: 'done' }] }] })
  await spawnOf($, 'A', 'Explore')
  const d = await draw('desktop', { maxRows: 40 })
  const pcts = partPcts(d.svgs)
  expect(pcts.length).toBe(1)
  expect(Number(pcts[0])).toBeLessThan(96)
  expect(partBars(d.svgs).sort()).toEqual(['Part done', 'Part running'])
})

test('progress: a running part with no helper behind it keeps the sliding bar, not a made-up percent', async ($, on) => {
  const { set, draw } = await boot($, on)
  await set({ title: 'P', items: [{ text: 'Run', status: 'active', fix: 'f', parts: [{ text: 'A', owner: 'lead', status: 'active' }] }] })
  expect(partPcts((await draw('desktop', { maxRows: 40 })).svgs)).toEqual([undefined])
})

test("the app's task list left over from an earlier request is marked old and shows no estimate bar", async ($, on) => {
  const w = orchestra($, on)
  const { plan, draw, clock } = await boot($, on, { seen: w.seen })
  await plan({ intro: 'x', items: [P('Draw the screens', 'in_progress'), P('Check them', 'pending')] })
  await clock.advance(2 * MIN)
  await $.prompt.submit({ text: 'Try now' })
  const d = await draw()
  expect(d.all).toContain('Draw the screens')
  expect(d.all).toContain('Not updated this turn, last change 2m ago')
  expect(d.svgs.some(a => /% done/.test(a))).toBe(false)
  await plan({ advance: true })
  expect((await draw()).all.some(t => t.startsWith('Not updated this turn'))).toBe(false)
})

test('a new request with an open list reminds Claude to rewrite it', async ($, on) => {
  const seen: any[] = []
  const w = orchestra($, on, { prompts: seen })
  const { plan } = await boot($, on, { seen: w.seen })
  const told = () => ((seen[seen.length - 1].context ?? []) as string[]).join('\n')
  await $.prompt.submit({ text: 'First thing' })
  expect(told()).not.toContain('task list')
  await plan({ items: [P('Draw the screens', 'in_progress')] })
  await $.prompt.submit({ text: 'Another thing' })
  expect(told()).toContain('task list')
  expect(told()).toContain('Draw the screens')
  await plan({ advance: true })
  await $.prompt.submit({ text: 'A third thing' })
  expect(told()).not.toContain('task list')
})
