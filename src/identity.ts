import { readFileSync, readlinkSync } from 'node:fs'
import { randomBytes } from 'node:crypto'

/**
 * Process identity that stays meaningful across acdes sandboxes.
 *
 * On official Dopame every window's adapter runs in its own PID namespace
 * (each fresh adapter logs "stack role owner pid 20"). A pid written by one
 * window means nothing — or a different, unrelated process — in another.
 * Liveness of other adapters is therefore decided by a heartbeat timestamp,
 * and a pid is only trusted (or signalled) when it was recorded in our own
 * PID namespace, or when /proc/<pid>/cmdline proves it is the process we mean.
 */

function readNs(): string {
  try {
    return readlinkSync('/proc/self/ns/pid')
  } catch {
    return ''
  }
}

/** Random id of this adapter process (stable for its lifetime). */
export const SELF_ID = randomBytes(8).toString('hex')
/** e.g. "pid:[4026532283]"; '' when /proc is not available (macOS dev). */
export const SELF_NS = readNs()

function readNetNs(): string {
  try {
    return readlinkSync('/proc/self/ns/net')
  } catch {
    return ''
  }
}

/**
 * Network namespace of this adapter, e.g. "net:[4026532290]". Each acdes
 * window has its own; bundled services listen on 127.0.0.1 inside the
 * namespace of the window that started them.
 */
export const SELF_NETNS = readNetNs()

/** An adapter is considered gone when its heartbeat is older than this. */
export const PEER_TTL_MS = 60_000
export const HEARTBEAT_MS = 10_000

export type Peer = { pid: number; ns: string; seen: number }

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM: exists but not ours to signal.
    return !!err && typeof err === 'object' && (err as { code?: string }).code === 'EPERM'
  }
}

export function sameNs(ns: string | undefined): boolean {
  return !!ns && !!SELF_NS && ns === SELF_NS
}

export function peerAlive(p: Peer | undefined, now = Date.now()): boolean {
  if (!p) return false
  if (sameNs(p.ns) && !isPidAlive(p.pid)) return false
  return now - p.seen < PEER_TTL_MS
}

/** Command line of a pid visible in this namespace ('' if none). */
export function pidCmdline(pid: number): string {
  if (!Number.isInteger(pid) || pid <= 0) return ''
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ')
  } catch {
    return ''
  }
}

/**
 * True only if `pid` is alive here AND its command line contains `needle`.
 * Guards every kill of a recorded pid: a pid from another window's namespace
 * may name an unrelated process here.
 */
export function pidMatches(pid: number, needle: string): boolean {
  if (!needle || !isPidAlive(pid)) return false
  const cmd = pidCmdline(pid)
  // No /proc (macOS dev host, single namespace): fall back to plain liveness.
  if (!cmd && !SELF_NS) return true
  return cmd.includes(needle)
}

export function signalIfMatches(pid: number, needle: string, sig: NodeJS.Signals): boolean {
  if (pid === process.pid || !pidMatches(pid, needle)) return false
  try {
    process.kill(pid, sig)
    return true
  } catch {
    return false
  }
}
