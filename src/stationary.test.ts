import { describe, expect, it } from 'vitest'
import { headingRange, POSITION_WINDOW_MS, spread, StationaryDetector } from './stationary.js'
import type { LatLngTuple } from './types.js'

const SECOND = 1000
const MINUTE = 60 * SECOND
const METRE = 1 / 111_320
const deg = (d: number) => (d * Math.PI) / 180

/** A seeded generator, so a noisy run is the same every time. */
function random(seed: number): () => number {
  let s = seed
  return () => {
    s = (s * 1_103_515_245 + 12_345) % 2_147_483_648
    return s / 2_147_483_648
  }
}

interface Run {
  minutes: number
  /** Position at `t` seconds, around [60, 24]. */
  at: (t: number, rnd: () => number) => LatLngTuple
  /** Heading in degrees at `t`, or undefined for none. */
  heading?: (t: number, rnd: () => number) => number | undefined
}

/** Feeds 1 Hz fixes and returns whether the vessel counted as still at each. */
function feed(detector: StationaryDetector, run: Run, start = 0, seed = 1): boolean[] {
  const rnd = random(seed)
  const result: boolean[] = []
  for (let t = 0; t < run.minutes * 60; t++) {
    const position = run.at(t, rnd)
    result.push(
      detector.observe(start + t * SECOND, position, () => {
        const h = run.heading?.(t, rnd)
        return h === undefined ? undefined : deg(h)
      }),
    )
  }
  return result
}

const jitter =
  (metres: number) =>
  (_t: number, rnd: () => number): LatLngTuple => [
    60 + (rnd() - 0.5) * 2 * metres * METRE,
    24 + ((rnd() - 0.5) * 2 * metres * METRE) / Math.cos(deg(60)),
  ]

/** Swinging on a rode: an arc of `metres` either side, with the heading `swingDeg` either side. */
const swing =
  (metres: number, periodS: number) =>
  (t: number): LatLngTuple => [
    60 + Math.cos((2 * Math.PI * t) / periodS) * metres * METRE * 0.2,
    24 + (Math.sin((2 * Math.PI * t) / periodS) * metres * METRE) / Math.cos(deg(60)),
  ]

describe('spread', () => {
  it('is the radius around the median holding 95 % of the positions', () => {
    const window = Array.from({ length: 100 }, (_, i) => ({ lat: 60 + (i < 95 ? 0 : 10 * METRE), lon: 24 }))
    expect(spread(window).r95).toBeCloseTo(0, 6)
    window[94] = { lat: 60 + 3 * METRE, lon: 24 }
    expect(spread(window).r95).toBeCloseTo(3, 1)
  })
})

describe('headingRange', () => {
  it('measures across north as the short way round', () => {
    expect(headingRange([deg(358), deg(1), deg(359), deg(2)])).toBeCloseTo(4, 6)
  })

  it('leaves out one stray value among many', () => {
    const headings = Array.from({ length: 120 }, (_, i) => deg(100 + (i % 3)))
    headings[50] = deg(200)
    expect(headingRange(headings)).toBeCloseTo(2, 6)
  })
})

describe('StationaryDetector', () => {
  it('takes a berth with a steady heading for still within ten minutes', () => {
    const still = feed(new StationaryDetector(2), {
      minutes: 15,
      at: jitter(1.2),
      heading: (_t, rnd) => 90 + (rnd() - 0.5) * 3,
    })
    expect(still[9 * 60]).toBe(false)
    expect(still.slice(11 * 60).every(Boolean)).toBe(true)
  })

  it('keeps a calm anchorage moving, though it swings only a few metres, because the heading turns', () => {
    const still = feed(new StationaryDetector(2), {
      minutes: 120,
      at: swing(1.5, 600),
      heading: (t) => 90 + 15 * Math.sin((2 * Math.PI * t) / 600),
    })
    expect(still.some(Boolean)).toBe(false)
  })

  it('needs an hour without a heading, and takes a berth for still then', () => {
    const still = feed(new StationaryDetector(2), { minutes: 70, at: jitter(1.2) })
    expect(still[55 * 60]).toBe(false)
    expect(still.slice(61 * 60).every(Boolean)).toBe(true)
  })

  it('keeps an anchorage beyond the noise moving without a heading', () => {
    const still = feed(new StationaryDetector(2), { minutes: 180, at: swing(6, 900) })
    expect(still.some(Boolean)).toBe(false)
  })

  it('falls back to the hour when a steady heading is reported only now and then', () => {
    const still = feed(new StationaryDetector(2), {
      minutes: 70,
      at: jitter(1.2),
      heading: (t) => (t % 60 < 10 ? 90 : undefined),
    })
    expect(still[30 * 60]).toBe(false)
    expect(still.slice(61 * 60).every(Boolean)).toBe(true)
  })

  it('keeps a vessel moving whose heading turns, however rarely it is reported', () => {
    const still = feed(new StationaryDetector(2), {
      minutes: 120,
      at: jitter(1.2),
      heading: (t) => (t % 60 < 10 ? 90 + 15 * Math.sin((2 * Math.PI * t) / 600) : undefined),
    })
    expect(still.some(Boolean)).toBe(false)
  })

  it('resumes at the first fix that moves away', () => {
    const detector = new StationaryDetector(2)
    feed(detector, { minutes: 12, at: jitter(1.2), heading: () => 90 })
    expect(detector.isStill).toBe(true)
    expect(detector.observe(12 * MINUTE + SECOND, [60 + 5 * METRE, 24], () => deg(90))).toBe(false)
    // A lone stray fix: back where it lay, it is still again at the next sample.
    expect(detector.observe(12 * MINUTE + 7 * SECOND, [60, 24], () => deg(90))).toBe(true)
  })

  it('records the departing fix though a window of tight fixes reads it as one stray value', () => {
    const detector = new StationaryDetector(2)
    const t0 = 0
    for (let s = 0; s < 12 * 60; s++) {
      detector.observe(t0 + s * SECOND, [60 + (s % 2 === 0 ? -0.5 : 0.5) * METRE, 24], () => deg(90))
    }
    expect(detector.isStill).toBe(true)
    // Lands on a new sample slot, so it is judged too.
    expect(detector.observe(12 * MINUTE + 5 * SECOND, [60 + 4.25 * METRE, 24], () => deg(90))).toBe(false)
  })

  it('stays moving while the fixes stay away', () => {
    const detector = new StationaryDetector(2)
    feed(detector, { minutes: 12, at: jitter(1.2), heading: () => 90 })
    for (let s = 1; s <= 60; s++) {
      expect(detector.observe(12 * MINUTE + s * SECOND, [60 + (4 + s * 0.5) * METRE, 24], () => deg(90))).toBe(false)
    }
  })

  it('is not still while a window is short of samples', () => {
    const detector = new StationaryDetector(2)
    // Two fixes an hour apart cover nothing between them.
    expect(detector.observe(0, [60, 24], () => undefined)).toBe(false)
    expect(detector.observe(POSITION_WINDOW_MS - SECOND, [60, 24], () => undefined)).toBe(false)
  })

  it('starts over when the clock goes back', () => {
    const detector = new StationaryDetector(2)
    feed(detector, { minutes: 12, at: jitter(1.2), heading: () => 90 })
    expect(detector.isStill).toBe(true)
    expect(detector.observe(0, [60, 24], () => deg(90))).toBe(false)
  })
})
