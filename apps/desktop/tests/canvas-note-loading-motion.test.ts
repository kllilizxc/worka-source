import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { pauseCanvasNoteLoading } from '../../../src/web/desktop/canvas/note-loading-motion';

test('only a running SDK loading pulse pauses during note motion and resumes on cleanup', () => {
  const view = new Window({ url: 'http://localhost/' });
  const shell = view.document.createElement('div'), live = view.document.createElement('div'), frame = view.document.createElement('iframe');
  live.className = 'note-frontend-live'; live.append(frame); shell.append(live); view.document.body.append(shell);
  const doc = frame.contentDocument!, target = doc.createElement('div'); target.className = 'worka-widget-loading-lines'; doc.body.append(target);
  const animation = (name: string, state: 'running' | 'paused') => ({ animationName: name, playState: state, effect: { target },
    pause() { this.playState = 'paused'; }, play() { this.playState = 'running'; } });
  const pulse = animation('worka-widget-loading-breathe', 'running'), alreadyPaused = animation('worka-widget-loading-breathe', 'paused'), reveal = animation('worka-loading-reveal', 'running');
  const animations = [pulse, alreadyPaused, reveal]; (doc as any).getAnimations = () => animations;
  const stop = pauseCanvasNoteLoading(shell as unknown as HTMLElement);
  expect(pulse.playState).toBe('paused'); expect(alreadyPaused.playState).toBe('paused'); expect(reveal.playState).toBe('running');
  const latePulse = animation('worka-widget-loading-breathe', 'running'); animations.push(latePulse);
  doc.dispatchEvent(new view.Event('animationstart')); expect(latePulse.playState).toBe('paused');
  stop(); expect(pulse.playState).toBe('running'); expect(latePulse.playState).toBe('running'); expect(alreadyPaused.playState).toBe('paused');
  const afterStop = animation('worka-widget-loading-breathe', 'running'); animations.push(afterStop);
  doc.dispatchEvent(new view.Event('animationstart')); expect(afterStop.playState).toBe('running');
});
