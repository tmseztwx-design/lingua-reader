import React,{useEffect,useId,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {Player} from '@remotion/player';
import {useCurrentFrame,interpolate} from 'remotion';

const illustration='/illustrations/translator-rear.jpg';
// The illustration is a true rear view. Only the writing hand is displaced;
// head, shoulders and furniture retain their physical orientation.
const handMask='data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1536" height="1024"><defs><radialGradient id="hand"><stop stop-color="white"/><stop offset="1" stop-color="white" stop-opacity="0"/></radialGradient></defs><ellipse cx="1150" cy="570" rx="125" ry="160" fill="url(#hand)"/></svg>');
export function TranslatorStudio(){
  const frame=useCurrentFrame(),uid=useId().replaceAll(':',''),cycle=frame%180;
  const x=Math.round(128+110*Math.sin(frame*Math.PI/5));
  const y=Math.round(128+75*Math.sin(frame*Math.PI/8));
  const ink=interpolate(cycle,[0,135,155,179],[1,0,0,1],{extrapolateLeft:'clamp',extrapolateRight:'clamp'});
  const steam=interpolate(cycle%90,[0,25,89],[0,.5,0]);
  return <svg viewBox="0 0 1536 1024" style={{display:'block',width:'100%',height:'100%'}} aria-hidden="true">
    <defs><filter id={uid+'write'} x="0" y="0" width="100%" height="100%" colorInterpolationFilters="sRGB">
      <feFlood floodColor="#808080" result="neutral"/>
      <feImage href={handMask} x="0" y="0" width="1536" height="1024" result="mask"/>
      <feFlood floodColor={`rgb(${x},${y},128)`} result="motion"/>
      <feComposite in="motion" in2="mask" operator="in" result="localMotion"/>
      <feComposite in="localMotion" in2="neutral" operator="over" result="map"/>
      <feDisplacementMap in="SourceGraphic" in2="map" scale="14" xChannelSelector="R" yChannelSelector="G"/>
    </filter></defs>
    <image href={illustration} width="1536" height="1024" filter={`url(#${uid}write)`}/>
    <g fill="none" stroke="#70634e" strokeWidth="1.7" strokeLinecap="round" opacity=".7">
      <path d="M1060 620q6-8 10 0t11-2q5-7 9-1t13-3q5-6 10 0t12-3q5-6 9-2" pathLength="1" strokeDasharray="1" strokeDashoffset={ink}/>
      <path d="M1070 637q4-7 9-1t10-1q7-8 11-2t12-2q7-7 11-1t13-3" pathLength="1" strokeDasharray="1" strokeDashoffset={ink}/>
    </g>
    <g fill="none" stroke="#7e8994" strokeWidth="2.4" opacity={steam} transform={`translate(0,${-(cycle%90)/3})`}>
      <path d="M1310 490q-12-16 0-31t-1-30M1335 490q-9-12 0-25"/>
    </g>
  </svg>;
}
function StudioPlayer({host}){
  const ref=useRef(null),[reduced,setReduced]=useState(()=>matchMedia('(prefers-reduced-motion: reduce)').matches);
  useEffect(()=>{
    const preference=matchMedia('(prefers-reduced-motion: reduce)');
    const motion=()=>setReduced(preference.matches);preference.addEventListener('change',motion);
    let visible=true;
    const update=()=>{const card=host.closest('.import-journey');if(!ref.current)return;if(!preference.matches&&visible&&!document.hidden&&card?.dataset.state==='working')ref.current.play();else ref.current.pause();};
    const state=new MutationObserver(update);state.observe(host.closest('.import-journey'),{attributes:true,attributeFilter:['data-state']});
    const intersection=new IntersectionObserver(entries=>{visible=entries[0]?.isIntersecting;update();});intersection.observe(host);
    document.addEventListener('visibilitychange',update);update();
    return()=>{state.disconnect();intersection.disconnect();preference.removeEventListener('change',motion);document.removeEventListener('visibilitychange',update);};
  },[host,reduced]);
  if(reduced)return <img src={illustration} alt="译者背对读者，伏案核对书本并书写" style={{width:'100%',display:'block'}}/>;
  return <Player ref={ref} component={TranslatorStudio} compositionWidth={1536} compositionHeight={1024} durationInFrames={180} fps={30} loop controls={false} autoPlay={host.closest('.import-journey')?.dataset.state==='working'} numberOfSharedAudioTags={0} clickToPlay={false} style={{width:'100%'}} errorFallback={()=> <img src={illustration} alt="伏案翻译的背影" style={{width:'100%'}}/>}/>;
}
const roots=new Map();
const detach=new MutationObserver(()=>{for(const [host,root]of roots){if(!host.isConnected){root.unmount();roots.delete(host);}}});
let observing=false;
export function mountStudio(host){
  if(!host?.isConnected||roots.has(host))return;
  if(!observing){detach.observe(document.body,{childList:true,subtree:true});observing=true;}
  const root=createRoot(host);roots.set(host,root);root.render(<StudioPlayer host={host}/>);
}
