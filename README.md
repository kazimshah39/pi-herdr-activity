# Pi Herdr Activity

Keep [Herdr](https://github.com/herdrdev/herdr) showing **Working** while [Pi](https://pi.dev) is waiting for background subagents. When the last child finishes and Pi processes its notification, the pane can go idle. No need to keep the main model talking or ask it to poll.

This is a community replacement for Herdr’s Pi state hook, not an official Herdr release. It works with ordinary Pi sessions and supervisors that delegate through [pi-subagents](https://github.com/tintinweb/pi-subagents). No special supervisor, API key or model configuration is required by this extension.

## Herdr desktop app or terminal multiplexer?

Both work, and the extension picks the right one by itself.

- **Desktop app (herdr-core / `hc`):** Pi already reports its own status to the terminal (OSC 7501). The extension holds Pi's **Done** or **Idle** until background agents finish. Pi's own errors and questions still show at once. Skip step 1 below.
- **Terminal multiplexer (`herdr`):** the extension reports through Herdr's local socket.

## Install

1. **Use one reporter.** If you have Herdr’s bundled Pi integration, disable `herdr-agent-state.ts` in `pi config`. Alternatively, append this entry to the `extensions` array in your user `~/.pi/agent/settings.json` (keep your other entries):

   ~~~json
   {
     "extensions": ["-extensions/herdr-agent-state.ts"]
   }
   ~~~

   This leaves the original file on disk. Without this exclusion, the two hooks can send conflicting states. You can skip this step if you don’t have the bundled hook.

2. Install the package and start a fresh Pi session in a Herdr pane:

   ~~~sh
   pi install git:github.com/kazimshah39/pi-herdr-activity
   ~~~

   To pin a version, append `@v0.1.0`. For an unpinned install, update with `pi update --extensions`. You can also use `/reload` once existing background jobs have finished. Reloading Pi can stop active jobs.

3. If you want background delegation and don’t have it yet, install `pi install npm:@tintinweb/pi-subagents` separately. Without it, this extension reports the main Pi session only.

Tested with Pi 1.10.0, Herdr 0.9.5, pi-subagents 0.27.0 and Node 24 on macOS. Use a Pi version with `agent_settled` and `ctx.mode`. CLI print, JSON and RPC sessions do not report, even when launched inside Herdr.

## What the sidebar means

| State | When |
| --- | --- |
| Blocked | An extension has signaled that human input is required through `herdr:blocked`. This takes priority over work. |
| Working | Pi is active, a tracked agent is queued or running, a workflow is active, or a completion is being handed back. |
| Idle / Done | Nothing is active after a short handoff delay. Herdr chooses the badge based on whether you’ve seen the result. This does not guarantee success. |

**Try it:** Ask Pi to delegate two tasks in the background and end its turn. Switch to a different workspace. The Pi workspace should stay busy when only the slower child remains. You can also inspect the state with `hc ls` (desktop app) or `herdr agent list` (multiplexer).

### How it works

- The extension adapts [Herdr’s Pi integration](https://github.com/herdrdev/herdr/blob/master/src/integration/assets/pi/herdr-agent-state.ts) to keep the native Pi session reference and state reports together. It uses the same `herdr:pi` source for native session restore, so it must replace rather than supplement that hook.
- It tracks agent IDs, not a counter. [Lifecycle events and in-process snapshots](https://github.com/tintinweb/pi-subagents/blob/master/docs/rpc.md) handle duplicates, resumes, quiet queue cancellations and notification delivery. It rechecks transient states locally, not via model requests. It does not inspect arbitrary shell jobs or agents from unrelated extensions.
- With the multiplexer, only the Herdr pane and Pi session identifiers or path, state, optional block label and protocol metadata go to Herdr’s local socket. No prompts, tool output or child results are forwarded. The extension adds no tools, system prompts, telemetry or external services.

## Remove

~~~sh
pi remove git:github.com/kazimshah39/pi-herdr-activity
~~~

Use the exact installed source from `pi list` if pinned. Re-enable the bundled hook in `pi config` or remove its exclusion, then start a fresh session. If you need to reinstall Herdr’s hook, run `herdr integration install pi`.

## Develop locally

~~~sh
git clone https://github.com/kazimshah39/pi-herdr-activity.git
cd pi-herdr-activity
npm ci
npm run check
pi install "$PWD"
~~~

Use either a local checkout or a packaged install, not both. Pi loads TypeScript directly. Use `/reload` after edits. The tests run against a disposable socket and simulated Pi events; they don’t touch a running Herdr session or use an AI provider. To switch back, remove the local path shown in `pi list` before installing the published version.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE) for the upstream attribution.
