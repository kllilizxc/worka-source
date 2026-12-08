export function mapComments(source: string, path: string): Array<[number, number]>;
export function stripSourceMapComments(source: string, path: string): string;
export function stripCompilerPathComments(source: string, path: string): string;
export const SOURCE_MAP_TEXT: RegExp;
