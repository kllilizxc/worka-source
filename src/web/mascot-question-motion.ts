export const MASCOT_QUESTION_LOOK_UP = { gazeY: -.62, eyesY: -.7 };
export const MASCOT_ANSWER_HOLD_MS = 320;
export const MASCOT_ANSWER_DURATION_MS = 1180;

/** The accepted choice-response pose; all distances use the shared 64×56 face. */
export function mascotQuestionAnswerPose(elapsed: number) {
  const ease = (t: number) => t * t * (3 - 2 * t);
  const motionTime = Math.max(0, elapsed - MASCOT_ANSWER_HOLD_MS);
  const returning = Math.min(1, motionTime / 280);
  const remaining = 1 - ease(returning);
  const nodTime = motionTime - 180;
  const beat = (start: number, amplitude: number) => {
    const t = (nodTime - start) / 300;
    if (t <= 0 || t >= 1) return 0;
    return amplitude * (t < .38 ? ease(t / .38) : 1 - ease((t - .38) / .62));
  };
  const amount = beat(0, 1) + beat(330, .86);
  return {
    gazeY: .24 * amount + MASCOT_QUESTION_LOOK_UP.gazeY * remaining,
    eyesY: .65 * amount + MASCOT_QUESTION_LOOK_UP.eyesY * remaining,
    headY: 2.3 * amount,
    pitch: .70 * amount,
    scaleX: 1 + .012 * amount,
    scaleY: 1 - .012 * amount,
    eyeScaleY: 1 - .03 * amount,
  };
}
