/**
 * Link extraction. Validation stays in the lint service, which knows both the
 * staged candidates and the published vault; this file only finds references.
 */

export interface ExtractedLinks {
  wikilinks: string[];
  markdownLinks: string[];
}

const WIKILINK_RE = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
const MARKDOWN_LINK_RE = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

export function extractLinks(body: string): ExtractedLinks {
  const wikilinks = new Set<string>();
  for (const match of body.matchAll(WIKILINK_RE)) {
    const target = match[1]?.trim();
    if (target) wikilinks.add(target);
  }
  const markdownLinks = new Set<string>();
  for (const match of body.matchAll(MARKDOWN_LINK_RE)) {
    const target = match[1]?.trim();
    if (!target || /^(https?:|mailto:|#)/.test(target)) continue;
    markdownLinks.add(decodeURI(target.split("#")[0] ?? ""));
  }
  return { wikilinks: [...wikilinks], markdownLinks: [...markdownLinks] };
}
