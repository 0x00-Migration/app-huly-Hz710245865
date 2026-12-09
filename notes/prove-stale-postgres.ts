/**
 * Fix 3: an adapter that crashed left its PostgreSQL running on pgdata. The
 * next owner used to start a second postmaster, hit `lock file
 * "postmaster.pid" already exists`, and fail with "PostgreSQL did not become
 * ready". reapStaleStack must stop (or reuse) the orphan first.
 *
 * Usage: bun notes/prove-stale-postgres.ts
 */
import { initPaths } from '../src/paths.ts'
import { initAndStartPostgres, waitPostgres, setPgPort, pgPort } from '../src/postgres.ts'
import { reapStaleStack, readPostmasterPid } from '../src/stale-stack.ts'
import { isPidAlive } from '../src/stack-lock.ts'
import { listChildren } from '../src/proc.ts'
import { freePort } from '../src/ports.ts'
import { join } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

initPaths(join(import.meta.dir, '..'))
const data = mkdtempSync(join(tmpdir(), 'stale-pg-'))
process.env.ACDE_APP_DATA = data
process.env.ACDE_APP_SOCKETS = join(data, 'sockets')
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) console.log('ok', name)
  else { failed++; console.error('FAIL', name, detail ?? '') }
}

// 1) "crashed owner": PostgreSQL left running on pgdata
const port1 = await freePort()
await initAndStartPostgres(port1)
await waitPostgres(30_000)
const orphan = listChildren().find((c) => c.name === 'postgres')!.proc.pid!
check('orphan postgres up', isPidAlive(orphan), orphan)
const pm = readPostmasterPid()
check('postmaster.pid read', pm?.pid === orphan && pm?.port === port1, pm)

// 2) old behaviour: a second postmaster on the same pgdata never becomes ready
const port2 = await freePort()
await initAndStartPostgres(port2)
let oldErr = ''
try { await waitPostgres(4_000) } catch (e) { oldErr = String(e) }
check('without reaping: second postgres fails (bug reproduced)', oldErr.includes('did not become ready'), oldErr)

// 3) new owner: reap stale stack recorded by the dead owner, then start
const stale = { servicePids: { postgres: orphan } } as never
const reaped = await reapStaleStack(stale)
check('orphan postgres stopped', !isPidAlive(orphan), reaped)
const port3 = await freePort()
if (reaped.reusePostgresPort) setPgPort(reaped.reusePostgresPort)
else await initAndStartPostgres(port3)
let newErr = ''
try { await waitPostgres(20_000) } catch (e) { newErr = String(e) }
check('after reaping: postgres ready', newErr === '', newErr)
check('pg port is the fresh one', pgPort() === port3, pgPort())

// 4) stale state without pids (owner crashed before publish): postmaster.pid alone is enough
const live = listChildren().filter((c) => c.name === 'postgres' && c.proc.exitCode == null).map((c) => c.proc.pid!)
const reaped2 = await reapStaleStack(null)
check('postmaster.pid-only orphan stopped', live.every((p) => !isPidAlive(p)), reaped2)

for (const c of listChildren()) try { c.proc.kill('SIGKILL') } catch {}
rmSync(data, { recursive: true, force: true })
if (failed) { console.error(`${failed} check(s) failed`); process.exit(1) }
console.log('PROVE_STALE_POSTGRES_OK')
process.exit(0)
