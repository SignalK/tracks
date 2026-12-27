import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { get } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { finished } from 'node:stream/promises'
import zlib from 'node:zlib'
import type { Gzip } from 'node:zlib'
import compression from 'compression'
import express from 'express'
import request from 'supertest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AsyncTrackStore } from './asyncTrackStore.js'
import { BACKUP_EXPORT_PROPERTY } from './backupExport.js'
import type { BackupExportOffer } from './backupExport.js'
import { fromGpx } from './gpx.js'
import { createHarness, OTHER_CONTEXT, SELF_CONTEXT } from './harness.test-utils.js'
import type { TestHarness } from './harness.test-utils.js'
import type { TrackApi } from './trackApi.js'

const API = '/signalk/v1/api'
const SELF_ID = SELF_CONTEXT.replace('vessels.', '')

/**
 * Run once, before the next asynchronous `realpath` the plugin asks for, so a
 * test can act while the delete follows the link to the database.
 */
const following = vi.hoisted(() => ({
  before: undefined as (() => Promise<unknown>) | undefined,
  /** Run once, before the next disk space check, so a test can act while an export is being prepared. */
  beforeStatfs: undefined as (() => Promise<unknown>) | undefined,
  /** Run once, before the next asynchronous `open`, as when an export creates its copy. */
  beforeOpen: undefined as (() => Promise<unknown>) | undefined,
  /** Run before each `rmSync` of a path in the export folder, as when an export removes its copy. */
  onCopyRemoved: undefined as (() => void) | undefined,
}))
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    rmSync: (...args: Parameters<typeof fs.rmSync>) => {
      if (String(args[0]).includes('backup-export')) following.onCopyRemoved?.()
      fs.rmSync(...args)
    },
  }
})
vi.mock('./backupExport.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./backupExport.js')>()),
  // Short, so a test can see a delete give up on an export that does not end.
  EXPORT_END_WAIT_MS: 500,
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    realpath: async (...args: Parameters<typeof fs.realpath>) => {
      const before = following.before
      following.before = undefined
      await before?.()
      return fs.realpath(...args)
    },
    open: async (...args: Parameters<typeof fs.open>) => {
      const before = following.beforeOpen
      following.beforeOpen = undefined
      await before?.()
      return fs.open(...args)
    },
    statfs: async (...args: Parameters<typeof fs.statfs>) => {
      const before = following.beforeStatfs
      following.beforeStatfs = undefined
      await before?.()
      return fs.statfs(...args)
    },
  }
})

let harness: TestHarness | undefined
/** Releases for closes a test held, so a test that fails holding one cannot hang the ones after it. */
const heldCloses: (() => void)[] = []

afterEach(async () => {
  following.before = undefined
  following.beforeStatfs = undefined
  following.beforeOpen = undefined
  following.onCopyRemoved = undefined
  for (const release of heldCloses.splice(0)) release()
  await harness?.stop()
  harness = undefined
  vi.restoreAllMocks()
})

const withTracks = (...positions: [string, [number, number]][]) => {
  harness = createHarness({ selfPosition: [60, 24] })
  for (const [context, position] of positions) {
    harness.emit(context, position)
  }
  return harness
}

describe('GET /vessels/:vesselId/track', () => {
  it('returns a MultiLineString in [lng, lat] order', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])

    const res = await request(h.app).get(`${API}/vessels/${SELF_ID}/track`).expect(200)

    expect(res.body.type).toBe('MultiLineString')
    // internal storage is [lat, lng]; GeoJSON output flips to [lng, lat]
    expect(res.body.coordinates[0][0]).toEqual([24.9, 60.1])
  })

  it('resolves the self alias to the self context', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])

    const res = await request(h.app).get(`${API}/vessels/self/track`).expect(200)

    expect(res.body.coordinates[0][0]).toEqual([24.9, 60.1])
  })

  it('404s for a vessel with no track', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])

    const res = await request(h.app).get(`${API}/vessels/urn:mrn:imo:mmsi:000000000/track`).expect(404)

    expect(res.body.message).toMatch(/No track available/)
  })

  // A broken store must not read as a vessel without a track: only an
  // unknown context makes a 404.
  it('answers 500, and logs why, when the store fails to read a vessel it holds', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
    vi.spyOn(AsyncTrackStore.prototype, 'getTimed').mockRejectedValue(new Error('disk I/O error'))

    const res = await request(h.app).get(`${API}/vessels/${SELF_ID}/track`).expect(500)

    expect(res.body.message).toBe(`Could not read the track for ${SELF_CONTEXT}`)
    expect(h.errors.flat().join(' ')).toContain('disk I/O error')
  })
})

describe('GET /tracks', () => {
  it('returns every accumulated context keyed by context id', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]], [OTHER_CONTEXT, [60.2, 24.8]])

    const res = await request(h.app).get(`${API}/tracks`).expect(200)

    expect(Object.keys(res.body).sort()).toEqual([OTHER_CONTEXT, SELF_CONTEXT].sort())
    expect(res.body[SELF_CONTEXT].type).toBe('MultiLineString')
  })

  it('filters by bounding box on the last position', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]], [OTHER_CONTEXT, [10, 10]])

    const res = await request(h.app).get(`${API}/tracks?bbox=24,59,25,61`).expect(200)

    expect(Object.keys(res.body)).toEqual([SELF_CONTEXT])
  })

  // A coordinate of 0 is valid but falsy; a truthiness-based filter used to
  // reject the whole bbox, so any box touching the equator returned nothing.
  it('accepts a bounding box with zero coordinates', async () => {
    const h = withTracks([SELF_CONTEXT, [1, 1]])

    const res = await request(h.app).get(`${API}/tracks?bbox=0,0,2,2`).expect(200)

    expect(Object.keys(res.body)).toEqual([SELF_CONTEXT])
  })

  it('filters by radius from the self position', async () => {
    const h = withTracks([SELF_CONTEXT, [60, 24]], [OTHER_CONTEXT, [10, 10]])

    const res = await request(h.app).get(`${API}/tracks?radius=10000`).expect(200)

    expect(Object.keys(res.body)).toEqual([SELF_CONTEXT])
  })

  it('serves the wildcard form', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])

    await request(h.app).get(`${API}/tracks/anything`).expect(200)
  })

  // A list that matches nothing is an empty 200, so a 404 for a failed read
  // only hid the failure.
  it('answers 500, and logs why, when the store fails to read the list', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
    vi.spyOn(AsyncTrackStore.prototype, 'getFilteredTracks').mockRejectedValue(new Error('disk I/O error'))
    vi.spyOn(AsyncTrackStore.prototype, 'getFilteredTimedTracksJson').mockRejectedValue(new Error('disk I/O error'))

    for (const query of ['', '?times']) {
      const res = await request(h.app).get(`${API}/tracks${query}`).expect(500)
      expect(res.body.message).toBe('Could not read the tracks')
    }
    expect(h.errors.flat().join(' ')).toContain('disk I/O error')
  })
})

describe('when the plugin has been stopped', () => {
  // A stopped plugin serves nothing. stop() closes the database — releasing the
  // file handle and checkpointing the WAL — so there is no store left to read.
  // The routes stay mounted and must degrade rather than throw: the server
  // calls stop() on a config save, and a 404 for a moment is a better answer
  // than a stack trace.
  it('answers without throwing once the store is closed', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
    await h.stop()

    await request(h.app).get(`${API}/tracks`).expect(404)
  })

  // The store is unreadable once stopped, so this checks the subscription
  // rather than the result: a position emitted after stop() must not reach the
  // store, which is observable through the plugin's own accessor.
  it('stops accumulating new positions', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
    const before = h.emitted()
    await h.stop()
    h.emit(SELF_CONTEXT, [61, 25])

    expect(h.emitted()).toBe(before)
  })
})

// ── Freeboard-SK compatibility ─────────────────────────────────────────────
// These pinned the gap before it was fixed: /self/track 404'd and the time
// parameters were ignored. Time-window behaviour itself is covered in
// selfTrack.test.ts; this just holds the route open.
describe('Freeboard-SK compatibility', () => {
  it('serves /self/track', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])

    const res = await request(h.app).get(`${API}/self/track`).expect(200)

    expect(res.body.type).toBe('MultiLineString')
    expect(res.body.coordinates[0][0]).toEqual([24.9, 60.1])
  })

  it('accepts the timespan and resolution parameters', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])

    await request(h.app).get(`${API}/vessels/${SELF_ID}/track?timespan=1h&resolution=60`).expect(200)
  })
})

// Per-point recording times, for consumers that draw a track as dots spaced by
// time rather than as a line — the IMO AIS presentation in
// SignalK/signalk-server#2504. Opt-in so existing clients see no change.
describe('per-point timestamps', () => {
  const T0 = Date.UTC(2026, 7, 14, 9, 0, 0)
  const MINUTE = 60_000
  // The seeds are older than the day these routes read by default.
  const SINCE = 'from=2026-08-14T00:00:00Z'

  const seeded = () => {
    harness = createHarness({ selfPosition: [60, 24] })
    harness.seedTrack(
      SELF_CONTEXT,
      [
        [60.1, 24.9],
        [60.2, 25.0],
      ],
      [T0, T0 + MINUTE],
    )
    return harness
  }

  it('omits times unless asked', async () => {
    const res = await request(seeded().app).get(`${API}/vessels/${SELF_ID}/track?${SINCE}`).expect(200)

    expect(res.body.times).toBeUndefined()
    expect(res.body.coordinates[0]).toHaveLength(2)
  })

  it('serves ISO-8601 UTC times aligned with the coordinates', async () => {
    const res = await request(seeded().app).get(`${API}/vessels/${SELF_ID}/track?${SINCE}&times=true`).expect(200)

    expect(res.body.times).toEqual([['2026-08-14T09:00:00.000Z', '2026-08-14T09:01:00.000Z']])
    expect(res.body.times[0]).toHaveLength(res.body.coordinates[0].length)
  })

  it('treats a valueless ?times as true', async () => {
    const res = await request(seeded().app).get(`${API}/vessels/${SELF_ID}/track?${SINCE}&times`).expect(200)

    expect(res.body.times[0][0]).toBe('2026-08-14T09:00:00.000Z')
  })

  it('honours times=false', async () => {
    const res = await request(seeded().app).get(`${API}/vessels/${SELF_ID}/track?${SINCE}&times=false`).expect(200)

    expect(res.body.times).toBeUndefined()
  })

  it('400s on an unparseable times value', async () => {
    await request(seeded().app).get(`${API}/vessels/${SELF_ID}/track?times=maybe`).expect(400)
  })

  it('serves times on /self/track too', async () => {
    const res = await request(seeded().app).get(`${API}/self/track?${SINCE}&times`).expect(200)

    expect(res.body.times[0]).toHaveLength(2)
  })
})

