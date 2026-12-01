import test from 'node:test';
import assert from 'node:assert/strict';
import {gzipSync} from 'node:zlib';
import {readFileSync,readdirSync} from 'node:fs';
import {embeddedAssets} from '../worker/static-assets.js';

const html='<!doctype html><html lang="zh-CN"><meta charset="UTF-8"><h1>设置管理员密码</h1></html>';
const encode=(text,type)=>({body:gzipSync(text).toString('base64'),type});
test('Sites HTML is decoded UTF-8 regardless of browser compression negotiation or stripped headers',async()=>{
  const serve=embeddedAssets({'/index.html':encode(html,'text/html; charset=utf-8')});
  for(const accept of ['gzip, deflate, br, zstd','gzip','identity','']){
    const response=await serve(new Request('https://scribe.test/',{headers:{'Accept-Encoding':accept}}));
    assert.equal(response.status,200);assert.equal(response.headers.get('content-encoding'),null);
    const bytes=new Uint8Array(await response.arrayBuffer());assert.notDeepEqual([...bytes.slice(0,2)],[31,139]);
    assert.equal(new TextDecoder().decode(bytes),html);
  }
});
test('JS, CSS, binary and HEAD responses preserve types and exact decoded contents',async()=>{
  const wasm=Uint8Array.from([0,97,115,109,1,0,0,0]),serve=embeddedAssets({'/a.js':encode('console.log("中文")','text/javascript; charset=utf-8'),'/a.css':encode('body{color:navy}','text/css; charset=utf-8'),'/a.wasm':encode(wasm,'application/wasm')});
  assert.equal(await(await serve(new Request('https://scribe.test/a.js'))).text(),'console.log("中文")');
  assert.match((await serve(new Request('https://scribe.test/a.css'))).headers.get('content-type'),/^text\/css/);
  assert.deepEqual(new Uint8Array(await(await serve(new Request('https://scribe.test/a.wasm'))).arrayBuffer()),wasm);
  const head=await serve(new Request('https://scribe.test/a.js',{method:'HEAD'}));assert.equal(head.body,null);assert.equal(head.headers.get('content-encoding'),null);
});
test('actual deployment Worker returns original homepage, module and stylesheet bytes',async()=>{
  const {default:worker}=await import('../dist/server/index.js');
  const request=path=>worker.fetch(new Request('https://scribe.test'+path,{headers:{'Accept-Encoding':'gzip, br'}}),{}, {waitUntil(){}});
  const response=await request('/'),text=await response.text();
  assert.equal(text,readFileSync(new URL('../dist/index.html',import.meta.url),'utf8'));
  assert.match(text,/<html/i);assert.match(text,/Scribe/);assert.ok(!text.includes('\uFFFD'));
  const urls=[...text.matchAll(/(?:src|href)="(\/assets\/[^"?]+\.(?:js|css))"/g)].map(m=>m[1]);assert.ok(urls.length>=2);
  for(const url of urls){const resource=await request(url);assert.equal(resource.status,200);assert.equal(resource.headers.get('content-encoding'),null);assert.equal(await resource.text(),readFileSync(new URL('../dist'+url,import.meta.url),'utf8'));}
  const pdfWorker = readdirSync(new URL('../dist/assets/',import.meta.url))
    .find(name => /^pdf\.worker\..*\.mjs$/.test(name));
  assert.ok(pdfWorker, 'The production build includes the PDF module worker');
  const pdfResponse = await request('/assets/' + pdfWorker);
  assert.equal(pdfResponse.status,200);
  assert.match(pdfResponse.headers.get('content-type'),/^text\/javascript\b/);
  assert.equal(await pdfResponse.text(),readFileSync(new URL('../dist/assets/'+pdfWorker,import.meta.url),'utf8'));
});
