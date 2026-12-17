// Remove scan furniture without changing prose, equations or table cells.
export function cleanReadingText(value, kind = 'paragraph') {
  if (kind === 'table') return String(value || '').replace(/^\n+|\n+$/g,'');
  let text = String(value || '').replace(/[\u00ad\u200b\ufeff]/g,'').trim();
  if (!/[\p{L}\p{N}]/u.test(text)&&!/[∴∵∃∀⇔⇒→↔≤≥≠∑]/u.test(text)) return '';
  const formula=/[=<>±×÷]/u.test(text)||/\|\S[^|\n]{0,18}\S?\|/u.test(text);
  if (!formula) {
    text = text.replace(/^[|¦│┃]+\s*(?:1\s+)?(?=\d{1,3}[.)]\s)/u,'')
      .replace(/^[|¦│┃\]]+\s*(?=[A-Za-z])/u,'')
      .replace(/\s*[|¦│┃]+\s*$/u,'')
      .replace(/\s+[|¦│┃]+\s+/gu,' ');
  }
  return text.replace(/[ \t]{2,}/g,' ').trim();
}

export function cleanReadingParagraphs(paragraphs) {
  return (paragraphs || []).map((block,index) => {
    return {...block,sourceIndex:block.sourceIndex ?? index,text:cleanReadingText(block.text,block.kind)};
  }).filter(block => block.text);
}

export const needsChineseTranslation = block =>
  !['header','footer'].includes(block.kind) && /[A-Za-z]{2}/.test(block.text || '') &&
  !/[\u3400-\u9fff]/.test(block.translation || '');

// Strip only empty decorative badges, not real parenthetical words/formulae.
export function cleanHeadingText(value){
  let text=String(value||'').trim().replace(/^(?:(?:\(\s*\)|\[\s*\]|\{\s*\}|[|¦│┃💡])\s*)+/u,'');
  if(text.startsWith('[')&&!text.includes(']'))text=text.slice(1).trim();
  return text;
}
