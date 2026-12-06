import { outsideSpans } from './recycleBin.js'
import { fillGaps, MIN_FILLED_GAP_MS } from './utils.js'
import { POSITION_WINDOW_MS, SAMPLE_MS, StationaryDetector } from './stationary.js'
import type { DeletedSpan, HistoryImportState, TimedPosition } from './types.js'

/**
 * A one-time import of the own vessel's track from a history provider into
 * the store's recording.
 *
 * Read day by day, from the first day the provider holds to the moment the
 * import was started, and written only where the recording has nothing for at
 * least {@link MIN_FILLED_GAP_MS}, as a GPX import of the own vessel is
 * (`fillGaps`): what the plugin recorded itself stays as it is, and the
 * provider fills the time it was not running. A deleted span stays deleted.
 *
 * Each day commits with the state that says it is done, so a stop or a
 * restart goes on with the next day. A day written twice writes nothing the
 * second time, since what the first wrote is then the recording.
 */

export interface HistoryImportDeps {
  /**
   * What history holds over `[from, to)`, in buckets of `seconds`, rejecting
   * when it cannot be read: an outage must not read as a day with nothing.
   */
  history: (from: number, to: number, seconds: number) => Promise<TimedPosition[]>
  /** What the recording holds over `[from, to]`. */
  stored: (from: number, to: number) => Promise<TimedPosition[]>
  /** The spans deleted from the recording. */
  deleted: () => Promise<DeletedSpan[]>
  /**
   * Write a day's runs into the recording together with the state they bring
   * it to, resolving to how many positions the import has filled: fewer than
   * the state says when the recording took a gap meanwhile. Positions before
   * `since` are what the import wrote the day before, and do not count
   * against the runs.
   */
  save: (state: HistoryImportState, runs: TimedPosition[][], since?: number) => Promise<number>
  /** Whether to stop before the next day, as the plugin does when it stops. */
  stopped: () => boolean
  /** Told of the state after each day. */
  progress?: (state: HistoryImportState) => void
  /**
   * The oldest time to import: the own vessel's retention deletes what lies
   * before it within the hour. The import starts at the day it falls in, and
   * skips ahead to it when it moved past the day the import is at.
   */
  keepFrom?: () => number
  /**
   * Leave out the time the own vessel's `navigation.state` history says it
   * was paused, as live recording does. Absent when nothing pauses.
   */
  pause?: PauseDeps
  now?: () => number
}

/** The own vessel's state in one bucket of history: the last it reported there. */
export interface TimedState {
  timestamp: number
  state: string
}

export interface PauseDeps {
  /**
   * The buckets of `seconds` over `[from, to)` in which history holds a
   * `navigation.state`, rejecting when it cannot be read.
   */
  states: (from: number, to: number, seconds: number) => Promise<TimedState[]>
  /** Whether live recording pauses in `state`. */
  pauses: (state: string) => boolean
  /**
   * Leave out, where history holds no state, the time the vessel lay still
   * within this many metres, as live recording does; see stationary.ts.
   */
  stationaryNoise?: number
}

export const DAY_MS = 24 * 60 * 60 * 1000

/** History read before a span to judge its first fixes on a whole window, with a slot to spare. */
const STATIONARY_LOOKBACK_MS = POSITION_WINDOW_MS + SAMPLE_MS

/**
 * The finest bucket the History API can ask for, in seconds: it takes whole
 * seconds. A provider that recorded more coarsely leaves the buckets between
 * its fixes empty.
 */
export const FINEST_SECONDS = 1

/**
 * The bucket a day is first read at, to find where it has positions.
 *
 * A provider fills every bucket of a range, empty ones with nulls (questdb's
 * `FILL(NULL)`), so a day read at a second is 86,400 rows whether it holds a
 * passage or nothing. Ten minutes makes that 144, and only the stretches with
 * positions are then read finely, one read each; stretches less than a probe
 * bucket apart are read as one.
 */
export const PROBE_SECONDS = 600

/**
 * The bucket the own vessel's `navigation.state` is read at. A passage that
 * leaves and returns within one bucket reads as never having left, so it is
 * kept short; a day of it is still only 1,440 rows, against the 86,400 a
 * moored day's positions would cost at a second.
 */
export const STATE_SECONDS = 60

/**
 * How many buckets the read that finds where history begins asks for: a
 * thousand over everything since the epoch are about three weeks each, which
 * only sets how many empty days the import starts with.
 */
