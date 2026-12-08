"""Run with browser-harness < scripts/profile-motion-browser.py.
One condition/run per invocation. Environment: WORKA_MOTION_OUTPUT, _VARIANT,
_SCENE (chat/note/switch/tag/overlap), _RUN, _WIDTH. Read-only loopback fixture.
"""
import os, json, time, gzip, pathlib, hashlib, atexit
driver_sha256 = hashlib.sha256(pathlib.Path(os.environ.get('WORKA_MOTION_DRIVER_PATH', 'scripts/profile-motion-browser.py')).read_bytes()).hexdigest()
root = pathlib.Path(os.environ['WORKA_MOTION_OUTPUT']); root.mkdir(parents=True, exist_ok=True)
variant = os.environ.get('WORKA_MOTION_VARIANT', 'candidate')
scene = os.environ.get('WORKA_MOTION_SCENE', 'chat')
run = os.environ.get('WORKA_MOTION_RUN', '1'); width = int(os.environ.get('WORKA_MOTION_WIDTH', '1728'))
port = int(os.environ.get('WORKA_MOTION_PORT', '4317')) + (1 if variant == 'baseline' else 0)
switch_mode = os.environ.get('WORKA_MOTION_SWITCH_MODE', 'warm')
scene_label = scene if scene != 'switch' or switch_mode == 'warm' else f'switch-{switch_mode}'
name = f'{variant}-{scene_label}-{width}-{run}'
for tab in list_tabs():
    if tab['url'] in (f'http://localhost:{port}/', f'http://localhost:{4317 if port==4318 else 4318}/') and 'Worka expansion' in tab['title']:
        close_tab(tab)
# A separate browser context also separates renderer processes from unrelated
# local apps. Global GPU-process events remain explicitly unattributed.
context = cdp('Target.createBrowserContext', disposeOnDetach=False)['browserContextId']
def dispose_context():
    try: cdp('Target.disposeBrowserContext', browserContextId=context)
    except Exception: pass
atexit.register(dispose_context)
target = cdp('Target.createTarget', url='about:blank', browserContextId=context)['targetId']
target_session = switch_tab(target)
cdp('Page.enable')
cdp('Network.enable')
query = '?chatCount=12&expandedSwitch' if scene == 'switch' and switch_mode == 'cold' else '?chatCount=4&expandedSwitch' if scene == 'switch' and switch_mode == 'eviction' else ''
goto_url(f'http://localhost:{port}/{query}'); wait_for_load()
cdp('Emulation.setDeviceMetricsOverride', width=width, height=960, deviceScaleFactor=1, mobile=False)
# A real reduced-motion matchMedia condition may be selected separately. No JS override.
cdp('Emulation.setEmulatedMedia', features=[{'name':'prefers-reduced-motion','value':os.environ.get('WORKA_MOTION_REDUCED','no-preference')}])
for _ in range(100):
    if js("!!window.__expansionFixture?.actions && !!document.querySelector('iframe.native-conversation-frame')?.contentWindow?.__nativeFixture"): break
    time.sleep(.1)
else: raise RuntimeError('Fixture not ready')
js("document.querySelector('.fixture-toolbar > details').open=false")
# Same production controllers and common fixture content; only the selected source differs.
js("window.__benchNative=document.querySelector('iframe.native-conversation-frame').contentWindow.__nativeFixture;window.__benchActions=window.__expansionFixture.actions")
build_root = pathlib.Path(os.environ.get('WORKA_MOTION_BUILD_ROOT', str(root.parent/'ab')))
build_manifest = json.loads((build_root/variant/'build-manifest.json').read_text())
served_root = pathlib.Path(os.environ.get('WORKA_MOTION_SERVED_ROOT', str(root.parent/'ab')))
if json.loads((served_root/variant/'build-manifest.json').read_text()) != build_manifest:
    raise RuntimeError('Served build differs from the preserved build manifest')
loaded_bundles = []
for event in drain_events():
    if event.get('session_id') != target_session or event['method'] != 'Network.responseReceived': continue
    response = event['params']['response']
    if not response['url'].startswith(f'http://localhost:{port}/'): continue
    path = response['url'].rsplit('/', 1)[-1]
    expected = next((item for item in build_manifest['bundles'] if item['path'] == path), None)
    if expected is None: continue
    content = cdp('Network.getResponseBody', requestId=event['params']['requestId'])
    if content.get('base64Encoded'): raise RuntimeError('Unexpected binary code response')
    digest = hashlib.sha256(content['body'].encode()).hexdigest()
    if digest != expected['sha256']: raise RuntimeError(f'Loaded code differs from preserved bundle: {path}')
    loaded_bundles.append({'path':path,'sha256':digest})
