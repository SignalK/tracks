import { createReadStream } from 'node:fs'
import { rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Readable } from 'node:stream'
import * as sqlite from 'node:sqlite'

/** The PropertyValue signalk-backup reads exports from, in process; see its docs/export-offers.md. */
export const BACKUP_EXPORT_PROPERTY = 'signalk-backup:exporters'

export const BACKUP_FILE = 'tracks.db'

/** Beside the database, so the copy never fills a RAM-backed /tmp; replaced by the next export after a crash. */
const COPY_NAME = 'backup-export.db'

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
export function backupExportOffer(pluginId: string, database: () => string | undefined): BackupExportOffer | undefined {
  if (!backup) return undefined
  let copying = false

  const recording = (): string => {
    const file = database()
    if (file === undefined) throw new Error('tracks are not being recorded')
    return file
  }

  return {
    apiVersion: 1,
    pluginId,
    getJson: async (path) => {
      if (path.length !== 1 || path[0] !== 'files') throw unknownPath(path)
      const file = recording()
      // An upper bound on the copy, which signalk-backup checks against its free disk space.
      const bytes = (await sizeOf(file)) + (await sizeOf(`${file}-wal`))
      return { files: [{ name: BACKUP_FILE, bytes }] }
    },
    getStream: async (path, { signal }) => {
      if (path.length !== 2 || path[0] !== 'files' || path[1] !== BACKUP_FILE) throw unknownPath(path)
      const file = recording()
      if (copying) throw new Error('a backup export of tracks.db is already running')
      signal.throwIfAborted()
      copying = true
      const copy = join(dirname(file), COPY_NAME)
      try {
        // Read only, so an export can never create or change the database.
        const source = new sqlite.DatabaseSync(file, { readOnly: true })
        try {
          await backup(source, copy, { rate: ALL_PAGES })
        } finally {
          source.close()
        }
        signal.throwIfAborted()
      } catch (err) {
        await removeQuietly(copy)
        copying = false
        throw err
      }
      const stream = createReadStream(copy, { signal })
      stream.once('close', () => {
        void removeQuietly(copy).then(() => {
          copying = false
        })
      })
      return stream
    },
  }
}
