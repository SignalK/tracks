import { createReadStream, lstatSync, readlinkSync, realpathSync } from 'node:fs'
import type { Stats } from 'node:fs'
import type { ReadStream } from 'node:fs'
import { chmod, mkdir, open, realpath, rm, stat, statfs } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Readable } from 'node:stream'
import * as sqlite from 'node:sqlite'

/** The PropertyValue signalk-backup reads exports from, in process; see its docs/export-offers.md. */
export const BACKUP_EXPORT_PROPERTY = 'signalk-backup:exporters'

export const BACKUP_FILE = 'tracks.db'

/**
 * A folder only Tracks uses, in its data folder: the copy holds the whole history, so it is kept from
 * other users (0700, 0600), away from the user's files, and on the database's disk rather than in a
 * RAM-backed /tmp. A crash's leftover is replaced by the next export and deleted by a reset.
 */
export const COPY_DIR = 'backup-export'
const DIR_MODE = 0o700
const COPY_MODE = 0o600

function copyPath(dataDir: string): string {
  return join(dataDir, COPY_DIR, BACKUP_FILE)
}

/** Free space a copy must leave beside the database, so recording goes on: the larger of the two. */
const HEADROOM_BYTES = 512 * 1024 * 1024
const HEADROOM_SHARE = 0.05

/**
 * Pages per backup step: the largest Node accepts, so one step copies the whole
 * file and writes made meanwhile on the store's connection cannot restart it.
 */
const ALL_PAGES = 2_147_483_647
/** How long a delete waits for an export to remove its copy before it refuses, recording still on. */
export const EXPORT_END_WAIT_MS = 30_000

export interface ExportRequestOptions {
  signal: AbortSignal
}

export interface BackupExportOffer {
  apiVersion: 1
  pluginId: string
  getJson: (path: readonly string[], options: ExportRequestOptions) => Promise<unknown>
  getStream: (path: readonly string[], options: ExportRequestOptions) => Promise<Readable>
}

export interface BackupExport {
  offer: BackupExportOffer
  /** Ends a running export, on a stop or a reset, and waits until its copy is gone; a copy admitted before it is refused. */
  /**
   * Answers whether the export has let go of its copy's name: false with `limit`, when that many
   * milliseconds passed first. The export ends either way. A copy it could not remove is left to the
   * next export's or delete's checks, which never take the database for it.
   */
  end: (limit?: number) => Promise<boolean>
  /** Whether an export is being prepared, which a stop would have to wait out: SQLite's copy of the whole database included. */
  preparing: () => boolean
}

export interface BackupExportDeps {
  statfs?: (dir: string) => Promise<{ bavail: number; blocks: number; bsize: number }>
  warn?: (msg: string) => void
  /** Milliseconds the disk has to answer the checks and the claim before the copy, `SPACE_CHECK_LIMIT_MS` by default. */
  checkWithin?: number
}

/** How long the folder and free space checks and the claim of the copy's name may take before an export gives up. */
export const SPACE_CHECK_LIMIT_MS = 30_000

// Whether `work` settled, rethrowing its failure, before `ms` passed or `signal` aborted.
async function settlesFirst(work: Promise<void>, ms: number, signal: AbortSignal): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  let onAbort = (): void => undefined
  const gaveUp = new Promise<false>((resolve) => {
    onAbort = () => {
      resolve(false)
    }
    timer = setTimeout(onAbort, ms)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
  try {
    return await Promise.race([work.then(() => true), gaveUp])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  }
}

// Settles with `promise`, or with `late` once `ms` have passed; what `promise` does later is left to it.
async function within<T>(promise: Promise<T>, ms: number, late: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timedOut = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      resolve(late)
    }, ms)
  })
  try {
    return await Promise.race([promise, timedOut])
  } finally {
    clearTimeout(timer)
  }
}

// Absent before Node 22.16.
const backup = (sqlite as Partial<typeof sqlite>).backup

function unknownPath(path: readonly string[]): Error {
  return new Error(`unknown export path: ${path.join('/')}`)
}

async function sizeOf(file: string): Promise<number> {
  return stat(file).then(
    ({ size }) => size,
    () => 0,
  )
}

async function assertRoomFor(
  dir: string,
  bytes: number,
  freeSpace: NonNullable<BackupExportDeps['statfs']>,
): Promise<void> {
  const { bavail, blocks, bsize } = await freeSpace(dir)
  const headroom = Math.max(HEADROOM_BYTES, blocks * bsize * HEADROOM_SHARE)
  const short = bytes + headroom - bavail * bsize
  if (short > 0) {
    throw new Error(
      `not enough free disk space beside tracks.db for the export copy: ${Math.ceil(short / 1_048_576)} MB more are needed`,
    )
  }
}