cdp('Network.disable')
if not {'host.js', 'native.js'}.issubset({item['path'] for item in loaded_bundles}):
    raise RuntimeError(f'Host/native code responses were not verified: {loaded_bundles}')
# Verify the complete served artifact set. The fixture server serves these
# immutable files verbatim. Note resource URLs are inspected separately below;
# no claim is made that Blink retained a readable note response buffer.
for item in build_manifest['bundles']:
    if hashlib.sha256((served_root/variant/item['path']).read_bytes()).hexdigest() != item['sha256']:
        raise RuntimeError(f"Served artifact changed: {item['path']}")
# Identical probe mode in A/B. Trace-only mode removes the fixture's permanent
# RAF (not product work) so it cannot force idle BeginMainFrame/Layerize passes.
# Separate acceptance runs retain RAF samples and input-to-next-frame evidence.
raf_sampling = os.environ.get('WORKA_MOTION_RAF_SAMPLING', '0') == '1'
js(f"window.__fixtureFrameSampling({str(raf_sampling).lower()});document.querySelector('iframe.native-conversation-frame').contentWindow.__fixtureFrameSampling({str(raf_sampling).lower()})")
if os.environ.get('WORKA_MOTION_STREAM') == '1': js('window.__benchNative.stream(true)')
for _ in range(2):
    js("window.__benchNative.action('expand')"); time.sleep(.65)
    js("window.__benchNative.action('collapse')"); time.sleep(.65)
if scene in ('note','overlap'):
    js('window.__benchActions.openNote()'); time.sleep(1.2)
    js('window.__benchActions.closeNote()'); time.sleep(1.2)
js("window.__benchNative.action('expand');window.__benchNative.scrollMiddle()")
time.sleep(.7)
if scene == 'switch' and switch_mode != 'cold':
    # Restore every session expanded before measuring a pure session switch.
    # A fire-and-forget expand at time zero can otherwise address the old binding.
    for _ in range(4 if switch_mode == 'eviction' else 3):
        js('window.__benchActions.switchChat()'); time.sleep(.25)
        js("window.__benchNative.action('expand')"); time.sleep(.7)
frame_tree = cdp('Page.getFrameTree')
def tree_frames(tree):
    tree = tree.get('frameTree', tree)
    return [tree['frame']] + [frame for child in tree.get('childFrames', []) for frame in tree_frames(child)]
def owned_oop_frames():
    # Page.getFrameTree omits OOP notes. Follow only this isolated context's
    # actual target/frame ancestry, including descendants of an OOP target.
    parents = {frame['id'] for frame in tree_frames(frame_tree)}
    targets = cdp('Target.getTargets')['targetInfos']; owned = []
    while True:
        found = [t for t in targets if t.get('type') == 'iframe' and t['targetId'] not in parents and
                 (t.get('parentFrameId') in parents or t.get('parentId') in parents)]
        if not found: break
        for t in found:
            parents.add(t['targetId'])
            owned.append({k:t.get(k) for k in ('targetId','type','parentId','parentFrameId')} | {'url':t['url'].split('?')[0]})
    return owned
oop_before = owned_oop_frames()
scope_frames = []
scope_sessions = {}
note_resources = []
for entry in [{'targetId':target, 'type':'page'}] + oop_before:
    sid = target_session if entry['targetId'] == target else cdp('Target.attachToTarget', targetId=entry['targetId'], flatten=True)['sessionId']
    cdp('Page.enable', session_id=sid)
    scope_sessions[entry['targetId']] = sid
    tree = cdp('Page.getFrameTree', session_id=sid)
    for frame in tree_frames(tree):
        scope_frames.append({'frameId':frame['id'],'targetId':entry['targetId'],'type':entry['type'],
                             'parentFrameId':frame.get('parentId',entry.get('parentFrameId')),'url':frame['url'].split('?')[0],
                             'beforeMarker':f"worka-scope:{frame['id']}:before",'afterMarker':f"worka-scope:{frame['id']}:after"})
    if entry['type'] == 'iframe':
        timing = cdp('Runtime.evaluate', session_id=sid, expression='performance.getEntriesByType("resource").map(entry=>entry.name.split("?")[0])', returnByValue=True)
        if timing.get('exceptionDetails'): raise RuntimeError('Note resource URL inspection failed')
        url = f'http://127.0.0.1:{port}/note.js'
        if url not in timing['result'].get('value',[]): raise RuntimeError('Expected note module URL was not loaded')
        note_resources.append({'frameId':entry['targetId'],'url':url,'servedSHA256':next(item['sha256'] for item in build_manifest['bundles'] if item['path']=='note.js')})
