/** A view revision is the build id, never an iframe URL (which contains a token). */
export function annotationViewVersion(source: string): string | undefined {
  try {
    const version = new URL(source, 'https://worka.invalid').searchParams.get('v');
    return version && version.length <= 200 ? version : undefined;
  } catch { return undefined; }
}
