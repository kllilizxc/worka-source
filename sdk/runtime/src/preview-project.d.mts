import type {PreviewDefinition, PreviewProject, PreviewService} from './preview-spec';
export function definePreview(project: PreviewDefinition | PreviewProject): PreviewProject;
export function resolveService(service: PreviewService): PreviewService;
