import { useEffect, useState } from "react";

/**
 * Steps through `length` items, one every `every` ms, and wraps. It only runs while `active`; stopping keeps the current
 * item, so a pause (a hover, a focus, a hidden tab) resumes from where it was instead of jumping back to the first.
 */
export function useRotation(length: number, active: boolean, every: number): number {
  const [step, setStep] = useState(0);
  useEffect(() => {
    if (!active || length < 2) return;
    const advance = () => { if (document.visibilityState !== "hidden") setStep(current => current + 1); };
    const timer = setInterval(advance, every);
    return () => clearInterval(timer);
  }, [active, length, every]);
  return length > 0 ? step % length : 0;
}