export const START_PROBE_BUCKETS = 1000

/** Start of the UTC day `time` falls in. */
export const startOfDay = (time: number): number => time - (((time % DAY_MS) + DAY_MS) % DAY_MS)

/**
 * The stretches of `[from, to)` where `stored` has nothing for at least
 * `minGap`: the only time a day's import can fill, as `fillGaps` decides it.
 * `stored` must reach `minGap` past both ends, or a stretch beside a position
 * just outside would count as free.
 */
export function freeWindows(
  stored: readonly TimedPosition[],
  from: number,
  to: number,
  minGap: number,
): { from: number; to: number }[] {
  const times = stored.map(({ timestamp }) => timestamp).sort((a, b) => a - b)
  const windows: { from: number; to: number }[] = []
  let previous = -Infinity
  for (const time of [...times, Infinity]) {
    if (time - previous >= minGap) {
      const start = Math.max(previous, from)
      const end = Math.min(time, to)
      if (start < end) {
        windows.push({ from: start, to: end })
      }
    }
    previous = time
  }
  return windows
}

/**
 * The parts of `windows` a probe at `seconds` found positions in. A bucket
 * counts from one width before its time to one after, since providers
 * disagree on whether a bucket's time marks its start or its end.
 */
export function occupied(
  probe: readonly TimedPosition[],
  windows: readonly { from: number; to: number }[],
  seconds: number,
): { from: number; to: number }[] {
  const width = seconds * 1000
  const spans: { from: number; to: number }[] = []
  for (const { timestamp } of [...probe].sort((a, b) => a.timestamp - b.timestamp)) {
    const last = spans.at(-1)
    if (last && timestamp - width <= last.to) {
      last.to = Math.max(last.to, timestamp + width)
    } else {
      spans.push({ from: timestamp - width, to: timestamp + width })
    }
  }
  const result: { from: number; to: number }[] = []
  for (const window of windows) {
    for (const span of spans) {
      const start = Math.max(window.from, span.from)
      const end = Math.min(window.to, span.to)
      if (start < end) {
        result.push({ from: start, to: end })
      }
    }
  }
  return result
}

/**
 * The stretches of `[from, to)` in which the own vessel was in a state that
 * pauses recording, and the state in force at `to`.
 *
 * `rows` are the buckets of `seconds` that hold a state, each the last the
 * vessel reported there; buckets without one carry the state before them,
 * which is `carried` at the first. A stretch starts a bucket's width after
 * the bucket it turns paused in and ends a width before the one it turns
 * moving in, whichever end the provider stamps a bucket on, so a departure
 * or an arrival inside a bucket is read as moving.
 */
export function pausedSpans(
  rows: readonly TimedState[],
  from: number,
  to: number,
  seconds: number,
  carried: string | undefined,
  pauses: (state: string) => boolean,
): { spans: { from: number; to: number }[]; last: string | undefined } {
  const width = seconds * 1000
  const spans: { from: number; to: number }[] = []
  let last = carried
  let since = last !== undefined && pauses(last) ? from : undefined
  const close = (end: number) => {
    const start = Math.max(since!, from)
    const stop = Math.min(end, to)
    if (start < stop) {
      spans.push({ from: start, to: stop })
    }
    since = undefined
  }
  for (const { timestamp, state } of [...rows].sort((a, b) => a.timestamp - b.timestamp)) {
    if (pauses(state)) {
      since ??= timestamp + width
    } else if (since !== undefined) {
      close(timestamp - width)
    }
    last = state
  }
  if (since !== undefined) {
    close(to)
  }
  return { spans, last }
}

/** The parts of `windows` outside every one of `spans`, which must be sorted. */
export function outside(
  windows: readonly { from: number; to: number }[],
  spans: readonly { from: number; to: number }[],
): { from: number; to: number }[] {
  const result: { from: number; to: number }[] = []
  for (const window of windows) {
    let start = window.from
    for (const span of spans) {
      if (span.to <= start || span.from >= window.to) {
        continue
      }
      if (span.from > start) {
        result.push({ from: start, to: span.from })
      }
      start = Math.max(start, span.to)
    }
    if (start < window.to) {
      result.push({ from: start, to: window.to })
    }
  }
  return result
}

