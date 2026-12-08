import { isolatedViewHostName } from './note-origin';

export function noteViewSource(base: string, mode: "compact" | "expanded", version?: string) {
  const url = new URL(`${base.replace(/\/$/, "")}/index.html`, window.location.href);
  const isolated = isolatedViewHostName(window.location.hostname);
  if (isolated) url.hostname = isolated;
  url.searchParams.set("mode", mode);
  if (version) url.searchParams.set("v", version);
  return url.toString();
}
