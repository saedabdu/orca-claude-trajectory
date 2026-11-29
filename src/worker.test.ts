import { afterEach, assert, beforeEach, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import * as main from './worker.ts'
import { projectDirName, TranscriptCache } from './locate.ts'
import { assistant, backgroundSession, basicSession, jsonl, prompt, subagentMeta, toolUse } from './fixtures.ts'
import type { TrajectoryAnswer } from './protocol.ts'

const S1 = '11111111-1111-4111-8111-111111111111'
const S2 = '22222222-2222-4222-8222-222222222222'

let home: string
let work: string
let worker: TestWorker | undefined
const saved = process.env.CLAUDE_CONFIG_DIR

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'traj-home-')))
  work = realpathSync(mkdtempSync(join(tmpdir(), 'traj-ws-')))
  process.env.CLAUDE_CONFIG_DIR = home
  const dir = join(home, 'projects', projectDirName(work))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${S1}.jsonl`), jsonl(basicSession().map((l) => ({ ...(l as object), cwd: work }))))
})
afterEach(async () => {
  await worker?.deactivate()
  worker = undefined
  rmSync(home, { recursive: true, force: true })
  rmSync(work, { recursive: true, force: true })
  if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = saved
})

function host(focused = true) {
  return mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          { id: 'ws-1', kind: 'worktree', name: 'app', path: work, branch: 'refs/heads/main', hostId: 'local' },
          { id: 'ws-remote', kind: 'worktree', name: 'app', path: work, branch: 'main', hostId: 'ssh-box' }
        ],
        truncated: false
      },
      'workspace.readContext': focused ? { branch: 'main', displayName: 'app', terminals: [] } : null
    }
  })
}

test('answers the focused workspace’s newest session', async () => {
  worker = await mountWorker(main, { host: host() })
  const a = await worker.request('trajectory.get', {})
  assert.equal(a.workspaceId, 'ws-1')
  assert.deepEqual(a.workspaces.map((w) => w.id), ['ws-1'])
  assert.equal(a.sessionId, S1)
  assert.equal(a.data?.requests, 2)
  assert.equal(a.data?.turns[0].prompt, 'Read the parser and fix it')
  assert.deepEqual(worker.refusals, [])
})

test('ids that are not listed are ignored, never used as paths', async () => {
  worker = await mountWorker(main, { host: host() })
  for (const input of [
    { sessionId: '../../../../etc/passwd' },
    { sessionId: S2 },
    { workspaceId: '/etc' },
    { workspaceId: 'ws-remote' },
    { workspaceId: 42 as unknown as string, sessionId: { toString: () => S1 } as unknown as string }
  ]) {
    const a: TrajectoryAnswer = await worker.request('trajectory.get', input)
    assert.equal(a.workspaceId, 'ws-1', JSON.stringify(input))
    assert.equal(a.sessionId, S1, JSON.stringify(input))
  }
})

test('no focused workspace asks for one', async () => {
  worker = await mountWorker(main, { host: host(false) })
  const a = await worker.request('trajectory.get', {})
  assert.equal(a.workspaceId, null)
  assert.equal(a.data, null)
  assert.ok(a.notice)
})

test('a workspace with no sessions says so', async () => {
  rmSync(join(home, 'projects'), { recursive: true })
  mkdirSync(join(home, 'projects'))
  worker = await mountWorker(main, { host: host() })
  const a = await worker.request('trajectory.get', {})
  assert.equal(a.data, null)
  assert.equal(a.sessions.length, 0)
  assert.ok(a.notice)
})

test('picks a listed session by id', async () => {
  const dir = join(home, 'projects', projectDirName(work))
  writeFileSync(join(dir, `${S2}.jsonl`), jsonl([{ ...prompt(0, 'second'), cwd: work }]))
  worker = await mountWorker(main, { host: host() })
  const a = await worker.request('trajectory.get', { sessionId: S2 })
  assert.equal(a.sessionId, S2)
  assert.equal(a.data?.turns[0].prompt, 'second')
})

test('a huge answer is trimmed to fit, oldest first', async () => {
  const { fit } = await import('./worker.ts')
  const call = (i: number) => ({ id: `c${i}`, tool: 'Bash', summary: 'x'.repeat(80), at: 0, ms: 1, done: true, isError: false, by: null, input: Array.from({ length: 8 }, (_, k): [string, string] => [`k${k}`, 'v'.repeat(160)]), lines: ['l'.repeat(160), 'l'.repeat(160), 'l'.repeat(160)], chars: 1, tokens: 1, agentType: null, sub: [], quiet: false })
  const step = (n: number) => ({ n, at: 0, firstAt: 0, endedAt: 1, status: 'done' as const, input: 1, output: 1, cacheRead: 0, text: 't'.repeat(200), stopReason: null, model: null, isCompacted: false, calls: Array.from({ length: 30 }, (_, i) => call(n * 100 + i)) })
  const a: TrajectoryAnswer = {
    workspaces: [], workspaceId: 'ws', sessions: [], sessionId: S1, notice: null,
    data: { turns: [{ n: 1, at: 0, prompt: 'p', chars: 1, tokens: 1, earlier: false, auto: null, steps: Array.from({ length: 60 }, (_, i) => step(i + 1)) }], overhead: null, fixed: null, fixedTrimmed: false, truncated: false, requests: 60, calls: 1800, tps: null, next: null }
  }
  const out = fit(a)
  assert.ok(JSON.stringify(out).length <= 384 * 1024)
  assert.ok(out.data!.truncated)
  assert.equal(out.data!.turns[0].steps.at(-1)!.n, 60)
})

test('the FIXED breakdown goes first, before any of the conversation', async () => {
  const { fit } = await import('./worker.ts')
  const a: TrajectoryAnswer = {
    workspaces: [], workspaceId: 'ws', sessions: [], sessionId: S1, notice: null,
    data: { turns: [{ n: 1, at: 0, prompt: 'p', chars: 1, tokens: 1, earlier: false, auto: null, steps: [] }, { n: 2, at: 1, prompt: 'q', chars: 1, tokens: 1, earlier: false, auto: null, steps: [] }], overhead: 9, fixed: [{ key: 'tools', name: 'x'.repeat(400 * 1024), note: null, tokens: 9 }], fixedTrimmed: false, truncated: false, requests: 0, calls: 0, tps: null, next: null }
  }
  const out = fit(a).data!
  assert.equal(out.fixed, null)
  assert.ok(out.fixedTrimmed)
  assert.equal(out.turns.length, 2)
  assert.equal(out.truncated, false)
})

test('the shown call is kept through the trim, with its request and turn, and the newest request', async () => {
  const { fit } = await import('./worker.ts')
  const call = (i: number) => ({ id: `c${i}`, tool: 'Bash', summary: 'x'.repeat(80), at: 0, ms: 1, done: true, isError: false, by: null, input: Array.from({ length: 8 }, (_, k): [string, string] => [`k${k}`, 'v'.repeat(160)]), lines: ['l'.repeat(160), 'l'.repeat(160), 'l'.repeat(160)], chars: 1, tokens: 1, agentType: null, sub: [], quiet: false })
  const step = (n: number, calls = 30) => ({ n, at: 0, firstAt: 0, endedAt: 1, status: 'done' as const, input: 1, output: 1, cacheRead: 0, text: 't'.repeat(200), stopReason: null, model: null, isCompacted: false, calls: Array.from({ length: calls }, (_, i) => call(n * 10_000 + i)) })
  const turn = (n: number, steps: ReturnType<typeof step>[]) => ({ n, at: n, prompt: 'p', chars: 1, tokens: 1, earlier: false, auto: null, steps })
  const of = (turns: ReturnType<typeof turn>[]): TrajectoryAnswer => ({
    workspaces: [], workspaceId: 'ws', sessions: [], sessionId: S1, notice: null,
    data: { turns, overhead: null, fixed: null, fixedTrimmed: false, truncated: false, requests: 60, calls: 1800, tps: null, next: null }
  })
  const has = (a: TrajectoryAnswer, id: string): boolean => a.data!.turns.some((t) => t.steps.some((s) => s.calls.some((c) => c.id === id)))
  // Two turns of 30 requests: the oldest call of all is the one shown.
  const many = () => of([turn(1, Array.from({ length: 30 }, (_, i) => step(i + 1))), turn(2, Array.from({ length: 30 }, (_, i) => step(i + 31)))])
  const out = fit(many(), 'c10000')
  assert.ok(JSON.stringify(out).length <= 384 * 1024)
  assert.ok(out.data!.truncated)
  assert.deepEqual(out.data!.turns.map((t) => t.n), [1, 2])
  assert.equal(out.data!.turns[0].steps[0].n, 1)
  assert.ok(has(out, 'c10000'))
  assert.equal(out.data!.turns.at(-1)!.steps.at(-1)!.n, 60)
  // Trimmed without it, the same answer loses that call.
  assert.ok(!has(fit(many()), 'c10000'))
  // An id that holds nothing trims as no id does.
  assert.deepEqual(fit(many(), 'c-none'), fit(many()))
  // With nothing shown, what stays is what it always was: the newest turn's
  // newest requests, whole and in order; in one request, its newest calls.
  const ids = (a: TrajectoryAnswer) => a.data!.turns.map((t) => ({ n: t.n, steps: t.steps.map((s) => ({ n: s.n, calls: s.calls.map((c) => c.id) })) }))
  const calls = (n: number, from: number, to: number): string[] => Array.from({ length: to - from }, (_, i) => `c${n * 10_000 + from + i}`)
  const newest = [{ n: 2, steps: [55, 56, 57, 58, 59, 60].map((n) => ({ n, calls: calls(n, 0, 30) })) }]
  assert.deepEqual(ids(fit(many())), newest)
  assert.deepEqual(ids(fit(many(), 'c-none')), newest)
  assert.deepEqual(ids(fit(of([turn(1, [step(1, 2000)])]))), [{ n: 1, steps: [{ n: 1, calls: calls(1, 1814, 2000) }] }])
  // One request of many calls: the calls before the shown one go, not it.
  const one = fit(of([turn(1, [step(1, 2000)])]), 'c10000')
  assert.ok(JSON.stringify(one).length <= 384 * 1024)
  assert.equal(one.data!.turns[0].steps[0].calls[0].id, 'c10000')
  assert.equal(one.data!.turns[0].steps[0].calls.at(-1)!.id, 'c11999')
  // A subcall shown: the Agent call it is listed under stays.
  const nested = many()
  nested.data!.turns[0].steps[0].calls[0].sub = [{ id: 'inner', tool: 'Agent', summary: '', at: 0, ms: null, done: false, isError: false, by: 'Explore' }] as never
  const kept = fit(nested, 'inner')
  assert.ok(JSON.stringify(kept).length <= 384 * 1024)
  assert.ok(has(kept, 'c10000'))
})

// ---------------------------------------------------------------- running subagents

const sessionDir = (): string => join(home, 'projects', projectDirName(work))

// A subagent of session S1: its meta file and its transcript, written `ago` ms back.
function subagent(name: string, toolUseId: string, description: string, finished = false, ago = 0): void {
  const sub = join(sessionDir(), S1, 'subagents')
  mkdirSync(sub, { recursive: true })
  writeFileSync(join(sub, `agent-${name}.meta.json`), JSON.stringify(subagentMeta(toolUseId, description, finished)))
  const file = join(sub, `agent-${name}.jsonl`)
  writeFileSync(file, jsonl([assistant(0, `${name}-1`, [toolUse(`toolu_${name}_1`, 'Glob', { pattern: 'src/**' })], undefined, 'tool_use')].map((l) => ({ ...l, isSidechain: true }))))
  if (ago) utimesSync(file, new Date(Date.now() - ago), new Date(Date.now() - ago))
}

// Waits on what the worker does by itself: the status bar's look and file watches have no act to await.
async function until<T>(what: () => T | undefined | null | false, ms = 5000): Promise<T> {
  for (const end = Date.now() + ms; ; ) {
    const got = what()
    if (got) return got
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 20))
  }
}

type Update = { id: string; visible: boolean; text: string; tooltip: string }
const updates = (): Update[] => worker!.host.callsOf('statusBar.update') as Update[]
const every = main.STATUS.everyMs

test('the status bar counts running subagents only, names them, and hides at zero', async () => {
  main.STATUS.everyMs = 50
  try {
    subagent('aaa', 'toolu_a', 'Map the parser')
    subagent('bbb', 'toolu_b', 'Read the tests', true)
    worker = await mountWorker(main, { host: host() })
    const first = await until(() => updates()[0])
    assert.equal(first.id, 'subagents')
    assert.equal(first.visible, true)
    assert.equal(first.text, '1 subagent running')
    const lines = first.tooltip.split('\n')
    assert.equal(lines[0], `${basename(work)} · app`)
    assert.match(lines[1], /^ {2}Explore · Map the parser · \d/)
    assert.ok(!first.tooltip.includes('Read the tests'))
    assert.equal(lines.at(-1), 'Click to show in Claude Trajectory')
    // It finishes: the item hides.
    subagent('aaa', 'toolu_a', 'Map the parser', true)
    const last = await until(() => updates().find((u) => !u.visible))
    assert.equal(last.id, 'subagents')
    assert.deepEqual(worker.refusals, [])
  } finally {
    main.STATUS.everyMs = every
  }
})

test('a subagent with no end, silent for 10 minutes, is not counted', async () => {
  subagent('aaa', 'toolu_a', 'Map the parser', false, 11 * 60_000)
  worker = await mountWorker(main, { host: host() })
  const first = await until(() => updates()[0])
  assert.equal(first.visible, false)
})

test('pressing the status bar shows the running subagent’s session and row', async () => {
  const dir = sessionDir()
  writeFileSync(join(dir, `${S2}.jsonl`), jsonl(backgroundSession().map((l) => ({ ...(l as object), cwd: work }))))
  const sub = join(dir, S2, 'subagents')
  mkdirSync(sub, { recursive: true })
  writeFileSync(join(sub, 'agent-a1b2c3.meta.json'), JSON.stringify(subagentMeta('toolu_bg', 'Map the parser')))
  writeFileSync(join(sub, 'agent-a1b2c3.jsonl'), jsonl([]))
  worker = await mountWorker(main, { host: host() })
  await until(() => updates()[0]?.visible)
  const said = await worker.command('showRunningSubagent')
  assert.equal(typeof said, 'string')
  assert.deepEqual(worker.posts.at(-1), { event: 'trajectory.reveal', payload: { sessionId: S2 } })
  // The panel asks with what it had picked; the answer is the subagent's session, its row to open, once.
  const a = await worker.request('trajectory.get', { sessionId: S1 })
  assert.equal(a.sessionId, S2)
  assert.equal(a.reveal, 'toolu_bg')
  const again = await worker.request('trajectory.get', { sessionId: S1 })
  assert.equal(again.sessionId, S1)
  assert.equal(again.reveal, undefined)
})

test('a new line in a subagent’s file tells the panel, its folder made after the watch began', async () => {
  worker = await mountWorker(main, { host: host() })
  await worker.request('trajectory.get', {})
  const changed = (): number => worker!.posts.filter((p) => p.event === 'trajectory.changed').length
  assert.equal(changed(), 0)
  subagent('aaa', 'toolu_a', 'Map the parser')
  await until(() => changed() >= 1)
  const seen = changed()
  // Let the debounce settle, then write to the subagent's transcript.
  await new Promise((r) => setTimeout(r, 700))
  appendFileSync(join(sessionDir(), S1, 'subagents', 'agent-aaa.jsonl'), jsonl([{ ...assistant(5, 'aaa-2', [{ type: 'text', text: 'more' }]), isSidechain: true }]))
  await until(() => changed() > seen)
})

test('a running subagent in a workspace’s 21st newest session is counted, and its press opens that session', async () => {
  const dir = sessionDir()
  // S1 holds the only running subagent, written two minutes back; twenty newer sessions have none.
  const old = new Date(Date.now() - 120_000)
  writeFileSync(join(dir, `${S1}.jsonl`), jsonl(backgroundSession().map((l) => ({ ...(l as object), cwd: work }))))
  utimesSync(join(dir, `${S1}.jsonl`), old, old)
  const sub = join(dir, S1, 'subagents')
  mkdirSync(sub, { recursive: true })
  writeFileSync(join(sub, 'agent-a1b2c3.meta.json'), JSON.stringify(subagentMeta('toolu_bg', 'Map the parser')))
  writeFileSync(join(sub, 'agent-a1b2c3.jsonl'), jsonl([]))
  for (let i = 1; i <= 20; i++) writeFileSync(join(dir, `${String(i).padStart(8, '0')}-2222-4222-8222-222222222222.jsonl`), jsonl(basicSession().map((l) => ({ ...(l as object), cwd: work }))))
  worker = await mountWorker(main, { host: host() })
  const first = await until(() => updates()[0])
  assert.equal(first.visible, true)
  assert.equal(first.text, '1 subagent running')
  await worker.command('showRunningSubagent')
  const a = await worker.request('trajectory.get', {})
  assert.equal(a.sessionId, S1)
  assert.equal(a.reveal, 'toolu_bg')
  assert.equal(a.sessions.length, 21)
  assert.equal(a.sessions.at(-1)?.id, S1)
  // The panel then asks for it by id, and gets it again.
  const again = await worker.request('trajectory.get', { workspaceId: 'ws-1', sessionId: S1 })
  assert.equal(again.sessionId, S1)
})

test('the tooltip names the first 12 running subagents, then says how many more', async () => {
  for (let i = 0; i < 13; i++) subagent(`a${i}`, `toolu_${i}`, `Description ${i}`)
  worker = await mountWorker(main, { host: host() })
  const first = await until(() => updates()[0])
  assert.equal(first.text, '13 subagents running')
  const lines = first.tooltip.split('\n')
  assert.equal(lines.filter((l) => /^ {2}Explore · Description \d+ · /.test(l)).length, 12)
  assert.equal(lines.at(-2), '  and 1 more')
  assert.equal(lines.at(-1), 'Click to show in Claude Trajectory')
})

test('picking another session stops following the last one, even when its transcript can’t be read', async () => {
  const dir = sessionDir()
  writeFileSync(join(dir, `${S2}.jsonl`), jsonl(basicSession().map((l) => ({ ...(l as object), cwd: work }))))
  worker = await mountWorker(main, { host: host() })
  // S1 has no subagents folder yet: the worker looks for it once a second.
  await worker.request('trajectory.get', { sessionId: S1 })
  const read = TranscriptCache.prototype.read
  TranscriptCache.prototype.read = async function (this: TranscriptCache, file: string) {
    if (file.endsWith(`${S2}.jsonl`)) throw new Error('unreadable')
    return read.call(this, file)
  }
  let a: TrajectoryAnswer
  try {
    a = await worker.request('trajectory.get', { sessionId: S2 })
  } finally {
    TranscriptCache.prototype.read = read
  }
  assert.equal(a.sessionId, S2)
  assert.equal(a.data, null)
  assert.ok(a.notice)
  // S1 goes on: its folder appears and its transcript grows. Nothing follows it now.
  mkdirSync(join(dir, S1, 'subagents'), { recursive: true })
  appendFileSync(join(dir, `${S1}.jsonl`), jsonl([{ ...prompt(9, 'later'), cwd: work }]))
  await new Promise((r) => setTimeout(r, 2500))
  assert.deepEqual(worker.posts.filter((p) => p.event === 'trajectory.changed'), [])
})
