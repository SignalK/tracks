import type { LatLngTuple } from './types.js'

/**
 * Tells a vessel lying still in a berth from one swinging at anchor, from its
 * positions and, where it has one, its heading, for a vessel that reports no
 * `navigation.state`.
 *
 * Measured on a month of one boat's 1 Hz data (141 h in a berth, 387 h at
 * anchor, 70 h under way): over ten minutes a berth's positions and a calm
 * anchorage's overlap, but the heading does not, moving 1.3-4.5 degrees in a
 * berth and 12-59 at anchor. Without a heading, an hour of positions
 * separates the two: at most 1.94 m in a berth, at least 3.05 m at anchor.
 * Straightness, step lengths and reversals were left out, since they depend
 * on the spacing of the fixes and still overlapped.
 */

export const DEFAULT_STATIONARY_NOISE_METRES = 2

/** Spacing of the samples judged; radius and heading spread hardly depend on it. */
export const SAMPLE_MS = 5_000
export const HEADING_WINDOW_MS = 10 * 60_000
export const POSITION_WINDOW_MS = 60 * 60_000
/** The heading spread, in degrees, below which a vessel counts as still. */
export const MAX_HEADING_RANGE_DEG = 5
/** A heading older than this when a position is sampled is not the vessel's heading then. */
export const HEADING_FRESH_MS = 10_000
/** A fix this many noise limits from where the vessel lay ends being still at once. */
const LEAVE_FACTOR = 2
/** Share of the samples left out at each end of the heading spread, so one stray value does not count. */
const HEADING_TRIM = 0.025
/** A window counts only when at least this share of its samples is there. */
const MIN_COVERAGE = 0.5
const METRES_PER_DEGREE = 111_320

interface Sample {
  time: number
  lat: number
  lon: number
  /** Radians, or undefined when no fresh heading was known. */
  heading: number | undefined
}

export class StationaryDetector {
  private readonly samples: Sample[] = []
  private still = false
  private centre: LatLngTuple | undefined

  constructor(readonly noise: number = DEFAULT_STATIONARY_NOISE_METRES) {}

  /**
   * Feed one fix at `time` (ms), and tell whether the vessel lies still.
   *
   * `heading` is asked only when a sample is taken, so a reader of the data
   * model runs every few seconds rather than per fix.
   */
  observe(time: number, position: LatLngTuple, heading: () => number | undefined): boolean {
    const last = this.samples.at(-1)
    if (last !== undefined && time < last.time) {
      // A clock that went back leaves windows that cannot be judged.
      this.reset()
    }
    const left = this.still && this.centre !== undefined && distance(this.centre, position) > LEAVE_FACTOR * this.noise
    if (left) {
      this.still = false
    }
    // Sampled on whole slots of time rather than from the last sample, so
    // the same fixes give the same samples whichever fix a read began with:
    // a repeated history import then judges every fix as the first did.
    const latest = this.samples.at(-1)
    if (latest === undefined || Math.floor(time / SAMPLE_MS) !== Math.floor(latest.time / SAMPLE_MS)) {
      this.samples.push({ time, lat: position[0], lon: position[1], heading: heading() })
      while (this.samples.length > 0 && this.samples[0]!.time <= time - POSITION_WINDOW_MS) {
        this.samples.shift()
      }
      this.judge(time)
    }
    // The departing fix itself is recorded, though judged among the last
    // hour's it can read as one stray value.
    return left ? false : this.still
  }

  get isStill(): boolean {
    return this.still
  }

  reset(): void {
    this.samples.length = 0
    this.still = false
    this.centre = undefined
  }

  private judge(now: number): void {
    const recent = covering(this.samples, now, HEADING_WINDOW_MS)
    if (recent !== undefined) {
      const headings = recent.flatMap((s) => (s.heading === undefined ? [] : [s.heading]))
      const steady = headingRange(headings) < MAX_HEADING_RANGE_DEG
      // A heading that turns rules out lying still however few were
      // reported; one that holds decides only when reported throughout most
      // of the window, and the hour of positions decides otherwise.
      if (!steady || headings.length >= (MIN_COVERAGE * HEADING_WINDOW_MS) / SAMPLE_MS) {
        this.settle(recent, steady)
        return
      }
    }
    const hour = covering(this.samples, now, POSITION_WINDOW_MS)
    if (hour !== undefined) {
      this.settle(hour, true)
      return
    }
    this.still = false
  }

  private settle(window: Sample[], headingStill: boolean): void {
    const { centre, r95 } = spread(window)
    // The latest sample too, or the fix that just ended being still, one in
    // twenty of the window, would not count against it.
    const latest = window.at(-1)!
    this.still =
      headingStill && r95 < this.noise && distance(centre, [latest.lat, latest.lon]) <= LEAVE_FACTOR * this.noise
    this.centre = centre
  }
}

/** The samples of the last `span` before `now`, or undefined when too few of them are there. */
function covering(samples: Sample[], now: number, span: number): Sample[] | undefined {
  const from = now - span
  const window = samples.filter((s) => s.time > from)
  const first = window[0]
  if (first === undefined || first.time > from + 2 * SAMPLE_MS) return undefined
  return window.length >= (MIN_COVERAGE * span) / SAMPLE_MS ? window : undefined
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

function distance(a: LatLngTuple, b: LatLngTuple): number {
  const north = (b[0] - a[0]) * METRES_PER_DEGREE
  const east = (b[1] - a[1]) * METRES_PER_DEGREE * Math.cos((a[0] * Math.PI) / 180)
  return Math.hypot(north, east)
}

/** The window's median position, and the radius around it that holds 95 % of the samples. */
export function spread(window: { lat: number; lon: number }[]): { centre: LatLngTuple; r95: number } {
  const centre: LatLngTuple = [median(window.map((s) => s.lat)), median(window.map((s) => s.lon))]
  const radii = window.map((s) => distance(centre, [s.lat, s.lon])).sort((a, b) => a - b)
  return { centre, r95: radii[Math.min(radii.length - 1, Math.ceil(0.95 * radii.length) - 1)] ?? 0 }
}

/**
 * The range, in degrees, of headings in radians once the outer
 * {@link HEADING_TRIM} at each end is left out, measured around their
 * circular mean so a heading through north does not read as a full turn.
 */
export function headingRange(headings: number[]): number {
  const mean = Math.atan2(
    headings.reduce((sum, h) => sum + Math.sin(h), 0),
    headings.reduce((sum, h) => sum + Math.cos(h), 0),
  )
  const offsets = headings.map((h) => Math.atan2(Math.sin(h - mean), Math.cos(h - mean))).sort((a, b) => a - b)
  const trim = Math.floor(offsets.length * HEADING_TRIM)
  const kept = offsets.slice(trim, offsets.length - trim)
  if (kept.length === 0) return 0
  return ((kept.at(-1)! - kept[0]!) * 180) / Math.PI
}
