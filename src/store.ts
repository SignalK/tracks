import type {
  BinEntry,
  Context,
  Debug,
  GpxUploadState,
  HistoryImportState,
  ImportedTrack,
  StoredImport,
  ImportFilter,
  LatLngTuple,
  RecordedSpan,
  RestoreResult,
  TimedPosition,
  TimedTrackCollection,
  TimeExtent,
  TimeWindow,
  TrackCollection,
  TrackParams,
  TrackSummary,
  UploadPart,
} from './types.js'
import type { TrackQuery } from './timeWindow.js'

/**
 * A track store: somewhere positions are accumulated and queried back.
 *
 * The in-memory `Tracks` accumulator is one implementation; a persistent store
 * is another. The interface is deliberately the surface the plugin already
 * calls in `index.ts` and nothing more, so that adding an implementation cannot
 * quietly widen what a store is expected to do.
 *
 * `getAllTracks` and `getFilteredTracks` are derived operations, and they are
 * on the interface deliberately: filtering is a predicate over whole tracks,
 * which the in-memory implementation applies in JS and a database
 * implementation will want to push into the query. A store that can filter in
 * SQL must be allowed to, rather than being forced to materialise every track
 * so a caller can filter it afterwards.
 */
export interface TrackStore {
  /**
   * Record a position for a context. `timestamp` defaults to now.
   *
   * `resolution` records this position at that spacing instead of the
   * store's own, finer or coarser: the own vessel at anchor, say, whose swing
   * is the detail worth keeping. A store that keeps detail finer than its own
   * resolution thins it back to that resolution once it is old.
   */
  newPosition(context: Context, position: LatLngTuple, timestamp?: number, resolution?: number): void

  /**
   * Seed a context's track, replacing whatever it held.
   *
   * A test helper: it is how a known track is installed without going through
   * the position bus, which throttles on write. `timestamps` is positional
   * against `track`; points without one are dated to the start of time so a
   * time-window query treats them as older than anything live.
   */
  initialTrack(context: Context, track: LatLngTuple[], timestamps?: number[]): void

  /**
   * Positions for a context, oldest first, optionally narrowed to a window.
   *
   * Rejects with `UnknownContextError` when the context is unknown; the route
   * handlers turn that into a 404, and any other rejection into a 500.
   * Resolving with `[]` would be indistinguishable from a vessel that is known
   * but has not moved.
   */
  get(context: Context, window?: TimeWindow): Promise<LatLngTuple[]>

  /** As `get`, but keeping the timestamp of each point. */
  getTimed(context: Context, window?: TimeWindow): Promise<TimedPosition[]>

  /** Every known context and its track, thinned to `query.resolution`. */
  getAllTracks(query?: TrackQuery): Promise<{ context: string; track: LatLngTuple[] }[]>

  /** As `getFilteredTracks`, but keeping the timestamp of each point. */
  getFilteredTimedTracks(
    params: TrackParams,
    selfPosition?: LatLngTuple,
    debug?: Debug,
    query?: TrackQuery,
  ): Promise<TimedTrackCollection>

  /**
   * As `getFilteredTimedTracks`, segmented at `segmentGap`, as each vessel's
   * JSON `"coordinates":…,"times":…` members (`timedTracksJson`). A store
   * without it is answered from `getFilteredTimedTracks` on the caller's
   * thread.
   */
  getFilteredTimedTracksJson?(
    params: TrackParams,
    selfPosition: LatLngTuple | undefined,
    debug: Debug | undefined,
    query: TrackQuery | undefined,
    segmentGap: number,
  ): Promise<Record<string, Uint8Array>>

  /**
   * Tracks whose *last* position matches a spatial predicate.
   *
   * Matching on the last position rather than any position is what makes this
   * "vessels currently near here" rather than "vessels that ever passed here".
   */
  getFilteredTracks(
    params: TrackParams,
    selfPosition?: LatLngTuple,
    debug?: Debug,
    query?: TrackQuery,
  ): Promise<TrackCollection>

  /**
   * Remember the name a context is currently known by.
   *
   * Names are resolved live from the server's data model on every request,
   * because an AIS static report can arrive long after the first position. But
   * the model is empty after a restart, so a track recorded for months would
   * show as a bare MMSI until the vessel next transmits — and never again for
   * one that has since left. Storing what was known closes that gap.
   *
   * `timestamp` dates the observation so a later report replaces an earlier
   * one rather than the first sighting winning forever.
   */
  recordName(context: Context, name: string, timestamp?: number): void

  /** The last name stored for a context, or undefined if none ever was. */
  nameFor(context: Context): string | undefined

  /**
   * Drop positions older than `maxAge` ms from every context except `keep`,
   * including a context that is still reporting, or a vessel that never
   * leaves receiver range grows without bound. A context left with no
   * positions is dropped. A store that keeps a fixed number of positions per
   * context is bounded already and may only drop whole idle contexts.
   *
   * `keep` is never pruned however long it has been idle. The own vessel's
   * track is the one a user came for — it has to survive a winter on a
   * mooring, a passage with the server off, and any gap in reception. Other
   * vessels age out: a harbour puts hundreds of AIS targets past a receiver in
   * a day, and keeping every one of them forever is not what anybody asked for.
   *
   * An implementation must also apply whatever row-level retention it was
   * configured with, scoped to `keep`. The two are separate: one ages out
   * other vessels, the other trims old points from the vessel a
   * user is actually recording, and neither may switch the other off.
   *
   * `Infinity` ages nothing out, which is how a caller asks for the retention
   * pass alone. A negative `maxAge` puts the cutoff in the future and so drops
   * every context — the tests use `-1` for exactly that; the plugin's schema
   * keeps it out of a real configuration.
   */
  prune(maxAge: number, keep?: Context): void

