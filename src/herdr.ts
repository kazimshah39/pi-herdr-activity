// Adapted from Herdr's Pi integration v9 (Apache-2.0, see NOTICE).
// Modified to serialize session and state reports, coalesce changes and cancel on teardown.
import { createConnection, type Socket } from 'node:net';
import { posix, win32 } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';

export type State = 'working' | 'blocked' | 'idle';
export interface Output {
  refresh(ctx: ExtensionContext, reason?: string): void;
  publish(state: State, message?: string): void;
  close(): void;
}
type Report = { method: string; params: Record<string, unknown> };

// Herdr's native Pi session restore and session replacement require this exact pair.
// This is a replacement for its Pi hook, not an additional reporter.
const identity = { source: 'herdr:pi', agent: 'pi' };
let sequence = Date.now() * 1000;

function deliver(endpoint: string, line: string, signal: AbortSignal, timeout: number) {
  return new Promise<boolean>((resolve) => {
    let socket: Socket;
    try {
      socket = createConnection({ path: endpoint, signal });
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => socket.destroy(), timeout);
    timer.unref();
    socket.once('connect', () => socket.write(line));
    socket.once('data', () => {
      resolve(true);
      socket.destroy();
    });
    socket.once('error', () => socket.destroy());
    socket.once('close', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

export function reporter(socketPath: string, pane: string): Output {
  const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\' + socketPath : socketPath;
  const controller = new AbortController();
  const { signal } = controller;
  let reference: Record<string, string> = {};
  let sending = false;
  let session: Report | undefined;
  let state: Report | undefined;
  let last: { state: State; message?: string } | undefined;

  async function drain() {
    if (sending) return;
    sending = true;
    try {
      while (!signal.aborted && (session || state)) {
        const next = session ?? state!;
        if (session) session = undefined;
        else state = undefined;
        sequence = Math.max(sequence + 1, Date.now() * 1000);
        const line = JSON.stringify({
          id: 'pi-activity:' + sequence, method: next.method,
          params: { ...identity, pane_id: pane, seq: sequence, ...reference, ...next.params },
        }) + '\n';
        if (await deliver(endpoint, line, signal, 500) || signal.aborted) continue;
        if (!await deliver(endpoint, line, signal, 1500)) last = undefined;
      }
    } finally {
      sending = false;
    }
  }

  return {
    refresh(ctx: ExtensionContext, reason?: string) {
      const file = ctx.sessionManager.getSessionFile();
      const id = ctx.sessionManager.getSessionId();
      if (file && (posix.isAbsolute(file) || win32.isAbsolute(file))) reference = { agent_session_path: file };
      else if (id) reference = { agent_session_id: id };
      else return;
      session = { method: 'pane.report_agent_session', params: { session_start_source: reason } };
      void drain();
    },
    publish(value: State, message?: string) {
      if (last?.state === value && last.message === message) return;
      last = { state: value, message };
      state = { method: 'pane.report_agent', params: last };
      void drain();
    },
    close() { controller.abort(); },
  };
}
