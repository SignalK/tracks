import { createReadStream, lstatSync, statSync } from 'node:fs'
import type { ReadStream } from 'node:fs'
import { open, realpath, rm, stat, statfs } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Readable } from 'node:stream'
import * as sqlite from 'node:sqlite'

/** The PropertyValue signalk-backup reads exports from, in process; see its docs/export-offers.md. */
export const BACKUP_EXPORT_PROPERTY = 'signalk-backup:exporters'

export const BACKUP_FILE = 'tracks.db'

/** Beside the database, so the copy never fills a RAM-backed /tmp; replaced by the next export after a crash. */
export const COPY_NAME = 'tracks.db.backup-export'

/** Free space a copy must leave beside the database, so recording goes on: the larger of the two. */
const HEADROOM_BYTES = 512 * 1024 * 1024
const HEADROOM_SHARE = 0.05

/**
 * Pages per backup step: the largest Node accepts, so one step copies the whole
 * file and writes made meanwhile on the store's connection cannot restart it.
 */
const ALL_PAGES = 2_147_483_647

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
  end: () => Promise<void>
}

export interface BackupExportDeps {
  statfs?: (dir: string) => Promise<{ bavail: number; blocks: number; bsize: number }>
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

/**
 * Whether the file at the copy's name is a copy a crashed export left: a plain file, by identity not
 * the database, so neither a link there nor the database reached by another path is ever deleted.
 */
export function isLeftoverCopy(copy: string, database: string): boolean {
  let found
  try {
    found = lstatSync(copy)
  } catch {
    return false
  }
  if (!found.isFile()) return false
  try {
    const live = statSync(database)
    return live.dev !== found.dev || live.ino !== found.ino
  } catch {
    return true
  }
}

// Created exclusively, so a link or another file at the name makes it fail rather than be written through.
async function claim(copy: string, database: string): Promise<void> {
  if (isLeftoverCopy(copy, database)) await rm(copy)
  try {
    await (await open(copy, 'wx')).close()
  } catch (err) {
    throw new Error(`${copy} is not a backup export copy, so it is left alone and nothing is exported`, {
      cause: err,
    })
  }
}

async function removeQuietly(file: string): Promise<void> {
  await rm(file, { force: true }).catch(() => undefined)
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
  { statfs: freeSpace = statfs }: BackupExportDeps = {},
): BackupExport | undefined {
  if (!backup) return undefined
  let copying = false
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
      signal.throwIfAborted()
      copying = true
      const started = generation
      const copy = join(dirname(file), COPY_NAME)
      let release = (): void => undefined
      running = new Promise((resolve) => {
        release = resolve
      })
      // Only the file this request created is removed: whatever else is at the name is left alone.
      let created = false
      const done = async (): Promise<void> => {
        if (created) await removeQuietly(copy)
        stream = undefined
        copying = false
        release()
      }
      try {
        await claim(copy, file)
        created = true
        await assertRoomFor(dirname(file), await estimate(file), freeSpace)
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
      return stream
    },
  }

  return {
    offer,
    end: async () => {
      generation++
      stream?.destroy(new Error('tracks stopped recording'))
      await running
    },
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
