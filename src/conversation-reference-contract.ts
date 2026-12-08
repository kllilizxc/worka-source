import type { CommentContextV1 } from './comment-contract';

/** Routing is fixed when selection begins; captured objects are evidence, not destinations. */
export type ConversationReferenceOwner = { desktopId: string; sessionId: string };
/** Original visible event, frozen with the draft. It never grants delivery authority. */
export type HomeReplyReference = { sessionId: string; messageId: string };
export type ConversationReferenceScreenshot = {
  assetId: string;
  sha256: string;
  mediaType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
  capturedAt: number;
};
export type ConversationReferenceInput = {
  referenceId: string;
  body: string;
  // Capture geometry is shared; legacy comment-image ownership is not.
  context: Omit<CommentContextV1, 'image'>;
  screenshot?: ConversationReferenceScreenshot;
  source: { id: string; label: string };
};
export type ConversationReference = ConversationReferenceInput & {
  schemaVersion: 1;
  owner: ConversationReferenceOwner;
  createdAt: number;
  revision: number;
};
export type ReferenceAttachment =
  | { type: 'image'; mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; data: string; name?: string }
  | { type: 'file'; receiptId: string };
export type HomeReplyQuote = { requestId: string; replyContext: HomeReplyReference; preview?: string };
export type RecordMessageRoute = {record:{noteId:string;recordId?:string};target:'owner'|'note';additional?:{record:{noteId:string;recordId?:string};target:'owner'|'note'}[]};
export type ReferenceDelivery = { route?:RecordMessageRoute; annotation?:boolean; replyContext?: HomeReplyReference; mode: 'queue' | 'steer'; attachments: ReferenceAttachment[] };
export type AnnotationPin = { id:string; desktopId:string; sessionId:string; body:string; context:CommentContextV1; status:'sent'|'replied'|'fixed'; reply?:string; sentAt:number };
export type ReferenceSubmission = {
  locale?: string;
  requestId: string;
  owner: ConversationReferenceOwner;
  references: { referenceId: string; revision: number }[];
  state: 'prepared' | 'accepted' | 'failed' | 'unknown';
  createdAt: number;
  /** First durable confirmation of native acceptance, including late receipt recovery. */
  acceptedAt?: number;
  nativeMessageId?: string;
  replyContext?: HomeReplyReference;
  replyPreview?: string;
};
