/**
 * Host half of `dsh-pro-tools`.
 *
 * Responsibilities, in order:
 *   1. declare the Config the settings page writes (`tray`, `features`),
 *   2. resolve the feature registry against that Config,
 *   3. deploy the desktop plugin module to `~/.dsh/pro-tools/desktop/plugin.cjs`,
 *      where the Electron main process can load it,
 *   4. publish the switch state to `~/.dsh/pro-tools/state.json`, which the
 *      desktop host polls to rebuild the tray menu,
 *   5. run the Host-side feature effects (client bundle patches, preference
 *      write-through) for the switches that own one,
 *   6. retract the state when the plugin unloads, so the tray never shows rows
 *      that belong to a plugin nobody runs.
 *
 * Both Config fields are `volatile`: a switch flip commits into the running
 * references and emits `loader/volatile-update` instead of re-activating this
 * plugin. That is what lets the settings page edit them live — and it is also
 * why every read here goes through `.get()` and why the reconcile runs again on
 * that event rather than only inside `apply`.
 *
 * @module dsh-pro-tools
 */

import Schema from '@deepseek-ai/schemastery';
import { FEATURES, resolveFeatureStates } from './features/index.js';
import { applyAutoExpand, autoExpandStatus, revertAutoExpand } from './lib/auto-expand.js';
import { foldOnCompletion, restoreCollapseTiming } from './lib/collapse-timing.js';
import { disableFullDisplay, enableFullDisplay } from './lib/full-display.js';
import { deployDesktopPlugin, removeLegacyTrayState, removeState, writeState } from './lib/state-file.js';

/**
 * Config schema of the bundle row.
 *
 * `volatile()` is required, not cosmetic: `SettingsForms.describe()` projects
 * only volatile fields, and a row with none is skipped entirely — the settings
 * page would then report that no Pro Tools row is active. Volatile output is a
 * `Volatile<T>` reference, so read values with `.get()`.
 */
export const Config = Schema.object({
  tray: Schema.boolean()
    .default(true)
    .volatile()
    .description('向桌面托盘的 dsh-pro-tools 段写入菜单项（需要已安装 desktop host）。'),
  features: Schema.dict(Schema.boolean())
    .default({})
    .volatile()
    .description('按功能 id 覆盖默认开关；未列出的功能使用该功能的默认值。'),
});

/**
 * Read one Config field, tolerating a plain value from a non-volatile caller.
 * @template T
 * @param {{ get: () => T } | T | undefined} field
 * @param {T} fallback
 * @returns {T}
 */