if len({frame['frameId'] for frame in scope_frames}) != len(scope_frames): raise RuntimeError('Duplicate scope frame')
def mark_scope(phase):
    for entry in scope_frames:
        marker = json.dumps(entry[f'{phase}Marker'])
        if entry['frameId'] == entry['targetId']:
            result = cdp('Runtime.evaluate', session_id=scope_sessions[entry['targetId']], expression=f'performance.mark({marker});true', returnByValue=True)
        else:
            # The fixture's native frame is same-origin and belongs to the
            # page target. Its own mark proves its process/thread separately.
            if '/workbench/native' not in entry['url']: raise RuntimeError('Unknown same-process child frame')
            result = cdp('Runtime.evaluate', session_id=scope_sessions[entry['targetId']], expression=f'document.querySelector("iframe.native-conversation-frame").contentWindow.performance.mark({marker});true', returnByValue=True)
        if result.get('exceptionDetails'): raise RuntimeError('Scope marker failed')
browser_session = cdp('Target.attachToBrowserTarget')['sessionId']

session_expression = "(()=>{const d=document.querySelector('iframe.native-conversation-frame').contentDocument;return (d.querySelector('[data-worka-history-current] [data-conversation-session]') ?? d.querySelector('[data-conversation-session]'))?.dataset.conversationSession})()"
session_before = js(session_expression)
chat_count = 12 if switch_mode == 'cold' else 4 if switch_mode == 'eviction' else 3
chat_sessions = ['synthetic-session', 'synthetic-session-green', 'synthetic-session-rose'] + [f'synthetic-session-extra-{i}' for i in range(3, chat_count)]
if session_before not in chat_sessions: raise RuntimeError('Unknown prepared session')
session_index = chat_sessions.index(session_before)
js("window.__benchNoteFrame=document.querySelector('[data-frontend-note-id=\"fixture-note-0\"] iframe');true")
js('window.__benchActions.start()')
drain_events()
cdp('Tracing.start', session_id=browser_session, transferMode='ReturnAsStream', traceConfig={'recordMode':'recordAsMuchAsPossible', 'includedCategories':['toplevel','devtools.timeline','blink.user_timing','cc','gpu','viz','disabled-by-default-devtools.timeline.frame']})
mark_scope('before')
checks=[]
for i in range(8):
    if scene == 'chat': expression = f"window.__benchNative.action('{ 'collapse' if i%2==0 else 'expand'}')"
    elif scene == 'note': expression = f"window.__benchActions.{ 'openNote' if i%2==0 else 'closeNote'}()"
    elif scene == 'switch': expression = 'window.__benchActions.switchChat()'
    elif scene == 'tag': expression = 'window.__benchActions.flyTag()'
    elif scene == 'overlap': expression = f"window.__benchActions.{ 'openNote' if i%2==0 else 'closeNote'}();window.__benchNative.action('{ 'collapse' if i%2==0 else 'expand'}')"
    else: raise RuntimeError('Unknown scene')
    js(f"performance.mark('worka-bench:{scene}:{i}:start');{expression}")
    # Equal observation windows include the complete main movement in both A/B.
    time.sleep(1.2 if scene=='tag' else .7)
    js(f"performance.mark('worka-bench:{scene}:{i}:end')")
    check = js("(()=>{const shell=document.querySelector('[data-frontend-note-id=\"fixture-note-0\"]'),dialog=[...document.querySelectorAll('.note-detail-modal')].find(d=>d.dataset.commentNoteId==='fixture-note-0');return {host:document.querySelector('.native-conversation-popover').dataset.presentation,native:window.__benchNative.state.getSnapshot().view,loading:document.querySelector('.native-conversation-frame-wrap').hasAttribute('data-loading'),ownership:window.__benchNative.ownership?.(),note:{mode:shell?.dataset.mode,ready:shell?.dataset.presentationReady,frameCount:shell?.querySelectorAll('iframe').length,sameFrame:shell?.querySelector('iframe')===window.__benchNoteFrame,dialogOpen:!!dialog?.open,active:document.documentElement.hasAttribute('data-note-expanding')}}})()")
    check['session'] = js(session_expression)
    check['expectedSession'] = chat_sessions[(session_index+i+1) % chat_count] if scene == 'switch' else session_before
    if scene in ('note', 'overlap'):
        opened = i % 2 == 0
        note = check['note']; mode = 'expanded' if opened else 'compact'
        check['noteAccepted'] = note['mode'] == mode and note.get('ready') == mode and note['dialogOpen'] == opened and note['frameCount'] == 1 and note['sameFrame'] and not note['active']
    checks.append(check)
