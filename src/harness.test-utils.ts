import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import type { Express } from 'express'
import ThePlugin from './index.js'
import type { ContextPosition } from './index.js'
import type { TrackStore } from './store.js'
import type { TrackApi } from './trackApi.js'
import type { Debug, LatLngTuple, Position } from './types.js'
import { removeAfterFile } from './testDirs.test-utils.js'

/**
 * Test harness that stands the plugin up behind a real express app, mounted the
 * way the Signal K server mounts it (`app.use('/signalk/v1/api', …)`), so route
 * patterns and parameter parsing are exercised rather than mocked.
 *
 * Note the server runs express 4; `express` is pinned to ^4 in devDependencies
 * so the wildcard route syntax under test matches production.
 */

export const SELF_CONTEXT = 'vessels.urn:mrn:imo:mmsi:123456789'
export const OTHER_CONTEXT = 'vessels.urn:mrn:imo:mmsi:987654321'

type PositionListener = (update: ContextPosition) => void

export interface TestHarness {
  app: Express
  /**
   * Feed a position delta as the streambundle would. `timestamp` dates the
   * point, so time-window queries can be tested without faking the clock.
   *
   * Note `throttleTime` thins on the leading edge against the wall clock, so a
   * synchronous burst yields a single point regardless of the timestamps given.
   * Use `seedTrack` to install a back-dated track instead.
   */
  emit: (context: string, position: LatLngTuple, timestamp?: number, source?: string) => void
  /** Status messages the plugin has pushed to the server dashboard. */
  statuses: string[]
  /** PropertyValues the plugin has emitted, in order. */
  propertyValues: { name: string; value: unknown }[]
  /**
   * Install a track with explicit timestamps, bypassing the throttled bus. This
   * bypasses the throttle, which is what makes a back-dated track testable.
   */
  seedTrack: (context: string, positions: LatLngTuple[], timestamps: number[]) => void
  /** Self position as reported by `getSelfPath`, used for radius filtering. */
  setSelfPosition: (position: LatLngTuple | undefined) => void
  /** The own vessel's navigation.state, as reported by `getSelfPath`. */
  setSelfState: (state: string | undefined) => void
  stop: () => Promise<void>
  /**
   * Start the same plugin instance again, with the config it was built with.
   *
   * A fresh harness would not do: what a restart has to show is the state the
   * instance drops on `stop()`, which a new instance never had.
   */
  restart: () => void | Promise<void>
  /**
   * How many positions the plugin's bus subscription has accepted.
   *
   * Observable after stop(), when the store itself is closed and unreadable —
   * which is how a test can still tell that the subscription was torn down.
   */
  emitted: () => number
  errors: unknown[][]
  /**
   * The v2 Track API provider the plugin registered, or undefined when the
   * server offered no `registerTrackApiProvider`.
   */
  trackProvider: () => TrackApi | undefined
  /** How many times the plugin registered a provider. */
  registrations: () => number
  /** The plugin's store, read directly rather than through its routes. */
  store: () => TrackStore | undefined
  /** The plugin's data directory, where its `tracks.db` lives. */
  dataDir: string
}

