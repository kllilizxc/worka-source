import {featureArchived} from './branch-state.js';

/** Consume one projected feature at a time; retain only counts and three cards. */
export function compactTrackerState(data) {
  let totalCount=0,activeCount=0;
  const features=[];
  for(const feature of data.features){
    totalCount++;
    if(featureArchived(feature))continue;
    activeCount++;
    if(features.length===3)continue;
    let totalPrs=0,mergedPrs=0;
    for(const link of feature.links)for(const pr of link.prs??[]){
      if(pr.observation?.data?.state==='closed')continue;
      totalPrs++;
      if(pr.observation?.data?.state==='merged')mergedPrs++;
    }
    features.push({id:feature.id,title:feature.title,summary:feature.summary??'',next:feature.next??'',archived:false,
      totalPrs,mergedPrs,links:feature.links.map(link=>({repo:link.repo,repoName:link.repoName??link.repo})),
      ...(feature.execution?{execution:feature.execution}:{})});
  }
  return {serverUrl:data.serverUrl,status:data.runtimeError?'error':'running',totalCount,activeCount,
    archivedCount:totalCount-activeCount,errors:data.errors??[],features};
}
