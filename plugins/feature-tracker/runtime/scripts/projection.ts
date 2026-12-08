import {compactTrackerState} from '../../template/summary.js';
import type {Config,Feature,Snapshot} from './core';
import {repoKey,targetKey,prKey} from './core';
import {ciKey,ciWorkflows} from './ci';
import {relationView} from './sync';

export function projectFeature(f:Feature,fresh:Config,snapshot:Snapshot){
  return { ...f, links: f.links.map(l => {
        const repo = fresh.repos[l.repo]!;
        const deployments = l.targets.map(id => ({ id, ...fresh.targets[id]!, deploymentUrl: `https://${repoKey(repo)}/deployments`, service: fresh.targets[id]!.githubEnvironment, cluster: "GitHub", observation: snapshot.targets[targetKey(fresh, fresh.targets[id]!)] ?? null }));
        return { ciProjectUrl: repo.ci ? `https://${repoKey(repo)}/actions` : null, ciBranches: ["dev", "pre", "main"].filter(branch => ciWorkflows(repo, branch).length), cd: repo.cd ?? null, repo: l.repo, repoName: repoKey(repo), url: `https://${repoKey(repo)}`, prOnly: repo.prOnly === true, branches: l.branches ?? [], deployments,
          prs: l.prs.map(n => {
            const key = prKey(repo, n), observation = snapshot.prs[key];
            const ci = observation?.data?.mergeSha && repo.ci ? snapshot.ci?.[ciKey(repo, observation.data.mergeSha, observation.data.base)] ?? null : null;
            return { ci, number: n, url: key, baseHint: l.prBranches?.[String(n)] ?? null, observation: observation ?? null,
              relations: deployments.map(d => ({ target: d.id, environment: d.environment, ...relationView(repo, key, observation, d.observation ?? undefined, snapshot) })) };
          }) };
      }) };
}

/** Keep the full deployment graph in the tracker process, not the host cache. */
export function projectTrackerSummary(features:Iterable<Feature>,fresh:Config,snapshot:Snapshot,errors:unknown[]=[],runtimeError:string|null=null){
    let deploying=false;
    function* projected(){
      for(const feature of features){
        const value=projectFeature(feature,fresh,snapshot);
        deploying ||= value.links.some(link=>link.deployments.some(target=>target.observation?.data?.rows?.some(row=>row.status==='Deploying')));
        yield value;
      }
    }
    const result=compactTrackerState({features:projected(),errors,runtimeError});
    return {summary:result,intervalMs:(deploying?fresh.deployingIntervalSeconds:fresh.intervalSeconds)*1000};
}
