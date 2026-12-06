import { mkdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ThePlugin from './index.js'
import type { ContextPosition } from './index.js'
import type { Debug, LatLngTuple, Position } from './types.js'
import { SELF_CONTEXT } from './harness.test-utils.js'

/**
 * The plugin wired to a sqlite store, exercising what the shared harness
 * cannot: the data directory, and what survives a stop/start cycle.
 */
type Listener = (update: ContextPosition) => void

const debug: Debug = Object.assign(() => undefined, { enabled: false })

const createApp = (dataDir: string | undefined, selfPosition?: LatLngTuple) => {
  const listeners: Listener[] = []
  const errors: unknown[][] = []
  const app = {
    debug,
    error: (...args: unknown[]) => errors.push(args),
    selfContext: SELF_CONTEXT,
    getSelfPath: (): unknown =>
      selfPosition
        ? { value: { latitude: selfPosition[0], longitude: selfPosition[1] } satisfies Position }
        : undefined,
    ...(dataDir === undefined ? {} : { getDataDirPath: () => dataDir }),
    streambundle: {
      getBus: () => ({
        onValue: (cb: Listener) => {
          listeners.push(cb)
          return () => {
            const i = listeners.indexOf(cb)
            if (i >= 0) listeners.splice(i, 1)
          }
        },
      }),
    },
  }
  const emit = (context: string, position: LatLngTuple, timestamp?: number) => {
    for (const cb of listeners) {
      cb({
        context: context as ContextPosition['context'],
        value: { latitude: position[0], longitude: position[1] },
        ...(timestamp === undefined ? {} : { timestamp: new Date(timestamp).toISOString() }),
      })
    }
  }
  return { app, emit, errors }
}

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tracks-plugin-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('source: sqlite', () => {
  it('writes a database file in the plugin data directory', async () => {
    const { app } = createApp(dir)
    const plugin = ThePlugin(app)
    await plugin.start({ resolution: 0 })
    await plugin.stop()

    expect(existsSync(join(dir, 'tracks.db'))).toBe(true)
  })

  it('keeps positions across a stop and start', async () => {
    const first = createApp(dir)
    const pluginA = ThePlugin(first.app)
    await pluginA.start({ resolution: 0 })
    first.emit(SELF_CONTEXT, [60.1, 24.9], 1000)
    await pluginA.stop()

    // A fresh plugin instance against the same directory, as a server restart
    // would produce. This is the whole point of recording to disk:
    // without it the track starts empty.
    const second = createApp(dir)
    const pluginB = ThePlugin(second.app)
    await pluginB.start({ resolution: 0 })
    await expect(pluginB.getTracks()?.get(SELF_CONTEXT as ContextPosition['context'])).resolves.toEqual([[60.1, 24.9]])
    await pluginB.stop()
  })

  // The first fix after a restart can come from a clock not yet set: dated
  // back into the stored track at a position the vessel reached since, it
  // would draw a line out and back across the chart.
  it('drops a fix dated back into the stored track after a restart', async () => {
    const minute = 60_000
    const t0 = 1_000_000
    const self = SELF_CONTEXT as ContextPosition['context']
    const first = createApp(dir)
    const pluginA = ThePlugin(first.app)
    await pluginA.start({ resolution: 0 })
    first.emit(SELF_CONTEXT, [60, 24], t0)
    first.emit(SELF_CONTEXT, [60, 24.0005], t0 + minute)
    first.emit(SELF_CONTEXT, [60, 24.001], t0 + 2 * minute)
    await pluginA.stop()

    const second = createApp(dir)
    const pluginB = ThePlugin(second.app)
    await pluginB.start({ resolution: 0 })
    second.emit(SELF_CONTEXT, [60, 24.13], t0 + 90_000)
    second.emit(SELF_CONTEXT, [60, 24.13], t0 + 47 * minute)
    await expect(pluginB.getTracks()?.get(self)).resolves.toEqual([
      [60, 24],
      [60, 24.0005],
      [60, 24.001],
      [60, 24.13],
    ])
    await pluginB.stop()
  })

  // Back-dated and 7 km off, the first fix after the restart is dropped by the
  // store, but was the glitch filter's first, unchecked reference. The real
  // fixes after it must not all be rejected as jumps away from it.
  it('records again one fix after a dropped first fix', async () => {
    const minute = 60_000
    const t0 = 1_000_000
    const self = SELF_CONTEXT as ContextPosition['context']
    const first = createApp(dir)
    const pluginA = ThePlugin(first.app)
    await pluginA.start({ resolution: 0 })
    first.emit(SELF_CONTEXT, [60, 24], t0)
    first.emit(SELF_CONTEXT, [60, 24.0005], t0 + minute)
    first.emit(SELF_CONTEXT, [60, 24.001], t0 + 2 * minute)
    await pluginA.stop()

    const second = createApp(dir)
    const pluginB = ThePlugin(second.app)
    await pluginB.start({ resolution: 0 })
    second.emit(SELF_CONTEXT, [60, 24.13], t0 + 90_000)
    second.emit(SELF_CONTEXT, [60, 24.0011], t0 + 3 * minute)
    second.emit(SELF_CONTEXT, [60, 24.0012], t0 + 3 * minute + 1000)
    await expect(pluginB.getTracks()?.get(self)).resolves.toEqual([
      [60, 24],
      [60, 24.0005],
      [60, 24.001],
      [60, 24.0012],
    ])
    await pluginB.stop()
  })

  // There is no in-memory fallback any more: a track recorder that forgets
  // everything on restart is not worth starting, so it says why and stops.
  // Every server that can load this plugin provides a data directory.
  it('reports and does not start when the server has no data directory', async () => {
    const { app, emit, errors } = createApp(undefined)
    const plugin = ThePlugin(app)
    await plugin.start({ resolution: 0 })
    emit(SELF_CONTEXT, [60.1, 24.9], 1000)

    expect(plugin.getTracks()).toBeUndefined()
    expect(errors.flat().join(' ')).toMatch(/data directory/)
    await plugin.stop()
  })

  it('does not reuse a closed store after a restart', async () => {
    const { app, emit } = createApp(dir)
    const plugin = ThePlugin(app)
    await plugin.start({ resolution: 0 })
    await plugin.stop()

    // stop() closes the handle. Starting again must build a new store rather
    // than keep the closed one, which would throw on the next write.
    await plugin.start({ resolution: 0 })
    emit(SELF_CONTEXT, [61, 25], 2000)
    await expect(plugin.getTracks()?.get(SELF_CONTEXT as ContextPosition['context'])).resolves.toEqual([[61, 25]])
    await plugin.stop()
  })
})

// Opening a database touches the filesystem, so a read-only or full data
// directory throws — and an uncaught throw out of start() takes down more than
// this plugin.
describe('an unusable data directory', () => {
  it('reports the failure and does not start', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sk-tracks-ro-'))
    // A directory where the database file should be: sqlite cannot open it.
    mkdirSync(join(dir, 'tracks.db'))
    const { app, errors } = createApp(dir)
    const plugin = ThePlugin(app)
    try {
      await plugin.start({ resolution: 0 })

      expect(plugin.getTracks()).toBeUndefined()
      expect(errors.flat().join(' ')).toMatch(/track database/)
    } finally {
      await plugin.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // The failure above is reachable from a *running* plugin, not only a fresh
  // one: the server calls stop() then start() on every config save, and a data
  // directory that has become unusable in between fails the second start. If
  // stop() left the closed handle in place, the failed start reports itself
  // correctly and every query still goes to a database that is closed.
  it('does not serve the closed store when a restart fails', async () => {
    const good = mkdtempSync(join(tmpdir(), 'sk-tracks-restart-'))
    const bad = mkdtempSync(join(tmpdir(), 'sk-tracks-restart-bad-'))
    mkdirSync(join(bad, 'tracks.db'))
    let dataDir = good
    const { app, errors } = createApp(good)
    // getDataDirPath is read on each start(), so the second one lands on the
    // unusable directory while the plugin instance stays the same.
    app.getDataDirPath = () => dataDir
    const plugin = ThePlugin(app)
    try {
      await plugin.start({ resolution: 0 })
      expect(plugin.getTracks()).toBeDefined()

      await plugin.stop()
      dataDir = bad
      await plugin.start({ resolution: 0 })

      expect(errors.flat().join(' ')).toMatch(/track database/)
      expect(plugin.getTracks()).toBeUndefined()
    } finally {
      await plugin.stop()
      rmSync(good, { recursive: true, force: true })
      rmSync(bad, { recursive: true, force: true })
    }
  })
})

// The own vessel's track is never aged out by default -- it is the one worth
// keeping, and a year of it is a few megabytes. Only other vessels are pruned,
// which a busy harbour makes necessary. The danger zone can age it out too.
describe('own vessel retention', () => {
  it('keeps the own track however old, while pruning other vessels', async () => {
    vi.useFakeTimers()
    const dir = mkdtempSync(join(tmpdir(), 'sk-tracks-both-'))
    const { app, emit } = createApp(dir)
    const plugin = ThePlugin(app)
    try {
      await plugin.start({ resolution: 0, aisRetentionDays: 1 })
      const self = SELF_CONTEXT as ContextPosition['context']
      const other = 'vessels.urn:mrn:imo:mmsi:987654321' as ContextPosition['context']
      const ancient = Date.now() - 3 * 24 * 60 * 60 * 1000
      emit(self, [60, 24], ancient)
      emit(self, [60.1, 24.1], Date.now())
      emit(other, [61, 25], ancient)

      // One hour on: the prune timer fires.
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000)

      // Both of the own vessel's positions survive, including the old one.
      await expect(plugin.getTracks()?.get(self)).resolves.toHaveLength(2)
      // The other vessel, silent for three days, is gone.
      await expect(plugin.getTracks()?.get(other)).rejects.toThrow()
    } finally {
      await plugin.stop()
      vi.useRealTimers()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('deletes the own track past the days the danger zone keeps it', async () => {
    vi.useFakeTimers()
    const dir = mkdtempSync(join(tmpdir(), 'sk-tracks-own-'))
    const { app, emit } = createApp(dir)
    const plugin = ThePlugin(app)
    try {
      await plugin.start({ resolution: 0, aisRetentionDays: 0, dangerZone: { ownRetentionDays: 2 } })
      const self = SELF_CONTEXT as ContextPosition['context']
      const other = 'vessels.urn:mrn:imo:mmsi:987654321' as ContextPosition['context']
      const day = 24 * 60 * 60 * 1000
      emit(self, [60, 24], Date.now() - 3 * day)
      emit(self, [60.1, 24.1], Date.now() - day)
      emit(other, [61, 25], Date.now() - 3 * day)

      await vi.advanceTimersByTimeAsync(60 * 60 * 1000)

      const kept = await plugin.getTracks()?.get(self)
      expect(kept?.map(([lat]) => lat)).toEqual([60.1])
      // The own retention is the own vessel's alone.
      await expect(plugin.getTracks()?.get(other)).resolves.toHaveLength(1)
    } finally {
      await plugin.stop()
      vi.useRealTimers()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps other vessels a week by default', async () => {
    vi.useFakeTimers()
    const dir = mkdtempSync(join(tmpdir(), 'sk-tracks-week-'))
    const { app, emit } = createApp(dir)
    const plugin = ThePlugin(app)
    try {
      await plugin.start({ resolution: 0 })
      const day = 24 * 60 * 60 * 1000
      const lastWeek = 'vessels.urn:mrn:imo:mmsi:987654321' as ContextPosition['context']
      const thisWeek = 'vessels.urn:mrn:imo:mmsi:987654322' as ContextPosition['context']
      emit(lastWeek, [61, 25], Date.now() - 8 * day)
      emit(thisWeek, [62, 26], Date.now() - 6 * day)

      await vi.advanceTimersByTimeAsync(60 * 60 * 1000)

      await expect(plugin.getTracks()?.get(lastWeek)).rejects.toThrow()
      await expect(plugin.getTracks()?.get(thisWeek)).resolves.toHaveLength(1)
    } finally {
      await plugin.stop()
      vi.useRealTimers()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// A base station or an aid to navigation never moves, so a track of it is a
// pile of identical points that grows for as long as it stays in range.
describe('fixed stations', () => {
  it('records vessels but not base stations or aids to navigation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sk-tracks-fixed-'))
    const { app, emit } = createApp(dir)
    const plugin = ThePlugin(app)
    try {
      await plugin.start({ resolution: 0 })
      const station = 'shore.basestations.urn:mrn:imo:mmsi:002442000' as ContextPosition['context']
      const aton = 'atons.urn:mrn:imo:mmsi:992446001' as ContextPosition['context']
      const vessel = 'vessels.urn:mrn:imo:mmsi:987654321' as ContextPosition['context']
      emit(station, [60, 24], Date.now())
      emit(aton, [60.1, 24.1], Date.now())
      emit(vessel, [61, 25], Date.now())

      await expect(plugin.getTracks()?.get(vessel)).resolves.toHaveLength(1)
      await expect(plugin.getTracks()?.get(station)).rejects.toThrow()
      await expect(plugin.getTracks()?.get(aton)).rejects.toThrow()
    } finally {
      await plugin.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// A boat that wants its own track only, not the harbour's AIS traffic.
describe('other vessels turned off', () => {
  it('records the own vessel and nothing of any other, its name included', async () => {
    const { app, emit } = createApp(dir)
    const vessel = 'vessels.urn:mrn:imo:mmsi:987654321' as ContextPosition['context']
    const named = { ...app, getPath: (path: string): unknown => (path.endsWith('.name') ? 'Ariadne' : undefined) }
    const plugin = ThePlugin(named)
    try {
      await plugin.start({ resolution: 0, recordOtherVessels: false })
      emit(SELF_CONTEXT, [60, 24], Date.now())
      emit(vessel, [61, 25], Date.now())

      await expect(plugin.getTracks()?.get(SELF_CONTEXT as ContextPosition['context'])).resolves.toHaveLength(1)
      await expect(plugin.getTracks()?.get(vessel)).rejects.toThrow()
      // As the store holds them once started again, with nothing new to name.
      await plugin.stop()
      await plugin.start({ resolution: 0, recordOtherVessels: false })
      expect(plugin.getTracks()?.nameFor(SELF_CONTEXT as ContextPosition['context'])).toBe('Ariadne')
      expect(plugin.getTracks()?.nameFor(vessel)).toBeUndefined()
    } finally {
      await plugin.stop()
    }
  })

  it('keeps what it recorded of other vessels before it was turned off', async () => {
    const { app, emit } = createApp(dir)
    const vessel = 'vessels.urn:mrn:imo:mmsi:987654321' as ContextPosition['context']
    const plugin = ThePlugin(app)
    try {
      await plugin.start({ resolution: 0 })
      emit(vessel, [61, 25], Date.now())
      await expect(plugin.getTracks()?.get(vessel)).resolves.toHaveLength(1)

      await plugin.stop()
      await plugin.start({ resolution: 0, recordOtherVessels: false })
      emit(vessel, [61.1, 25.1], Date.now())

      await expect(plugin.getTracks()?.get(vessel)).resolves.toEqual([[61, 25]])
    } finally {
      await plugin.stop()
    }
  })

  it('records other vessels unless turned off', async () => {
    const { app, emit } = createApp(dir)
    const vessel = 'vessels.urn:mrn:imo:mmsi:987654321' as ContextPosition['context']
    const plugin = ThePlugin(app)
    try {
      await plugin.start({ resolution: 0 })
      emit(vessel, [61, 25], Date.now())

      await expect(plugin.getTracks()?.get(vessel)).resolves.toHaveLength(1)
    } finally {
      await plugin.stop()
    }
  })
})

// At anchor the swing around the anchor is the detail worth keeping, and the
// normal resolution misses it; navigation.state says when the boat is there.
describe('the own vessel at anchor', () => {
  it('records the own vessel every second while anchored, and others as usual', async () => {
    const { app, emit } = createApp(dir)
    let state = 'anchored'
    app.getSelfPath = (path?: string): unknown => (path === 'navigation.state' ? { value: state } : undefined)
    const plugin = ThePlugin(app)
    try {
      await plugin.start({ resolution: 60_000 })
      const other = 'vessels.urn:mrn:imo:mmsi:987654321'
      const t0 = Date.now() - 60_000
      for (let i = 0; i < 5; i++) {
        emit(SELF_CONTEXT, [60 + i * 1e-5, 24], t0 + i * 1000)
        emit(other, [61 + i * 1e-5, 25], t0 + i * 1000)
      }
      state = 'motoring'
      // Close enough that the glitch filter accepts it; only the resolution can drop it.
      emit(SELF_CONTEXT, [60 + 5e-5, 24], t0 + 5000)

      await expect(plugin.getTracks()?.get(SELF_CONTEXT as never)).resolves.toHaveLength(5)
      await expect(plugin.getTracks()?.get(other as never)).resolves.toHaveLength(1)
    } finally {
      await plugin.stop()
    }
  })

  // Every ten seconds for other vessels too: a ferry followed through a
  // channel needs its turns, which a fix a minute cuts off.
  it('records the own vessel and other vessels every ten seconds by default', async () => {
    const { app, emit } = createApp(dir)
    app.getSelfPath = (path?: string): unknown => (path === 'navigation.state' ? { value: 'motoring' } : undefined)
    const plugin = ThePlugin(app)
    try {
      await plugin.start({})
      const other = 'vessels.urn:mrn:imo:mmsi:987654321'
      const t0 = Date.now() - 2 * 60_000
      for (let i = 0; i <= 12; i++) {
        emit(SELF_CONTEXT, [60 + i * 1e-5, 24], t0 + i * 5000)
        emit(other, [61 + i * 1e-5, 25], t0 + i * 5000)
      }

      await expect(plugin.getTracks()?.get(SELF_CONTEXT as never)).resolves.toHaveLength(7)
      await expect(plugin.getTracks()?.get(other as never)).resolves.toHaveLength(7)
    } finally {
      await plugin.stop()
    }
  })

  it('follows the resolutions set per state, and one set for other vessels', async () => {
    const { app, emit } = createApp(dir)
    let state = 'moored'
    app.getSelfPath = (path?: string): unknown => (path === 'navigation.state' ? { value: state } : undefined)
    const plugin = ThePlugin(app)
    try {
      await plugin.start({
        resolution: 60_000,
        pauseWhenState: [],
        stateResolutions: [{ state: 'moored', resolution: 600_000 }],
        otherVesselsResolution: 10_000,
      })
      const other = 'vessels.urn:mrn:imo:mmsi:987654321'
      const t0 = Date.now() - 10 * 60_000
      for (let i = 0; i < 6; i++) {
        emit(SELF_CONTEXT, [60 + i * 1e-5, 24], t0 + i * 60_000)
        emit(other, [61 + i * 1e-5, 25], t0 + i * 10_000)
      }
      // Anchored is not in the list set here, so the track resolution applies.
      state = 'anchored'
      emit(SELF_CONTEXT, [60 + 6e-5, 24], t0 + 6 * 60_000)
      emit(SELF_CONTEXT, [60 + 7e-5, 24], t0 + 6 * 60_000 + 1000)

      await expect(plugin.getTracks()?.get(SELF_CONTEXT as never)).resolves.toHaveLength(2)
      await expect(plugin.getTracks()?.get(other as never)).resolves.toHaveLength(6)
    } finally {
      await plugin.stop()
    }
  })
})

describe('the own vessel lying still without navigation.state', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  for (const detectStationary of [true, false]) {
    it(`${detectStationary ? 'stops' : 'keeps'} recording once ten minutes of a steady heading show it in its berth`, async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const { app, emit } = createApp(dir)
      app.getSelfPath = (path?: string): unknown => (path === 'navigation.headingTrue' ? { value: 1.5 } : undefined)
      const plugin = ThePlugin(app)
      try {
        await plugin.start({ resolution: 0, detectStationary })
        const t0 = Date.now()
        const minutes = 15
        for (let s = 0; s < minutes * 60; s++) {
          vi.setSystemTime(t0 + s * 1000)
          emit(SELF_CONTEXT, [60 + (s % 2) * 1e-5, 24], t0 + s * 1000)
        }
        const kept = (await plugin.getTracks()?.get(SELF_CONTEXT as never))?.length ?? 0
        if (detectStationary) {
          expect(kept).toBeGreaterThan(9 * 60)
          expect(kept).toBeLessThanOrEqual(11 * 60)
        } else {
          expect(kept).toBe(minutes * 60)
        }
        // Leaving the berth resumes at once.
        vi.setSystemTime(t0 + minutes * 60 * 1000)
        emit(SELF_CONTEXT, [60 + 10e-5, 24], t0 + minutes * 60 * 1000)
        await expect(plugin.getTracks()?.get(SELF_CONTEXT as never)).resolves.toHaveLength(kept + 1)
      } finally {
        await plugin.stop()
      }
    })
  }
})

describe('refining levels', () => {
  const timers = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] as const
  afterEach(() => {
    vi.useRealTimers()
  })

  it('comes back after a second while a call leaves work, and after ten once none does', async () => {
    vi.useFakeTimers({ toFake: [...timers] })
    const { app } = createApp(dir)
    const plugin = ThePlugin(app)
    await plugin.start({ resolution: 0 })
    const refine = vi
      .spyOn(plugin.getTracks()!, 'refineLevels')
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false)
    const callsAfter = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms)
      return refine.mock.calls.length
    }
    expect(await callsAfter(10_000)).toBe(1)
    expect(await callsAfter(1_000)).toBe(2)
    expect(await callsAfter(1_000)).toBe(3)
    expect(await callsAfter(9_000)).toBe(3)
    expect(await callsAfter(1_000)).toBe(4)
    await plugin.stop()
    expect(await callsAfter(20_000)).toBe(4)
  })

  // A call that answers after the stop must not keep a second chain of calls
  // going beside the one the next start begins.
  it('schedules nothing after a stop, even for a call that answers later', async () => {
    vi.useFakeTimers({ toFake: [...timers] })
    const { app } = createApp(dir)
    const plugin = ThePlugin(app)
    await plugin.start({ resolution: 0 })
    let answer: (more: boolean) => void = () => {}
    vi.spyOn(plugin.getTracks()!, 'refineLevels').mockReturnValue(new Promise<boolean>((resolve) => (answer = resolve)))
    await vi.advanceTimersByTimeAsync(10_000)
    await plugin.stop()
    answer(true)
    await plugin.start({ resolution: 0 })
    const refine = vi.spyOn(plugin.getTracks()!, 'refineLevels').mockResolvedValue(false)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(refine).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(refine).toHaveBeenCalledTimes(2)
    await plugin.stop()
  })
})

describe('storage simplification', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  // Five minutes at anchor three days ago, one fix a second on a straight
  // line: refined at the first tick, then simplified to its ends and one a
  // minute, unless the setting turns that off.
  const anchored = async (config: Record<string, unknown>) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const { app, emit } = createApp(dir)
    app.getSelfPath = (path?: string): unknown => (path === 'navigation.state' ? { value: 'anchored' } : undefined)
    const plugin = ThePlugin(app)
    try {
      await plugin.start(config)
      // Noon three days back, so the five minutes lie within one UTC day:
      // across a midnight each day would keep its own ends.
      const day = 24 * 60 * 60 * 1000
      const from = (Math.floor(Date.now() / day) - 3) * day + day / 2
      for (let i = 0; i < 300; i++) {
        emit(SELF_CONTEXT, [60 + i * 1e-5, 24], from + i * 1000)
      }
      await vi.advanceTimersByTimeAsync(10_000)
      return (await plugin.getTracks()?.get(SELF_CONTEXT as never))?.length
    } finally {
      await plugin.stop()
    }
  }

  it('simplifies stored positions to half a metre by default', async () => {
    expect(await anchored({})).toBe(6)
  })

  it('keeps every position with a tolerance of 0', async () => {
    expect(await anchored({ storageTolerance: 0 })).toBe(300)
  })
})