function lstatIfThere(path: string): Stats | undefined {
  try {
    return lstatSync(path)
  } catch (err) {
    // Any other error leaves open whether a copy, and the history in it, is there.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }
}

/**
 * As SQLite sees the path, the same way the reset follows links to the database. Only where
 * `missing` allows is a path that is not there taken as written: any other error, or an export's
 * database whose link went while it was open, could hide where a live database is.
 */
function resolved(path: string, missing: Missing): string {
  try {
    return realpathSync.native(path)
  } catch (err) {
    if (missing === 'asWritten' && (err as NodeJS.ErrnoException).code === 'ENOENT') return resolve(path)
    throw err
  }
}

type Missing = 'asWritten' | 'refuse'

function databaseInside(dir: string, database: string, missing: Missing): boolean {
  const rel = relative(resolved(dir, missing), resolved(database, missing))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

// As many links as Linux follows before it gives up with ELOOP.
const MAX_LINKS = 40

// A folder's path with every link followed, as far as the folders along it exist.
function canonicalDir(dir: string): string {
  try {
    return realpathSync.native(dir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(dir) === dir) throw err
    return join(canonicalDir(dirname(dir)), basename(dir))
  }
}

// The file SQLite opens or creates for `path`: links followed, a missing last one included.
function opensAt(path: string): string {
  let at = resolve(path)
  for (let hops = 0; lstatIfThere(at)?.isSymbolicLink() === true; hops++) {
    if (hops === MAX_LINKS) throw new Error(`${path} leads through too many links`)
    at = resolve(dirname(at), readlinkSync(at))
  }
  return join(canonicalDir(dirname(at)), basename(at))
}

/**
 * Whether opening the database would open or create the export's own copy, which that export removes
 * when it ends: Tracks never records there. The copy's name is taken as it is, never followed, since
 * an export never writes through a link there.
 */
export function isExportCopy(dataDir: string, database: string): boolean {
  return opensAt(database) === join(canonicalDir(join(dataDir, COPY_DIR)), BACKUP_FILE)
}

/**
 * The copy a crashed export left, to be removed before a new one or a reset: only the plain file of
 * the copy's own name, only in a real folder of the export's own, and never the database itself.
 * A hard link to the database there goes too, which only drops that second name.
 */
export function staleCopy(dataDir: string, database: string, missing: Missing = 'asWritten'): string | undefined {
  const dir = join(dataDir, COPY_DIR)
  if (!lstatIfThere(dir)?.isDirectory()) return undefined
  const copy = join(dir, BACKUP_FILE)
  if (!lstatIfThere(copy)?.isFile()) return undefined
  return resolved(copy, missing) === resolved(database, missing) ? undefined : copy
}

// Created exclusively, in a real folder of the export's own, so nothing at the name is ever written through.
async function claim(copy: string, database: string, stillWanted: () => void): Promise<void> {
  const dir = dirname(copy)
  await mkdir(dir, { recursive: true, mode: DIR_MODE })
  if (!lstatIfThere(dir)?.isDirectory()) {
    throw new Error(`${dir} is not a folder of the backup export's own, so nothing is exported`)
  }
  // A recording database is always there, so one that cannot be found exports nothing and removes nothing.
  if (databaseInside(dir, database, 'refuse')) {
    throw new Error(`tracks.db lies in ${dir}, which belongs to the backup export, so nothing is exported`)
  }
  await chmod(dir, DIR_MODE)
  const stale = staleCopy(dirname(dir), database, 'refuse')
  // Not even a leftover goes for an export that was stopped or cancelled meanwhile.
  stillWanted()
  if (stale) await rm(stale)
  try {
    await (await open(copy, 'wx', COPY_MODE)).close()
  } catch (err) {
    throw new Error(`${copy} is not a backup export copy, so it is left alone and nothing is exported`, {
      cause: err,
    })
  }
}

// Not awaited by a stop; a copy left behind is reported, and the next export or a delete removes it.
async function removeCopy(file: string, warn: (msg: string) => void): Promise<void> {
  await rm(file, { force: true }).catch((err: unknown) => {
    warn(`Could not remove the backup export copy ${file}: ${err instanceof Error ? err.message : String(err)}`)
  })
}

/**
 * Offers tracks.db to signalk-backup as one file, `files/tracks.db`: a copy
 * made with SQLite's backup API on a connection of its own, so it holds what
 * the write-ahead log holds too and recording goes on while it is made.
 * Undefined where Node has no backup API.
 *
 * `database` names the file while tracks are recorded, and nothing otherwise,
 * so a stopped plugin fails the export rather than offering nothing, which
 * would let signalk-backup drop the copy it already has.
 */
export function backupExportOffer(
  pluginId: string,
  database: () => string | undefined,
  { statfs: freeSpace = statfs, warn = () => undefined, checkWithin = SPACE_CHECK_LIMIT_MS }: BackupExportDeps = {},
): BackupExport | undefined {
  if (!backup) return undefined
  let copying = false
  // A free space check that has not answered: a disk that stalls holds one check, never one per request.
  let checkPending = false
  let preparing = false
  let generation = 0
  let stream: ReadStream | undefined
  let running: Promise<void> = Promise.resolve()

  const recording = (): string => {
    const file = database()
    if (file === undefined) throw new Error('tracks are not being recorded')
    return file
  }

  const offer: BackupExportOffer = {
    apiVersion: 1,
    pluginId,
    getJson: async (path) => {
      if (path.length !== 1 || path[0] !== 'files') throw unknownPath(path)
      const file = recording()
      return { files: [{ name: BACKUP_FILE, bytes: await estimate(file) }] }
    },
    getStream: async (path, { signal }) => {
      if (path.length !== 2 || path[0] !== 'files' || path[1] !== BACKUP_FILE) throw unknownPath(path)
      const file = recording()
      if (copying) throw new Error('a backup export of tracks.db is already running')
      if (checkPending) throw new Error('the disk has not answered the last free space check, so nothing is exported')
      signal.throwIfAborted()
      copying = true
      preparing = true
      const started = generation
      const copy = copyPath(dirname(file))
      let release = (): void => undefined
      running = new Promise((resolve) => {
        release = resolve
      })
      // Only the file this request created is removed: whatever else is at the name is left alone.
      let created = false
      const done = async (): Promise<void> => {
        if (created) await removeCopy(copy, warn)
        stream = undefined
        copying = false
        preparing = false
        release()
      }
      // Set once the export stopped waiting for its preparation, which then does nothing more at the name.
      let abandoned = false
      // Set once the claim may remove or create a file at the name: from then on the name stays held until it settles.
      let committed = false
      const stillCurrent = (): void => {
        if (abandoned) throw new Error('the backup export gave up waiting for the disk')
        if (generation !== started) throw new Error('tracks stopped recording')
        signal.throwIfAborted()
      }
      const stillWanted = (): void => {
        stillCurrent()
        committed = true
      }
      // Before anything at the copy's name is removed or made, measured where the copy goes, which may be a disk of
      // its own.
      const prepared = (async () => {
        checkPending = true
        try {
          await mkdir(dirname(copy), { recursive: true, mode: DIR_MODE })
          await assertRoomFor(dirname(copy), await estimate(file), freeSpace)
        } finally {
          checkPending = false
        }
        // Nothing more on the disk for an export that no longer waits for this.
        stillCurrent()
        await claim(copy, file, stillWanted)
        created = true
      })()
      try {
        if (!(await settlesFirst(prepared, checkWithin, signal))) {
          abandoned = true
          if (committed) {
            preparing = false
            prepared.then(done, done)
          } else {
            // Nothing at the name yet, and nothing will be: the slot goes now, the pending check is only waited out.
            prepared.catch(() => undefined)
            await done()
          }
          signal.throwIfAborted()
          throw new Error('the disk did not answer in time, so nothing is exported')
        }
      } catch (err) {
        if (!abandoned) await done()
        throw err
      }
      try {
        // Rechecked last, right before SQLite opens: every step above may have waited.
        if (generation !== started) throw new Error('tracks stopped recording')
        signal.throwIfAborted()
        // Read only, so an export can never create or change the database.
        const source = new sqlite.DatabaseSync(file, { readOnly: true })
        try {
          await backup(source, copy, { rate: ALL_PAGES })
        } finally {
          source.close()
        }
        signal.throwIfAborted()
        if (generation !== started) throw new Error('tracks stopped recording')
      } catch (err) {
        await done()
        throw err
      }
      stream = createReadStream(copy, { signal })
      stream.once('close', () => void done())
      preparing = false
      return stream
    },
  }

  return {
    offer,
    end: async (limit = Infinity) => {
      generation++
      stream?.destroy(new Error('tracks stopped recording'))
      const ended = running.then(() => true)
      return limit === Infinity ? ended : within(ended, limit, false)
    },
    preparing: () => preparing,
  }
}

// An upper bound on the copy, which both sides check against their free disk space.
async function estimate(file: string): Promise<number> {
  // SQLite keeps the -wal beside the file a link points to, and on Windows beside the link.
  const target = await realpath(file).catch(() => file)
  let bytes = await sizeOf(file)
  for (const base of new Set([file, target])) bytes += await sizeOf(`${base}-wal`)
  return bytes
}
