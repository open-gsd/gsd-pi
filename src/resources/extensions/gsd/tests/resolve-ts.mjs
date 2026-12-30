import { registerHooks } from 'node:module';
import * as distRedirect from './dist-redirect.mjs';

// Tests stop and pause auto-mode for real. Show nothing on the desktop.
process.env.GSD_DISABLE_DESKTOP_NOTIFICATIONS ??= '1';

// Register hook to redirect imports to the dist directory
registerHooks({
  resolve: distRedirect.resolve,
  load: distRedirect.load,
});