  /**
   * Housekeeping between reads: work through what a store keeps so that a
   * read at a tolerance can skip what simplifying drops, a bounded amount per
   * call. The plugin calls it on a timer; it is no part of the Track API.
   * Optional: a store without it reads every position, and the caller
   * simplifies them all.
   *
   * Answers whether the call left work for another, so the plugin can come
   * back sooner while there is a backlog.
   */
  refineLevels?(): boolean | Promise<boolean>

  /**
   * Each context's track in a window as a listing describes it, without its
   * points: those of `contexts` the store holds, or every one. Optional: a
   * caller without it reads the points and summarises them itself.
   */
  summarize?(contexts: Context[] | undefined, window?: TimeWindow): TrackSummary[] | Promise<TrackSummary[]>

  /**
   * The times of a context's first and last position in `window`, or undefined
   * when it has none there, without reading the ones between; rejects with
   * `UnknownContextError` for a context the store does not know, as
   * `getTimed()` does. Optional: a caller
   * without it reads the window in one piece.
   */
  timeExtent?(context: Context, window?: TimeWindow): Promise<TimeExtent | undefined>

  /**
   * How many positions the read of `query` returns for each context, the
   * one `getFilteredTimedTracks()` makes without a box, or for named
   * contexts with a box but no `clip`: its window, at its tolerance,
   * thinned to its resolution. Each is counted only up to
   * `limit`, for those of `contexts` the store holds, or every one. A store
   * that keeps no significance levels reads every position whatever the
   * tolerance, and counts them so. Optional: a caller without it cannot tell
   * a track too large to answer before reading it.
   */
  countTimed?(
    contexts: Context[] | undefined,
    query: TrackQuery,
    limit: number,
  ): Record<Context, number> | Promise<Record<Context, number>>

  /**
   * Keep a track a client imported. Optional: a store that only records what
   * it observes leaves the four import methods out, and the Track API then
   * answers that storing tracks is not supported.
   *
   * Resolves once the track is durably stored, unlike the recording writes
   * above: the caller hands its id to a client, which must be able to read it
   * back at once.
   */
  storeImport?(track: ImportedTrack): void | Promise<void>

  getImport?(id: string): StoredImport | undefined | Promise<StoredImport | undefined>

  findImports?(filter?: ImportFilter): StoredImport[] | Promise<StoredImport[]>

  /**
   * The recycle bin. Optional like the import methods: a store without it
   * cannot delete. A delete moves rows into the bin rather than removing them,
   * and each of these resolves once committed, like `storeImport`.
   *
   * `binRecorded` moves a vessel's positions recorded within `[from, to]`,
   * those dated after `deletedAt` included, and deletes the span up to
   * `deletedAt` at most;
   * `binImport` moves an imported track, or only its points within a span.
   */
  binRecorded?(
    context: Context,
    from: number | undefined,
    to: number,
    deletedAt: number,
    keepEmpty: boolean,
  ): { id?: number; known: boolean } | Promise<{ id?: number; known: boolean }>
  /**
   * Write a track imported for a vessel into its recording, binning what was
   * recorded over the same time; resolves to the bin entries made.
   */
  recordTrack?(
    context: Context,
    segments: TimedPosition[][],
    deletedAt: number,
    keepEmpty: boolean,
  ): number[] | Promise<number[]>
  /**
   * Write a track imported for a vessel into its recording where it has
   * nothing, binning nothing; resolves to how many points were left out.
   */
  fillTrack?(context: Context, runs: TimedPosition[][]): number | Promise<number>
  binImport?(
    importId: string,
    span: { from?: number; to?: number } | undefined,
    deletedAt: number,
  ): number | undefined | Promise<number | undefined>
  restoreFromBin?(id: number): RestoreResult | Promise<RestoreResult>
  /** Purge an entry now, resolving whether it was in the bin. */
  purgeFromBin?(id: number): boolean | Promise<boolean>
  binEntries?(): BinEntry[] | Promise<BinEntry[]>
  /** Every deleted span of a recorded track, purged or not: what a history import must leave out. */
  deletedSpans?(): RecordedSpan[] | Promise<RecordedSpan[]>

  /**
   * The import of a vessel's track from a history provider: how far it got,
   * and the write of each day it fills with the state that day brings it to,
   * resolving once committed to how many positions it has filled. Optional
   * like the import methods. Positions before `since` do not count against
   * the runs: the import wrote them, the day before, in the stretch it goes
   * on filling.
   */
  historyImport?(context: Context): HistoryImportState | undefined | Promise<HistoryImportState | undefined>
  saveHistoryImport?(state: HistoryImportState, runs: TimedPosition[][], since?: number): number | Promise<number>

  /**
   * A GPX file uploaded in slices into the own vessel's recording: the last
   * one, as its last write left it, and the write of each slice's points with
   * the state it brings the upload to, resolving once committed to that state
   * with what was written counted in. Optional like the import methods.
   */
  gpxUpload?(): GpxUploadState | undefined | Promise<GpxUploadState | undefined>
  saveGpxUpload?(state: GpxUploadState, parts: UploadPart[]): GpxUploadState | Promise<GpxUploadState>

  /**
   * Release any resources held by the store.
   *
   * A no-op for the in-memory implementation, which is why it is optional; a
   * store holding file handles must implement it and the plugin calls it from
   * `stop()`.
   */
  close?(): void | Promise<void>
}
