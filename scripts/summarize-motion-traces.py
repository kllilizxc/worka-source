"""Summarize raw Chrome traces, including this fixture's out-of-process notes.
python3 scripts/summarize-motion-traces.py /tmp/evidence
CPU durations are unioned per thread to avoid nested-event double counting.
GPU-process CPU work is not hardware GPU elapsed time. RAF is separate evidence.
"""
import bisect, collections, gzip, json, math, pathlib, statistics, sys, urllib.parse
root=pathlib.Path(sys.argv[1]); results=[]
render={'UpdateLayoutTree':'style','Layout':'layout','PrePaint':'prepaint','Paint':'paint'}
scripts={'FunctionCall','FireAnimationFrame','EventDispatch','RunMicrotasks','TimerFire','EvaluateScript','v8.compile'}
tasks={'RunTask','ThreadControllerImpl::RunTask','Scheduler::RunTask'}
def quantile(values,p):
    values=sorted(values)
    return values[min(len(values)-1,max(0,math.ceil(len(values)*p)-1))] if values else 0

def union(intervals):
    result=[]
    for a,b in sorted(intervals):
        if result and a<=result[-1][1]: result[-1]=(result[-1][0],max(b,result[-1][1]))
        elif b>a: result.append((a,b))
    return result

def frame_ids(tree):
    tree=tree.get('frameTree',tree)
    return {tree['frame']['id']} | set().union(*(frame_ids(c) for c in tree.get('childFrames',[])))

def linked(args,ids):
    if not isinstance(args,dict): return False
    return any((key in ('frame','frameId') and isinstance(value,str) and value in ids) or linked(value,ids) for key,value in args.items())

