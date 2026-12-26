// Herdr's desktop app reads only the terminal's program status (OSC 7501), which Pi
// already reports for its own runs. Hold Pi's done/idle while background work remains
// instead of writing a second, competing status to the terminal.
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Output, State } from './herdr.ts';

type WidgetFactory = Extract<Parameters<ExtensionContext['ui']['setWidget']>[1], (...args: never[]) => unknown>;
type Terminal = Parameters<WidgetFactory>[0]['terminal'];
type Status = Parameters<Terminal['setProgramStatus']>[0];

const widget = 'pi-herdr-activity';

// Extensions get no direct terminal handle. A widget factory receives the TUI
// synchronously, so mount an empty one and remove it again.
function findTerminal(ctx: ExtensionContext) {
  let terminal: Terminal | undefined;
  ctx.ui.setWidget(widget, tui => {
    terminal = tui.terminal;
    return { render: () => [], invalidate() {} };
  });
  ctx.ui.setWidget(widget, undefined);
  return terminal;
}

export function programStatus(ctx: ExtensionContext): Output | undefined {
  const terminal = findTerminal(ctx);
  if (typeof terminal?.setProgramStatus !== 'function') return;
  const original = terminal.setProgramStatus;
  // Pi skips repeated reports, so after /reload its current status is only here.
  let latest = (terminal as unknown as { programStatus?: Status }).programStatus ?? { state: 'idle', app: 'pi' };
  let activity: { state: State; message?: string } = { state: 'idle' };
  let sent = JSON.stringify(latest);
  let closed = false;

  function current(): Status {
    // Pi's own dialogs and errors need the user, so they always win.
    if (latest.state === 'blocked' || latest.state === 'error' || latest.state === 'clear') return latest;
    if (activity.state === 'blocked') return { state: 'blocked', app: latest.app, message: activity.message };
    if (activity.state === 'working' && latest.state !== 'working') return { ...latest, state: 'working' };
    return latest;
  }

  function send() {
    const status = current();
    const key = JSON.stringify(status);
    if (key === sent) return;
    sent = key;
    original.call(terminal, status);
  }

  const wrapped = (status: Status) => {
    if (closed) return original.call(terminal, status);
    latest = status;
    send();
  };
  terminal.setProgramStatus = wrapped;

  return {
    refresh() {},
    publish(state, message) {
      activity = { state, message };
      send();
    },
    close() {
      if (closed) return;
      activity = { state: 'idle' };
      send();
      closed = true;
      // Leave a later wrapper in place; ours only passes through from now on.
      if (terminal.setProgramStatus === wrapped) terminal.setProgramStatus = original;
    },
  };
}
