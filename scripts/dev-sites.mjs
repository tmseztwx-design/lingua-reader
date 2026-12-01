import {spawnSync} from 'node:child_process';
const result=spawnSync(process.execPath,['scripts/build-sites.mjs'],{stdio:'inherit'});
if(result.status)process.exit(result.status);
process.env.PORT||='8080';
await import('./preview-sites.mjs');