for path in sorted(root.glob('*.trace.json.gz')):
    if '-initial' in path.name: continue
    condition_path=path.with_name(path.name.replace('.trace.json.gz','.condition.json'))
    condition=json.loads(condition_path.read_text()) if condition_path.exists() else {}
    events=json.load(gzip.open(path,'rt'))['traceEvents']
    marks=[e for e in events if e.get('name','').startswith('worka-bench:')]
    if not marks:continue
    host_pid=marks[0]['pid']; host_tid=marks[0]['tid']; byname={e['name']:e['ts'] for e in marks}
    windows=sorted((e['ts'],byname[e['name'][:-5]+'end']) for e in marks if e['name'].endswith('start'))
    ids=frame_ids(condition['frameTree']) if condition.get('frameTree') else set()
    ids|={t['targetId'] for t in condition.get('oopFramesBefore',[])+condition.get('oopFramesAfter',[])}
    inferred=set()
    if condition.get('frameTree'):
        tree=condition['frameTree'].get('frameTree',condition['frameTree'])
        port=urllib.parse.urlparse(tree['frame']['url']).port
        # Recover older trace captures from the fixture's exact note-script
        # URL and its frame ID. Keep this provenance distinct from ancestry.
        def note_frames(value):
            if not isinstance(value,dict):return
            if value.get('frame') and value.get('url')==f'http://127.0.0.1:{port}/note.js':inferred.add(value['frame'])
            for child in value.values():note_frames(child)
        for e in events:note_frames(e.get('args'))
    inferred-=ids;ids|=inferred
    scope=condition.get('traceScope');scope_issues=[];scope_evidence=[]
    if scope:
        expected=scope.get('frames',[])
        if scope.get('session')!='browser':scope_issues.append('Tracing was not started on a browser session')
        if scope.get('rootTargetId')!=condition.get('frameTree',{}).get('frameTree',{}).get('frame',{}).get('id'):scope_issues.append('Scope root differs from the frame tree')
        if {entry['frameId'] for entry in expected}!=ids:scope_issues.append('Scope does not cover every owned frame')
        if len({entry['frameId'] for entry in expected})!=len(expected):scope_issues.append('Duplicate scope frame')
        by_marker=collections.defaultdict(list)
        for e in events:
            if e.get('name','').startswith('worka-scope:'):by_marker[e['name']].append(e)
        for entry in expected:
            before=by_marker[entry['beforeMarker']];after=by_marker[entry['afterMarker']]
            evidence={**entry,'before':[{'pid':e['pid'],'tid':e['tid'],'ts':e['ts']} for e in before],
                      'after':[{'pid':e['pid'],'tid':e['tid'],'ts':e['ts']} for e in after]}
            scope_evidence.append(evidence)
            pairs={(e['pid'],e['tid']) for e in before+after}
            if not before or not after or len(pairs)!=1:scope_issues.append(f"Missing or inconsistent frame markers: {entry['frameId']}")
            if any(e['ts']>=windows[0][0] for e in before) or any(e['ts']<=windows[-1][1] for e in after):scope_issues.append(f"Frame marker inside action window: {entry['frameId']}")
        threads={(e['pid'],e['tid']) for evidence in scope_evidence for e in evidence['before']+evidence['after']}
        pids={pid for pid,tid in threads}
        if (host_pid,host_tid) not in threads:scope_issues.append('Host action thread is absent from the frame scope')
        named={(e['pid'],e['tid']) for e in events if e['name']=='thread_name' and e.get('args',{}).get('name')=='CrRendererMain'}
        if threads-named:scope_issues.append('A marked thread is not identified as CrRendererMain')
    else:
        # Target ancestry alone cannot prove that Tracing captured the target's
        # renderer. Older page-session captures remain useful host/native data,
        # with the missing proof explicit instead of a false verified flag.
        scope_issues.append('No per-frame before/after process evidence; OOP coverage unproved')
        pids={host_pid}|{e['pid'] for e in events if linked(e.get('args'),ids)}
        threads={(e['pid'],e['tid']) for e in events if e['name']=='thread_name' and e['pid'] in pids and e.get('args',{}).get('name')=='CrRendererMain'}|{(host_pid,host_tid)}
    begin_groups=collections.defaultdict(list)
    for e in events:
        if e['pid']==host_pid and e['name']=='BeginFrame':begin_groups[e.get('args',{}).get('layerTreeId')].append(e['ts'])
    begins=sorted(set(max(begin_groups.values(),key=len))) if begin_groups else sorted({e['ts'] for e in events if e['pid']==host_pid and e['name']=='AnimationFrame' and e.get('ph')=='b'})
    cadence=statistics.median([b-a for a,b in zip(begins,begins[1:]) if 3000<b-a<30000]) if len(begins)>1 else 1000000/60
    starts=[[a]+[t for t in begins if a<t<b] for a,b in windows]
    costs=collections.defaultdict(lambda:collections.defaultdict(list))
    stages=collections.defaultdict(lambda:collections.defaultdict(list))
    for e in events:
        if e.get('ph')!='X' or not e.get('dur'):continue
        thread=(e['pid'],e['tid']);name=e['name'];a=e['ts'];b=a+e['dur']
        if thread in threads:
            if name in render: stages[render[name]][thread].append((a,b));costs['mainRendering'][thread].append((a,b))
            if name in render or name in scripts: costs['mainInstrumentedBusy'][thread].append((a,b))
            if name in tasks: costs['mainCPU'][thread].append((a,b))
        if e['pid'] in pids and name=='RasterTask':costs['rasterCPU'][thread].append((a,b))
        if name=='Display::DrawAndSwap':costs['displayDrawCPU'][thread].append((a,b))
        if name=='SkiaOutputSurfaceImplOnGpu::FinishPaintRenderPass':costs['gpuRenderPassCPU'][thread].append((a,b))
    def summarize(by_thread):
        frames=[collections.defaultdict(float) for _ in windows];actions=[0.0]*len(windows)
        for spans in by_thread.values():
            for a,b in union(spans):
                for i,(left,right) in enumerate(windows):
                    begin=max(a,left);end=min(b,right)
                    if end<=begin:continue
                    actions[i]+=(end-begin)/1000
                    boundaries=starts[i]
                    index=max(0,bisect.bisect_right(boundaries,begin)-1)
                    while begin<end:
                        stop=min(end,boundaries[index+1] if index+1<len(boundaries) else right)
                        frames[i][index]+=(stop-begin)/1000;begin=stop;index+=1
        active=[v for frame in frames for v in frame.values() if v>0]
        count=sum(len(s) for s in starts)
        return {'totalMs':sum(actions),'perObservedFrameMs':sum(actions)/count,'activeFrameP50Ms':quantile(active,.5),'activeFrameP95Ms':quantile(active,.95),'activeFrameMaxMs':max(active,default=0),'activeFrames':len(active),'perActionMs':actions,'medianActionMs':statistics.median(actions),'maxActionMs':max(actions)}
    measures={key:summarize(value) for key,value in costs.items()}
    renderer_measures={str(pid):{key:summarize({thread:spans for thread,spans in value.items() if thread[0]==pid}) for key,value in costs.items() if key in ('mainCPU','mainRendering','mainInstrumentedBusy','rasterCPU')} for pid in sorted(pids)}
    result={'file':path.name,'hostPid':host_pid,'rendererPids':sorted(pids),'mainThreads':sorted(threads),'frameScopeVerified':bool(scope_evidence) and not scope_issues,'scopeIssues':scope_issues,'scopeEvidence':scope_evidence,'noteFramesRecoveredFromScriptUrl':sorted(inferred),'cadenceMs':cadence/1000,'observedFrames':sum(len(s) for s in starts),'windowsMs':[(b-a)/1000 for a,b in windows], 'measures':measures,'rendererMeasures':renderer_measures,'stages':{key:summarize(value) for key,value in stages.items()},'build':condition.get('build'), 'limitations':['Display/GPU-process CPU events cover the browser instance; hardware GPU time unavailable','Observed headless compositor cadence is not physical 60/120 Hz display evidence','Frame buckets sum CPU across owned renderer threads, not presentation frame elapsed time','mainInstrumentedBusy omits uninstrumented native work; use mainCPU where available']}
    results.append(result); del events
(root/'trace-summary.json').write_text(json.dumps(results,indent=2))
for r in results:
    print(r['file'],'render',round(r['measures']['mainRendering']['medianActionMs'],3),'mainCPU',round(r['measures'].get('mainCPU',{}).get('medianActionMs',0),3),'raster',round(r['measures'].get('rasterCPU',{}).get('medianActionMs',0),3),'draw',round(r['measures'].get('displayDrawCPU',{}).get('medianActionMs',0),3),'scoped',r['frameScopeVerified'])