// The whole retained track can be years of positions once the history import
// has run, too many to build into one answer. The JSON routes read the last
// day unless the query names a window; the export still writes everything.
describe('a query naming no window', () => {
  const DAY = 24 * 60 * 60 * 1000

  const seeded = () => {
    const now = Date.now()
    harness = createHarness({ selfPosition: [60, 24] })
    harness.seedTrack(
      SELF_CONTEXT,
      [
        [60.1, 24.9],
        [60.2, 25.0],
      ],
      [now - 2 * DAY, now - 60_000],
    )
    harness.seedTrack(OTHER_CONTEXT, [[60.3, 24.7]], [now - 2 * DAY])
    return harness
  }

  it('reads the last day of a single track', async () => {
    const res = await request(seeded().app).get(`${API}/self/track`).expect(200)

    expect(res.body.coordinates.flat()).toEqual([[25.0, 60.2]])
  })

  it('reads the window a single-track query names', async () => {
    const res = await request(seeded().app).get(`${API}/self/track?duration=3d`).expect(200)

    expect(res.body.coordinates.flat()).toEqual([
      [24.9, 60.1],
      [25.0, 60.2],
    ])
  })

  // Without a filter every vessel the store keeps matches; the ones with
  // nothing in the last day are left out rather than listed as empty lines.
  it('lists only the vessels with a track in the last day', async () => {
    const h = seeded()

    for (const query of ['', '?times']) {
      const res = await request(h.app).get(`${API}/tracks${query}`).expect(200)

      expect(Object.keys(res.body)).toEqual([SELF_CONTEXT])
      expect(res.body[SELF_CONTEXT].coordinates.flat()).toEqual([[25.0, 60.2]])
    }
  })

  it('lists the vessels nearby by their last day', async () => {
    const res = await request(seeded().app).get(`${API}/tracks?radius=100000`).expect(200)

    expect(Object.keys(res.body)).toEqual([SELF_CONTEXT])
    expect(res.body[SELF_CONTEXT].coordinates.flat()).toEqual([[25.0, 60.2]])
  })

  it('lists the window a list query names', async () => {
    const res = await request(seeded().app).get(`${API}/tracks?radius=100000&duration=3d`).expect(200)

    expect(Object.keys(res.body).sort()).toEqual([OTHER_CONTEXT, SELF_CONTEXT].sort())
    expect(res.body[SELF_CONTEXT].coordinates.flat()).toHaveLength(2)
  })

  it('still exports the whole recording', async () => {
    const res = await request(seeded().app).get(`${API}/self/track.gpx`).expect(200)

    expect(fromGpx(res.text)[0]!.segments.flat()).toHaveLength(2)
  })
})

// Own vessel vs AIS target, stated by the server. A client otherwise has to
// string-match the context against the self identity it fetched separately,
// and drawing another vessel's track as your own is the failure mode.
describe('isSelf', () => {
  it('marks the own vessel on a single-vessel track', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])

    const res = await request(h.app).get(`${API}/vessels/${SELF_ID}/track`).expect(200)

    expect(res.body.isSelf).toBe(true)
    expect(res.body.context).toBe(SELF_CONTEXT)
  })

  it('marks an AIS target as not self', async () => {
    const h = withTracks([OTHER_CONTEXT, [60.2, 24.8]])
    const otherId = OTHER_CONTEXT.replace('vessels.', '')

    const res = await request(h.app).get(`${API}/vessels/${otherId}/track`).expect(200)

    expect(res.body.isSelf).toBe(false)
    expect(res.body.context).toBe(OTHER_CONTEXT)
  })

  it('reports the resolved context when asked for the self alias', async () => {
    // The alias resolves to the fully qualified urn:mrn: context, so a client
    // that asked for `self` learns which vessel that actually is.
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])

    const res = await request(h.app).get(`${API}/vessels/self/track`).expect(200)

    expect(res.body.context).toBe(SELF_CONTEXT)
    expect(res.body.isSelf).toBe(true)
  })

  it('marks /self/track as self', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])

    const res = await request(h.app).get(`${API}/self/track`).expect(200)

    expect(res.body.isSelf).toBe(true)
  })

  it('distinguishes self from others in the all-tracks listing', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]], [OTHER_CONTEXT, [60.2, 24.8]])

    const res = await request(h.app).get(`${API}/tracks`).expect(200)

    expect(res.body[SELF_CONTEXT].isSelf).toBe(true)
    expect(res.body[OTHER_CONTEXT].isSelf).toBe(false)
  })
})

// Times on the all-vessels listing. The filtering is shared with the untimed
// form, so these also pin that the two cannot disagree about which tracks match.
describe('GET /tracks?times', () => {
  const T0 = Date.UTC(2026, 7, 14, 9, 0, 0)
  const MINUTE = 60_000
  // The seeds are older than the day this route reads by default.
  const SINCE = 'from=2026-08-14T00:00:00Z'

  const seeded = () => {
    harness = createHarness({ selfPosition: [60, 24] })
    harness.seedTrack(
      SELF_CONTEXT,
      [
        [60.1, 24.9],
        [60.2, 25.0],
      ],
      [T0, T0 + MINUTE],
    )
    harness.seedTrack(OTHER_CONTEXT, [[60.3, 24.7]], [T0 + 2 * MINUTE])
    return harness
  }

  it('omits times unless asked', async () => {
    const res = await request(seeded().app).get(`${API}/tracks?${SINCE}`).expect(200)

    expect(res.body[SELF_CONTEXT].times).toBeUndefined()
    expect(res.body[SELF_CONTEXT].coordinates).toEqual([
      [
        [24.9, 60.1],
        [25.0, 60.2],
      ],
    ])
  })

  it('serves times aligned with coordinates for every vessel', async () => {
    const res = await request(seeded().app).get(`${API}/tracks?${SINCE}&times`).expect(200)

    expect(res.body[SELF_CONTEXT].times).toEqual([['2026-08-14T09:00:00.000Z', '2026-08-14T09:01:00.000Z']])
    expect(res.body[OTHER_CONTEXT].times).toEqual([['2026-08-14T09:02:00.000Z']])
    for (const context of [SELF_CONTEXT, OTHER_CONTEXT]) {
      const { coordinates, times } = res.body[context]
      expect(times).toHaveLength(coordinates.length)
      expect(times[0]).toHaveLength(coordinates[0].length)
    }
  })

  it('keeps isSelf alongside the times', async () => {
    const res = await request(seeded().app).get(`${API}/tracks?${SINCE}&times`).expect(200)

    expect(res.body[SELF_CONTEXT].isSelf).toBe(true)
    expect(res.body[OTHER_CONTEXT].isSelf).toBe(false)
  })

  it('selects the same vessels with and without times', async () => {
    // The timed and untimed forms share one filter; a bbox that excludes a
    // vessel must exclude it either way.
    const h = seeded()
    const bbox = `${SINCE}&bbox=24.5,60.05,25.5,60.25`

    const plain = await request(h.app).get(`${API}/tracks?${bbox}`).expect(200)
    const timed = await request(h.app).get(`${API}/tracks?${bbox}&times`).expect(200)

    expect(Object.keys(timed.body).sort()).toEqual(Object.keys(plain.body).sort())
    expect(Object.keys(plain.body)).toEqual([SELF_CONTEXT])
  })

  it('answers each vessel in the shape and member order of the untimed list', async () => {
    const res = await request(seeded().app).get(`${API}/tracks?${SINCE}&times`).expect(200)

    expect(res.type).toBe('application/json')
    expect(res.text).toBe(
      JSON.stringify({
        [SELF_CONTEXT]: {
          type: 'MultiLineString',
          coordinates: [
            [
              [24.9, 60.1],
              [25.0, 60.2],
            ],
          ],
          times: [['2026-08-14T09:00:00.000Z', '2026-08-14T09:01:00.000Z']],
          isSelf: true,
          name: 'Own Ship',
        },
        [OTHER_CONTEXT]: {
          type: 'MultiLineString',
          coordinates: [[[24.7, 60.3]]],
          times: [['2026-08-14T09:02:00.000Z']],
          isSelf: false,
          name: 'AIS 987654321',
        },
      }),
    )
  })

  it('answers the same from a store without getFilteredTimedTracksJson', async () => {
    const url = `${API}/tracks?${SINCE}&times`
    const fromWorker = await request(seeded().app).get(url).expect(200)
    const proto: { getFilteredTimedTracksJson?: unknown } = AsyncTrackStore.prototype
    const original = proto.getFilteredTimedTracksJson
    proto.getFilteredTimedTracksJson = undefined
    const read = vi.spyOn(AsyncTrackStore.prototype, 'getFilteredTimedTracks')
    try {
      const fallback = await request(seeded().app).get(url).expect(200)
      expect(read).toHaveBeenCalled()
      expect(fallback.type).toBe('application/json')
      expect(fallback.text).toBe(fromWorker.text)
    } finally {
      proto.getFilteredTimedTracksJson = original
    }
  })

  it('answers an empty object when no vessel has positions in the window', async () => {
    const res = await request(seeded().app).get(`${API}/tracks?times&from=2026-08-13T00:00:00Z&to=2026-08-13T01:00:00Z`)

    expect(res.status).toBe(200)
    expect(res.body).toEqual({})
  })

  it('answers 503 for a radius query with no self position', async () => {
    const h = (harness = createHarness({}))
    h.emit(OTHER_CONTEXT, [60.2, 24.8])

    const res = await request(h.app).get(`${API}/tracks?radius=1000&times`).expect(503)

    expect(res.body.message).toMatch(/No position for the own vessel/)
  })

  it('applies the time window to the listing', async () => {
    const h = seeded()

    const res = await request(h.app)
      .get(`${API}/tracks?times&from=2026-08-14T09:00:30Z&to=2026-08-14T09:01:30Z`)
      .expect(200)

    expect(res.body[SELF_CONTEXT].times).toEqual([['2026-08-14T09:01:00.000Z']])
    // The other vessel's one position lies after the window, so it is left out.
    expect(res.body).not.toHaveProperty(OTHER_CONTEXT)
  })
})

