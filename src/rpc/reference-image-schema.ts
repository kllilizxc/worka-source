import * as s from './schema';
export const referenceImageAddress = s.object({ desktopId: s.text, sessionId: s.text, referenceId: s.text });
export const referenceImageUpload = s.object({ desktopId: s.text, sessionId: s.text, referenceId: s.text, capturedAt: s.number });
