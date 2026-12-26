import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

const SETTLE_MS = 450; // The integration debounces idle for about 300 ms.
const PANE = 'test-pane';
const SESSION = '/tmp/pi-test-session.jsonl';
let importNumber = 0;

async function harness(t, { mode = 'tui', idle = true, desktop = false } = {}) {
  // Keep the socket path short enough for macOS and Linux sockaddr_un.
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ha-'));
  const socketPath = path.join(dir, 's');
  const requests = [];
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          requests.push(JSON.parse(line));
        } catch {
          requests.push({ invalidRequest: line });
        }
        socket.write('{}\n');
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });

  const previous = Object.fromEntries(['HERDR_ENV', 'HERDR_SOCKET_PATH', 'HERDR_PANE_ID', 'HC_TERMINAL_ID']
    .map((key) => [key, process.env[key]]));
  for (const key of Object.keys(previous)) delete process.env[key];
  if (desktop) process.env.HC_TERMINAL_ID = 't1';
  else Object.assign(process.env, { HERDR_ENV: '1', HERDR_SOCKET_PATH: socketPath, HERDR_PANE_ID: PANE });
  const hooks = new Map();
  const listeners = new Map();
  const events = {
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(listener);
      return () => listeners.get(name)?.delete(listener);
    },
    emit(name, data) {
      for (const listener of [...(listeners.get(name) ?? [])]) listener(data);
    },
  };
  const agents = new Map();
  events.on('subagents:rpc:list', ({ requestId }) => {
    queueMicrotask(() => events.emit(`subagents:rpc:list:reply:${requestId}`, {
      success: true, data: { agents: [...agents.values()].map((agent) => ({ ...agent })) },
    }));
  });
  const pi = {
    events,
    on(name, handler) {
      if (!hooks.has(name)) hooks.set(name, []);
      hooks.get(name).push(handler);
    },
  };
  const reported = [];
  const terminal = { setProgramStatus: (status) => { reported.push(status); } };
  const ctx = {
    mode,
    ui: { setWidget: (_key, content) => { content?.({ terminal }); } },
    hasUI: true,
    isIdle: () => idle,
    sessionManager: { getSessionFile: () => SESSION, getSessionId: () => 'test-session' },
  };
  const hook = async (name, event = {}) => {
    for (const handler of hooks.get(name) ?? []) await handler(event, ctx);
  };
  const setAgent = (id, status, event, extra = {}) => {
    const agent = { id, status, ...extra };
    agents.set(id, agent);
    if (event) events.emit(`subagents:${event}`, agent);
  };
  const states = () => requests.filter((r) => r.method === 'pane.report_agent');
  const waitFor = async (predicate, description) => {
    const deadline = Date.now() + 2500;
    while (!predicate()) {
      assert.ok(Date.now() < deadline, `Timed out waiting for ${description}; requests: ${JSON.stringify(requests)}`);
      await delay(10);
    }
  };
  t.after(async () => {
    try { await hook('session_shutdown'); } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
  // Cache-busting also resets module-level state between independent sessions.
  const { default: register } = await import(`../src/index.ts?test=${++importNumber}`);
  register(pi);
  return { requests, reported, terminal, states, waitFor, hook, events, agents, setAgent, setIdle: (value) => { idle = value; } };
}

async function expectState(h, state, after = 0) {
  await h.waitFor(() => h.states().slice(after).some((r) => r.params.state === state), state);
}

function assertNoIdleSince(h, index) {
  assert.ok(h.states().slice(index).every((r) => r.params.state !== 'idle'),
    `Unexpected idle report: ${JSON.stringify(h.states().slice(index))}`);
}

test('TUI session and activity reports use the official Herdr protocol', async (t) => {
  const h = await harness(t);
  await h.hook('session_start', { reason: 'new' });
  await expectState(h, 'idle');
  await h.waitFor(() => h.requests.some((r) => r.method === 'pane.report_agent_session'), 'session report');
  const session = h.requests.find((r) => r.method === 'pane.report_agent_session');
  assert.equal(session.params.session_start_source, 'new');
  assert.equal(session.params.agent_session_path, SESSION);
  h.setIdle(false);
  const before = h.states().length;
  await h.hook('agent_start');
  await expectState(h, 'working', before);
  await h.waitFor(() => h.requests.filter((r) => r.method === 'pane.report_agent_session').length >= 2, 'agent session refresh');
  await delay(50);
  for (const request of h.requests) {
    assert.ok(['pane.report_agent_session', 'pane.report_agent'].includes(request.method));
    assert.equal(request.params.source, 'herdr:pi');
    assert.equal(request.params.agent, 'pi');
    assert.equal(request.params.pane_id, PANE);
    assert.equal(request.params.agent_session_path, SESSION);
    assert.ok(Number.isSafeInteger(request.params.seq));
  }
  const seqs = h.requests.map((r) => r.params.seq);
  assert.equal(new Set(seqs).size, seqs.length, 'report sequence numbers must be unique');
  // Socket delivery can race; sequence numbers identify the intended report order.
  const firstIdle = h.states().find((r) => r.params.state === 'idle');
  const working = h.states().find((r) => r.params.state === 'working');
  assert.ok(working.params.seq > firstIdle.params.seq);
});

test('subagent work prevents idle across completions, failures, resumes and duplicates', async (t) => {
  const h = await harness(t);
  await h.hook('session_start', { reason: 'new' });
  await expectState(h, 'idle');
  h.setIdle(false);
  await h.hook('agent_start');
  await expectState(h, 'working');
  h.setAgent('a', 'running', 'started');
  h.setAgent('a', 'running', 'started'); // duplicate must not create phantom work
  h.setAgent('b', 'running', 'started');
  h.setAgent('c', 'queued', 'created');
  h.setIdle(true);
  let checkpoint = h.states().length;
  await h.hook('agent_settled');
  await delay(SETTLE_MS);
  assertNoIdleSince(h, checkpoint);

  h.setAgent('a', 'completed', 'completed');
  h.setAgent('a', 'completed', 'completed');
  h.setAgent('b', 'error', 'failed');
  await delay(SETTLE_MS);
  assertNoIdleSince(h, checkpoint); // queued c still counts
  h.setAgent('c', 'running', 'started');
  h.setAgent('a', 'running', 'started'); // resume the same ID
  h.setAgent('c', 'completed', 'completed');
  await delay(SETTLE_MS);
  assertNoIdleSince(h, checkpoint); // resumed a still counts
  h.setAgent('a', 'completed', 'completed');
  await expectState(h, 'idle', checkpoint);
  checkpoint = h.states().length;
  await delay(SETTLE_MS);
  assertNoIdleSince(h, checkpoint); // no duplicate idle after final completion
});

test('pending completion and blocked state take precedence over idle', async (t) => {
  const h = await harness(t);
  await h.hook('session_start', { reason: 'new' });
  await expectState(h, 'idle');
  h.setIdle(false);
  await h.hook('agent_start');
  await expectState(h, 'working');
  h.setAgent('a', 'running', 'started');
  h.setIdle(true);
  await h.hook('agent_settled');
  const checkpoint = h.states().length;
  // Completion fires before pi-subagents has queued its notification. The
  // authoritative list reflects the pending notification by the next microtask.
  h.setAgent('a', 'completed', 'completed', { notificationPending: true });
  await delay(SETTLE_MS);
  assertNoIdleSince(h, checkpoint);
  h.events.emit('herdr:blocked', { active: true, label: 'Waiting for input' });
  await expectState(h, 'blocked', checkpoint);
  assert.equal(h.states().at(-1).params.message, 'Waiting for input');
  h.setIdle(false);
  await h.hook('agent_start');
  await delay(SETTLE_MS);
  assert.equal(h.states().at(-1).params.state, 'blocked');
  h.setAgent('a', 'completed', undefined);
  const blockedIndex = h.states().length;
  h.events.emit('herdr:blocked', { active: false });
  await expectState(h, 'working', blockedIndex);
  h.setIdle(true);
  const workingIndex = h.states().length;
  await h.hook('agent_settled');
  await expectState(h, 'idle', workingIndex);
});

test('reload uses live work, including silent queue cancellation and settling', async (t) => {
  const h = await harness(t);
  h.setAgent('queued', 'queued');
  await h.hook('session_start', { reason: 'reload' });
  await expectState(h, 'working');
  assertNoIdleSince(h, 0);
  h.setAgent('queued', 'stopped'); // no failed event when stopped before launch
  h.setAgent('unwinding', 'stopped', undefined, { settling: true });
  await delay(900);
  assertNoIdleSince(h, 0);
  h.setAgent('unwinding', 'stopped');
  await expectState(h, 'idle');
});

test('Pi without pi-subagents still reports turns and ignores stale settlement', async (t) => {
  const h = await harness(t, { idle: false });
  const emit = h.events.emit;
  h.events.emit = (event, data) => { if (event !== 'subagents:rpc:list') emit(event, data); };
  await h.hook('session_start', { reason: 'reload' });
  await expectState(h, 'working');
  await h.hook('agent_settled');
  await delay(SETTLE_MS);
  assertNoIdleSince(h, 0);
  h.setIdle(true);
  await h.hook('agent_settled');
  await expectState(h, 'idle');
});

test('shutdown cancels pending activity and ignores later events', async (t) => {
  const h = await harness(t);
  await h.hook('session_start', { reason: 'new' });
  await expectState(h, 'idle');
  h.setIdle(false);
  await h.hook('agent_start');
  await expectState(h, 'working');
  h.setIdle(true);
  await h.hook('agent_settled');
  await h.hook('session_shutdown');
  await delay(SETTLE_MS);
  const count = h.requests.length;
  h.setAgent('late', 'running', 'started');
  h.events.emit('herdr:blocked', { active: true, label: 'late' });
  await h.hook('agent_start');
  await delay(SETTLE_MS);
  assert.equal(h.requests.length, count, 'shutdown must stop later reports');
});

test('non-TUI sessions do not report, even when hasUI is true', async (t) => {
  for (const mode of ['rpc', 'json', 'print']) {
    await t.test(mode, async (t) => {
      const h = await harness(t, { mode });
      await h.hook('session_start', { reason: 'new' });
      await h.hook('agent_start');
      h.setAgent('a', 'running', 'started');
      h.events.emit('herdr:blocked', { active: true, label: 'ignored' });
      await h.hook('agent_settled');
      await delay(SETTLE_MS);
      assert.deepEqual(h.requests, []);
    });
  }
});

test('desktop app: done is held until background work ends', async (t) => {
  const h = await harness(t, { desktop: true });
  const pi = (state, extra = {}) => h.terminal.setProgramStatus({ state, app: 'pi', ...extra });
  const words = () => h.reported.map((status) => status.state);
  const original = h.terminal.setProgramStatus;
  await h.hook('session_start', { reason: 'new' });
  h.setIdle(false);
  await h.hook('agent_start');
  pi('working');
  h.setAgent('a', 'running', 'started');
  h.setIdle(true);
  await h.hook('agent_settled');
  pi('done', { message: 'my session' });
  await delay(SETTLE_MS);
  assert.ok(!words().includes('done'), 'done must wait for the subagent');
  assert.equal(words().at(-1), 'working');

  pi('error', { message: 'failed' });
  assert.equal(words().at(-1), 'error');
  pi('blocked', { kind: 'question' });
  assert.equal(words().at(-1), 'blocked');
  pi('done', { message: 'my session' });
  assert.equal(words().at(-1), 'working');
  h.events.emit('herdr:blocked', { active: true, label: 'Waiting for input' });
  assert.deepEqual([h.reported.at(-1).state, h.reported.at(-1).message], ['blocked', 'Waiting for input']);
  h.events.emit('herdr:blocked', { active: false });

  h.setAgent('a', 'completed', 'completed');
  await h.waitFor(() => words().at(-1) === 'done', 'held done');
  assert.equal(words().filter((word) => word === 'done').length, 1);
  assert.equal(h.reported.at(-1).message, 'my session');
  assert.deepEqual(h.requests, [], 'no old Herdr socket calls');
  await h.hook('session_shutdown');
  assert.equal(h.terminal.setProgramStatus, original);
});
