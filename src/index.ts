// Modified Herdr Pi integration (Apache-2.0, see NOTICE): include the activity of
// pi-subagents without importing it, reading transcripts or requesting model turns.
import { randomUUID } from 'node:crypto';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { programStatus } from './desktop.ts';
import { reporter, type Output, type State } from './herdr.ts';

type Child = { id: string; status?: string; notificationPending?: boolean; settling?: boolean };
type ListReply = { success?: boolean; data?: { agents?: Child[] } };
const handoffMs = 300; // pi-subagents briefly batches notices before waking an idle parent.

function track(pi: ExtensionAPI, ctx: ExtensionContext, outputs: Output[]) {
  const children = new Map<string, string>();
  const workflows = new Set<string>();
  const blocks: (string | undefined)[] = [];
  let parent = !ctx.isIdle();
  let handoff = false;
  let timer: NodeJS.Timeout | undefined;
  let cancelRequest: (() => void) | undefined;
  let stopped = false;
  const subscriptions: (() => void)[] = [];

  function publish(state: State, message?: string) {
    for (const output of outputs) output.publish(state, message);
  }

  function update() {
    if (stopped) return;
    if (blocks.length) publish('blocked', blocks.at(-1));
    else if (parent || children.size || workflows.size || handoff) publish('working');
    else publish('idle');
  }

  function resetCheck() {
    clearTimeout(timer);
    cancelRequest?.();
  }

  // Take a fresh snapshot once the completion callback has queued its notice.
  // Only transitional states need a follow-up: queued cancellations may have
  // no event, and pending notifications and settling flags clear silently.
  function checkAfter(ms: number) {
    resetCheck();
    handoff = true;
    timer = setTimeout(reconcile, ms);
    timer.unref();
  }

  function reconcile() {
    resetCheck();
    const requestId = randomUUID();
    const channel = 'subagents:rpc:list';
    const off = pi.events.on(channel + ':reply:' + requestId, (raw) => {
      if (stopped) return;
      resetCheck();
      handoff = false;
      const reply = raw as ListReply | undefined;
      const agents = reply?.data?.agents;
      if (reply?.success && Array.isArray(agents)) {
        children.clear();
        for (const agent of agents) {
          if (agent.status === 'running' || agent.status === 'queued') children.set(agent.id, agent.status);
          else if (agent.notificationPending || agent.settling) children.set(agent.id, 'handoff');
        }
      }
      update();
      if (!parent && children.size && ![...children.values()].includes('running')) checkAfter(750);
    });
    cancelRequest = () => { off(); cancelRequest = undefined; };
    // No subagent package installed: fall back to the main Pi lifecycle.
    timer = setTimeout(() => { resetCheck(); handoff = false; update(); }, 100);
    timer.unref();
    pi.events.emit(channel, { requestId });
  }

  function listen(event: string, handler: (child: Child) => void) {
    subscriptions.push(pi.events.on('subagents:' + event, raw => {
      const child = raw as Child | undefined;
      if (child?.id && !stopped) handler(child);
    }));
  }

  for (const event of ['created', 'started']) listen(event, child => {
    if (child.status && !['queued', 'running'].includes(child.status)) return;
    resetCheck();
    children.set(child.id, child.status ?? 'running');
    update();
    if (child.status === 'queued' && !parent) checkAfter(750);
  });
  for (const event of ['completed', 'failed']) listen(event, child => {
    children.delete(child.id);
    checkAfter(handoffMs);
  });
  listen('workflow_started', run => { workflows.add(run.id); update(); });
  listen('workflow_settled', run => { workflows.delete(run.id); checkAfter(handoffMs); });
  subscriptions.push(pi.events.on('subagents:ready', reconcile));
  subscriptions.push(pi.events.on('subagents:disposed', () => {
    resetCheck();
    handoff = false;
    children.clear();
    workflows.clear();
    update();
  }));
  subscriptions.push(pi.events.on('herdr:blocked', raw => {
    const block = raw as { active?: boolean; label?: string } | undefined;
    if (block?.active) blocks.push(typeof block.label === 'string' ? block.label : undefined);
    else blocks.pop();
    update();
  }));

  if (parent) update();
  reconcile();
  return {
    start(current: ExtensionContext) {
      resetCheck();
      parent = true;
      for (const output of outputs) output.refresh(current);
      update();
    },
    settle() {
      parent = false;
      checkAfter(handoffMs);
    },
    close() {
      stopped = true;
      resetCheck();
      for (const unsubscribe of subscriptions) unsubscribe();
      for (const output of outputs) output.close();
    },
  };
}

export default function register(pi: ExtensionAPI) {
  const { HERDR_ENV, HERDR_SOCKET_PATH, HERDR_PANE_ID, HC_TERMINAL_ID } = process.env;
  const multiplexer = HERDR_ENV === '1' && HERDR_SOCKET_PATH && HERDR_PANE_ID;
  if (!multiplexer && !HC_TERMINAL_ID) return;
  let session: ReturnType<typeof track> | undefined;
  pi.on('session_start', (event, ctx) => {
    session?.close();
    session = undefined;
    if (ctx.mode !== 'tui') return;
    const outputs: Output[] = [];
    if (multiplexer) outputs.push(reporter(HERDR_SOCKET_PATH, HERDR_PANE_ID));
    const desktop = HC_TERMINAL_ID ? programStatus(ctx) : undefined;
    if (desktop) outputs.push(desktop);
    if (!outputs.length) return;
    for (const output of outputs) output.refresh(ctx, event.reason);
    session = track(pi, ctx, outputs);
  });
  pi.on('agent_start', (_, ctx) => session?.start(ctx));
  pi.on('agent_settled', (_, ctx) => {
    if (ctx.isIdle()) session?.settle();
  });
  pi.on('session_shutdown', () => {
    session?.close();
    session = undefined;
  });
}
