import { config } from "./config.js";

/**
 * Where a document linked to a pipe lives, found from its address: Outline (the instance's server), office suites,
 * file storage, design tools, code forges… or any other page ("link"). The web app knows the same rules
 * (web/src/lib/links.ts) to show the source while the address is typed.
 */
export type LinkSource =
  | "outline"
  | "google_docs"
  | "google_sheets"
  | "google_slides"
  | "google_drive"
  | "onedrive"
  | "dropbox"
  | "notion"
  | "confluence"
  | "figma"
  | "miro"
  | "canva"
  | "github"
  | "gitlab"
  | "link";

const is = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

export function linkSource(address: string, outlineUrl = config.outlineUrl): LinkSource {
  let u: URL;
  try {
    u = new URL(address);
  } catch {
    return "link";
  }
  if (outlineUrl && address.startsWith(`${outlineUrl}/`)) return "outline";
  const host = u.hostname.toLowerCase();
  if (host === "docs.google.com") return GOOGLE_DOCS.find(([prefix]) => u.pathname.startsWith(prefix))?.[1] ?? "google_drive";
  return HOSTS.find(([, match]) => match(host))?.[0] ?? "link";
}

/** Google's editors, by the start of the path on docs.google.com (else Drive). */
const GOOGLE_DOCS: [string, LinkSource][] = [
  ["/document", "google_docs"],
  ["/spreadsheets", "google_sheets"],
  ["/presentation", "google_slides"],
];

/** The other sources, by host, in order. */
const HOSTS: [LinkSource, (host: string) => boolean][] = [
  ["google_drive", (h) => h === "drive.google.com"],
  ["onedrive", (h) => is(h, "onedrive.live.com") || is(h, "onedrive.com") || h === "1drv.ms" || is(h, "sharepoint.com")],
  ["dropbox", (h) => is(h, "dropbox.com")],
  ["notion", (h) => is(h, "notion.so") || is(h, "notion.site")],
  ["confluence", (h) => is(h, "atlassian.net")],
  ["figma", (h) => is(h, "figma.com")],
  ["miro", (h) => is(h, "miro.com")],
  ["canva", (h) => is(h, "canva.com")],
  ["github", (h) => is(h, "github.com")],
  ["gitlab", (h) => is(h, "gitlab.com") || h.startsWith("gitlab.")],
];