// A list of tracks is only usable if each one is labelled the way a plotter
// labels it. TimeZero's exports name tracks `Own Ship` and `AIS <shipname>`,
// never a serial number, and the management UI is built on this.
describe('malformed bbox', () => {
  // #80. The handler's catch turned the matcher's throw into 404 "No track
  // available", so a bad query was indistinguishable from an empty result.
  it('answers 400 for a bbox whose south exceeds its north', async () => {
    const h = (harness = createHarness({ selfPosition: [60, 24] }))
    h.emit(OTHER_CONTEXT, [60.2, 24.8])

    const res = await request(h.app).get(`${API}/tracks?bbox=24,61,26,59`).expect(400)

    expect(res.body.message).toMatch(/south \(61\) must not be greater than north \(59\)/)
  })

  // Worse than the inverted box: this one answered 200 with every track,
  // because a null bbox skips the filter rather than failing it.
  it('answers 400 for a bbox that is not four numbers', async () => {
    const h = (harness = createHarness({ selfPosition: [60, 24] }))
    h.emit(OTHER_CONTEXT, [60.2, 24.8])

    const res = await request(h.app).get(`${API}/tracks?bbox=a,b,c,d`).expect(400)

    expect(res.body.message).toMatch(/four comma-separated numbers/)
  })

  it('still answers unfiltered when no bbox is given', async () => {
    const h = (harness = createHarness({ selfPosition: [60, 24] }))
    h.emit(OTHER_CONTEXT, [60.2, 24.8])

    const res = await request(h.app).get(`${API}/tracks`).expect(200)

    expect(res.body[OTHER_CONTEXT]).toBeDefined()
  })
})

describe('malformed radius', () => {
  it('answers 400 for a radius that is not a number', async () => {
    const h = (harness = createHarness({ selfPosition: [60, 24] }))
    h.emit(OTHER_CONTEXT, [60.2, 24.8])

    const res = await request(h.app).get(`${API}/tracks?radius=abc`).expect(400)

    expect(res.body.message).toMatch(/radius must be a number/)
  })

  it('answers 400 for a negative radius', async () => {
    const h = (harness = createHarness({ selfPosition: [60, 24] }))
    h.emit(OTHER_CONTEXT, [60.2, 24.8])

    const res = await request(h.app).get(`${API}/tracks?radius=-5`).expect(400)

    expect(res.body.message).toMatch(/must not be negative/)
  })

  // Not a 404: the query is fine, the server has nothing to measure from.
  it('answers 503 for a radius query with no self position', async () => {
    const h = (harness = createHarness({}))
    h.emit(OTHER_CONTEXT, [60.2, 24.8])

    const res = await request(h.app).get(`${API}/tracks?radius=1000`).expect(503)

    expect(res.body.message).toMatch(/No position for the own vessel/)
  })
})

describe('unknown query parameters', () => {
  // Silently dropped before: the route answered 200 with the whole track, so a
  // filter the caller believed in was never applied and nothing said so.
  it('rejects bbox on the single-vessel route, which does not filter spatially', async () => {
    const h = (harness = createHarness({ selfPosition: [60, 24] }))

    const res = await request(h.app).get(`${API}/vessels/self/track?bbox=24,59,26,61`).expect(400)

    expect(res.body.message).toMatch(/Unknown query parameter bbox/)
  })

  it('rejects a misspelled parameter rather than returning everything', async () => {
    const h = (harness = createHarness({ selfPosition: [60, 24] }))

    const res = await request(h.app).get(`${API}/self/track?duratoin=6h`).expect(400)

    expect(res.body.message).toMatch(/duratoin/)
  })

  // The collection route does filter spatially, so the same key is valid there.
  it('still accepts bbox and radius on the collection route', async () => {
    const h = (harness = createHarness({ selfPosition: [60, 24] }))
    h.emit(OTHER_CONTEXT, [60.2, 24.8])

    await request(h.app).get(`${API}/tracks?bbox=24,59,26,61`).expect(200)
    await request(h.app).get(`${API}/tracks?radius=100000`).expect(200)
  })

  it('rejects an unknown parameter on the collection route too', async () => {
    const h = (harness = createHarness({ selfPosition: [60, 24] }))

    const res = await request(h.app).get(`${API}/tracks?wibble=7`).expect(400)

    expect(res.body.message).toMatch(/wibble/)
  })

  // Checked against Freeboard-SK 3.2.0-beta.1 source (skstream.worker.ts): the
  // trail fetch builds `/self/track?` with exactly these three, and the AIS
  // fetch calls `/tracks?radius=`. Rejecting any of them would break the
  // plugin's main consumer on upgrade, so both call sites are pinned here.
  it('accepts every parameter Freeboard-SK sends to the vessel trail', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])

    await request(h.app).get(`${API}/self/track?timespan=23h&resolution=60&timespanOffset=1`).expect(200)
    await request(h.app).get(`${API}/self/track?timespan=1h&resolution=10`).expect(200)
  })

  it('accepts the radius Freeboard-SK sends when fetching AIS tracks', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])

    await request(h.app).get(`${API}/tracks?radius=10000`).expect(200)
  })

  it('accepts the documented parameters on the gpx route', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])

    await request(h.app).get(`${API}/self/track.gpx?duration=6h`).expect(200)
  })
})

describe('track names', () => {
  it('names the own vessel Own Ship', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])

    const res = await request(h.app).get(`${API}/vessels/self/track`).expect(200)

    expect(res.body.name).toBe('Own Ship')
  })

  it('names another vessel from its AIS name', async () => {
    const h = (harness = createHarness({
      selfPosition: [60, 24],
      paths: { [`${OTHER_CONTEXT}.name`]: 'MIA' },
    }))
    h.emit(OTHER_CONTEXT, [60.2, 24.8])

    const res = await request(h.app).get(`${API}/tracks`).expect(200)

    expect(res.body[OTHER_CONTEXT].name).toBe('AIS MIA')
  })

  // The server's data model is empty after a restart, and a vessel that has
  // sailed out of range never repeats its static report. Without a remembered
  // name its months-old track reverts to a bare MMSI for good.
  it('still knows a name the data model has forgotten', async () => {
    const paths: Record<string, unknown> = { [`${OTHER_CONTEXT}.name`]: 'MIA' }
    const h = (harness = createHarness({ selfPosition: [60, 24], paths }))
    h.emit(OTHER_CONTEXT, [60.2, 24.8])

    // The vessel goes out of range: the server forgets it, then restarts.
    delete paths[`${OTHER_CONTEXT}.name`]
    await h.stop()
    h.restart()

    const res = await request(h.app).get(`${API}/tracks`).expect(200)

    expect(res.body[OTHER_CONTEXT].name).toBe('AIS MIA')
  })

  // The data model carries a bare string for some sources and the `{value}`
  // wrapper for others -- contextName unwraps both. Capture has to agree, or a
  // wrapped name renders live and is never stored, vanishing on restart.
  it('remembers a name that arrives in the value wrapper', async () => {
    const paths: Record<string, unknown> = { [`${OTHER_CONTEXT}.name`]: { value: 'MIA' } }
    const h = (harness = createHarness({ selfPosition: [60, 24], paths }))
    h.emit(OTHER_CONTEXT, [60.2, 24.8])

    delete paths[`${OTHER_CONTEXT}.name`]
    await h.stop()
    h.restart()

    const res = await request(h.app).get(`${API}/tracks`).expect(200)

    expect(res.body[OTHER_CONTEXT].name).toBe('AIS MIA')
  })

  // A remembered name is a stand-in, never an override: an AIS static report
  // can arrive long after the first position, and correcting the name is
  // exactly what it is for.
  it('prefers the live name over the remembered one', async () => {
    const paths: Record<string, unknown> = { [`${OTHER_CONTEXT}.name`]: 'MIA' }
    const h = (harness = createHarness({ selfPosition: [60, 24], paths }))
    h.emit(OTHER_CONTEXT, [60.2, 24.8])

    paths[`${OTHER_CONTEXT}.name`] = 'MIA II'

    const res = await request(h.app).get(`${API}/tracks`).expect(200)

    expect(res.body[OTHER_CONTEXT].name).toBe('AIS MIA II')
  })

  // Remembering must stay per-vessel: a name recorded for one context may not
  // leak onto another that was never named.
  it('does not lend a remembered name to an unnamed vessel', async () => {
    const third = 'vessels.urn:mrn:imo:mmsi:111222333'
    const paths: Record<string, unknown> = { [`${OTHER_CONTEXT}.name`]: 'MIA' }
    const h = (harness = createHarness({ selfPosition: [60, 24], paths }))
    h.emit(OTHER_CONTEXT, [60.2, 24.8])
    h.emit(third, [60.3, 24.7])

    const res = await request(h.app).get(`${API}/tracks`).expect(200)

    expect(res.body[third].name).toBe('AIS 111222333')
  })

  // Older servers have no getPath at all, and a vessel can be tracked before
  // its static report arrives. Neither may leave the track unlabelled.
  it('falls back to the mmsi when the server cannot resolve a name', async () => {
    const h = (harness = createHarness({ selfPosition: [60, 24] }))
    h.emit(OTHER_CONTEXT, [60.2, 24.8])

    const res = await request(h.app).get(`${API}/tracks`).expect(200)

    expect(res.body[OTHER_CONTEXT].name).toBe('AIS 987654321')
  })

  // The whole reason names are resolved per request rather than cached at first
  // fix: an AIS target's static report routinely arrives minutes after its
  // first position, and a track stuck at "AIS 987654321" forever is the bug.
  it('picks up a name that arrives after the first request', async () => {
    const paths: Record<string, unknown> = {}
    const h = (harness = createHarness({ selfPosition: [60, 24], paths }))
    h.emit(OTHER_CONTEXT, [60.2, 24.8])

    const before = await request(h.app).get(`${API}/tracks`).expect(200)
    expect(before.body[OTHER_CONTEXT].name).toBe('AIS 987654321')

    // The static report lands.
    paths[`${OTHER_CONTEXT}.name`] = 'MIA'

    const after = await request(h.app).get(`${API}/tracks`).expect(200)
    expect(after.body[OTHER_CONTEXT].name).toBe('AIS MIA')
  })

  it('names tracks in the timed response too', async () => {
    const h = (harness = createHarness({
      selfPosition: [60, 24],
      paths: { [`${OTHER_CONTEXT}.name`]: 'MIA' },
    }))
    h.emit(OTHER_CONTEXT, [60.2, 24.8])

    const res = await request(h.app).get(`${API}/tracks?times`).expect(200)

    expect(res.body[OTHER_CONTEXT].name).toBe('AIS MIA')
  })
})