/**
 * The state the own vessel last reported before `before`, read in one coarse
 * bucket per {@link START_PROBE_BUCKETS}th of everything since the epoch, or
 * undefined when history holds none.
 *
 * From the epoch even with a retention set: the state in force at the cutoff
 * may have been reported long before it, and reading it brings in no
 * positions.
 */
export async function stateBefore(before: number, pause: PauseDeps): Promise<string | undefined> {
  if (before <= 0) {
    return undefined
  }
  const seconds = Math.max(FINEST_SECONDS, Math.ceil(before / 1000 / START_PROBE_BUCKETS))
  const rows = await pause.states(0, before, seconds)
  let latest: TimedState | undefined
  for (const row of rows) {
    if (latest === undefined || row.timestamp > latest.timestamp) {
      latest = row
    }
  }
  return latest?.state
}

/**
 * What a day knows of the vessel's state: what was in force where it starts,
 * with `known` false when nothing has been read yet and history must be
 * asked further back.
 */
export interface DayState {
  known: boolean
  state?: string
}

/**
 * The runs one day of history fills, `[from, to)`, and whether the stretch it
 * filled up to the day's end goes on into the next.
 *
 * The recording is read first, and history only where it leaves room: a day
 * the plugin recorded whole asks the provider nothing. The rest is probed
 * coarsely and read finely over the stretches that have positions.
 *
 * `inGap` says the day before ended inside a stretch it was filling. What
 * lies before `from` is then what the import wrote there, not the recording,
 * and counted as recorded it would leave the rest of that stretch, after
 * midnight, too short to fill.
 */
export async function importDay(
  from: number,
  to: number,
  deps: Pick<HistoryImportDeps, 'history' | 'stored' | 'deleted' | 'pause'>,
  inGap = false,
  dayState?: DayState,
): Promise<DayImport> {
  const around = await deps.stored(from - MIN_FILLED_GAP_MS, to + MIN_FILLED_GAP_MS)
  const stored = inGap ? around.filter(({ timestamp }) => timestamp >= from) : around
  const recordable = freeWindows(stored, from, to, MIN_FILLED_GAP_MS)
  if (recordable.length === 0) {
    return { runs: [], inGap: false, paused: 0, stationary: 0 }
  }
  const goesOn = recordable.at(-1)!.to === to
  const pause = deps.pause && (await pausedOver(from, to, deps.pause, dayState))
  const free = pause ? outside(recordable, pause.spans) : recordable
  const length = (windows: { from: number; to: number }[]) =>
    windows.reduce((sum, window) => sum + window.to - window.from, 0)
  const paused = length(recordable) - length(free)
  let still = 0
  const result = (runs: TimedPosition[][]): DayImport => ({
    runs,
    inGap: goesOn,
    paused,
    stationary: still,
    ...(pause ? { state: pause.state } : {}),
    ...(pause?.unreadable ? { stateUnreadable: true } : {}),
  })
  if (free.length === 0) {
    return result([])
  }
  const probe = await deps.history(free[0]!.from, free.at(-1)!.to, PROBE_SECONDS)
  const spans: { from: number; to: number }[] = []
  for (const span of occupied(probe, free, PROBE_SECONDS)) {
    const last = spans.at(-1)
    if (last && span.from - last.to < PROBE_SECONDS * 1000) {
      last.to = span.to
    } else {
      spans.push({ ...span })
    }
  }
  // Only where history holds no state at all: a state it could not read
  // may still be one, and imports the day whole.
  const noise = pause?.stateless ? deps.pause?.stationaryNoise : undefined
  let points: TimedPosition[] = []
  for (const span of spans) {
    const read = (await deps.history(span.from, span.to, FINEST_SECONDS)).filter(
      ({ timestamp }) => timestamp >= span.from && timestamp < span.to,
    )
    if (noise === undefined) {
      points.push(...read)
      continue
    }
    // Judged on the hour of history before the span as well, read again
    // rather than carried, so that a later import of the same day, whose
    // spans begin where this one stopped writing, judges each fix alike.
    const detector = new StationaryDetector(noise)
    const before = span.from - STATIONARY_LOOKBACK_MS
    const byTime = (a: TimedPosition, b: TimedPosition) => a.timestamp - b.timestamp
    for (const { timestamp, position } of (await deps.history(before, span.from, FINEST_SECONDS)).sort(byTime)) {
      if (timestamp >= before && timestamp < span.from) detector.observe(timestamp, position, () => undefined)
    }
    for (const point of read.sort(byTime)) {
      if (detector.observe(point.timestamp, point.position, () => undefined)) {
        still++
      } else {
        points.push(point)
      }
    }
  }
  // A read joined across a stretch shorter than a probe bucket can take in
  // a paused one between two free windows.
  if (pause) {
    points = outsideSpans(points, pause.spans)
  }
  // Asked after the provider, whose reads can take minutes: a span deleted
  // meanwhile stays deleted too.
  const visible = outsideSpans(points, await deps.deleted()).sort((a, b) => a.timestamp - b.timestamp)
  // With each bucket's width, by which the save finds a span deleted meanwhile.
  const runs = fillGaps([visible], stored, MIN_FILLED_GAP_MS).runs.map((run) =>
    run.map(({ position, timestamp, span }) =>
      span === undefined ? { position, timestamp } : { position, timestamp, span },
    ),
  )
  return result(runs)
}

