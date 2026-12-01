// Preserve IDs, cards, text, review schedule and progress. Do not keep an obsolete
// Enter session binding which would cause the sync layer to strip cached text.
export function portableBackup(payload){
  const result=structuredClone(payload),source=result.state||result;
  for(const document of [...(source.docs||[]),...(source.deletedDocs||[])]){
    if(document.cloudSessionId){document.previousCloudSessionId=document.cloudSessionId;delete document.cloudSessionId;delete document.cloudVersion;}
    if(document.serverDocumentId){document.previousServerDocumentId=document.serverDocumentId;delete document.serverDocumentId;}
    for(const page of document.sourcePages||[]){
      if(page.url&&(!page.url.startsWith('data:'))){page.previousOriginalName=page.name;page.originalNeedsImport=true;delete page.url;delete page.urlAt;}
      delete page.cloud;delete page.sourceFileId;
    }
  }
  return result;
}