metrics = js('window.__benchActions.stop()')
metrics['sceneChecks']=checks
metrics['driverSHA256'] = driver_sha256
metrics['accepted']=metrics['accepted'] and all(not c['loading'] and c['host']==c['native'] and c['session']==c['expectedSession'] and (scene!='switch' or c['native']=='expanded') and c.get('noteAccepted', True) for c in checks)
if scene in ('note', 'overlap'):
    note = next((c for c in metrics['preservation']['noteChecks'] if c['noteId']=='fixture-note-0'), {})
    counters = metrics['host']['counters']; motion = metrics['noteMotion']
    metrics['noteSceneAccepted'] = all(note.get(k) for k in ('iframeIdentity','documentIdentity','editorIdentity','draftPreserved','caretPreserved','ready')) and abs(note.get('scrollTopDelta', float('inf'))) <= 2 and motion['residentIframeStable'] and motion['maxUnexpectedGhosts']==0 and not motion['final']['activeRootFlag'] and not motion['final']['openDialogs'] and motion['final']['shellPresentationReady']=='compact' and all(counters.get(k,0) >= 4 for k in ('noteMotionOpened','noteMotionClosed','notePaintedExpanded','notePaintedCompact'))
    metrics['accepted'] = metrics['accepted'] and metrics['noteSceneAccepted']
(root/f'{name}.metrics.json').write_text(json.dumps(metrics, indent=2))
mark_scope('after')
cdp('Tracing.end', session_id=browser_session)
oop_after = owned_oop_frames()
if {t['targetId'] for t in oop_before} != {t['targetId'] for t in oop_after}: raise RuntimeError('Owned OOP targets changed during capture')
stream = None; deadline = time.time()+55
while time.time()<deadline:
    for e in drain_events():
        if e['method']=='Tracing.tracingComplete':
            stream = e['params']['stream']; completion = e['params']
    if stream: break
    time.sleep(.25)
if not stream: raise RuntimeError('Trace completion timeout; preserve the metrics and recover the stream')
pending_markers = {entry[key] for entry in scope_frames for key in ('beforeMarker','afterMarker')}
tail = ''
with gzip.open(root/f'{name}.trace.json.gz', 'wt', compresslevel=3) as f:
    while True:
        chunk = cdp('IO.read', session_id=browser_session, handle=stream, size=1048576)
        if chunk.get('base64Encoded'): raise RuntimeError('Unexpected binary trace')
        data = chunk.get('data',''); f.write(data)
        pending_markers -= {marker for marker in pending_markers if marker in tail + data}
        tail = data[-200:]
        if chunk.get('eof'): break
cdp('IO.close',session_id=browser_session,handle=stream)
if pending_markers: raise RuntimeError(f'Trace omitted {len(pending_markers)} owned-frame markers')
ownership_end = js('window.__benchNative.ownership?.()')
js('window.__benchNative.teardown?.()')
ownership_disposed = js('window.__benchNative.ownership?.()')
if ownership_disposed is not None:
    metrics['ownershipDisposed'] = ownership_disposed
    metrics['accepted'] = metrics['accepted'] and ownership_disposed['references'] == 0
    (root/f'{name}.metrics.json').write_text(json.dumps(metrics, indent=2))
(root/f'{name}.condition.json').write_text(json.dumps({'variant':variant,'scene':scene,'switchMode':switch_mode,'isolatedBrowserContext':True,'run':run,'width':width,'rafSampling':raf_sampling,'stream':os.environ.get('WORKA_MOTION_STREAM')=='1','browser':cdp('Browser.getVersion'),'viewport':js('({width:innerWidth,height:innerHeight,dpr:devicePixelRatio,reduced:matchMedia("(prefers-reduced-motion:reduce)").matches,visibility:document.visibilityState})'),'ownershipEnd':ownership_end,'ownershipDisposed':ownership_disposed,'trace':completion,'traceScope':{'session':'browser','rootTargetId':target,'frames':scope_frames,'allMarkerNamesCaptured':True},'frameTree':frame_tree,'oopFramesBefore':oop_before,'oopFramesAfter':oop_after,'build':build_manifest,'loadedBundles':loaded_bundles,'noteResources':note_resources,'noteCodeVerification':'complete served file hashes plus actual resource timing URLs; host/native loaded response bytes verified separately'},indent=2))
print(json.dumps({'name':name,'accepted':metrics['accepted'],'frames':metrics['host']['framesMs'],'errors':metrics['host']['errors'],'trace':str(root/f'{name}.trace.json.gz')}))
close_tab()
cdp('Target.disposeBrowserContext', browserContextId=context)
