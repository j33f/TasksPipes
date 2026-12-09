import type { LinkSource } from "./types";
import type { IconName } from "../components/Icon.svelte";

/**
 * Sources of the documents linked to a pipe, found from their address with the rules of the server
 * (server/src/links.ts), to show the source while the address is typed.
 */
export const LINK_SOURCES: Record<LinkSource, { label: string; icon: IconName; color: string }> = {
  outline: { label: "Outline", icon: "doc", color: "#0366d6" },
  google_docs: { label: "Google Docs", icon: "doc", color: "#4285f4" },
  google_sheets: { label: "Google Sheets", icon: "chart", color: "#0f9d58" },
  google_slides: { label: "Google Slides", icon: "play", color: "#f4b400" },
  google_drive: { label: "Google Drive", icon: "folder", color: "#1fa463" },
  onedrive: { label: "OneDrive / SharePoint", icon: "folder", color: "#0078d4" },
  dropbox: { label: "Dropbox", icon: "folder", color: "#0061ff" },
  notion: { label: "Notion", icon: "book", color: "#37352f" },
  confluence: { label: "Confluence", icon: "book", color: "#1868db" },
  figma: { label: "Figma", icon: "star", color: "#a259ff" },
  miro: { label: "Miro", icon: "edit", color: "#e6b800" },
  canva: { label: "Canva", icon: "star", color: "#00c4cc" },
  github: { label: "GitHub", icon: "branch", color: "#6e5494" },
  gitlab: { label: "GitLab", icon: "branch", color: "#fc6d26" },
  link: { label: "Other link", icon: "link", color: "" },
};

const is = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

export function linkSource(address: string, outlineUrl?: string | null): LinkSource {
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

type Offered = Exclude<LinkSource, "link">;
const OFFICE: Offered[] = ["outline", "google_docs", "google_sheets", "onedrive", "google_drive", "dropbox", "notion"];
const SOFTWARE: Offered[] = ["github", "gitlab", "outline", "figma", "google_docs", "notion", "confluence"];
const DESIGN: Offered[] = ["figma", "miro", "canva", "outline", "google_docs", "google_slides"];
const DOCS: Offered[] = ["outline", "google_docs", "notion", "confluence", "onedrive", "github", "gitlab"];
const PERSONAL: Offered[] = ["google_docs", "google_sheets", "google_drive", "onedrive", "dropbox", "notion"];

/** Sources offered first for a pipe type (any other address can still be linked as "Other link"). */
const BY_KIND: Record<string, Offered[]> = {
  dev: SOFTWARE,
  rnd: SOFTWARE,
  qa: ["github", "gitlab", "google_sheets", "outline", "notion", "confluence"],
  ux: ["figma", "miro", "outline", "google_docs", "google_sheets", "notion"],
  design: DESIGN,
  doc_produit: DOCS,
  documentation: DOCS,
  pedagogie: ["outline", "google_docs", "google_slides", "onedrive", "canva", "google_drive"],
  communication: ["canva", "figma", "google_docs", "google_slides", "outline", "onedrive"],
  ...Object.fromEntries(
    ["menage_coloc", "menage_couple", "menage_famille", "demenagement", "garde_alternee", "travaux", "fete", "recherche_emploi",
      "recherche_logement", "sante", "papiers", "voyage"].map((k) => [k, PERSONAL])
  ),
};

/** The sources to choose from when linking a document to a pipe of this type; Outline only where it is on. */
export function sourcesFor(kind: string | undefined, outline: boolean): LinkSource[] {
  const list = (kind && BY_KIND[kind]) || OFFICE;
  return [...list.filter((s) => outline || s !== "outline"), "link"];
}
