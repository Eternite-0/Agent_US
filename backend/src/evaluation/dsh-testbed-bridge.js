import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MAX_REQUEST_BYTES = 20 * 1024;
const MAX_OUTPUT_CHARS = 128_000;

function respond(res, code, value) {
  if (!res.destroyed) res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(value));
}

async function readBounded(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) throw new Error('Request too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * A DSH worker gets a per-arm local Bash client, never Docker argv or the Docker
 * socket. The runner owns the adapter and maps the request into its one
 * existing network-none testbed. No endpoint, flags, env or adapter selection
 * are accepted from the caller.
 */
export async function startDshTestbedBridge(adapter, {
  timeoutMs = 120_000, shimRoot = '/var/tmp', maxCalls = 240,
} = {}) {
  if (adapter?.isSweBenchContainer !== true || adapter.network !== 'none' ||
      !adapter.containerId || typeof adapter.run !== 'function' ||
      typeof adapter.mapHostCwdToContainer !== 'function') {
    throw new Error('DSH testbed bridge requires an already assigned, network-none testbed');
  }
  const token = randomBytes(32).toString('hex');
  const controllers = new Set();
  const counts = { accepted: 0, succeeded: 0, rejected: 0 };
  let closed = false;
  const server = createServer(async (req, res) => {
    if (closed || req.method !== 'POST' || req.url !== '/exec' ||
        req.headers.authorization !== `Bearer ${token}`) {
      counts.rejected++;
      req.resume();
      respond(res, 403, { error: 'Testbed request rejected' });
      return;
    }
    let input;
    try {
      input = await readBounded(req);
      if (!input || Object.keys(input).sort().join(',') !== 'command,cwd' ||
          typeof input.command !== 'string' || !input.command.trim() || input.command.includes('\0') ||
          typeof input.cwd !== 'string' || !input.cwd || input.cwd.includes('\0')) throw new Error();
      // Validate before spawning; the adapter repeats canonical cwd and its existing
      // anti-cheat guard just before docker exec.
      adapter.mapHostCwdToContainer(input.cwd);
    } catch {
      counts.rejected++;
      respond(res, 400, { error: 'Invalid testbed command or cwd' });
      return;
    }
    if (closed || controllers.size || counts.accepted >= maxCalls) {
      counts.rejected++;
      respond(res, 429, { error: 'Testbed command unavailable' });
      return;
    }
    const ctrl = new AbortController();
    const stop = () => { if (!res.writableEnded) ctrl.abort(); };
    res.once('close', stop);
    controllers.add(ctrl);
    counts.accepted++;
    try {
      const result = await adapter.run(input.command, input.cwd, { timeoutMs, enforceContainerTimeout: true, signal: ctrl.signal });
      if (result.exitCode === 0) counts.succeeded++;
      respond(res, 200, { exitCode: result.exitCode, timedOut: Boolean(result.timedOut),
        stdout: String(result.stdout ?? '').slice(0, MAX_OUTPUT_CHARS),
        stderr: String(result.stderr ?? '').slice(0, MAX_OUTPUT_CHARS) });
    } catch {
      respond(res, 422, { error: 'Testbed command refused or interrupted' });
    } finally {
      res.off('close', stop);
      controllers.delete(ctrl);
    }
  });
  server.requestTimeout = 5_000;
  server.headersTimeout = 5_000;
  server.keepAliveTimeout = 1_000;
  let shimBinDir;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const endpoint = `http://127.0.0.1:${server.address().port}/exec`;
    // /tmp may be replaced by bubblewrap. Use a runner-owned host location
    // outside both /tmp and the bind-mounted /testbed directory.
    shimBinDir = mkdtempSync(join(shimRoot, 'dsh-testbed-'));
    chmodSync(shimBinDir, 0o755);
    const clientPath = join(shimBinDir, 'bash-client.mjs');
    writeFileSync(clientPath, `const argv = process.argv.slice(2);
if (argv.length !== 2 || !['-c', '-lc'].includes(argv[0])) {
  process.stderr.write('Unsupported testbed invocation\\n'); process.exit(126);
}
try {
  const res = await fetch(${JSON.stringify(endpoint)}, {
    method: 'POST', headers: { Authorization: ${JSON.stringify(`Bearer ${token}`)},
      'content-type': 'application/json' },
    body: JSON.stringify({ command: argv[1], cwd: process.cwd() }),
    signal: AbortSignal.timeout(${timeoutMs + 5_000}),
  });
  const result = await res.json();
  if (!res.ok) { process.stderr.write(String(result.error ?? 'Bridge denied request') + '\\n'); process.exitCode = 126; }
  else {
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    process.exitCode = Number.isInteger(result.exitCode) ? result.exitCode : 1;
  }
} catch { process.stderr.write('Assigned testbed bridge unavailable\\n'); process.exitCode = 126; }
`, { mode: 0o644 });
    const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
    writeFileSync(join(shimBinDir, 'bash'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(clientPath)} "$@"\n`, { mode: 0o755 });
    return {
      shimBinDir,
      snapshot: () => ({ ...counts }),
      async close() {
        if (closed) return;
        closed = true;
        for (const controller of controllers) controller.abort();
        server.closeAllConnections();
        const stopped = new Promise(resolve => server.close(resolve));
        rmSync(shimBinDir, { recursive: true, force: true });
        await stopped;
      },
    };
  } catch (error) {
    if (shimBinDir) rmSync(shimBinDir, { recursive: true, force: true });
    server.closeAllConnections();
    server.close();
    throw error;
  }
}
