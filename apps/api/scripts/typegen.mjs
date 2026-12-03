// Generate worker-configuration.d.ts from wrangler.jsonc only. Wrangler would otherwise add every
// key in a local .dev.vars to the Env type, making the committed types depend on one machine.
import { execSync } from 'node:child_process';
import { existsSync, renameSync } from 'node:fs';

const hidden = existsSync('.dev.vars') ? '.dev.vars.typegen' : null;
if (hidden) renameSync('.dev.vars', hidden);
try {
  execSync('npx wrangler types', { stdio: 'inherit' });
} finally {
  if (hidden) renameSync(hidden, '.dev.vars');
}
