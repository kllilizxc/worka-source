/** Pure, shared extension wire contracts. This entry never initializes a host. */
export { z } from 'zod';
export { extensionMethod, extensionResource, requestExtension, readExtension } from './extension-contract';
export type { ExtensionMethod, ExtensionResource } from './extension-contract';
export type { JsonValue } from './types';
export { queryPage, type QueryPage, type QueryPageInput } from './query-page';
export { defineProviderContract } from './provider-contract';
export type { ProviderContract, ProviderQuery, ProviderAction } from './provider-contract';