/** One day's import: what it fills, and what it found of the vessel's state. */
export interface DayImport {
  runs: TimedPosition[][]
  inGap: boolean
  /** How long the day was left out as paused, in milliseconds. */
  paused: number
  /** How many positions the day left out because the vessel lay still. */
  stationary: number
  /** The state in force where the day ends, once the day read it. */
  state?: DayState
  /** Set when history could not answer for the state, and the day was imported whole. */
  stateUnreadable?: boolean
}

/**
 * The stretches of `[from, to)` paused by the vessel's state history.
 *
 * Read at {@link STATE_SECONDS}, from one bucket before the day so a bucket a
 * provider stamps on its end at midnight is not lost between two days. A
 * provider that cannot answer for the state, as one that keeps no strings,
 * pauses nothing: the import then goes on as if there were no state history,
 * and the positions are still read, so an outage still fails the day.
 */
async function pausedOver(
  from: number,
  to: number,
  pause: PauseDeps,
  dayState: DayState | undefined,
): Promise<{ spans: { from: number; to: number }[]; state?: DayState; unreadable?: true; stateless?: true }> {
  const before = from - STATE_SECONDS * 1000
  try {
    const carried = dayState?.known ? dayState.state : await stateBefore(before, pause)
    const rows = await pause.states(before, to, STATE_SECONDS)
    const { spans, last } = pausedSpans(rows, from, to, STATE_SECONDS, carried, pause.pauses)
    return {
      spans,
      state: { known: true, ...(last === undefined ? {} : { state: last }) },
      ...(carried === undefined && rows.length === 0 ? { stateless: true as const } : {}),
    }
  } catch {
    return { spans: [], unreadable: true }
  }
}

/**
 * Where history begins, or undefined when it holds nothing before `until`.
 *
 * Read once at a coarse bucket from the epoch, and moved back by one bucket
 * for a provider that stamps buckets on their end.
 */
export async function historyStart(
  until: number,
  history: HistoryImportDeps['history'],
  from = 0,
): Promise<number | undefined> {
  // A retention cutoff past the import's start leaves nothing to find.
  if (from >= until) {
    return undefined
  }
  const seconds = Math.max(FINEST_SECONDS, Math.ceil((until - from) / 1000 / START_PROBE_BUCKETS))
  const probe = await history(from, until, seconds)
  if (probe.length === 0) {
    return undefined
  }
  let earliest = Infinity
  for (const { timestamp } of probe) {
    earliest = Math.min(earliest, timestamp)
  }
  return Math.max(from, earliest - seconds * 1000)
}

/**
 * Go on with an import from where `state` left it, resolving to the state it
 * stopped in: finished, failed with `error` set, or stopped before a day.
 *
 * The state moves on only once what brings it there is written, so a write
 * that fails leaves its day to be done again.
 */
