import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';
const result=await build({
  entryPoints:[fileURLToPath(new URL('../src/review-ui.js',import.meta.url))],
  bundle:true,write:false,format:'iife',globalName:'reviewModule'
});
export const reviewBundle=result.outputFiles[0].text+'\nconst {installReview}=reviewModule;';