function readField(field, fallback) {
  if (field !== null && typeof field === 'object' && typeof field.get === 'function') {
    const value = field.get();
    return value === undefined ? fallback : value;
  }
  return field === undefined ? fallback : field;
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {{ tray?: unknown, features?: unknown }} [config] - resolved Config.
 */
export function apply(ctx, config) {
  /** Current switch values; re-read after every volatile commit. */
  const read = () => ({
    tray: readField(config?.tray, true) !== false,
    features: readField(config?.features, {}),
  });

  /** Publish the tray state document the desktop host polls. */
  const publish = (trayEnabled, states) => {
    if (!trayEnabled) {
      removeState();
      return;
    }
    const deployed = deployDesktopPlugin();
    removeLegacyTrayState();
    const written = writeState(states);
    const enabled = Object.entries(written.features).filter(([, on]) => on === true).map(([id]) => id);
    console.info(`dsh-pro-tools: desktop plugin ${deployed.changed ? 'updated' : 'ready'}, enabled: ${enabled.join(', ') || 'none'}`);
  };

  /**
   * Host-side effects of the switches that own one.
   *
   * `auto-expand` patches two client bundles and pins the Chat fold timing to
   * completion; turning it off reverts both. `full-display` sets the Chat work
   * details to `verbose` and remembers the previous mode. Every step is
   * idempotent, so the reconcile can run again on each volatile commit.
   *
   * Order matters: both write `ui-chat.transcriptView` (via different fields),
   * and `full-display` must be applied last so it wins when both are on —
   * verbose is the stronger promise, and its own off-switch restores whatever
   * `auto-expand` left behind.
   */
  const runFeatureEffects = (states) => {
    const settings = ctx.get('settings');

    if (states['auto-expand'] === true) {
      const applied = applyAutoExpand();
      if (!applied.ok) console.warn(`dsh-pro-tools: auto-expand not applied — ${applied.message}`);
      else if (applied.changed.length > 0) console.info(`dsh-pro-tools: auto-expand applied to ${applied.changed.join(', ')}`);
      // next-input would keep the latest turn expanded, the opposite of "fold when the answer ends".
      if (settings !== undefined) {
        const folded = foldOnCompletion(settings);
        if (folded.message !== '') console.warn(`dsh-pro-tools: collapse timing not switched — ${folded.message}`);
        else if (folded.changed) console.info(`dsh-pro-tools: collapse timing ${String(folded.previous)} -> completion`);
      }
    } else {
      const reverted = revertAutoExpand();
      if (!reverted.ok) console.warn(`dsh-pro-tools: auto-expand not reverted — ${reverted.message}`);
      else if (reverted.changed.length > 0) console.info(`dsh-pro-tools: auto-expand reverted on ${reverted.changed.join(', ')}`);
      if (settings !== undefined) {
        const restored = restoreCollapseTiming(settings);
        if (restored.message !== '') console.warn(`dsh-pro-tools: collapse timing not restored — ${restored.message}`);
        else if (restored.changed) console.info(`dsh-pro-tools: collapse timing restored to ${String(restored.restored)}`);
      }
    }

    if (settings === undefined) return;
    if (states['full-display'] === true) {
      const shown = enableFullDisplay(settings);
      if (shown.message !== '') console.warn(`dsh-pro-tools: full display not enabled — ${shown.message}`);
      else if (shown.changed) console.info(`dsh-pro-tools: work details ${String(shown.previous)} -> verbose`);
    } else {
      const hidden = disableFullDisplay(settings);
      if (hidden.message !== '') console.warn(`dsh-pro-tools: full display not disabled — ${hidden.message}`);
      else if (hidden.changed) console.info(`dsh-pro-tools: work details restored to ${String(hidden.restored)}`);
    }
  };

  /** Apply the current switch values: publish the tray document, then the effects. */
  const reconcile = () => {
    const { tray, features } = read();
    const states = resolveFeatureStates(features);
    try {
      publish(tray, states);
    } catch (error) {
      console.warn('dsh-pro-tools: could not publish the desktop state', error);
    }
    try {
      runFeatureEffects(states);
    } catch (error) {
      console.warn('dsh-pro-tools: a feature effect failed', error);
    }
  };

  reconcile();

  // A volatile commit keeps this instance running, so it must reconcile itself.
  ctx.on('loader/volatile-update', () => { reconcile() });

  // A DSH upgrade replaces the client bundles under the installation, which
  // silently drops the auto-expand patches while this process keeps running.
  // Re-check on a slow timer so the feature recovers without a manual toggle;
  // every step is idempotent and a clean bundle costs two file reads.
  const REPATCH_INTERVAL_MS = 60_000;
  const repatchTimer = setInterval(() => {
    try {
      const { features } = read();
      const states = resolveFeatureStates(features);
      if (states['auto-expand'] !== true) return;
      const status = autoExpandStatus();
      if (status.state === 'patched') return;
      console.info(`dsh-pro-tools: auto-expand lost its patches (${status.state}) — reapplying`);
      reconcile();
    } catch (error) {
      console.warn('dsh-pro-tools: auto-expand re-check failed', error);
    }
  }, REPATCH_INTERVAL_MS);
  // Never hold the process open just for this timer.
  if (typeof repatchTimer.unref === 'function') repatchTimer.unref();

  ctx.effect(() => () => {
    clearInterval(repatchTimer);
    try {
      removeState();
    } catch (error) {
      console.warn('dsh-pro-tools: could not retract the desktop state', error);
    }
  }, 'pro-tools: retract desktop state');
}

/** Exported for the verification script: the registry the page renders from. */
export { FEATURES };
