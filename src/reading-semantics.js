// Shared contract for the image reviewer and the accessible reading renderer.
export const READING_LAYOUT_VERSION=3;
export const readingKinds=new Set(['title','heading','exercise','paragraph','list','quote','caption','table','footnote','header','footer','diagram','figure','callout']);
export const boxRoles=new Set(['definition','example','objectives','summary','note','warning']);
export function readingMetadata(block){
  const out={};
  if([1,2,3].includes(block.level))out.level=block.level;
  if(['opening','running'].includes(block.titleRole))out.titleRole=block.titleRole;
  if(typeof block.groupId==='string'&&/^[\w-]{1,48}$/.test(block.groupId))out.groupId=block.groupId;
  if(boxRoles.has(block.boxRole))out.boxRole=block.boxRole;
  if(block.kind==='table')out.headerRows=block.headerRows===0?0:1;
  if(block.kind==='diagram'){
    out.diagram=undefined;
    const graph=block.diagram;
    if(graph&&Array.isArray(graph.nodes)&&graph.nodes.length>0&&graph.nodes.length<=40&&Array.isArray(graph.edges)&&graph.edges.length<=80){
      const ids=new Set();
      const nodes=graph.nodes.map(node=>{
        if(!node||typeof node.id!=='string'||!/^[\w-]{1,32}$/.test(node.id)||ids.has(node.id)||typeof node.text!=='string'||!node.text.trim()||node.text.length>1500)return null;
        ids.add(node.id);return {id:node.id,text:node.text.trim()};
      });
      const edges=graph.edges.map(edge=>edge&&ids.has(edge.from)&&ids.has(edge.to)?{from:edge.from,to:edge.to,label:String(edge.label||'').slice(0,250)}:null);
      if(nodes.every(Boolean)&&edges.every(Boolean))out.diagram={nodes,edges};
    }
  }
  return out;
}