// The webapp imports no server code, so it cannot call `toGpx`: the
// conversion lives behind a route rather than being duplicated in the page,
// where it would drift from the module.
describe('GET /vessels/:vesselId/track.gpx', () => {
  it('serves the track as a GPX document', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])

    const res = await request(h.app).get(`${API}/vessels/${SELF_ID}/track.gpx`).expect(200)

    expect(res.headers['content-type']).toContain('application/gpx+xml')
    expect(res.text).toContain('<gpx')
  })

  // Parsed rather than string-matched: what matters is that a reader gets a
  // document back, not that it was spelled a particular way.
  it('serves a document that reads back as the same track', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])

    const res = await request(h.app).get(`${API}/self/track.gpx`).expect(200)
    const [track] = fromGpx(res.text)

    expect(track?.context).toBe(SELF_CONTEXT)
    expect(track?.segments.flat().map((p) => p.position)).toEqual([[60.1, 24.9]])
  })

  it('offers the file under a name derived from the vessel', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])

    const res = await request(h.app).get(`${API}/self/track.gpx`).expect(200)

    // Two parameters, per RFC 5987: an ASCII-only quoted form for readers that
    // understand nothing else, and filename* carrying the real name.
    expect(res.headers['content-disposition']).toBe(
      'attachment; filename="Own-Ship.gpx"; filename*=UTF-8\'\'Own-Ship.gpx',
    )
  })

  // An HTTP header carries bytes: a name outside Latin-1 makes setHeader throw,
  // and this route's catch would have reported that as "no track available" --
  // a 404 for a track that exists. A name inside Latin-1 but outside ASCII
  // arrives mojibaked instead, which nobody reports as a bug.
  it.each([
    ['a Latin-1 name', 'Ärger'],
    ['a non-Latin-1 name', '日本'],
  ])('serves the file for %s', async (_kind, vesselName) => {
    const h = (harness = createHarness({
      selfPosition: [60, 24],
      paths: { [`${OTHER_CONTEXT}.name`]: vesselName },
    }))
    h.emit(OTHER_CONTEXT, [60.2, 24.8])

    const res = await request(h.app).get(`${API}/vessels/${OTHER_CONTEXT}/track.gpx`).expect(200)

    const disposition = res.headers['content-disposition'] ?? ''
    // The real name travels in filename*, ASCII-only in the quoted form.
    expect(disposition).toContain(`filename*=UTF-8''${encodeURIComponent(`AIS-${vesselName}.gpx`)}`)
    expect(/filename="([^"]*)"/.exec(disposition)?.[1]).toMatch(/^[\x20-\x7e]+$/)
  })

  // RFC 8187's attr-char excludes !'()*, which encodeURIComponent leaves raw.
  it('escapes reserved characters in the extended filename', async () => {
    const h = (harness = createHarness({
      selfPosition: [60, 24],
      paths: { [`${OTHER_CONTEXT}.name`]: 'Boat (Test)' },
    }))
    h.emit(OTHER_CONTEXT, [60.2, 24.8])

    const res = await request(h.app).get(`${API}/vessels/${OTHER_CONTEXT}/track.gpx`).expect(200)

    const extended = /filename\*=UTF-8''(\S+)/.exec(res.headers['content-disposition'] ?? '')?.[1]
    expect(extended).toBeDefined()
    expect(extended).not.toMatch(/[!'()*]/)
  })

  // A known vessel with nothing inside the window is an empty track, not a
  // missing one, on a server with no history provider too.
  it('serves an empty track when no history provider is registered', async () => {
    const h = (harness = createHarness({
      selfPosition: [60, 24],
      history: { noProvider: true },
    }))
    // Known to the store, but nothing inside the window the request asks for.
    h.seedTrack(OTHER_CONTEXT, [[60.2, 24.8]], [Date.now() - 90 * 24 * 60 * 60 * 1000])

    const res = await request(h.app).get(`${API}/vessels/${OTHER_CONTEXT}/track?timespan=1h`).expect(200)

    expect(res.body.coordinates).toEqual([])
  })

  // An empty export is a well-formed document carrying no tracks: `toGpx`
  // leaves out a <trk> with no segments.
  it('exports an empty GPX for a known vessel with nothing in the window', async () => {
    const h = (harness = createHarness({ selfPosition: [60, 24] }))
    h.seedTrack(OTHER_CONTEXT, [[60.2, 24.8]], [Date.now() - 90 * 24 * 60 * 60 * 1000])

    const res = await request(h.app).get(`${API}/vessels/${OTHER_CONTEXT}/track.gpx?timespan=1h`).expect(200)

    expect(res.text).toContain('<gpx ')
    expect(fromGpx(res.text)).toEqual([])
  })

  // A provider takes no part in a read, so its outage cannot fail one.
  it('still serves the stored track when the provider fails', async () => {
    const h = (harness = createHarness({
      selfPosition: [60, 24],
      history: { contexts: [OTHER_CONTEXT], rows: [], getValuesRejects: true },
    }))
    h.emit(OTHER_CONTEXT, [60.2, 24.8])

    const res = await request(h.app).get(`${API}/vessels/${OTHER_CONTEXT}/track`).expect(200)

    expect(res.body.coordinates.flat()).not.toHaveLength(0)
  })

  it('404s for a vessel the store does not know', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])

    await request(h.app).get(`${API}/vessels/urn:mrn:imo:mmsi:999999999/track.gpx`).expect(404)
  })

  it('answers 500, and logs why, when the store fails to find the days of a vessel it holds', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
    vi.spyOn(AsyncTrackStore.prototype, 'timeExtent').mockRejectedValue(new Error('disk I/O error'))

    const res = await request(h.app).get(`${API}/vessels/${SELF_ID}/track.gpx`).expect(500)

    expect(res.body.message).toBe(`Could not export the track for ${SELF_CONTEXT}`)
    expect(h.errors.flat().join(' ')).toContain('disk I/O error')
  })

  // The export reads a day at a time, stepping over days with nothing; the
  // JSON route reads the window in one piece. Thinned and split at a stop
  // across midnight, the two must still agree point for point.
  it('exports a track of several days as the JSON route reads it', async () => {
    const h = (harness = createHarness({ selfPosition: [60, 24], config: { segmentGapMinutes: 10 } }))
    const day = Date.UTC(2026, 6, 1)
    const times = [
      ...Array.from({ length: 60 }, (_, i) => day - 30 * 60_000 + i * 30_000),
      // On after a stop of an hour across midnight, then again three days on.
      ...Array.from({ length: 60 }, (_, i) => day + 60 * 60_000 + i * 30_000),
      ...Array.from({ length: 60 }, (_, i) => day + 3 * 24 * 60 * 60_000 + i * 30_000),
    ]
    h.seedTrack(
      SELF_CONTEXT,
      times.map((_, i) => [60 + i * 1e-4, 24]),
      times,
    )

    // The JSON route reads the last day unless asked for more, so both name a
    // window from before the first point.
    for (const query of ['from=2026-06-30T00:00:00Z', 'from=2026-06-30T00:00:00Z&resolution=2m']) {
      const json = await request(h.app).get(`${API}/self/track?${query}&times`).expect(200)
      const gpx = await request(h.app).get(`${API}/self/track.gpx?${query}`).expect(200)

      const segments = fromGpx(gpx.text)[0]!.segments
      expect(segments).toHaveLength(3)
      expect(segments.map((points) => points.map(({ position }) => [position[1], position[0]]))).toEqual(
        json.body.coordinates,
      )
      expect(segments.map((points) => points.map(({ timestamp }) => new Date(timestamp).toISOString()))).toEqual(
        json.body.times,
      )
    }
  })

  // A recording of years read in one piece is copied whole to the server's
  // thread and then written whole: hundreds of megabytes on a Pi.
  it('reads the export a day at a time, and only the days with positions', async () => {
    const h = (harness = createHarness({ selfPosition: [60, 24] }))
    const day = Date.UTC(2026, 6, 1)
    const times = [day + 1000, day + 2000, day + 10 * 24 * 60 * 60_000, day + 12 * 24 * 60 * 60_000]
    h.seedTrack(
      SELF_CONTEXT,
      times.map(() => [60, 24]),
      times,
    )
    const read = vi.spyOn(AsyncTrackStore.prototype, 'getTimed')

    await request(h.app).get(`${API}/self/track.gpx`).expect(200)

    const windows = read.mock.calls.map(([, window]) => window)
    expect(windows).toHaveLength(3)
    for (const window of windows) expect(window!.to - window!.from).toBeLessThanOrEqual(24 * 60 * 60_000)
  })

  it('reads no day more once the client has gone', async () => {
    const h = (harness = createHarness({ selfPosition: [60, 24] }))
    const day = Date.UTC(2026, 6, 1)
    const times = [0, 1, 2].map((i) => day + i * 24 * 60 * 60_000 + 1000)
    h.seedTrack(
      SELF_CONTEXT,
      times.map(() => [60, 24]),
      times,
    )
    // The step to the second day waits until the client has gone, so the
    // route sees that before it could read on.
    let release = () => {}
    const gone = new Promise<void>((resolve) => (release = resolve))
    const extent = AsyncTrackStore.prototype.timeExtent
    let steps = 0
    vi.spyOn(AsyncTrackStore.prototype, 'timeExtent').mockImplementation(async function (
      this: AsyncTrackStore,
      ...args
    ) {
      if (steps++ === 1) await gone
      return extent.apply(this, args)
    })
    const read = vi.spyOn(AsyncTrackStore.prototype, 'getTimed')
    const server = h.app.listen(0)
    try {
      const { port } = server.address() as AddressInfo
      await new Promise<void>((resolve) => {
        const req = get(`http://127.0.0.1:${port}${API}/self/track.gpx`, (res) => {
          res.once('data', () => {
            req.destroy()
            setTimeout(() => {
              release()
              setTimeout(resolve, 100)
            }, 100)
          })
        })
        req.on('error', () => {})
      })
    } finally {
      server.close()
    }

    expect(read).toHaveBeenCalledTimes(1)
    expect(h.errors).toEqual([])
  })

  // The server mounts compression ahead of every route. It hands a `drain`
  // listener to its compression stream and leaves taking one off to the
  // response, so a listener added for each wait stays on the stream to the
  // end, each holding the day it waited to send: hundreds of MB for a
  // recording of years.
  it('waits for the client through the server compression on one listener', async () => {
    const h = (harness = createHarness({ selfPosition: [60, 24] }))
    const day = Date.UTC(2026, 6, 1)
    // A day of 1,000 points is more text than the gzip stream takes before
    // it asks the writer to wait (64 KiB), so the write of each day waits.
    const times = Array.from({ length: 20 }, (_, d) =>
      Array.from({ length: 1000 }, (_, i) => day + d * 24 * 60 * 60_000 + i * 1000),
    ).flat()
    h.seedTrack(
      SELF_CONTEXT,
      times.map((_, i) => [60 + (i % 1000) * 1e-4, 24]),
      times,
    )
    const streams: Gzip[] = []
    // Whether the stream asked the export to wait and has not drained since,
    // how often it asked, and how often the export read on regardless.
    let full = false
    let waits = 0
    let readAhead = 0
    const createGzip = zlib.createGzip
    vi.spyOn(zlib, 'createGzip').mockImplementation((options) => {
      const stream = createGzip(options)
      streams.push(stream)
      const write = stream.write.bind(stream) as (chunk: unknown) => boolean
      stream.write = ((chunk: unknown) => {
        full = !write(chunk)
        if (full) waits++
        return !full
      }) as Gzip['write']
      // A client slower than the store: the drain comes 50 ms late, so an
      // export that does not wait for it reads on while the stream is full.
      const emit = stream.emit.bind(stream)
      stream.emit = ((event: string | symbol, ...args: unknown[]) => {
        if (event !== 'drain') return emit(event, ...args)
        setTimeout(() => {
          full = false
          emit(event, ...args)
        }, 50)
        return true
      }) as Gzip['emit']
      return stream
    })
    // The export asks for the next day as soon as the one before is written.
    const timeExtent = AsyncTrackStore.prototype.timeExtent
    vi.spyOn(AsyncTrackStore.prototype, 'timeExtent').mockImplementation(function (this: AsyncTrackStore, ...args) {
      if (full) readAhead++
      return timeExtent.apply(this, args)
    })
    const server = express()
    server.use(compression())
    server.use(h.app)

    const res = await request(server).get(`${API}/self/track.gpx`).set('Accept-Encoding', 'gzip').expect(200)

    expect(res.headers['content-encoding']).toBe('gzip')
    expect(fromGpx(res.text)[0]?.segments.flat()).toHaveLength(times.length)
    expect(streams).toHaveLength(1)
    expect(waits).toBeGreaterThan(1)
    expect(readAhead).toBe(0)
    // The route's one listener for the whole response; compression adds none to its stream.
    expect(streams[0]!.listenerCount('drain')).toBe(1)
  })

  // The GPX and JSON routes share one read pipeline, so a window read by one
  // must be answered the same way by the other.
  it('returns the same points as the JSON route', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]], [SELF_CONTEXT, [60.2, 25.0]])

    const json = await request(h.app).get(`${API}/self/track?duration=1h`).expect(200)
    const gpx = await request(h.app).get(`${API}/self/track.gpx?duration=1h`).expect(200)

    const fromJson = (json.body.coordinates as [number, number][][]).flat().map(([lng, lat]) => [lat, lng])
    expect(fromJson).not.toHaveLength(0)
    expect(
      fromGpx(gpx.text)[0]
        ?.segments.flat()
        .map((p) => p.position),
    ).toEqual(fromJson)
  })
})

