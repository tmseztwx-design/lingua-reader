import {build} from 'esbuild';
import {spawnSync} from 'node:child_process';
import {readFile,writeFile,mkdir,readdir,stat,copyFile} from 'node:fs/promises';
import path from 'node:path';
import {gzipSync} from 'node:zlib';

const root=process.cwd(),runtime=path.join(root,'.sites-runtime');await mkdir(runtime,{recursive:true});
const vite=spawnSync(process.execPath,['node_modules/vite/bin/vite.js','build'],{cwd:root,stdio:'inherit'});if(vite.status)process.exit(vite.status);
const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.mjs':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.wasm':'application/wasm','.bcmap':'application/octet-stream','.ttf':'font/ttf','.pfb':'application/octet-stream','.icc':'application/vnd.iccprofile','.woff2':'font/woff2'};
const assets={};
async function walk(directory){for(const item of await readdir(directory,{withFileTypes:true})){const file=path.join(directory,item.name);if(item.isDirectory())await walk(file);else if(item.isFile()){const relative=path.relative(path.join(root,'dist'),file).replaceAll(path.sep,'/');if(relative.startsWith('server/')||relative.startsWith('.openai/'))continue;assets['/'+relative]={body:gzipSync(await readFile(file)).toString('base64'),type:types[path.extname(file)]||'application/octet-stream'};}}}
await walk(path.join(root,'dist'));
await writeFile(path.join(runtime,'assets.mjs'),'export default '+JSON.stringify(assets)+';');
await writeFile(path.join(runtime,'entry.mjs'),`import assets from './assets.mjs';
import {createWorker} from '../worker/index.js';
import {embeddedAssets} from '../worker/static-assets.js';
export default createWorker(embeddedAssets(assets));`);
await mkdir('dist/server',{recursive:true});
await build({entryPoints:[path.join(runtime,'entry.mjs')],outfile:'dist/server/index.js',format:'esm',platform:'browser',target:'es2022',bundle:true,minify:true,logLevel:'info'});
await mkdir('dist/.openai',{recursive:true});await copyFile('.openai/hosting.json','dist/.openai/hosting.json');
console.log('Sites Worker built; embedded assets:',Object.keys(assets).length,'module bytes:',(await stat('dist/server/index.js')).size);
