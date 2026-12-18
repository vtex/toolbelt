import { mkdirSync, rmdirSync, statSync } from 'fs'
import { dirname } from 'path'

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

interface LockOptions {
  /** A lock older than this is considered abandoned and is taken over */
  staleMs?: number
  /** How long to wait for the lock before running without it */
  waitMs?: number
  pollMs?: number
}

/**
 * Runs `fn` while holding a cross-process lock at `lockPath` (a directory,
 * created atomically). Best effort: if the lock cannot be obtained within
 * `waitMs`, `fn` still runs, since a missed lock only costs an extra login.
 */
export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  { staleMs = 30000, waitMs = 15000, pollMs = 100 }: LockOptions = {}
): Promise<T> {
  const deadline = Date.now() + waitMs
  let held = false

  while (!held && Date.now() < deadline) {
    try {
      mkdirSync(dirname(lockPath), { recursive: true })
      mkdirSync(lockPath)
      held = true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        break
      }
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > staleMs) {
          rmdirSync(lockPath)
          continue
        }
      } catch (_) {
        continue
      }
      // eslint-disable-next-line no-await-in-loop
      await sleep(pollMs)
    }
  }

  try {
    return await fn()
  } finally {
    if (held) {
      try {
        rmdirSync(lockPath)
      } catch (_) {} // eslint-disable-line no-empty
    }
  }
}