// The webapp says how long other vessels are kept, lists them that far back,
// and says when they are not recorded.
describe('GET /plugins/tracks/settings', () => {
  it.each([
    [{}, 7, true],
    [{ aisRetentionDays: 3 }, 3, true],
    [{ aisRetentionDays: 0 }, 0, true],
    [{ recordOtherVessels: false }, 7, false],
  ])('answers how other vessels are kept (%j)', async (config, days, recorded) => {
    const h = (harness = createHarness({ selfPosition: [60, 24], config }))

    const res = await request(h.app).get('/plugins/tracks/settings').expect(200)

    expect(res.body).toEqual({ aisRetentionDays: days, recordOtherVessels: recorded })
  })
})

describe('DELETE /plugins/tracks/database', () => {
  it('refuses without the confirming word, and keeps everything', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])

    await request(h.app).delete('/plugins/tracks/database').expect(400)
    await request(h.app).delete('/plugins/tracks/database?confirm=delete').expect(400)

    await request(h.app).get(`${API}/self/track`).expect(200)
  })

  it('deletes every track, import and bin entry, and records on', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]], [OTHER_CONTEXT, [60.2, 24.8]])
    await request(h.app)
      .post('/plugins/tracks/imports')
      .set('Content-Type', 'application/gpx+xml')
      .send(
        '<?xml version="1.0"?><gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>Old</name><trkseg>' +
          '<trkpt lat="61" lon="25"><time>2020-01-01T00:00:00Z</time></trkpt></trkseg></trk></gpx>',
      )
      .expect(201)
    const provider = h.trackProvider() as Required<TrackApi>
    expect(await provider.deleteTrack(`recorded:${OTHER_CONTEXT}`)).toBe(true)
    expect((await request(h.app).get('/plugins/tracks/imports').expect(200)).body).toHaveLength(1)
    expect((await request(h.app).get('/plugins/tracks/recycle-bin').expect(200)).body).toHaveLength(1)

    const res = await request(h.app).delete('/plugins/tracks/database?confirm=DELETE').expect(200)

    expect(res.body).toEqual({ deleted: true })
    await request(h.app).get(`${API}/self/track`).expect(404)
    await request(h.app).get(`${API}/vessels/${OTHER_CONTEXT}/track`).expect(404)
    expect((await request(h.app).get('/plugins/tracks/imports').expect(200)).body).toEqual([])
    expect((await request(h.app).get('/plugins/tracks/recycle-bin').expect(200)).body).toEqual([])

    // Started again with the configuration it ran with: at its resolution of
    // 0 both positions a second apart are kept, where the default keeps one.
    h.emit(SELF_CONTEXT, [60.3, 24.7], Date.now() - 2000)
    h.emit(SELF_CONTEXT, [60.30001, 24.7], Date.now() - 1000)
    const after = await request(h.app).get(`${API}/self/track`).expect(200)
    expect(after.body.coordinates).toEqual([
      [
        [24.7, 60.3],
        [24.7, 60.30001],
      ],
    ])
  })

  const DELETE_URL = '/plugins/tracks/database?confirm=DELETE'

  /**
   * Holds every store's close() until `release()`, so that a test can act
   * while a delete waits for the old store; `then` runs once a held close has
   * finished, with the old store's files released.
   */
  function holdClose(then: () => void = () => {}) {
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const close = AsyncTrackStore.prototype.close
    const spy = vi.spyOn(AsyncTrackStore.prototype, 'close').mockImplementation(async function (this: AsyncTrackStore) {
      await held
      await close.call(this)
      then()
    })
    heldCloses.push(release)
    return { release, waiting: () => vi.waitFor(() => expect(spy).toHaveBeenCalled(), { timeout: 10_000 }) }
  }

  it('deletes a database that will not open, and records on', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
    await h.stop()
    for (const suffix of ['-wal', '-shm']) rmSync(join(h.dataDir, `tracks.db${suffix}`), { force: true })
    writeFileSync(join(h.dataDir, 'tracks.db'), 'not a database '.repeat(512))
    await h.restart()
    expect(h.store()).toBeUndefined()

    await request(h.app).delete(DELETE_URL).expect(200)

    h.emit(SELF_CONTEXT, [60.3, 24.7])
    const after = await request(h.app).get(`${API}/self/track`).expect(200)
    expect(after.body.coordinates).toEqual([[[24.7, 60.3]]])
  })

  /**
   * Moves the harness's database to a directory of its own and leaves a link
   * to it in the data directory, as a user does to keep it on another disk.
   * `then` runs with the plugin started again on the link; the directory goes
   * after the plugin has stopped.
   */
  async function linkedElsewhere(h: TestHarness, then: (target: string, elsewhere: string) => Promise<void>) {
    await h.stop()
    const elsewhere = mkdtempSync(join(tmpdir(), 'sk-tracks-target-'))
    try {
      const target = join(elsewhere, 'tracks.db')
      renameSync(join(h.dataDir, 'tracks.db'), target)
      symlinkSync(target, join(h.dataDir, 'tracks.db'))
      await h.restart()
      await then(target, elsewhere)
    } finally {
      // A test that fails holding a close would otherwise wait for it here.
      for (const release of heldCloses.splice(0)) release()
      await h.stop()
      rmSync(elsewhere, { recursive: true, force: true })
    }
  }

  it.skipIf(process.platform === 'win32')(
    'deletes the file a link to the database points to, and keeps the link',
    async () => {
      const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
      await linkedElsewhere(h, async (target) => {
        expect(existsSync(`${target}-wal`)).toBe(true)
        // Where SQLite on Windows keeps them, which it does not read here.
        writeFileSync(join(h.dataDir, 'tracks.db-wal'), 'beside the link')

        await request(h.app).delete(DELETE_URL).expect(200)

        await request(h.app).get(`${API}/self/track`).expect(404)
        expect(lstatSync(join(h.dataDir, 'tracks.db')).isSymbolicLink()).toBe(true)
        // The new database is created where the link points.
        h.emit(SELF_CONTEXT, [60.3, 24.7])
        const after = await request(h.app).get(`${API}/self/track`).expect(200)
        expect(after.body.coordinates).toEqual([[[24.7, 60.3]]])
        expect(existsSync(`${target}-wal`)).toBe(true)
        expect(existsSync(join(h.dataDir, 'tracks.db-wal'))).toBe(false)
      })
    },
  )

  // The system follows `d` before it takes the `..`, as SQLite does. Taken
  // the other way round, the path names a file in `data` instead.
  it.skipIf(process.platform === 'win32')(
    'deletes the file a link reaches past a linked directory and `..`, not the one its path reads as',
    async () => {
      const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
      await h.stop()
      const root = mkdtempSync(join(tmpdir(), 'sk-tracks-target-'))
      try {
        mkdirSync(join(root, 'disk', 'x', 'y'), { recursive: true })
        mkdirSync(join(root, 'data'))
        symlinkSync(join(root, 'disk', 'x', 'y'), join(root, 'data', 'd'))
        const other = join(root, 'data', 'tracks.db')
        writeFileSync(other, 'another file')
        const target = join(root, 'disk', 'x', 'tracks.db')
        renameSync(join(h.dataDir, 'tracks.db'), target)
        // Not `join`, which would take the `..` away.
        symlinkSync(`${join(root, 'data', 'd')}/../tracks.db`, join(h.dataDir, 'tracks.db'))
        await h.restart()
        await request(h.app).get(`${API}/self/track`).expect(200)

        await request(h.app).delete(DELETE_URL).expect(200)

        await request(h.app).get(`${API}/self/track`).expect(404)
        expect(existsSync(other)).toBe(true)
        h.emit(SELF_CONTEXT, [60.3, 24.7])
        const after = await request(h.app).get(`${API}/self/track`).expect(200)
        expect(after.body.coordinates).toEqual([[[24.7, 60.3]]])
        expect(existsSync(`${target}-wal`)).toBe(true)
      } finally {
        await h.stop()
        rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'deletes nothing, and records on, when the files a link points to may not be deleted',
    async () => {
      const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
      await linkedElsewhere(h, async (target, elsewhere) => {
        chmodSync(elsewhere, 0o555)
        try {
          const res = await request(h.app).delete(DELETE_URL).expect(500)

          expect(res.body.message).toBe('Could not delete the track database')
          expect(h.errors.flat().join('\n')).toMatch(/Could not delete the track database: .*EACCES/)
          expect(existsSync(target)).toBe(true)
          expect(lstatSync(join(h.dataDir, 'tracks.db')).isSymbolicLink()).toBe(true)
          h.emit(SELF_CONTEXT, [60.3, 24.7])
          const kept = await request(h.app).get(`${API}/self/track`).expect(200)
          expect(kept.body.coordinates).toEqual([
            [
              [24.9, 60.1],
              [24.7, 60.3],
            ],
          ])
        } finally {
          chmodSync(elsewhere, 0o755)
        }
      })
    },
  )

  const exportDir = (h: TestHarness) => join(h.dataDir, 'backup-export')

  it('ends a backup export being read before it stops recording for a delete', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
    await request(h.app).get(`${API}/self/track`).expect(200)
    const offer = h.propertyValues.find(({ name }) => name === BACKUP_EXPORT_PROPERTY)?.value as BackupExportOffer
    const stream = await offer.getStream(['files', 'tracks.db'], { signal: new AbortController().signal })
    const reading = finished(stream).catch((err: unknown) => err)
    let recordingWhenRemoved: boolean | undefined
    following.onCopyRemoved = () => {
      recordingWhenRemoved ??= h.store() !== undefined
    }

    await request(h.app).delete(DELETE_URL).expect(200)

    expect(await reading).toBeInstanceOf(Error)
    expect(recordingWhenRemoved).toBe(true)
    expect(existsSync(join(exportDir(h), 'tracks.db'))).toBe(false)
  })

  it.skipIf(process.platform === 'win32')(
    'deletes nothing when the link changes while the delete waits for an export',
    async () => {
      const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
      await request(h.app).get(`${API}/self/track`).expect(200)
      const recording = h.store()
      expect(recording).toBeDefined()
      const offer = h.propertyValues.find(({ name }) => name === BACKUP_EXPORT_PROPERTY)?.value as BackupExportOffer
      const stream = await offer.getStream(['files', 'tracks.db'], { signal: new AbortController().signal })
      const reading = finished(stream).catch((err: unknown) => err)
      const kept = join(h.dataDir, 'kept.db')
      following.onCopyRemoved = () => {
        following.onCopyRemoved = undefined
        renameSync(join(h.dataDir, 'tracks.db'), kept)
        symlinkSync(kept, join(h.dataDir, 'tracks.db'))
      }

      const res = await request(h.app).delete(DELETE_URL)
      await reading

      expect(res.status).toBe(409)
      expect(res.body.message).toMatch(/link to the track database changed/)
      expect(existsSync(kept)).toBe(true)
      expect(h.store()).toBe(recording)
    },
  )

  it('refuses a delete while a given-up export still claims its copy, and keeps recording', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
    await request(h.app).get(`${API}/self/track`).expect(200)
    const recording = h.store()
    expect(recording).toBeDefined()
    const offer = h.propertyValues.find(({ name }) => name === BACKUP_EXPORT_PROPERTY)?.value as BackupExportOffer
    let release = (): void => undefined
    const held = new Promise<void>((reached) => {
      following.beforeOpen = () =>
        new Promise<void>((resolve) => {
          release = resolve
          heldCloses.push(resolve)
          reached()
        })
    })
    const cancel = new AbortController()
    const reading = offer.getStream(['files', 'tracks.db'], { signal: cancel.signal }).catch((err: unknown) => err)
    await held
    cancel.abort()
    await reading

    // The claim may still create the copy, so the delete waits for it, up to its limit.
    const res = await request(h.app).delete(DELETE_URL)

    expect(res.status).toBe(409)
    expect(res.body.message).toMatch(/has not been removed yet/)
    expect(h.store()).toBe(recording)
    const kept = await request(h.app).get(`${API}/self/track`).expect(200)
    expect(kept.body.coordinates).not.toEqual([])
    await expect(offer.getStream(['files', 'tracks.db'], { signal: new AbortController().signal })).rejects.toThrow(
      'already running',
    )
    release()
    await reading
    await request(h.app).delete(DELETE_URL).expect(200)
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'refuses a delete when a backup export cannot remove its copy, and keeps recording',
    async () => {
      const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
      await request(h.app).get(`${API}/self/track`).expect(200)
      const recording = h.store()
      expect(recording).toBeDefined()
      const offer = h.propertyValues.find(({ name }) => name === BACKUP_EXPORT_PROPERTY)?.value as BackupExportOffer
      const stream = await offer.getStream(['files', 'tracks.db'], { signal: new AbortController().signal })
      const reading = finished(stream).catch((err: unknown) => err)
      chmodSync(exportDir(h), 0o500)
      try {
        const res = await request(h.app).delete(DELETE_URL)
        await reading

        expect(res.status).toBe(409)
        expect(res.body.message).toMatch(/could not be removed/)
        expect(h.store()).toBe(recording)
        await request(h.app).get(`${API}/self/track`).expect(200)
      } finally {
        chmodSync(exportDir(h), 0o700)
      }
      await request(h.app).delete(DELETE_URL).expect(200)
      expect(readdirSync(exportDir(h))).toEqual([])
    },
  )

  it('deletes while a cancelled export still waits for the disk', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
    await request(h.app).get(`${API}/self/track`).expect(200)
    const offer = h.propertyValues.find(({ name }) => name === BACKUP_EXPORT_PROPERTY)?.value as BackupExportOffer
    let release = (): void => undefined
    const held = new Promise<void>((resolve) => {
      following.beforeStatfs = () =>
        new Promise<void>((resume) => {
          release = resume
          heldCloses.push(resume)
          resolve()
        })
    })
    const cancel = new AbortController()
    const exporting = offer.getStream(['files', 'tracks.db'], { signal: cancel.signal })
    await held
    cancel.abort()
    await expect(exporting).rejects.toThrow()

    // The check never reached the copy's name, so nothing is waited for.
    await request(h.app).delete(DELETE_URL).expect(200)
    release()
  })

  it('refuses a delete while a backup export is being prepared, and keeps recording', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
    await request(h.app).get(`${API}/self/track`).expect(200)
    const offer = h.propertyValues.find(({ name }) => name === BACKUP_EXPORT_PROPERTY)?.value as BackupExportOffer
    let release = (): void => undefined
    const held = new Promise<void>((resolve) => {
      following.beforeStatfs = () =>
        new Promise<void>((resume) => {
          release = resume
          resolve()
        })
    })
    const exporting = offer.getStream(['files', 'tracks.db'], { signal: new AbortController().signal })
    await held

    const res = await request(h.app).delete(DELETE_URL)
    release()
    ;(await exporting).destroy()

    expect(res.status).toBe(409)
    expect(res.body.message).toMatch(/backup is copying/)
    expect(existsSync(join(h.dataDir, 'tracks.db'))).toBe(true)
    await request(h.app).get(`${API}/self/track`).expect(200)
  })

  it('deletes a backup export copy a crash left, before the database', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
    mkdirSync(exportDir(h))
    writeFileSync(join(exportDir(h), 'tracks.db'), 'old history')

    await request(h.app).delete(DELETE_URL).expect(200)

    expect(readdirSync(exportDir(h))).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('removes a hard link to the database in the export folder', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
    await request(h.app).get(`${API}/self/track`).expect(200)
    mkdirSync(exportDir(h))
    linkSync(join(h.dataDir, 'tracks.db'), join(exportDir(h), 'tracks.db'))

    await request(h.app).delete(DELETE_URL).expect(200)

    expect(readdirSync(exportDir(h))).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('leaves anything but a plain file at the copy name alone', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
    mkdirSync(exportDir(h))
    symlinkSync(join(h.dataDir, 'nowhere'), join(exportDir(h), 'tracks.db'))

    await request(h.app).delete(DELETE_URL).expect(200)

    expect(lstatSync(join(exportDir(h), 'tracks.db')).isSymbolicLink()).toBe(true)
    await request(h.app).get(`${API}/self/track`).expect(404)
  })

  it.skipIf(process.platform === 'win32')('never deletes in a folder the export folder links to', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
    const other = mkdtempSync(join(tmpdir(), 'sk-tracks-other-'))
    try {
      writeFileSync(join(other, 'tracks.db'), 'someone else')
      symlinkSync(other, exportDir(h))

      await request(h.app).delete(DELETE_URL).expect(200)

      expect(readdirSync(other)).toEqual(['tracks.db'])
      expect(lstatSync(exportDir(h)).isSymbolicLink()).toBe(true)
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')(
    'deletes a database in the export folder, keeping the link and the folder',
    async () => {
      const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
      await h.stop()
      mkdirSync(exportDir(h))
      const live = join(exportDir(h), 'mine.db')
      renameSync(join(h.dataDir, 'tracks.db'), live)
      for (const suffix of ['-wal', '-shm']) {
        const side = join(h.dataDir, `tracks.db${suffix}`)
        if (existsSync(side)) renameSync(side, `${live}${suffix}`)
      }
      symlinkSync(live, join(h.dataDir, 'tracks.db'))
      await h.restart()

      await request(h.app).delete(DELETE_URL).expect(200)

      expect(lstatSync(join(h.dataDir, 'tracks.db')).isSymbolicLink()).toBe(true)
      expect(lstatSync(exportDir(h)).isDirectory()).toBe(true)
      await request(h.app).get(`${API}/self/track`).expect(404)
      expect(existsSync(live)).toBe(true)
    },
  )

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'deletes nothing when the link to the database cannot be followed',
    async () => {
      const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
      await h.stop()
      mkdirSync(exportDir(h))
      const live = join(exportDir(h), 'tracks.db')
      renameSync(join(h.dataDir, 'tracks.db'), live)
      mkdirSync(join(h.dataDir, 'gate'))
      symlinkSync('../backup-export/tracks.db', join(h.dataDir, 'gate', 'onward'))
      symlinkSync('gate/onward', join(h.dataDir, 'tracks.db'))
      await h.restart()
      chmodSync(join(h.dataDir, 'gate'), 0o000)
      try {
        const res = await request(h.app).delete(DELETE_URL)

        expect(res.status).toBeGreaterThanOrEqual(409)
        expect(existsSync(live)).toBe(true)
      } finally {
        chmodSync(join(h.dataDir, 'gate'), 0o700)
      }
    },
  )

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'deletes nothing when it cannot tell whether a copy is there',
    async () => {
      const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
      const recording = h.store()
      expect(recording).toBeDefined()
      mkdirSync(exportDir(h))
      chmodSync(exportDir(h), 0o000)
      try {
        const res = await request(h.app).delete(DELETE_URL).expect(409)

        expect(res.body.message).toMatch(/could not be removed/)
        expect(h.store()).toBe(recording)
        await request(h.app).get(`${API}/self/track`).expect(200)
      } finally {
        chmodSync(exportDir(h), 0o700)
      }
    },
  )

  it.skipIf(process.platform === 'win32')('keeps the database when a file beside the link will not go', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
    await linkedElsewhere(h, async (target) => {
      writeFileSync(join(h.dataDir, 'tracks.db-wal'), 'beside the link')
      // A directory, which rmSync refuses without `recursive`: the delete
      // stops after the stray -wal has gone, before the database.
      mkdirSync(join(h.dataDir, 'tracks.db-shm'))

      const res = await request(h.app).delete(DELETE_URL).expect(500)

      expect(res.body.message).toBe('Could not delete the track database')
      expect(existsSync(join(h.dataDir, 'tracks.db-wal'))).toBe(false)
      expect(existsSync(target)).toBe(true)
      h.emit(SELF_CONTEXT, [60.3, 24.7])
      const kept = await request(h.app).get(`${API}/self/track`).expect(200)
      expect(kept.body.coordinates).toEqual([
        [
          [24.9, 60.1],
          [24.7, 60.3],
        ],
      ])
    })
  })

  for (const [where, existing] of [
    ['another file', true],
    ['nowhere', false],
  ] as const) {
    it.skipIf(process.platform === 'win32')(
      `deletes nothing when the link to the database is pointed at ${where} while the delete waits`,
      async () => {
        const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
        await linkedElsewhere(h, async (target, elsewhere) => {
          const other = existing ? join(elsewhere, 'other.db') : join(elsewhere, 'gone', 'tracks.db')
          // A second name keeps the file's inode from being given to a new
          // one: the restart would make a new file where one was deleted.
          const secondName = `${other}-kept`
          if (existing) {
            writeFileSync(other, '')
            linkSync(other, secondName)
          }
          const gate = holdClose()
          const answer = request(h.app)
            .delete(DELETE_URL)
            .then((res) => res)
          await gate.waiting()
          rmSync(join(h.dataDir, 'tracks.db'))
          symlinkSync(other, join(h.dataDir, 'tracks.db'))
          gate.release()

          const res = await answer
          expect(res.status).toBe(409)
          expect(res.body.message).toBe(
            'The track database changed or could no longer be reached while the delete waited; nothing was deleted.',
          )
          expect(existsSync(target)).toBe(true)
          if (existing) {
            expect(statSync(other, { bigint: true }).ino).toBe(statSync(secondName, { bigint: true }).ino)
          }
          if (!existing) {
            expect(h.errors.flat().join('\n')).toMatch(
              /Not deleting the track database, which can no longer be reached: .*ENOENT/,
            )
          }
        })
      },
    )
  }

  // As on macOS, where the temporary directory is under /var, a link to
  // /private/var: a database not there yet when the delete is asked for is
  // the same one once the plugin has stopped.
  it.skipIf(process.platform === 'win32')(
    'deletes a database made only while the delete waits, in a data directory reached through a link',
    async () => {
      const real = mkdtempSync(join(tmpdir(), 'sk-tracks-real-'))
      const linked = `${real}-link`
      symlinkSync(real, linked)
      const tmp = process.env.TMPDIR
      process.env.TMPDIR = linked
      let h: TestHarness
      try {
        h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
      } finally {
        if (tmp === undefined) delete process.env.TMPDIR
        else process.env.TMPDIR = tmp
      }
      try {
        await request(h.app).get(`${API}/self/track`).expect(200)
        for (const suffix of ['', '-wal', '-shm']) rmSync(join(h.dataDir, `tracks.db${suffix}`), { force: true })
        // Not a database: one kept would not open, and the plugin would not
        // start again.
        const gate = holdClose(() => writeFileSync(join(h.dataDir, 'tracks.db'), 'not a database'))
        const answer = request(h.app)
          .delete(DELETE_URL)
          .then((res) => res)
        await gate.waiting()
        gate.release()

        const res = await answer
        expect(res.status).toBe(200)
        expect(res.body).toEqual({ deleted: true })
      } finally {
        await h.stop()
        rmSync(linked, { force: true })
        rmSync(real, { recursive: true, force: true })
      }
    },
  )

  const UNREACHABLE =
    'The track database, or the file a link to it points to, cannot be reached, so nothing was deleted. The server log says why.'

  it.skipIf(process.platform === 'win32')(
    'deletes nothing when the database is a link into a directory that is not there',
    async () => {
      const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
      await h.stop()
      for (const suffix of ['', '-wal', '-shm']) rmSync(join(h.dataDir, `tracks.db${suffix}`), { force: true })
      // Such as a disk not mounted, where the database may come back.
      symlinkSync(join(h.dataDir, 'gone', 'tracks.db'), join(h.dataDir, 'tracks.db'))
      await h.restart()
      expect(h.store()).toBeUndefined()

      const res = await request(h.app).delete(DELETE_URL).expect(409)

      expect(res.body.message).toBe(UNREACHABLE)
      expect(h.errors.flat().join('\n')).toMatch(/Not deleting the track database, which cannot be reached: .*ENOENT/)
      expect(lstatSync(join(h.dataDir, 'tracks.db')).isSymbolicLink()).toBe(true)
    },
  )

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'deletes nothing, and records on, when the file a link points to cannot be reached',
    async () => {
      const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
      await linkedElsewhere(h, async (target, elsewhere) => {
        chmodSync(elsewhere, 0o600)
        try {
          const res = await request(h.app).delete(DELETE_URL).expect(409)

          expect(res.body.message).toBe(UNREACHABLE)
          expect(h.errors.flat().join('\n')).toMatch(
            /Not deleting the track database, which cannot be reached: .*EACCES/,
          )
          expect(lstatSync(join(h.dataDir, 'tracks.db')).isSymbolicLink()).toBe(true)
          // The store the plugin had open is left as it was.
          h.emit(SELF_CONTEXT, [60.3, 24.7])
        } finally {
          chmodSync(elsewhere, 0o755)
        }
        expect(existsSync(target)).toBe(true)
        const kept = await request(h.app).get(`${API}/self/track`).expect(200)
        expect(kept.body.coordinates).toEqual([
          [
            [24.9, 60.1],
            [24.7, 60.3],
          ],
        ])
      })
    },
  )

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'deletes nothing, and answers why, when the data directory cannot be entered',
    async () => {
      const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
      chmodSync(h.dataDir, 0o600)
      try {
        const res = await request(h.app).delete(DELETE_URL).expect(409)

        expect(res.body.message).toBe(UNREACHABLE)
        expect(h.errors.flat().join('\n')).toMatch(/Not deleting the track database, which cannot be reached: .*EACCES/)
      } finally {
        chmodSync(h.dataDir, 0o755)
      }
      const kept = await request(h.app).get(`${API}/self/track`).expect(200)
      expect(kept.body.coordinates).toEqual([[[24.9, 60.1]]])
    },
  )

  it.skipIf(process.platform === 'win32')(
    'deletes nothing, and leaves the plugin running, when the data directory is a link that points nowhere',
    async () => {
      const h = (harness = createHarness({ selfPosition: [60, 24], makesDataDir: true }))
      h.emit(SELF_CONTEXT, [60.1, 24.9])
      const running = h.store()
      // Moved while the store has it open: the server then fails to make the
      // directory the link is in the way of.
      const moved = `${h.dataDir}-moved`
      renameSync(h.dataDir, moved)
      try {
        symlinkSync(join(moved, 'gone'), h.dataDir)

        const res = await request(h.app).delete(DELETE_URL).expect(409)

        expect(res.body.message).toBe(UNREACHABLE)
        expect(h.errors.flat().join('\n')).toMatch(/Not deleting the track database, which cannot be reached: .*EEXIST/)
        expect(h.store()).toBe(running)
      } finally {
        rmSync(h.dataDir, { force: true })
        renameSync(moved, h.dataDir)
      }
      const kept = await request(h.app).get(`${API}/self/track`).expect(200)
      expect(kept.body.coordinates).toEqual([[[24.9, 60.1]]])
    },
  )

  it('deletes a rewrite of the database a crash left half built', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
    writeFileSync(join(h.dataDir, 'tracks.db.migrating'), 'half built')

    await request(h.app).delete(DELETE_URL).expect(200)

    expect(existsSync(join(h.dataDir, 'tracks.db.migrating'))).toBe(false)
  })

  it.skipIf(process.platform === 'win32')(
    'deletes a rewrite left half built beside the file a link to the database points to',
    async () => {
      const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
      await linkedElsewhere(h, async (target) => {
        writeFileSync(`${target}.migrating`, 'half built')

        await request(h.app).delete(DELETE_URL).expect(200)

        expect(existsSync(`${target}.migrating`)).toBe(false)
      })
    },
  )

  it('answers 409 to a second delete while the first waits for the store to close', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
    const gate = holdClose()
    const first = request(h.app)
      .delete(DELETE_URL)
      .then((res) => res)
    await gate.waiting()

    const second = await request(h.app).delete(DELETE_URL).expect(409)
    expect(second.body.message).toBe('The track database is being deleted already.')

    gate.release()
    expect((await first).status).toBe(200)
  })

  it('answers 409 to a second delete while the first follows the link to the database', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
    let second: request.Response | undefined
    following.before = async () => (second = await request(h.app).delete(DELETE_URL))

    await request(h.app).delete(DELETE_URL).expect(200)

    expect(second?.status).toBe(409)
    expect(second?.body.message).toBe('The track database is being deleted already.')
  })

  it('deletes nothing, and starts nothing, when the server stops the plugin while the delete follows the link', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
    following.before = () => h.stop()

    const res = await request(h.app).delete(DELETE_URL).expect(409)

    expect(res.body.message).toBe('The plugin was restarted or stopped while the delete waited; nothing was deleted.')
    expect(h.store()).toBeUndefined()
    await h.restart()
    const kept = await request(h.app).get(`${API}/self/track`).expect(200)
    expect(kept.body.coordinates).toEqual([[[24.9, 60.1]]])
  })

  it('deletes nothing when the server restarts the plugin while the delete waits', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
    const gate = holdClose()
    const answer = request(h.app)
      .delete(DELETE_URL)
      .then((res) => res)
    await gate.waiting()

    // A configuration save: the server stops the plugin and starts it again.
    // Its stop waits for the store the delete is closing, so that its start
    // does not open the file beside it.
    let stopped = false
    const restarted = h
      .stop()
      .then(() => (stopped = true))
      .then(() => h.restart())
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(stopped).toBe(false)
    gate.release()
    await restarted
    const serverStore = h.store()
    expect(serverStore).toBeDefined()

    const res = await answer
    expect(res.status).toBe(409)
    expect(res.body.message).toBe('The plugin was restarted or stopped while the delete waited; nothing was deleted.')
    expect(h.store()).toBe(serverStore)
    const kept = await request(h.app).get(`${API}/self/track`).expect(200)
    expect(kept.body.coordinates).toEqual([[[24.9, 60.1]]])
  })

  it('says that a leftover export copy went when a restart wins over the delete', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
    mkdirSync(exportDir(h), { recursive: true })
    writeFileSync(join(exportDir(h), 'tracks.db'), 'left by a crash')
    const gate = holdClose()
    const answer = request(h.app)
      .delete(DELETE_URL)
      .then((res) => res)
    await gate.waiting()
    const restarted = h.stop().then(() => h.restart())
    gate.release()
    await restarted

    const res = await answer
    expect(res.status).toBe(409)
    expect(res.body.message).toBe(
      "The plugin was restarted or stopped while the delete waited; the track database was not deleted, but a backup export's leftover copy of it was.",
    )
    expect(existsSync(join(exportDir(h), 'tracks.db'))).toBe(false)
    const kept = await request(h.app).get(`${API}/self/track`).expect(200)
    expect(kept.body.coordinates).toEqual([[[24.9, 60.1]]])
  })

  it('deletes nothing, and starts nothing, when the server stops the plugin while the delete waits', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
    const gate = holdClose()
    const answer = request(h.app)
      .delete(DELETE_URL)
      .then((res) => res)
    await gate.waiting()

    // The plugin disabled, which waits for the store the delete is closing.
    let stopped = false
    const stopping = h.stop().then(() => (stopped = true))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(stopped).toBe(false)
    gate.release()
    await stopping

    const res = await answer
    expect(res.status).toBe(409)
    expect(h.store()).toBeUndefined()
    await h.restart()
    const kept = await request(h.app).get(`${API}/self/track`).expect(200)
    expect(kept.body.coordinates).toEqual([[[24.9, 60.1]]])
  })

  it('reports the delete when the server stops the plugin as it starts again', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
    // Once the old store is closed the delete runs on without waiting, up to
    // the new store's start, which waits for its worker: the stop lands there.
    let stopping: Promise<void> | undefined
    const gate = holdClose(() => setImmediate(() => (stopping = h.stop())))
    const answer = request(h.app)
      .delete(DELETE_URL)
      .then((res) => res)
    await gate.waiting()
    gate.release()

    const res = await answer
    await stopping
    expect(stopping).toBeDefined()
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ deleted: true })
    expect(h.store()).toBeUndefined()
  })

  it('says so when the plugin does not start again after the delete', async () => {
    const h = withTracks([SELF_CONTEXT, [60.1, 24.9]])
    // With its directory gone, the new store cannot be created. Gone once
    // the delete has run, up to the new store's start, which waits for its
    // worker: gone before, the delete would find nothing to delete.
    const gate = holdClose(() => setImmediate(() => rmSync(h.dataDir, { recursive: true, force: true })))
    const answer = request(h.app)
      .delete(DELETE_URL)
      .then((res) => res)
    await gate.waiting()
    gate.release()

    const res = await answer
    expect(res.status).toBe(500)
    expect(res.body.message).toBe(
      'The track database was deleted, but the plugin could not start again. The server log says why.',
    )
    expect(h.store()).toBeUndefined()
  })
})

