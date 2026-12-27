import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Readable } from 'node:stream'
import { finished } from 'node:stream/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BACKUP_EXPORT_PROPERTY, backupExportOffer, staleCopy } from './backupExport.js'
import type { BackupExport, BackupExportDeps, BackupExportOffer } from './backupExport.js'
import ThePlugin from './index.js'
import type { ContextPosition } from './index.js'
import type { Debug } from './types.js'
import { SELF_CONTEXT } from './harness.test-utils.js'

const debug: Debug = Object.assign(() => undefined, { enabled: false })
const options = () => ({ signal: new AbortController().signal })

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tracks-backup-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function exportFor(database: () => string | undefined, deps?: BackupExportDeps): BackupExport {
  const created = backupExportOffer('tracks', database, deps)
  if (!created) throw new Error('this Node has no SQLite backup API')
  return created
}

const copyIn = (dataDir: string) => join(dataDir, 'backup-export', 'tracks.db')

const offerFor = (database: () => string | undefined, deps?: BackupExportDeps): BackupExportOffer =>
  exportFor(database, deps).offer

const disk =
  (freeMb: number, totalMb = 4096) =>
  () =>
    Promise.resolve({ bavail: freeMb * 256, blocks: totalMb * 256, bsize: 4096 })

async function saveTo(stream: Readable, file: string): Promise<void> {
  const chunks: Buffer[] = []
  stream.on('data', (chunk: Buffer) => chunks.push(chunk))
  await finished(stream)
  writeFileSync(file, Buffer.concat(chunks))
}

function rowCount(file: string): number {
  const db = new DatabaseSync(file)
  try {
    return Number((db.prepare('SELECT count(*) AS n FROM t').get() as { n: number }).n)
  } finally {
    db.close()
  }
}

