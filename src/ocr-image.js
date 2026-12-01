// Reduce large changes in background brightness without sharpening the original.
export function correctUnevenLighting(image) {
  const {width,height,data}=image;
  if(Math.max(width,height)<650)return false;
  let dark=0,light=0,samples=0;
  const gray=i=>Math.round((77*data[i]+150*data[i+1]+29*data[i+2])/256);
  for(let y=8;y<height;y+=16){
    for(let x=8;x<width;x+=16){
      const value=gray((y*width+x)*4);
      if(value<150)dark++;
      if(value>220)light++;
      samples++;
    }
  }
  if(dark<samples*.035||light<samples*.25)return false;
  const stride=width+1,sums=new Uint32Array(stride*(height+1));
  for(let y=1;y<=height;y++){
    let line=0;
    for(let x=1;x<=width;x++){
      line+=gray(((y-1)*width+x-1)*4);
      sums[y*stride+x]=sums[(y-1)*stride+x]+line;
    }
  }
  const radius=Math.max(12,Math.round(Math.max(width,height)*.035));
  for(let y=0;y<height;y++){
    const top=Math.max(0,y-radius),bottom=Math.min(height,y+radius+1);
    for(let x=0;x<width;x++){
      const left=Math.max(0,x-radius),right=Math.min(width,x+radius+1);
      const background=(sums[bottom*stride+right]-sums[bottom*stride+left]-sums[top*stride+right]+sums[top*stride+left])/
        ((right-left)*(bottom-top));
      const i=(y*width+x)*4,value=Math.max(0,Math.min(255,(gray(i)-background+50)*5));
      data[i]=data[i+1]=data[i+2]=value;
    }
  }
  return true;
}

export async function prepareOCRImage(blob) {
  const bitmap=await createImageBitmap(blob);
  const canvas=document.createElement('canvas');
  try{
    const scale=Math.min(1,2300/Math.max(bitmap.width,bitmap.height));
    canvas.width=Math.max(1,Math.round(bitmap.width*scale));
    canvas.height=Math.max(1,Math.round(bitmap.height*scale));
    const context=canvas.getContext('2d',{willReadFrequently:true});
    context.fillStyle='white';
    context.fillRect(0,0,canvas.width,canvas.height);
    context.drawImage(bitmap,0,0,canvas.width,canvas.height);
    const image=context.getImageData(0,0,canvas.width,canvas.height);
    const corrected=correctUnevenLighting(image);
    if(!corrected&&scale===1)return blob;
    if(corrected)context.putImageData(image,0,0);
    return await new Promise(resolve=>canvas.toBlob(result=>resolve(result||blob),'image/png'));
  }finally{bitmap.close();canvas.width=canvas.height=0;}
}
