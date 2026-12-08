/** Additive Worka Remote contract. The pinned legacy Agent-based contract is unchanged. */
import { z } from 'zod'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { FileReferenceCandidate } from '@deepseek-ai/dsh-file-reference/types'
import type { InvocationDescriptor, RemoteResult, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { TypertContribution } from '@deepseek-ai/dsh-typert-registry'

export interface FileCandidateRequest { readonly sessionId: SessionId; readonly query: string }
const packageId = '@realiz3r/worka/native-file-candidates'
export const fileCandidateSchema = z.array(z.object({ path: z.string(), kind: z.enum(['file', 'directory']) }))
const descriptor: InvocationDescriptor = {
  id: `${packageId}#finiteFileReferences/list`,
  service: 'finiteSessionFileReferences', namespace: 'finiteFileReferences', method: 'list',
  invocation: { kind: 'direct' },
  parameters: [{
    name: 'request', wire: 'request', source: 'json',
    codec: { mode: 'strict', typeSymbol: `${packageId}#FileCandidateRequest`,
      create: () => z.object({ sessionId: z.string(), query: z.string() }) },
  }],
  cancellation: { parameter: 'signal' },
  result: { mode: 'strict', typeSymbol: `${packageId}#FileCandidates`, create: () => fileCandidateSchema },
}
export const FILE_CANDIDATE_HOST: TypertContribution = {
  package: packageId, face: 'host', schemas: [], invocations: [descriptor],
  model: { services: [], events: [], objects: [] },
}
export const FILE_CANDIDATE_REMOTE: TypertRemoteContribution = { package: packageId, descriptors: [descriptor] }

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteNamespaceMap {
    finiteFileReferences: { list(request: FileCandidateRequest, signal?: AbortSignal): Promise<RemoteResult<FileReferenceCandidate[]>> }
  }
  interface TypertRemoteMap {
    'finiteFileReferences/list': (request: FileCandidateRequest, signal?: AbortSignal) => Promise<RemoteResult<FileReferenceCandidate[]>>
  }
}