describe('backupExportOffer', () => {
  it('copies what is still in the write-ahead log', async () => {
    const file = join(dir, 'tracks.db')
    const live = new DatabaseSync(file)
    live.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (x)')
    live.prepare('INSERT INTO t VALUES (1), (2), (3)').run()

    const offer = offerFor(() => file)
    const listing = (await offer.getJson(['files'], options())) as { files: { name: string; bytes: number }[] }
    expect(listing.files.map(({ name }) => name)).toEqual(['tracks.db'])
    expect(listing.files[0]?.bytes).toBeGreaterThanOrEqual(statSync(file).size + statSync(`${file}-wal`).size)
    const restored = join(dir, 'restored.db')
    await saveTo(await offer.getStream(['files', 'tracks.db'], options()), restored)
    live.close()

    expect(rowCount(restored)).toBe(3)
    expect(listing.files[0]?.bytes).toBeGreaterThanOrEqual(statSync(restored).size)
  })

  it('never creates a database that is not there', async () => {
    const file = join(dir, 'tracks.db')
    const offer = offerFor(() => file)

    await expect(offer.getStream(['files', 'tracks.db'], options())).rejects.toThrow()
    expect(existsSync(file)).toBe(false)
  })

  it('makes a consistent copy while recording goes on', async () => {
    const file = join(dir, 'tracks.db')
    const live = new DatabaseSync(file)
    live.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (x)')
    const insert = live.prepare('INSERT INTO t VALUES (randomblob(1000))')
    live.exec('BEGIN')
    for (let i = 0; i < 20_000; i++) insert.run()
    live.exec('COMMIT')
    const recording = setInterval(() => insert.run(), 1)

    const offer = offerFor(() => file)
    const restored = join(dir, 'restored.db')
    try {
      await saveTo(await offer.getStream(['files', 'tracks.db'], options()), restored)
    } finally {
      clearInterval(recording)
      live.close()
    }

    const copy = new DatabaseSync(restored)
    const { integrity_check: check } = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string }
    copy.close()
    expect(check).toBe('ok')
    expect(rowCount(restored)).toBeGreaterThanOrEqual(20_000)
  })

  it('removes its copy once read, and can copy again', async () => {
    const file = join(dir, 'tracks.db')
    const live = new DatabaseSync(file)
    live.exec('CREATE TABLE t (x)')
    const offer = offerFor(() => file)

    await saveTo(await offer.getStream(['files', 'tracks.db'], options()), join(dir, 'first.db'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(existsSync(copyIn(dir))).toBe(false)
    await saveTo(await offer.getStream(['files', 'tracks.db'], options()), join(dir, 'second.db'))
    live.close()

    expect(rowCount(join(dir, 'second.db'))).toBe(0)
  })

  it('fails while tracks are not recorded, so the last export is kept', async () => {
    const offer = offerFor(() => undefined)

    await expect(offer.getJson(['files'], options())).rejects.toThrow('not being recorded')
    await expect(offer.getStream(['files', 'tracks.db'], options())).rejects.toThrow('not being recorded')
  })

  it('refuses any other path', async () => {
    const offer = offerFor(() => join(dir, 'tracks.db'))

    await expect(offer.getJson(['databases'], options())).rejects.toThrow('unknown export path')
    await expect(offer.getStream(['files', '..', 'settings.json'], options())).rejects.toThrow('unknown export path')
    await expect(offer.getStream(['files', 'other.db'], options())).rejects.toThrow('unknown export path')
  })

  it('refuses to copy when the copy would leave too little space for recording', async () => {
    const file = join(dir, 'tracks.db')
    new DatabaseSync(file).close()
    const offer = offerFor(() => file, { statfs: disk(500) })

    await expect(offer.getStream(['files', 'tracks.db'], options())).rejects.toThrow('not enough free disk space')
    expect(existsSync(copyIn(dir))).toBe(false)
  })

  it('leaves 5 % of a large disk free', async () => {
    const file = join(dir, 'tracks.db')
    new DatabaseSync(file).close()

    await expect(
      offerFor(() => file, { statfs: disk(900, 20_000) }).getStream(['files', 'tracks.db'], options()),
    ).rejects.toThrow('MB more are needed')
    const stream = await offerFor(() => file, { statfs: disk(1100, 20_000) }).getStream(
      ['files', 'tracks.db'],
      options(),
    )
    await saveTo(stream, join(dir, 'restored.db'))
  })

  it.skipIf(process.platform === 'win32')('counts the write-ahead log beside the file a link points to', async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'tracks-target-'))
    try {
      const target = join(elsewhere, 'tracks.db')
      const live = new DatabaseSync(target)
      live.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (x)')
      live.prepare('INSERT INTO t VALUES (randomblob(100000))').run()
      const file = join(dir, 'tracks.db')
      symlinkSync(target, file)

      const listing = (await offerFor(() => file).getJson(['files'], options())) as { files: { bytes: number }[] }
      const liveBytes = statSync(target).size + statSync(`${target}-wal`).size
      live.close()

      expect(listing.files[0]?.bytes).toBeGreaterThanOrEqual(liveBytes)
    } finally {
      rmSync(elsewhere, { recursive: true, force: true })
    }
  })

  it('refuses an export admitted before a stop', async () => {
    const file = join(dir, 'tracks.db')
    new DatabaseSync(file).close()
    let release = (): void => undefined
    let checking = (): void => undefined
    const diskChecked = new Promise<void>((resolve) => {
      checking = resolve
    })
    const created = exportFor(() => file, {
      statfs: () =>
        new Promise((resolve) => {
          release = () => resolve({ bavail: 1e9, blocks: 1e9, bsize: 4096 })
          checking()
        }),
    })

    const copying = created.offer.getStream(['files', 'tracks.db'], options())
    await diskChecked
    const ending = created.end()
    release()

    await expect(copying).rejects.toThrow('tracks stopped recording')
    await ending
    expect(existsSync(copyIn(dir))).toBe(false)
  })

  it('does not copy when the backup is cancelled during the disk check', async () => {
    const file = join(dir, 'tracks.db')
    // Not a database: a copy that started would fail with SQLite's error, not the cancellation.
    writeFileSync(file, 'not a database')
    const controller = new AbortController()
    const offer = offerFor(() => file, {
      statfs: () => {
        controller.abort(new Error('backup stopped'))
        return Promise.resolve({ bavail: 1e9, blocks: 1e9, bsize: 4096 })
      },
    })

    await expect(offer.getStream(['files', 'tracks.db'], { signal: controller.signal })).rejects.toThrow(
      'backup stopped',
    )
    expect(existsSync(copyIn(dir))).toBe(false)
  })

  it('touches nothing when there is too little room, and replaces a crash leftover once there is', async () => {
    const file = join(dir, 'tracks.db')
    new DatabaseSync(file).close()
    mkdirSync(join(dir, 'backup-export'))
    writeFileSync(copyIn(dir), 'left by a crash')
    const full = offerFor(() => file, { statfs: () => Promise.resolve({ bavail: 0, blocks: 1e6, bsize: 4096 }) })

    await expect(full.getStream(['files', 'tracks.db'], options())).rejects.toThrow('not enough free disk space')
    expect(readFileSync(copyIn(dir), 'utf8')).toBe('left by a crash')
    await saveTo(await offerFor(() => file).getStream(['files', 'tracks.db'], options()), join(dir, 'restored.db'))
    expect(readFileSync(join(dir, 'restored.db')).subarray(0, 15).toString()).toBe('SQLite format 3')
  })

  it('counts a crash leftover it will remove as free space', async () => {
    const file = join(dir, 'tracks.db')
    new DatabaseSync(file).close()
    mkdirSync(join(dir, 'backup-export'))
    writeFileSync(copyIn(dir), Buffer.alloc(1_048_576))
    // 512 MB of headroom, short by less than the leftover's size.
    const almostFull = { bavail: 131_072 - 100, blocks: 1e6, bsize: 4096 }
    const offer = offerFor(() => file, { statfs: () => Promise.resolve(almostFull) })

    await saveTo(await offer.getStream(['files', 'tracks.db'], options()), join(dir, 'restored.db'))
    expect(readFileSync(join(dir, 'restored.db')).subarray(0, 15).toString()).toBe('SQLite format 3')
  })

  it('counts only the space a sparse leftover holds', async ({ skip }) => {
    const file = join(dir, 'tracks.db')
    new DatabaseSync(file).close()
    mkdirSync(join(dir, 'backup-export'))
    writeFileSync(copyIn(dir), '')
    truncateSync(copyIn(dir), 1_048_576)
    if (statSync(copyIn(dir)).blocks * 512 >= 1_048_576) skip('this file system does not keep sparse files')
    const almostFull = { bavail: 131_072 - 100, blocks: 1e6, bsize: 4096 }
    const offer = offerFor(() => file, { statfs: () => Promise.resolve(almostFull) })

    await expect(offer.getStream(['files', 'tracks.db'], options())).rejects.toThrow('not enough free disk space')
    expect(statSync(copyIn(dir)).size).toBe(1_048_576)
  })

  it('does not count a leftover with a second name, as removing it frees nothing', async () => {
    const file = join(dir, 'tracks.db')
    new DatabaseSync(file).close()
    mkdirSync(join(dir, 'backup-export'))
    writeFileSync(join(dir, 'big'), Buffer.alloc(1_048_576))
    linkSync(join(dir, 'big'), copyIn(dir))
    const almostFull = { bavail: 131_072 - 100, blocks: 1e6, bsize: 4096 }
    const offer = offerFor(() => file, { statfs: () => Promise.resolve(almostFull) })

    await expect(offer.getStream(['files', 'tracks.db'], options())).rejects.toThrow('not enough free disk space')
    expect(statSync(copyIn(dir)).size).toBe(1_048_576)
  })

  it.skipIf(process.platform === 'win32')('keeps the copy from other users while it is read', async () => {
    const file = join(dir, 'tracks.db')
    new DatabaseSync(file).close()
    const stream = await offerFor(() => file).getStream(['files', 'tracks.db'], options())

    expect(statSync(join(dir, 'backup-export')).mode & 0o777).toBe(0o700)
    expect(statSync(copyIn(dir)).mode & 0o777).toBe(0o600)
    await saveTo(stream, join(dir, 'restored.db'))
  })

  it.skipIf(process.platform === 'win32')('refuses when its folder is a link to another one', async () => {
    const file = join(dir, 'tracks.db')
    new DatabaseSync(file).close()
    const other = mkdtempSync(join(tmpdir(), 'tracks-other-'))
    try {
      symlinkSync(other, join(dir, 'backup-export'))

      await expect(offerFor(() => file).getStream(['files', 'tracks.db'], options())).rejects.toThrow('is not a folder')
      expect(readdirSync(other)).toEqual([])
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  })

  it('removes the file it created when SQLite cannot read the database', async () => {
    const file = join(dir, 'tracks.db')
    writeFileSync(file, 'not a database')

    await expect(offerFor(() => file).getStream(['files', 'tracks.db'], options())).rejects.toThrow()
    expect(readdirSync(join(dir, 'backup-export'))).toEqual([])
  })

  it.skipIf(process.platform === 'win32')(
    'never touches a database the copy name leads to through a linked data directory',
    async () => {
      const real = join(dir, 'real')
      mkdirSync(real)
      mkdirSync(join(real, 'backup-export'))
      const live = copyIn(real)
      const db = new DatabaseSync(live)
      db.exec('CREATE TABLE t (x); INSERT INTO t VALUES (1), (2)')
      db.close()
      symlinkSync(live, join(real, 'tracks.db'))
      const linked = join(dir, 'linked')
      symlinkSync(real, linked)

      await expect(
        offerFor(() => join(linked, 'tracks.db')).getStream(['files', 'tracks.db'], options()),
      ).rejects.toThrow('which belongs to the backup export')
      expect(rowCount(live)).toBe(2)
    },
  )

  it.skipIf(process.platform === 'win32')('never writes over a database the copy name leads to', async () => {
    mkdirSync(join(dir, 'backup-export'))
    const live = copyIn(dir)
    const db = new DatabaseSync(live)
    db.exec('CREATE TABLE t (x); INSERT INTO t VALUES (1), (2)')
    db.close()
    const file = join(dir, 'tracks.db')
    symlinkSync(live, file)

    await expect(offerFor(() => file).getStream(['files', 'tracks.db'], options())).rejects.toThrow(
      'which belongs to the backup export',
    )
    expect(rowCount(live)).toBe(2)
  })

  it.skipIf(process.platform === 'win32')('never writes through a link at the copy name', async () => {
    const file = join(dir, 'tracks.db')
    new DatabaseSync(file).close()
    const other = join(dir, 'other.db')
    writeFileSync(other, 'someone else')
    mkdirSync(join(dir, 'backup-export'))
    symlinkSync(other, copyIn(dir))

    await expect(offerFor(() => file).getStream(['files', 'tracks.db'], options())).rejects.toThrow(
      'not a backup export copy',
    )
    expect(readFileSync(other, 'utf8')).toBe('someone else')
  })

  it.skipIf(process.platform === 'win32')(
    'drops a hard link to the database at the copy name, not the database',
    async () => {
      const file = join(dir, 'tracks.db')
      const live = new DatabaseSync(file)
      live.exec('CREATE TABLE t (x); INSERT INTO t VALUES (1), (2)')
      live.close()
      mkdirSync(join(dir, 'backup-export'))
      linkSync(file, copyIn(dir))

      await saveTo(await offerFor(() => file).getStream(['files', 'tracks.db'], options()), join(dir, 'restored.db'))

      expect(rowCount(file)).toBe(2)
      expect(rowCount(join(dir, 'restored.db'))).toBe(2)
    },
  )

  it.skipIf(process.platform === 'win32')('sees a database in a folder named like ".." inside its own', async () => {
    const inner = join(dir, 'backup-export', '..private')
    mkdirSync(inner, { recursive: true })
    const live = join(inner, 'tracks.db')
    const db = new DatabaseSync(live)
    db.exec('CREATE TABLE t (x); INSERT INTO t VALUES (1)')
    db.close()
    symlinkSync(live, join(dir, 'tracks.db'))

    await expect(offerFor(() => join(dir, 'tracks.db')).getStream(['files', 'tracks.db'], options())).rejects.toThrow(
      'which belongs to the backup export',
    )
    expect(rowCount(live)).toBe(1)
  })

  it.skipIf(process.platform === 'win32')('follows a link through another link and ".." to the database', async () => {
    mkdirSync(join(dir, 'backup-export'))
    mkdirSync(join(dir, 'sub'))
    const live = copyIn(dir)
    const db = new DatabaseSync(live)
    db.exec('CREATE TABLE t (x); INSERT INTO t VALUES (1)')
    db.close()
    symlinkSync(join(dir, 'sub'), join(dir, 'hop'))
    symlinkSync('hop/../backup-export/tracks.db', join(dir, 'via'))
    symlinkSync('via', join(dir, 'tracks.db'))

    await expect(offerFor(() => join(dir, 'tracks.db')).getStream(['files', 'tracks.db'], options())).rejects.toThrow(
      'which belongs to the backup export',
    )
    expect(rowCount(live)).toBe(1)
  })

  it('keeps a leftover when the backup is cancelled before it would be removed', async () => {
    const file = join(dir, 'tracks.db')
    new DatabaseSync(file).close()
    mkdirSync(join(dir, 'backup-export'))
    writeFileSync(copyIn(dir), 'left by a crash')
    const controller = new AbortController()
    const offer = offerFor(() => file, {
      statfs: () => {
        controller.abort(new Error('backup stopped'))
        return Promise.resolve({ bavail: 1e9, blocks: 1e9, bsize: 4096 })
      },
    })

    await expect(offer.getStream(['files', 'tracks.db'], { signal: controller.signal })).rejects.toThrow(
      'backup stopped',
    )
    expect(readFileSync(copyIn(dir), 'utf8')).toBe('left by a crash')
  })

  it.skipIf(process.platform === 'win32')('warns when its copy cannot be removed after the export', async () => {
    const file = join(dir, 'tracks.db')
    new DatabaseSync(file).close()
    const warnings: string[] = []
    const created = exportFor(() => file, { warn: (m) => warnings.push(m) })
    const stream = await created.offer.getStream(['files', 'tracks.db'], options())
    await once(stream, 'ready')
    // A folder where the copy was, which rm refuses without `recursive`; the open stream still reads the copy.
    rmSync(copyIn(dir), { force: true })
    mkdirSync(join(copyIn(dir), 'x'), { recursive: true })
    await saveTo(stream, join(dir, 'restored.db'))

    await created.end()

    expect(warnings).toEqual([expect.stringContaining('Could not remove the backup export copy')])
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'deletes nothing when a link to the database cannot be followed',
    async () => {
      mkdirSync(join(dir, 'backup-export'))
      const live = copyIn(dir)
      const db = new DatabaseSync(live)
      db.exec('CREATE TABLE t (x); INSERT INTO t VALUES (1)')
      mkdirSync(join(dir, 'gate'))
      symlinkSync('../backup-export/tracks.db', join(dir, 'gate', 'onward'))
      symlinkSync('gate/onward', join(dir, 'tracks.db'))
      chmodSync(join(dir, 'gate'), 0o000)
      try {
        await expect(
          offerFor(() => join(dir, 'tracks.db')).getStream(['files', 'tracks.db'], options()),
        ).rejects.toThrow('EACCES')
        expect(existsSync(live)).toBe(true)
      } finally {
        chmodSync(join(dir, 'gate'), 0o700)
        db.close()
      }
    },
  )

  it('deletes nothing when an open database cannot be found where it is recorded', async () => {
    mkdirSync(join(dir, 'backup-export'))
    const live = copyIn(dir)
    const db = new DatabaseSync(live)
    try {
      db.exec('CREATE TABLE t (x); INSERT INTO t VALUES (1)')

      await expect(offerFor(() => join(dir, 'tracks.db')).getStream(['files', 'tracks.db'], options())).rejects.toThrow(
        'ENOENT',
      )
      expect(existsSync(live)).toBe(true)
    } finally {
      db.close()
    }
  })

  it('gives up an export whose free space check does not answer, with no copy made', async () => {
    const created = exportFor(() => join(dir, 'tracks.db'), {
      statfs: () => new Promise(() => undefined),
      checkWithin: 20,
    })
    new DatabaseSync(join(dir, 'tracks.db')).close()

    await expect(created.offer.getStream(['files', 'tracks.db'], options())).rejects.toThrow('in time')
    expect(created.preparing()).toBe(false)
    expect(existsSync(copyIn(dir))).toBe(false)
  })

  it('lets go at once when cancelled during its free space check, and checks again once that answers', async () => {
    let answer = (): void => undefined
    let asked = (): void => undefined
    const reached = new Promise<void>((resolve) => {
      asked = resolve
    })
    let calls = 0
    const created = exportFor(() => join(dir, 'tracks.db'), {
      statfs: () => {
        calls++
        if (calls > 1) return Promise.resolve({ bavail: 1e9, blocks: 1e9, bsize: 4096 })
        asked()
        return new Promise((resolve) => {
          answer = () => {
            resolve({ bavail: 1e9, blocks: 1e9, bsize: 4096 })
          }
        })
      },
      checkWithin: 600_000,
    })
    new DatabaseSync(join(dir, 'tracks.db')).close()
    const cancel = new AbortController()
    const first = created.offer.getStream(['files', 'tracks.db'], { signal: cancel.signal })
    await reached
    cancel.abort()

    await expect(first).rejects.toThrow()
    expect(created.preparing()).toBe(false)
    expect(await created.end(0)).toBe(true)
    await expect(created.offer.getStream(['files', 'tracks.db'], options())).rejects.toThrow('has not answered')
    answer()
    await new Promise((resolve) => setImmediate(resolve))
    expect(existsSync(copyIn(dir))).toBe(false)
    await saveTo(await created.offer.getStream(['files', 'tracks.db'], options()), join(dir, 'restored.db'))
    expect(calls).toBe(2)
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'leaves a copy it could not remove to the next export, removing nothing later',
    async () => {
      const file = join(dir, 'tracks.db')
      new DatabaseSync(file).close()
      const created = exportFor(() => file)
      const stream = await created.offer.getStream(['files', 'tracks.db'], options())
      const reading = finished(stream).catch((err: unknown) => err)
      chmodSync(join(dir, 'backup-export'), 0o500)
      try {
        await created.end()
        await reading
      } finally {
        chmodSync(join(dir, 'backup-export'), 0o700)
      }
      // Still there: only an export's or a delete's checks remove it.
      await created.end()
      expect(existsSync(copyIn(dir))).toBe(true)

      await saveTo(await created.offer.getStream(['files', 'tracks.db'], options()), join(dir, 'restored.db'))
      await created.end()
      expect(existsSync(copyIn(dir))).toBe(false)
    },
  )

  it.skipIf(process.platform === 'win32')(
    'never removes a leftover that tracks.db came to lead to while the export waited',
    async () => {
      const file = join(dir, 'tracks.db')
      new DatabaseSync(file).close()
      mkdirSync(join(dir, 'backup-export'))
      let answer = (): void => undefined
      let asked = (): void => undefined
      const reached = new Promise<void>((resolve) => {
        asked = resolve
      })
      const created = exportFor(() => file, {
        statfs: () => {
          asked()
          return new Promise((resolve) => {
            answer = () => {
              resolve({ bavail: 1e9, blocks: 1e9, bsize: 4096 })
            }
          })
        },
      })
      const exporting = created.offer.getStream(['files', 'tracks.db'], options())
      await reached
      // As a restart onto a leftover copy through a link would leave it.
      renameSync(file, copyIn(dir))
      symlinkSync(copyIn(dir), file)
      answer()

      await expect(exporting).rejects.toThrow('belongs to the backup export')
      expect(existsSync(copyIn(dir))).toBe(true)
    },
  )

  it('keeps its copy when the database cannot be found where it is recorded', async () => {
    const file = join(dir, 'tracks.db')
    new DatabaseSync(file).close()
    const warnings: string[] = []
    const created = exportFor(() => file, { warn: (m) => warnings.push(m) })
    const stream = await created.offer.getStream(['files', 'tracks.db'], options())
    const reading = finished(stream).catch((err: unknown) => err)
    rmSync(file)

    await created.end()
    await reading
    expect(existsSync(copyIn(dir))).toBe(true)
    expect(warnings).toEqual([expect.stringContaining('ENOENT')])
  })

  it.skipIf(process.platform === 'win32')('never removes its copy once tracks.db leads to it', async () => {
    const file = join(dir, 'tracks.db')
    new DatabaseSync(file).close()
    const warnings: string[] = []
    const created = exportFor(() => file, { warn: (m) => warnings.push(m) })
    const stream = await created.offer.getStream(['files', 'tracks.db'], options())
    const reading = finished(stream).catch((err: unknown) => err)
    // As a restart onto the copy through a link would leave it.
    rmSync(file)
    symlinkSync(copyIn(dir), file)

    await created.end()
    await reading
    expect(existsSync(copyIn(dir))).toBe(true)
    expect(warnings).toEqual([expect.stringContaining('tracks.db leads to it now')])
  })

  it('ends an export that is being read and removes its copy', async () => {
    const file = join(dir, 'tracks.db')
    new DatabaseSync(file).close()
    const created = exportFor(() => file)
    const stream = await created.offer.getStream(['files', 'tracks.db'], options())
    expect(existsSync(copyIn(dir))).toBe(true)
    const reading = expect(finished(stream)).rejects.toThrow('tracks stopped recording')

    await created.end()

    await reading
    expect(existsSync(copyIn(dir))).toBe(false)
  })

  it('refuses a copy that finishes after the export was ended', async () => {
    const file = join(dir, 'tracks.db')
    new DatabaseSync(file).close()
    const created = exportFor(() => file)

    const copying = created.offer.getStream(['files', 'tracks.db'], options())
    const ending = created.end()

    await expect(copying).rejects.toThrow('tracks stopped recording')
    await ending
    expect(existsSync(copyIn(dir))).toBe(false)
    await saveTo(await created.offer.getStream(['files', 'tracks.db'], options()), join(dir, 'later.db'))
  })

  it('stops before copying when the backup is cancelled', async () => {
    const file = join(dir, 'tracks.db')
    new DatabaseSync(file).close()
    const offer = offerFor(() => file)
    const controller = new AbortController()
    controller.abort(new Error('backup stopped'))

    await expect(offer.getStream(['files', 'tracks.db'], { signal: controller.signal })).rejects.toThrow(
      'backup stopped',
    )
    expect(existsSync(copyIn(dir))).toBe(false)
  })
})

describe('staleCopy', () => {
  it('is never the database itself, even through a link', () => {
    mkdirSync(join(dir, 'backup-export'))
    new DatabaseSync(copyIn(dir)).close()
    linkSync(copyIn(dir), join(dir, 'second-name.db'))

    expect(staleCopy(dir, copyIn(dir))).toBeUndefined()
    expect(staleCopy(dir, join(dir, 'second-name.db'))).toBe(copyIn(dir))
  })

  it.skipIf(process.platform === 'win32')('is never the database a link leads to', () => {
    mkdirSync(join(dir, 'backup-export'))
    new DatabaseSync(copyIn(dir)).close()
    symlinkSync(copyIn(dir), join(dir, 'tracks.db'))

    expect(staleCopy(dir, join(dir, 'tracks.db'))).toBeUndefined()
  })
})

describe('the plugin', () => {
  const createApp = () => {
    const listeners: ((update: ContextPosition) => void)[] = []
    const emitted: { name: string; value: unknown }[] = []
    const app = {
      debug,
      error: () => undefined,
      selfContext: SELF_CONTEXT,
      getSelfPath: (): unknown => undefined,
      getDataDirPath: () => dir,
      emitPropertyValue: (name: string, value: unknown) => emitted.push({ name, value }),
      streambundle: {
        getBus: () => ({
          onValue: (cb: (update: ContextPosition) => void) => {
            listeners.push(cb)
            return () => undefined
          },
        }),
      },
    }
    const emit = (latitude: number, longitude: number, timestamp: number) => {
      for (const cb of listeners) {
        cb({
          context: SELF_CONTEXT as ContextPosition['context'],
          value: { latitude, longitude },
          timestamp: new Date(timestamp).toISOString(),
        })
      }
    }
    return { app, emit, emitted }
  }

  it('refuses an export until the store has set up the database', async () => {
    const { app, emitted } = createApp()
    const plugin = ThePlugin(app)
    const starting = plugin.start({ resolution: 0 })
    const offer = emitted[0]?.value as BackupExportOffer

    await expect(offer.getJson(['files'], options())).rejects.toThrow('not being recorded')
    await starting
    await expect(offer.getJson(['files'], options())).resolves.toMatchObject({ files: [{ name: 'tracks.db' }] })
    await plugin.stop()
  })

  it('offers tracks.db once per process, and only while it records', async () => {
    const { app, emit, emitted } = createApp()
    const plugin = ThePlugin(app)
    await plugin.start({ resolution: 0 })
    await plugin.stop()
    await plugin.start({ resolution: 0 })
    emit(60.1, 24.9, 1000)
    await plugin.getTracks()?.get(SELF_CONTEXT as ContextPosition['context'])

    expect(emitted.map(({ name }) => name)).toEqual([BACKUP_EXPORT_PROPERTY])
    const offer = emitted[0]?.value as BackupExportOffer
    expect(offer).toMatchObject({ apiVersion: 1, pluginId: 'tracks' })
    const restored = join(dir, 'restored.db')
    await saveTo(await offer.getStream(['files', 'tracks.db'], options()), restored)
    const copy = new DatabaseSync(restored)
    const { n } = copy.prepare('SELECT count(*) AS n FROM positions').get() as { n: number }
    copy.close()
    expect(Number(n)).toBeGreaterThan(0)

    await plugin.stop()
    await expect(offer.getJson(['files'], options())).rejects.toThrow('not being recorded')
  })
})
