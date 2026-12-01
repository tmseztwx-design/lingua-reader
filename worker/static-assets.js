// Assets are compressed only inside the Worker bundle to keep the module small.
// Always emit decoded bytes: the Sites dispatch layer owns HTTP compression and
// may normalize Content-Encoding. Forwarding gzip bytes here can expose binary
// data as HTML if a proxy strips or rewrites that header.
export function embeddedAssets(assets){
  return async request=>{
    if(!['GET','HEAD'].includes(request.method))return new Response('Method not allowed',{status:405});
    const pathname=new URL(request.url).pathname;
    const key=pathname==='/'?'/index.html':pathname==='/favicon.ico'?'/favicon.svg':pathname;
    const asset=assets[key];if(!asset)return new Response('Not found',{status:404});
    const headers=new Headers({'Content-Type':asset.type,'Cache-Control':'private, no-cache','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'});
    if(request.method==='HEAD')return new Response(null,{headers});
    const compressed=Uint8Array.from(atob(asset.body),c=>c.charCodeAt(0));
    return new Response(new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip')),{headers});
  };
}
