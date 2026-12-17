/**
 * Shared frontend helpers for deriving paper PDF URLs and display badges.
 */

export interface PaperTagInput {
  tags?: string[];
  pdf_url?: string | null;
  source_url?: string | null;
  doi?: string | null;
  year?: string;
  citations?: number;
}

/**
 * Resolves a direct PDF URL from `pdf_url` or deterministic arXiv metadata.
 */
export function resolvePdfUrl(paper: PaperTagInput): string | null {
  const existing = typeof paper.pdf_url === 'string' ? paper.pdf_url.trim() : '';
  if (existing) return existing;

  const sourceUrl = typeof paper.source_url === 'string' ? paper.source_url.trim() : '';
  const arxivAbsMatch = sourceUrl.match(/^https?:\/\/(?:www\.)?arxiv\.org\/abs\/([^/?#]+)/i);
  if (arxivAbsMatch) {
    return `https://arxiv.org/pdf/${arxivAbsMatch[1]}`;
  }

  const doi = typeof paper.doi === 'string' ? paper.doi.trim() : '';
  const arxivDoiMatch = doi.match(/^10\.48550\/arXiv\.(.+)$/i);
  if (arxivDoiMatch) {
    return `https://arxiv.org/pdf/${arxivDoiMatch[1]}`;
  }

  return null;
}

/**
 * Computes the deduplicated list of badges to display for a paper card/modal,
 * ensuring 'PDF Available', 'New', and 'Highly Cited' are derived even for older records.
 */
export function getDisplayTags(paper: PaperTagInput, currentYear = new Date().getFullYear()): string[] {
  const tagSet = new Set(
    (paper.tags || [])
      .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
      .map((t) => t.trim())
  );

  if (resolvePdfUrl(paper)) {
    tagSet.add('PDF Available');
  }

  const parsedYear = parseInt(String(paper.year ?? ''), 10);
  if (!Number.isNaN(parsedYear) && parsedYear >= currentYear - 1 && parsedYear <= currentYear + 1) {
    tagSet.add('New');
  }

  if ((paper.citations ?? 0) > 1000) {
    tagSet.add('Highly Cited');
  }

  return Array.from(tagSet);
}
