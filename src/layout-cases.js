export function addLayoutExport(cloud,root){
  const button=document.createElement('button');
  button.type='button';button.className='account-link';button.textContent='导出本账号排版案例';
  root.querySelector('header')?.append(button);
  button.onclick=async()=>{
    button.disabled=true;
    try{
      const cases=[];let cursor=0;
      do{
        const result=await cloud.callFunction('scribe-queue',{action:'layoutCases',cursor});
        cases.push(...result.cases);cursor=result.nextCursor;
      }while(cursor!==null);
      const link=document.createElement('a');
      link.download='scribe-layout-cases.json';
      link.href=URL.createObjectURL(new Blob([JSON.stringify({cases})],{type:'application/json'}));
      link.click();setTimeout(()=>URL.revokeObjectURL(link.href),30000);
      button.textContent='已导出 '+cases.length+' 个案例 · 再次导出';
    }catch(error){button.textContent='导出失败，点击重试';button.title=error.message;}
    finally{button.disabled=false;}
  };
}
