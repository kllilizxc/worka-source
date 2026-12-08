import { Sparkle, Sparkles, Zap } from 'lucide-react';
import { useLayoutEffect, useRef } from 'react';
import { builtinResolver } from '../shared/mascot/renderer';
import { MascotPreview } from './MascotAppearanceChoices';
import './super-agent-illustration.css';

/** Product mascots form the illustration; no alternative artwork or loading catalog. */
export function SuperAgentIllustration({ scene, className = '', active = true }: {
  scene: 'model' | 'decision';
  className?: string;
  active?: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = root.current;
    if (!node) return;
    const fit = () => {
      const { width, height } = node.getBoundingClientRect();
      if (width > 0 && height > 0) node.style.setProperty('--welcome-art-scale', String(Math.min(1, width / 360, height / 350)));
    };
    const observer = new ResizeObserver(fit);
    observer.observe(node); fit();
    return () => observer.disconnect();
  }, []);
  const members = scene === 'model' ? [
    { position: 'left', bodyId: 'navy', eyesId: 'bean' },
    { position: 'right', bodyId: 'violet', eyesId: 'dots' },
    { position: 'lead', bodyId: 'cream', eyesId: 'pills' },
  ] : [
    { position: 'left', bodyId: 'cream', eyesId: 'bean' },
    { position: 'lead', bodyId: 'ink', eyesId: 'pills' },
  ];
  return <div ref={root} className={`super-agent-illustration ${className}`} data-scene={scene} data-active={active} aria-hidden="true">
    <div className="super-agent-illustration-stage">
      <span className="super-agent-illustration-wash" /><span className="super-agent-illustration-wash-small" />
      <span className="super-agent-illustration-plinth" />
      <span className="super-agent-illustration-bubble" data-position="left" /><span className="super-agent-illustration-bubble" data-position="right" />
      {members.map(({ position, bodyId, eyesId }) => <div className="super-agent-illustration-member" data-position={position} key={position}>
        <div className="super-agent-illustration-face"><MascotPreview appearance={{ bodyId, eyesId }} resolver={builtinResolver} animated={active} /></div>
      </div>)}
      {scene === 'decision' && <span className="super-agent-illustration-bolt"><Zap /></span>}
      <span className="super-agent-illustration-spark" data-position="top">{scene === 'model' ? <Sparkles /> : <Sparkle />}</span>
      <span className="super-agent-illustration-spark" data-position="bottom"><Sparkle /></span>
      <span className="super-agent-illustration-dot" data-position="top" /><span className="super-agent-illustration-dot" data-position="bottom" />
    </div>
  </div>;
}
