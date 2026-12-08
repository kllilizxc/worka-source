import type { WorkaExtensionHost } from '../../src/host';
import { PreviewEngine } from '../../src/preview/engine';
import { PreviewCoordinator } from './coordinator';
import { registerDomainProvider } from '../adapter-registration';
import {SharedPreviewCoordinator,sharedPreviewConfig,type SharedPreviewConfig} from './shared';

export async function registerCandidatePreview(host: WorkaExtensionHost,defaults?:SharedPreviewConfig) {
  let coordinator: PreviewCoordinator | undefined;
  let shared: SharedPreviewCoordinator | undefined;
  let paused = false;
  return registerDomainProvider(host, 'candidate-preview', scope => {
    scope.add(host.notePorts.preview.register(async (name, input, context) => {
      if (!host.previewProcesses) throw new Error('Preview process capability unavailable');
      const config=await sharedPreviewConfig(context,defaults);
      if(config){
        if(coordinator)await coordinator.detach(context.note.id);
        if(!shared){
          shared=new SharedPreviewCoordinator(host.previewProcesses.runCommand);
          if(paused)shared.pause();
        }
        return shared.command(name,input,context,config);
      }
      if(!coordinator){
        coordinator = new PreviewCoordinator(new PreviewEngine({manager: host.previewProcesses, dataRoot: host.dataRoot}), host.previewProcesses);
        if(paused)coordinator.pause();
      }
      return coordinator.command(name, input, context);
    }));
  }, undefined, async () => {await shared?.close();await coordinator?.close();}, {
    pause() {
      paused = true;
      coordinator?.pause();
      shared?.pause();
    },
    async inspect() {
      const coordState = coordinator ? await coordinator.parkSnapshot() : {idle: true, nextWakeAt: null};
      const sharedState = shared ? await shared.parkSnapshot() : {idle: true, nextWakeAt: null};
      let nextWakeAt: number | null = null;
      for (const ts of [coordState.nextWakeAt, sharedState.nextWakeAt]) {
        if (ts !== null && ts !== undefined) nextWakeAt = nextWakeAt === null ? ts : Math.min(nextWakeAt, ts);
      }
      return {idle: coordState.idle && sharedState.idle, nextWakeAt};
    },
    resume() {
      paused = false;
      coordinator?.resume();
      shared?.resume();
    },
  });
}