// Reads come from the store alone: what a provider holds reaches a track
// through the history import, once, rather than on every query.
describe('reads with a history provider installed', () => {
  it('ask the provider nothing', async () => {
    let asked = 0
    const h = (harness = createHarness({
      selfPosition: [60, 24],
      history: {
        get contexts() {
          asked++
          return [SELF_CONTEXT, OTHER_CONTEXT]
        },
        rows: [[new Date(Date.now() - 60_000).toISOString(), [25, 61]]],
        onValues: () => {
          asked++
        },
        onHistoryApi: () => {
          asked++
        },
      },
    }))
    h.seedTrack(SELF_CONTEXT, [[60.1, 24.9]], [Date.now() - 120_000])

    const track = await request(h.app).get(`${API}/vessels/${SELF_ID}/track`).expect(200)
    await request(h.app).get(`${API}/self/track.gpx`).expect(200)
    const all = await request(h.app).get(`${API}/tracks?times`).expect(200)
    const v2 = await h.trackProvider()!.getTracks({ contexts: [SELF_CONTEXT, OTHER_CONTEXT] })

    expect(track.body.coordinates).toEqual([[[24.9, 60.1]]])
    expect(Object.keys(all.body)).toEqual([SELF_CONTEXT])
    expect(v2.features.map(({ properties }) => properties.context)).toEqual([SELF_CONTEXT])
    expect(asked).toBe(0)
  })

  it('404 a vessel only the provider holds', async () => {
    const h = (harness = createHarness({
      selfPosition: [60, 24],
      history: { contexts: [OTHER_CONTEXT], rows: [[new Date(Date.now() - 60_000).toISOString(), [25, 61]]] },
    }))

    await request(h.app).get(`${API}/vessels/${OTHER_CONTEXT}/track`).expect(404)
    await request(h.app).get(`${API}/vessels/${OTHER_CONTEXT}/track.gpx`).expect(404)
  })
})

