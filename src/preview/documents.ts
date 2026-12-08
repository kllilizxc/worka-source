import type { CoreStore } from '../core/store';
import type { AccessContext, RuntimeHost } from '../runtime/types';
import { hostDocumentHost } from '../runtime/host-documents';
export type { HostDocumentReader as PreviewDocumentReader, HostDocumentWriter as PreviewDocumentWriter, HostDocumentHost as PreviewDocumentHost } from '../runtime/host-documents';
/** Preview and task receipt projections use one native transaction/event boundary. */
export const previewDocumentHost = (host:RuntimeHost,core:Pick<CoreStore,'getNote'>,access:AccessContext) => hostDocumentHost(host,core,access,'preview');
