/** Prepare a separate simulator-only probe project in ignored verification data. */
import {mkdir,mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
const root=resolve(import.meta.dir,'../../..');
const recovery=process.argv[2]==='--recovery';
const font=process.argv[2]==='--font';
const bridge=process.argv[2]==='--bridge';
const pairing=process.argv[2]==='--pairing';
if(process.argv[2]&&!recovery&&!font&&!bridge&&!pairing)throw Error('Only --recovery, --font, --bridge or --pairing is supported');
const bundleId=recovery?'dev.worka.recoveryprobe':font?'dev.worka.fontprobe':bridge?'dev.worka.bridgeprobe':pairing?'dev.worka.pairingprobe':'dev.worka.eventkitprobe';
await mkdir(join(root,'.verification'),{recursive:true});
const base=await mkdtemp(join(root,'.verification/eventkit-probe-'));
const project=join(base,'EventKitProbe.xcodeproj');await mkdir(project);
let source=await readFile(join(root,'apps/ios/WorkaMobile.xcodeproj/project.pbxproj'),'utf8');
let entry=join(root,'apps/ios/Tests/Simulator',recovery?'RecoveryProbe.swift':font?'FontProbe.swift':'EventKitProbe.swift');
if(bridge||pairing){
 const original=await readFile(join(root,'apps/ios/App/WorkaMobileApp.swift'),'utf8');
 if(original.split('@main').length!==2)throw Error('Unexpected App entry markers');
 const name=pairing?'PairingProbe':'BridgeProbe';
 entry=join(base,name+'.generated.swift');
 await writeFile(entry,original.replace('@main','')+'\n'+await readFile(join(root,'apps/ios/Tests/Simulator',name+'.swift'),'utf8'));
 for(const file of ['DeviceSession.swift','NativePairingSession.swift'])source=source.replace(`path = App/${file};`,`path = ${JSON.stringify(join(root,'apps/ios/App',file))};`);
}else source=source.replace(/^.*A100000000000000000000(?:30|31|32|33) = .*\n/gm,'')
 .replace(/A100000000000000000000(?:30|31|32|33), /g,'')
 .replace(/, A100000000000000000000(?:30|31|32|33)/g,'');
source=source.replace('path = App/WorkaMobileApp.swift;',`path = ${JSON.stringify(entry)};`)
 .replace('relativePath = .;',`relativePath = ${JSON.stringify(join(root,'apps/ios'))};`)
 .replaceAll('"App/Simulator.entitlements"',JSON.stringify(join(root,'apps/ios/App/Simulator.entitlements')))
 .replaceAll('dev.worka.mobile',bundleId)
 .replaceAll('INFOPLIST_KEY_CFBundleDisplayName = Worka;',`INFOPLIST_KEY_CFBundleDisplayName = ${JSON.stringify(recovery?'Worka Recovery Probe':font?'Worka Font Probe':bridge?'Worka Bridge Probe':pairing?'Worka Pairing Probe':'Worka EventKit Probe')};`)
 .replace('INFOPLIST_FILE = "App/Debug-Info.plist";',`INFOPLIST_FILE = ${JSON.stringify(join(root,'apps/ios/App/Debug-Info.plist'))};`);
await writeFile(join(project,'project.pbxproj'),source);
console.log(JSON.stringify({project,base,bundleId,simulatorOnly:true}));
