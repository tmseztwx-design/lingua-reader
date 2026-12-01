export const MAX_AI_LANES = 8;

// Use a modest budget on small jobs. Administrators can still set a lower cap.
export function plannedLanes(pages, ceiling) {
  return Math.min(ceiling,Math.max(1,Math.ceil(pages/3)));
}

export function lanesAfterCooldown(lanes, resumeAt, now) {
  if(!resumeAt)return lanes;
  const elapsed=now-resumeAt;
  if(elapsed<15000)return 1;
  if(elapsed<45000)return Math.min(lanes,Math.max(2,Math.ceil(lanes/2)));
  return lanes;
}
