/** Human-readable signature shared by the tool schema and inter-session guidance. */
export const SESSION_SEND_SIGNATURE = 'session.send({sessionId | noteId | (newSession:true, noteId?), requestId, content, record?: {noteId, recordId}, title?, modelSelection?: {provider, model, reasoningEffort?}, contextMode?: "direct" | "summary" | "empty", delivery?: "steer" | "queue", replyToRequestId?})';