export async function runHistoryImport(
  state: HistoryImportState,
  deps: HistoryImportDeps,
): Promise<HistoryImportState> {
  const now = deps.now ?? Date.now
  const firstKept = (): number => {
    const from = deps.keepFrom?.() ?? Number.NEGATIVE_INFINITY
    return from === Number.NEGATIVE_INFINITY ? from : startOfDay(from)
  }
  // Cleared here rather than by the caller: whatever failed before is being
  // tried again.
  let current: HistoryImportState = { ...state }
  delete current.error
  const advance = async (next: HistoryImportState, runs: TimedPosition[][] = [], since?: number) => {
    current = { ...next, filled: await deps.save(next, runs, since) }
    deps.progress?.(current)
  }
  // Carried from one day to the next within a run only; a day that did not
  // read the state leaves the next to look back for it.
  let dayState: DayState = { known: false }
  try {
    if (current.nextDay === undefined) {
      // Not from the epoch with a retention set: what lies before its cutoff
      // is never imported, and a provider may refuse so long a range.
      // From the exact cutoff, so a cutoff later than the import's start on
      // the same day probes nothing; the day it starts at is still whole.
      const cutoff = deps.keepFrom?.() ?? Number.NEGATIVE_INFINITY
      const start = await historyStart(current.startedAt, deps.history, Math.max(0, cutoff))
      if (start === undefined) {
        await advance({ ...current, finishedAt: now() })
        return current
      }
      const firstDay = Math.max(startOfDay(start), firstKept())
      await advance({ ...current, firstDay, nextDay: firstDay })
    }
    while (current.nextDay! < current.startedAt) {
      if (deps.stopped()) {
        return current
      }
      if (current.nextDay! < firstKept()) {
        // A gap open at the end of a skipped day is not open at the next one.
        current = { ...current, nextDay: firstKept() }
        delete current.inGap
        dayState = { known: false }
        continue
      }
      const from = current.nextDay!
      const to = Math.min(from + DAY_MS, current.startedAt)
      const day = await importDay(from, to, deps, current.inGap === true, dayState)
      dayState = day.state ?? { known: false }
      // The day starts before the cutoff on the first day kept, and the
      // next prune would delete what lies before it.
      const keepFrom = deps.keepFrom?.() ?? Number.NEGATIVE_INFINITY
      if (keepFrom > from) {
        day.runs = day.runs
          .map((run) => run.filter(({ timestamp }) => timestamp >= keepFrom))
          .filter((run) => run.length > 0)
      }
      const next: HistoryImportState = {
        ...current,
        nextDay: to,
        filled: current.filled + day.runs.reduce((sum, run) => sum + run.length, 0),
        ...(day.paused > 0 || current.paused !== undefined ? { paused: (current.paused ?? 0) + day.paused } : {}),
        ...(day.stateUnreadable || current.stateUnreadable ? { stateUnreadable: true } : {}),
        ...(day.stationary > 0 || current.stationary !== undefined
          ? { stationary: (current.stationary ?? 0) + day.stationary }
          : {}),
      }
      delete next.inGap
      await advance(day.inGap ? { ...next, inGap: true } : next, day.runs, current.inGap === true ? from : undefined)
    }
    await advance({ ...current, finishedAt: now() })
    return current
  } catch (err) {
    const failed = { ...current, error: err instanceof Error ? err.message : String(err) }
    // The state as it stood is kept, so the next attempt goes on from the
    // day that failed. Saving it can fail as well, when the store is the
    // reason; the caller still hears why.
    await deps.save(failed, []).catch(() => {})
    deps.progress?.(failed)
    return failed
  }
}

/** What the plugin status says of an import: while it runs, or once it failed. */
export function importStatus(state: HistoryImportState, running: boolean): string | undefined {
  if (!running) {
    if (state.error !== undefined) {
      return `History import stopped: ${state.error}. Resume it in the Tracks webapp.`
    }
    // Said until the plugin restarts: the import may finish between two
    // looks at the status, and pause states left unapplied are worth knowing.
    return state.finishedAt !== undefined && state.stateUnreadable
      ? 'History import finished, but navigation.state could not be read from history, so paused time was imported too'
      : undefined
  }
  if (state.firstDay === undefined || state.nextDay === undefined) {
    return 'Importing history: finding where it begins'
  }
  const share = Math.floor((100 * (state.nextDay - state.firstDay)) / Math.max(1, state.startedAt - state.firstDay))
  const day = new Date(state.nextDay).toISOString().slice(0, 10)
  const paused =
    state.paused === undefined
      ? ''
      : `, ${(state.paused / DAY_MS).toFixed(1)} days left out as paused by navigation.state`
  const still = state.stationary === undefined ? '' : `, ${state.stationary} positions left out as lying still`
  const unreadable = state.stateUnreadable
    ? '. navigation.state could not be read from history, so paused time is imported too'
    : ''
  return `Importing history: ${share}% done, up to ${day}, ${state.filled} positions filled${paused}${still}${unreadable}`
}
