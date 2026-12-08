import { useEffect, useState } from 'react';
import { useWorkbenchClient } from './connection-context';

/** Fetch through the owning transport: local, remote and cloud share note authorization. */
export function CandidatePreviewImage({ source, alt }: { source: string; alt: string }) {
  const client = useWorkbenchClient();
  const [image, setImage] = useState<{ source: string; client: typeof client; url: string }>();
  useEffect(() => {
    const abort = new AbortController();
    let url: string | undefined;
    void client.transport.fetch(source.replace(/^\/workbench\//, ''), { signal: abort.signal }).then(async response => {
      if (!response.ok) throw new Error(`Preview unavailable (${response.status})`);
      const blob = await response.blob();
      if (abort.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setImage({ source, client, url });
    }).catch(() => { /* Missing/stale previews leave the unfinished note and conversation entry intact. */ });
    return () => { abort.abort(); if (url) URL.revokeObjectURL(url); };
  }, [client, source]);
  return image?.source === source && image.client === client ? <img src={image.url} alt={alt} /> : null;
}