export interface HarnessOptions {
  /** Plugin config overrides. Bootstrap is disabled by default so tests stay hermetic. */
  config?: Record<string, unknown>
  /**
   * Make the data directory whenever the plugin asks for it and it is not
   * there, as the server does, rather than once for the harness.
   */
  makesDataDir?: boolean
  selfContext?: string
  selfPosition?: LatLngTuple
  /** Initial navigation.state for the own vessel. */
  selfState?: string
  /**
   * Data-model entries other vessels' paths resolve to, keyed by full path
   * (e.g. `vessels.urn:...:244813000.name`). Omit to stand in for an older
   * server with no `getPath`, where track naming falls back to the MMSI.
   */
  paths?: Record<string, unknown>
  /**
   * Stand in for a server without the v2 Track API, to check the plugin still
   * starts when `registerTrackApiProvider` is absent.
   */
  withoutTrackApi?: boolean
  /**
   * A history provider for the history import to read, and for reads to
   * leave alone. `rows` is what `getValues` returns.
   */
  history?: {
    /**
     * What `getContexts` lists. The plugin no longer asks, and a provider
     * offers it all the same, so a getter here can show nothing does.
     */
    contexts?: string[]
    rows?: unknown[]
    /** Fail the windowed read, leaving the provider unable to answer at all. */
    getValuesRejects?: boolean
    /**
     * Answer `getValues` as a real provider does with `aggregate: 'first'`:
     * only the earliest of `rows` in each bucket of the asked resolution.
     */
    aggregatesFirst?: boolean
    /** With `aggregatesFirst`, stamp each bucket at its end rather than at the earliest row in it. */
    stampsAtEnd?: boolean
    /** Answer each `getValues` this long after it is asked, as a provider scanning years does. */
    valuesDelayMs?: number
    /**
     * What `getValues` returns for `navigation.state`, as `[time, state]`
     * rows: those within the asked range. Without it, a state read gets
     * the same answer as a position read.
     */
    stateRows?: [string, string][]
    /** Reject every read of `navigation.state`, as a provider that keeps no strings may. */
    stateRejects?: boolean
    /** Called with every `getValues` query, so a test can see what was asked. */
    onValues?: (query: HistoryValuesQuery) => void
    /**
     * Reject `getHistoryApi` itself, as the server does when no provider is
     * registered — the default install, and not an outage.
     */
    noProvider?: boolean
    /** Called on every `getHistoryApi`. */
    onHistoryApi?: () => void
  }
}

export interface HistoryValuesQuery {
  context: string
  from: { toString: () => string }
  to: { toString: () => string }
  pathSpecs: { path: string; aggregate: string }[]
  resolution?: number
}

/** History rows as `[time, …]`, keeping the earliest row in each bucket, stamped at the bucket's end if asked. */
function firstPerBucket(rows: unknown[], bucketMs: number, stampAtEnd = false): unknown[] {
  const seen = new Set<number>()
  return rows
    .filter((row) => {
      const bucket = Math.floor(Date.parse(String((row as unknown[])[0])) / bucketMs)
      if (seen.has(bucket)) {
        return false
      }
      seen.add(bucket)
      return true
    })
    .map((row) => {
      if (!stampAtEnd) return row
      const [time, ...rest] = row as unknown[]
      const end = (Math.floor(Date.parse(String(time)) / bucketMs) + 1) * bucketMs
      return [new Date(end).toISOString(), ...rest]
    })
}

