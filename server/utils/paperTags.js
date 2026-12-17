/**
 * Shared helpers for deriving paper PDF URLs and display/storage tags.
 */

/**
 * Resolves a direct PDF URL from an existing `pdf_url` or deterministic arXiv metadata.
 */
export function resolvePdfUrl(paper) {
  if (!paper) return null;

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
 * Derives normalized tags for a paper while preserving any existing custom tags.
 * - 'PDF Available': when a PDF URL is available
 * - 'New': when publication year is within the current or previous calendar year
 * - 'Highly Cited': when citations > 1000
 */
export function derivePaperTags(paper, currentYear = new Date().getFullYear()) {
  const existingTags = Array.isArray(paper?.tags) ? paper.tags : [];
  const tagSet = new Set(
    existingTags
      .filter((t) => typeof t === 'string' && t.trim().length > 0)
      .map((t) => t.trim())
  );

  if (resolvePdfUrl(paper)) {
    tagSet.add('PDF Available');
  }

  const parsedYear = parseInt(String(paper?.year ?? ''), 10);
  if (!Number.isNaN(parsedYear) && parsedYear >= currentYear - 1 && parsedYear <= currentYear + 1) {
    tagSet.add('New');
  }

  if (Number(paper?.citations || 0) > 1000) {
    tagSet.add('Highly Cited');
  }

  return Array.from(tagSet);
}

/**
 * Returns a plain paper object enriched with resolved `pdf_url` and derived `tags`.
 */
export function enrichPaperData(paperJson) {
  if (!paperJson) return paperJson;
  const pdf_url = resolvePdfUrl(paperJson);
  const tags = derivePaperTags({ ...paperJson, pdf_url });
  return {
    ...paperJson,
    pdf_url,
    tags,
  };
}
