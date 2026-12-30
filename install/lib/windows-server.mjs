import { layout } from './paths.mjs';
import { holdWindowsOwner } from './windows-host.mjs';

const dirs = layout();
let ready = false;
let pending = false;
const close = holdWindowsOwner(dirs.home, dirs.standalone ?? dirs.current, () => {
  pending = true;
  if (ready) process.emit('SIGTERM');
});
process.once('exit', close);
await import('../../apps/server/src/main.ts');
ready = true;
if (pending) process.emit('SIGTERM');