export function createHarness(options: HarnessOptions = {}): TestHarness {
  // SQLite is the only store, so the harness needs somewhere to put the file.
  // A fresh directory per harness keeps tests from sharing state.
  const dataDir = mkdtempSync(join(tmpdir(), 'sk-tracks-test-'))
  const listeners: PositionListener[] = []
  let emitted = 0
  const errors: unknown[][] = []
  const statuses: string[] = []
  const propertyValues: { name: string; value: unknown }[] = []
  let selfPosition: LatLngTuple | undefined = options.selfPosition
  let selfState: string | undefined = options.selfState
  const selfContext = options.selfContext ?? SELF_CONTEXT
  let trackProvider: TrackApi | undefined
  let registrations = 0

  const debug: Debug = Object.assign(() => undefined, { enabled: false })

  const app = {
    debug,
    error: (...args: unknown[]) => errors.push(args),
    setPluginStatus: (msg: string) => statuses.push(msg),
    emitPropertyValue: (name: string, value: unknown) => propertyValues.push({ name, value }),
    selfContext,
    getDataDirPath: () => {
      if (options.makesDataDir === true && !existsSync(dataDir)) mkdirSync(dataDir)
      return dataDir
    },
    ...(options.paths === undefined ? {} : { getPath: (path: string): unknown => options.paths?.[path] }),
    ...(options.history === undefined
      ? {}
      : {
          getHistoryApi: () => {
            options.history?.onHistoryApi?.()
            return options.history?.noProvider === true
              ? Promise.reject(new Error('No history api provider configured'))
              : Promise.resolve({
                  getValues: (query: HistoryValuesQuery) => {
                    options.history?.onValues?.(query)
                    const delay = options.history?.valuesDelayMs ?? 0
                    const later = <T>(value: T): Promise<T> =>
                      delay > 0
                        ? new Promise((resolve) => setTimeout(() => resolve(value), delay))
                        : Promise.resolve(value)
                    const readsState = query.pathSpecs.some(({ path }) => path === 'navigation.state')
                    return options.history?.getValuesRejects === true ||
                      (options.history?.stateRejects === true && readsState)
                      ? Promise.reject(new Error('history provider unavailable'))
                      : later({
                          context: selfContext,
                          range: { from: '', to: '' },
                          values: [],
                          data:
                            options.history?.stateRows !== undefined && readsState
                              ? options.history.stateRows.filter(([time]) => {
                                  const at = Date.parse(time)
                                  return at >= Date.parse(query.from.toString()) && at < Date.parse(query.to.toString())
                                })
                              : options.history?.aggregatesFirst === true
                                ? firstPerBucket(
                                    options.history.rows ?? [],
                                    (query.resolution ?? 1) * 1000,
                                    options.history.stampsAtEnd === true,
                                  )
                                : (options.history?.rows ?? []),
                        })
                  },
                  getContexts: () => Promise.resolve(options.history?.contexts ?? []),
                })
          },
        }),
    ...(options.withoutTrackApi
      ? {}
      : {
          registerTrackApiProvider: (provider: TrackApi) => {
            trackProvider = provider
            registrations += 1
          },
        }),
    // Path-aware: the plugin reads navigation.state as well as position, and a
    // stub that answered every path with a position would let a broken state
    // lookup pass unnoticed.
    getSelfPath: (path: string): unknown => {
      if (path === 'navigation.state') {
        return selfState === undefined ? undefined : { value: selfState }
      }
      return selfPosition
        ? { value: { latitude: selfPosition[0], longitude: selfPosition[1] } satisfies Position }
        : undefined
    },
    streambundle: {
      getBus: () => ({
        onValue: (cb: PositionListener) => {
          listeners.push(cb)
          return () => {
            const i = listeners.indexOf(cb)
            if (i >= 0) listeners.splice(i, 1)
          }
        },
      }),
    },
  }

  const plugin = ThePlugin(app)
  removeAfterFile(dataDir, () => plugin.stop())
  const startConfig = {
    // No minimum spacing, so a synchronous burst of fed positions is all kept.
    // The sqlite store enforces resolution on write rather than through rxjs
    // throttling, so 0 genuinely means every position lands.
    resolution: 0,
    ...options.config,
  }
  plugin.start(startConfig)

  const expressApp = express()
  // As the server does for every route: a GPX upload's slices and files are not JSON, and pass through.
  expressApp.use(express.json())
  expressApp.use('/signalk/v1/api', plugin.signalKApiRoutes(express.Router()))
  expressApp.use('/plugins/tracks', plugin.registerWithRouter(express.Router()))

  return {
    app: expressApp,
    emit: (context, position, timestamp, source) => {
      for (const cb of listeners) {
        emitted++
        cb({
          context,
          value: { latitude: position[0], longitude: position[1] },
          ...(timestamp === undefined ? {} : { timestamp: new Date(timestamp).toISOString() }),
          ...(source === undefined ? {} : { $source: source }),
        })
      }
    },
    seedTrack: (context, positions, timestamps) => {
      plugin.getTracks()?.initialTrack(context, positions, timestamps)
    },
    setSelfPosition: (position) => {
      selfPosition = position
    },
    setSelfState: (state) => {
      selfState = state
    },
    // Only the plugin is stopped. The data directory stays until the file's
    // tests are done (`removeAfterFile`), since a test restarts the plugin on
    // it, after changing the file at times.
    stop: () => plugin.stop(),
    restart: () => plugin.start(startConfig),
    emitted: () => emitted,
    errors,
    statuses,
    propertyValues,
    trackProvider: () => trackProvider,
    registrations: () => registrations,
    store: () => plugin.getTracks(),
    dataDir,
  }
}
