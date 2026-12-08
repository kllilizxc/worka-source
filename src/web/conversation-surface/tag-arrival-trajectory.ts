import { springTrajectory, trajectoryAt, unit } from '../surface-motion';

export const TAG_ARRIVAL_DURATION = 220, TAG_LABEL_DURATION = 180, TAG_LABEL_OFFSET = -10;
export const TAG_SLIDE_SPRING = { response: .22, damping: .86, overshoot: 2 };
export const TAG_ALPHA_SPRING = { response: .2, damping: 1, overshoot: 0 };

/** The DOM and presenter use the same arrival tracks and handover velocity. */
export function chatArrivalTrajectory(travel: number) {
  return {
    plane: springTrajectory({ x: -travel, v: 0 }, 0, TAG_ARRIVAL_DURATION, TAG_SLIDE_SPRING),
    label: springTrajectory({ x: TAG_LABEL_OFFSET, v: 0 }, 0, TAG_LABEL_DURATION, TAG_SLIDE_SPRING),
    alpha: springTrajectory({ x: 0, v: 0 }, 1, TAG_LABEL_DURATION, TAG_ALPHA_SPRING),
  };
}
export function chatArrivalPose(trajectory: ReturnType<typeof chatArrivalTrajectory>, elapsed: number) {
  return { plane: trajectoryAt(trajectory.plane, elapsed).x, label: trajectoryAt(trajectory.label, elapsed).x,
    alpha: unit(trajectoryAt(trajectory.alpha, elapsed).x) };
}
