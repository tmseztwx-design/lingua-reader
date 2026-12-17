const normalize = text => String(text || '').replace(/\r\n?/g,'\n').trim();

export function paragraphsFromPage(data) {
  const blocks=(data.blocks||[]).flatMap(block=>block.paragraphs||[]);
  const median=values=>{
    const heights=values.filter(value=>Number.isFinite(value)&&value>0).sort((a,b)=>a-b);
    return heights[Math.floor(heights.length/2)]||0;
  };
  const lineHeight=line=>line?.bbox?.y1-line?.bbox?.y0;
  const typical=median(blocks.flatMap(paragraph=>(paragraph.lines||[]).map(lineHeight)));
  const input=blocks.length?blocks:normalize(data.text).split(/\n[ \t]*\n+/).map(text=>({text}));
  // Split separate list entries before normalizing OCR line breaks.
  return input.flatMap(paragraph=>{
    const parts=normalize(paragraph.text).split(/\n(?=\s*(?:[•●▪◦‣☆]|\d{1,3}[.)]|[a-zA-Z]\))\s+)/);
    return parts.length>1?parts.map(text=>({text})):paragraph;
  }).map(paragraph=>{
    const text=normalize(paragraph.text).replace(/[ \t]*\n[ \t]*/g,' ').replace(/[ \t]{2,}/g,' ');
    const lines=paragraph.lines||[],scale=typical&&lines.length<=2?median(lines.map(lineHeight))/typical:0;
    const {x0,y0,x1,y1}=paragraph.bbox||{};
    const box=[x0,y0,x1,y1],ocr={};
    if(scale>0)ocr.scale=Math.round(scale*100)/100;
    if(typical&&box.every(Number.isFinite)){ocr.box=box;ocr.lineHeight=typical;}
    return {text,...(Object.keys(ocr).length?{ocr}:{})};
  }).filter(paragraph=>paragraph.text);
}