// Thinning spaces points further apart than the gap, so a thinned track must
// not be segmented at the gap alone (#133).
describe('segment gaps on a thinned track', () => {
  const MINUTE = 60_000
  // One fix a minute, fifteen minutes long, gap setting two minutes: any split
  // in this stretch is one that thinning invented.
  const seedContinuous = (h: TestHarness, start: number, minutes = 15) =>
    h.seedTrack(
      SELF_CONTEXT,
      Array.from({ length: minutes }, (_, i): [number, number] => [60 + i * 0.001, 24]),
      Array.from({ length: minutes }, (_, i) => start + i * MINUTE),
    )

  it('keeps a continuous track in one segment at a resolution wider than the gap', async () => {
    const h = (harness = createHarness({ selfPosition: [60, 24], config: { segmentGapMinutes: 2 } }))
    seedContinuous(h, Date.now() - 30 * MINUTE)

    const res = await request(h.app).get(`${API}/vessels/self/track?duration=1h&resolution=3m`).expect(200)

    expect(res.body.coordinates).toHaveLength(1)
    // A segment of one point draws nothing, which is what the bug looked like.
    expect(res.body.coordinates[0].length).toBeGreaterThan(1)
  })

  it('does the same for /tracks?times', async () => {
    const h = (harness = createHarness({ selfPosition: [60, 24], config: { segmentGapMinutes: 2 } }))
    seedContinuous(h, Date.now() - 30 * MINUTE)

    const res = await request(h.app).get(`${API}/tracks?duration=1h&resolution=3m&times`).expect(200)

    expect(res.body[SELF_CONTEXT].coordinates).toHaveLength(1)
    expect(res.body[SELF_CONTEXT].times).toHaveLength(1)
  })

  it('breaks /tracks?times exactly at a short stop the store thinned around', async () => {
    const h = (harness = createHarness({ selfPosition: [60, 24], config: { segmentGapMinutes: 2 } }))
    const start = Date.now() - 50 * MINUTE
    // Ten minutes, a five-minute stop, ten more: longer than the gap, but
    // shorter than the spacing the store thins these points to.
    const minutes = [...Array.from({ length: 10 }, (_, i) => i), ...Array.from({ length: 10 }, (_, i) => 14 + i)]
    h.seedTrack(
      SELF_CONTEXT,
      minutes.map((m): [number, number] => [60 + m * 0.001, 24]),
      minutes.map((m) => start + m * MINUTE),
    )

    const res = await request(h.app).get(`${API}/tracks?duration=1h&resolution=3m&times`).expect(200)

    expect(res.body[SELF_CONTEXT].coordinates).toHaveLength(2)
  })

  it('still breaks where the recording actually stopped', async () => {
    const h = (harness = createHarness({ selfPosition: [60, 24], config: { segmentGapMinutes: 2 } }))
    const start = Date.now() - 50 * MINUTE
    // An hour-long stop is far beyond the gap plus twice the spacing.
    h.seedTrack(
      SELF_CONTEXT,
      [
        [60, 24],
        [60.001, 24],
        [60.002, 24],
        [60.1, 24],
        [60.101, 24],
      ],
      [start, start + MINUTE, start + 2 * MINUTE, start + 40 * MINUTE, start + 41 * MINUTE],
    )

    const res = await request(h.app).get(`${API}/vessels/self/track?duration=1h&resolution=3m`).expect(200)

    expect(res.body.coordinates).toHaveLength(2)
  })
})
