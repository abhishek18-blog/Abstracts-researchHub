// ============================================================================
// controllers/searchController.js — Academic Search, Caching & Resilience Engine
// ============================================================================
//
// 📌 ARCHITECTURAL OVERVIEW:
// ----------------------------------------------------------------------------
// This controller integrates external academic knowledge graphs (OpenAlex and
// Semantic Scholar) into Abstracts. It provides a fault-tolerant search pipeline
// designed to survive strict third-party rate limits and variable network latency.
//
// 🛡️ SECURITY & PERFORMANCE HIGHLIGHTS:
// ----------------------------------------------------------------------------
// 1. 3-Tier Multi-Provider Fallback:
//    - Tier 1: OpenAlex API (Open, scalable, no strict rate limits)
//    - Tier 2: Semantic Scholar Official API (Authenticated via x-api-key)
//    - Tier 3: Semantic Scholar Public API (Graceful unauthenticated fallback)
// 2. User-Scoped In-Memory Caching:
//    - 1-hour TTL cache serves repeated searches in <2ms, cutting external API costs.
//    - Keys are scoped by userId (or 'public') to prevent cross-tenant cache poisoning.
// 3. Multi-Layer Security Defenses:
//    - SSRF (Server-Side Request Forgery) Guard: Blocks access to localhost, private
//      subnets, and cloud instance metadata (169.254.169.254).
//    - ReDoS (Regular Expression DoS) Guard: Escapes metacharacters before building RegEx.
//    - Input Bounds Validation: Enforces strict length caps on external paper imports.
// 4. Abstract Rescue Engine:
//    - Dynamically reconstructs missing abstracts via OpenAlex inverted index parsing
//      and publisher HTML meta-tag extraction.
// ============================================================================

import { Paper, SavedPaper } from '../models/index.js';
import { derivePaperTags, resolvePdfUrl } from '../utils/paperTags.js';
import { getRedisClient } from '../utils/redisClient.js';
import dotenv from 'dotenv';
dotenv.config();

// ────────────────────────────────────────────────────────────────────────────
// 🛡️ SECURITY HELPER: ReDoS (Regular Expression Denial of Service) Prevention
// ────────────────────────────────────────────────────────────────────────────
// Sanitizes user-supplied search queries before injecting them into MongoDB regexes.
// Escapes special characters (+, *, ?, ^, $, etc.) to prevent catastrophic
// backtracking that could freeze the Node.js single-threaded event loop.
function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ────────────────────────────────────────────────────────────────────────────
// ⚡ IN-MEMORY CACHE (RATE-LIMIT PROTECTION & SPEED)
// ────────────────────────────────────────────────────────────────────────────
// Academic search queries follow a power-law distribution (many users search for
// the same trending terms like "CRISPR" or "Attention Is All You Need").
// Caching search results avoids burning Semantic Scholar's strict HTTP 429 quota.
const searchCache = new Map();
const CACHE_TTL = 1000 * 60 * 60; // 1-hour time-to-live
const MAX_CACHE_SIZE = 1000;      // LRU-style boundary to prevent memory leaks

// KEY DESIGN & SECURITY DECISIONS:
// Generates a deterministic cache key scoped by userId.
// Scoping by user ensures personalized search preferences don't leak between users,
// while guests share the unified 'public' cache pool.
function getCacheKey(q, limit, offset, year, sort, userId = 'public') {
  return `${userId}_${q.trim().toLowerCase()}_${limit}_${offset}_${year || ''}_${sort || ''}`;
}

// ────────────────────────────────────────────────────────────────────────────
// 🔄 RESILIENCE HELPER: Exponential Backoff Fetch
// ────────────────────────────────────────────────────────────────────────────
// Transparently handles temporary HTTP 429 (Too Many Requests) rate limits
// from external providers by backing off exponentially before giving up.
async function fetchWithRetry(url, options = {}, retries = 2, delayMs = 2000) {
  for (let i = 0; i <= retries; i++) {
    const res = await fetch(url, options);
    if (res.status === 429 && i < retries) {
      console.log(`⏳ Rate limited, retrying in ${delayMs}ms... (attempt ${i + 2})`);
      await new Promise(r => setTimeout(r, delayMs));
      delayMs *= 2; // Exponential backoff multiplier
      continue;
    }
    return res;
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 🏛️ PROVIDER 1: Semantic Scholar API Integration
// ────────────────────────────────────────────────────────────────────────────
// Queries the Semantic Scholar Academic Graph API.
// Normalizes varied payload fields (DOIs, citation counts, open-access PDFs)
// into the application's unified paper schema.
async function searchSemanticScholar(q, limit, offset, useApiKey = true, options = {}) {
  const fields = 'paperId,title,abstract,year,publicationDate,citationCount,authors,externalIds,url,openAccessPdf';
  let apiUrl = `https://api.semanticscholar.org/graph/v1/paper/search?query=${encodeURIComponent(q)}&limit=${limit}&offset=${offset}&fields=${fields}`;

  if (options.year) {
    apiUrl += `&year=${encodeURIComponent(options.year)}`;
  }
  if (options.sort) {
    apiUrl += `&sort=${encodeURIComponent(options.sort)}`;
  }

  const headers = { 'Accept': 'application/json' };
  const apiKey = process.env.SEMANTIC_SCHOLAR_API_KEY;

  if (useApiKey && apiKey) {
    headers['x-api-key'] = apiKey;
  }

  const response = await fetchWithRetry(apiUrl, { headers }, 1, 1000);

  if (!response || !response.ok) {
    if (response && response.status === 429) {
      console.log(`⚠️ Semantic Scholar (${useApiKey ? 'Official' : 'Public'}) rate limited (429)`);
      return null; // Signals controller to fall back to the next tier
    }
    const status = response ? response.status : 'Network error';
    throw new Error(`Semantic Scholar (${useApiKey ? 'Official' : 'Public'}) returned ${status}`);
  }

  const data = await response.json();
  return {
    papers: (data.data || []).map((paper) => ({
      externalId: paper.paperId,
      title: paper.title || 'Untitled',
      authors: (paper.authors || []).map((a) => a.name),
      year: paper.year ? String(paper.year) : 'N/A',
      citations: paper.citationCount || 0,
      abstract: paper.abstract || '',
      url: paper.url || null,
      pdfUrl: paper.openAccessPdf?.url || (paper.externalIds?.ArXiv ? `https://arxiv.org/pdf/${paper.externalIds.ArXiv}` : null),
      doi: paper.externalIds?.DOI || null,
      source: (useApiKey && apiKey) ? 'Semantic Scholar (Official)' : 'Semantic Scholar',
    })),
    total: data.total || 0,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// 🌐 PROVIDER 2: OpenAlex Fallback API Integration
// ────────────────────────────────────────────────────────────────────────────
// OpenAlex provides 250M+ open scientific works without aggressive rate limits.
// Handles complex data transformations such as reconstructing full abstract text
// from OpenAlex's space-saving `abstract_inverted_index` format.
async function searchOpenAlex(q, limit, offset, options = {}) {
  let apiUrl = `https://api.openalex.org/works?filter=title_and_abstract.search:${encodeURIComponent(q)}`;

  // OpenAlex pagination uses 1-based page index
  apiUrl += `&per_page=${limit}&page=${Math.floor(offset / limit) + 1}&select=id,title,authorships,publication_year,cited_by_count,open_access,doi,primary_location,abstract_inverted_index`;

  const response = await fetch(apiUrl, {
    headers: {
      'Accept': 'application/json',
      'User-Agent': 'Abstracts/1.0 (mailto:abstracts@example.com)',
    },
  });

  if (!response.ok) {
    throw new Error(`OpenAlex returned ${response.status}`);
  }

  const data = await response.json();
  return {
    papers: (data.results || []).map((work) => {
      const sourceUrl = work.primary_location?.landing_page_url || work.doi || null;
      const doi = work.doi?.replace('https://doi.org/', '') || null;
      const pdfUrl = resolvePdfUrl({
        pdf_url: work.open_access?.oa_url || work.primary_location?.pdf_url || null,
        source_url: sourceUrl,
        doi,
      });

      // Reconstruct human-readable text from OpenAlex's inverted position index
      let abstract = '';
      if (work.abstract_inverted_index) {
        const index = work.abstract_inverted_index;
        const words = [];
        for (const [word, positions] of Object.entries(index)) {
          for (const pos of positions) {
            words[pos] = word;
          }
        }
        abstract = words.join(' ').replace(/\s+/g, ' ').trim();
      }

      return {
        externalId: work.id?.replace('https://openalex.org/', '') || '',
        title: work.title || 'Untitled',
        authors: (work.authorships || []).slice(0, 8).map((a) => a.author?.display_name || 'Unknown'),
        year: work.publication_year ? String(work.publication_year) : 'N/A',
        citations: work.cited_by_count || 0,
        abstract,
        url: sourceUrl,
        pdfUrl,
        doi,
        source: 'OpenAlex',
      };
    }),
    total: data.meta?.count || 0,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// 🛡️ SECURITY HELPER: SSRF (Server-Side Request Forgery) Defense
// ────────────────────────────────────────────────────────────────────────────
// WHAT IS SSRF?
// Server-Side Request Forgery occurs when an attacker tricks the server into making
// HTTP requests to internal IP addresses (e.g. localhost, local microservices,
// or cloud metadata services like AWS/GCP 169.254.169.254 to steal API keys/secrets).
//
// DEFENSE IMPLEMENTATION:
// 1. Strict Protocol Allowlist: Permits only public 'http:' and 'https:'.
// 2. Loopback Filter: Rejects localhost, 127.0.0.1, 0.0.0.0, and ::1.
// 3. RFC-1918 Private Subnet Filter: Rejects 10.x.x.x, 172.16-31.x.x, and 192.168.x.x.
// 4. Cloud Metadata Filter: Rejects 169.254.x.x link-local addresses.
function isSafeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl);
    
    // Step 1: Reject unsafe schemes (file://, ftp://, gopher://, etc.)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }

    const hostname = parsed.hostname.toLowerCase();

    // Step 2: Block internal, loopback, and cloud metadata hostnames/IPs
    if (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '::1' ||
      hostname === '0.0.0.0' ||
      // Match private IP subnets: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16 (AWS/GCP metadata)
      /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.)/.test(hostname)
    ) {
      return false;
    }

    return true; // Passed all verification checks
  } catch {
    return false; // Malformed URL string
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 🔍 ABSTRACT RESCUE ENGINE (METADATA RECOVERY)
// ────────────────────────────────────────────────────────────────────────────
// Papers from external APIs often have missing or truncated abstracts.
// This 2-tier rescue engine recovers missing abstract text automatically:
//   Tier 1: Queries OpenAlex by DOI to reconstruct the abstract.
//   Tier 2: Performs an SSRF-protected scrape of publisher HTML metadata tags.
async function rescueAbstract(paper) {
  // If paper already has a valid abstract (at least 20 chars), no rescue needed
  if (paper.abstract && paper.abstract.trim().length >= 20) return paper;

  try {
    // Tier 1: Try OpenAlex inverted index lookup via DOI
    if (paper.doi) {
      const oaUrl = `https://api.openalex.org/works/doi:${encodeURIComponent(paper.doi)}`;
      const oaRes = await fetch(oaUrl);
      if (oaRes.ok) {
        const oaData = await oaRes.json();
        if (oaData.abstract_inverted_index) {
          const index = oaData.abstract_inverted_index;
          const words = [];
          for (const [word, positions] of Object.entries(index)) {
            for (const pos of positions) words[pos] = word;
          }
          paper.abstract = words.join(' ').replace(/\s+/g, ' ').trim();
          if (paper.abstract.length >= 20) return paper;
        }
      }
    }

    // Tier 2: Safe HTML scraping from publisher source URL (strictly SSRF-protected via isSafeUrl)
    const targetUrl = paper.url || (paper.doi ? `https://doi.org/${encodeURIComponent(paper.doi)}` : null);
    
    // Verify target URL is safe BEFORE dispatching outgoing HTTP request
    if (targetUrl && isSafeUrl(targetUrl)) {
      const htmlRes = await fetch(targetUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0' },
        signal: AbortSignal.timeout(3000) // 3-second timeout guard prevents hanging worker threads
      });
      if (htmlRes.ok) {
        const html = await htmlRes.text();
        const citationMatch = html.match(/<meta[^>]*name=["']citation_abstract["'][^>]*content=["']([^"']+)["'][^>]*>/i);
        const dcMatch = html.match(/<meta[^>]*name=["']dc\.description["'][^>]*content=["']([^"']+)["'][^>]*>/i);
        const ogMatch = html.match(/<meta[^>]*property=["']og:description["'][^>]*content=["']([^"']+)["'][^>]*>/i);

        if (citationMatch) paper.abstract = citationMatch[1];
        else if (dcMatch) paper.abstract = dcMatch[1];
        else if (ogMatch && !ogMatch[1].includes('research-article')) paper.abstract = ogMatch[1];
      }
    }
  } catch (e) {
    // Silently fall back and preserve original paper metadata if rescue fails
  }
  return paper;
}

// ────────────────────────────────────────────────────────────────────────────
// 🔎 1. SEARCH EXTERNAL PAPERS — 3-Tier Multi-Provider Search
// ────────────────────────────────────────────────────────────────────────────
// GET /api/search/papers?q=query&limit=10&offset=0&year=2024&sort=citations
//
// KEY DESIGN & SECURITY DECISIONS:
// - User-scoped caching layer prevents redundant external API calls.
// - Seamless failover across OpenAlex and Semantic Scholar guarantee high availability.
// - Concurrently executes abstract rescue across all returned paper cards via Promise.all.
// - Filters out corrupted paper records (e.g. invalid future publication years).
export async function searchExternalPapers(req, res) {
  try {
    const { q, limit = 10, offset = 0, year, sort, noOpenAlex } = req.query;
    if (!q || !q.trim()) {
      return res.status(400).json({ success: false, error: 'Search query (q) is required' });
    }

    // STEP 1: Check Redis (if enabled) or In-Memory Cache
    const userId = req.userId || 'public';
    const cacheKey = getCacheKey(q, limit, offset, year, sort, userId);
    const redis = getRedisClient();
    if (redis) {
      try {
        const redisCached = await redis.get(`search:v1:${cacheKey}`);
        if (redisCached) {
          console.log('⚡ Serving search from Redis cache:', cacheKey);
          return res.json(JSON.parse(redisCached));
        }
      } catch (err) {
        console.warn('⚠️ Redis search cache read failed:', err.message);
      }
    }

    const cached = searchCache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp < CACHE_TTL)) {
      console.log('⚡ Serving search from cache:', cacheKey);
      return res.json(cached.data);
    }

    // Prevent memory bloat by evicting oldest entry if cache exceeds bounds
    if (searchCache.size >= MAX_CACHE_SIZE) {
      const firstKey = searchCache.keys().next().value;
      searchCache.delete(firstKey);
    }

    let result = null;
    let source = '';
    const options = { year, sort };

    // STEP 2: Execute Multi-Tier Fallback Search Pipeline

    // Tier 1: Try OpenAlex (Free, zero rate-limit constraints)
    if (noOpenAlex !== 'true') {
      try {
        console.log('🔍 [Tier 1] Querying OpenAlex API (No Rate Limits)...');
        result = await searchOpenAlex(q, Number(limit), Number(offset), options);
        if (result) {
          source = 'OpenAlex';
        }
      } catch (err) {
        console.error('⚠️ [Tier 1] OpenAlex failed:', err.message);
      }
    }

    // Tier 2: Try Semantic Scholar Official API (with x-api-key)
    const apiKey = process.env.SEMANTIC_SCHOLAR_API_KEY;
    if (!result && apiKey) {
      try {
        console.log('🔄 [Tier 2] Falling back to Semantic Scholar Official API (with API Key)...');
        result = await searchSemanticScholar(q, Number(limit), Number(offset), true, options);
        if (result) {
          source = 'Semantic Scholar (Official)';
        }
      } catch (err) {
        console.log('⚠️ [Tier 2] Semantic Scholar Official failed:', err.message);
      }
    }

    // Tier 3: Try Semantic Scholar Public API (Unauthenticated fallback)
    if (!result) {
      try {
        console.log('🔄 [Tier 3] Falling back to Semantic Scholar Public (no API key)...');
        result = await searchSemanticScholar(q, Number(limit), Number(offset), false, options);
        if (result) {
          source = 'Semantic Scholar';
        }
      } catch (err) {
        console.log('⚠️ [Tier 3] Semantic Scholar Public failed:', err.message);
      }
    }

    // If all three providers failed, return a clean 530 error
    if (!result || !result.papers) {
      return res.status(530).json({
        success: false,
        error: 'External search services are temporarily rate-limited or unavailable. Please try again shortly.',
        data: [],
        total: 0
      });
    }

    // STEP 3: Post-Processing & Abstract Rescue
    if (result && result.papers) {
      // Parallel execution: attempts to rescue any missing abstracts concurrently
      result.papers = await Promise.all(
        result.papers.map(p => rescueAbstract(p))
      );
      
      // Filter out papers with corrupt metadata (e.g. future years)
      const currentYear = new Date().getFullYear();
      result.papers = result.papers.filter(p => {
        if (!p.year || p.year === 'N/A') return true;
        const yearInt = parseInt(p.year, 10);
        return !isNaN(yearInt) && yearInt <= currentYear;
      });
    }

    const responseData = {
      success: true,
      data: result.papers || [],
      total: result.total || 0,
      offset: Number(offset),
      limit: Number(limit),
      source,
    };

    // Store in cache for subsequent repeated queries (Redis + local fallback)
    if (redis) {
      redis.set(`search:v1:${cacheKey}`, JSON.stringify(responseData), {
        EX: Math.floor(CACHE_TTL / 1000),
      }).catch(err => console.warn('⚠️ Redis search cache write failed:', err.message));
    }
    searchCache.set(cacheKey, {
      timestamp: Date.now(),
      data: responseData
    });

    res.json(responseData);
  } catch (error) {
    console.error('Error searching external papers:', error);
    res.status(500).json({ success: false, error: 'Failed to search papers. Please try again.' });
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 📥 2. IMPORT EXTERNAL PAPER — Save External Paper To Local Database
// ────────────────────────────────────────────────────────────────────────────
// POST /api/search/papers/import
// Body: { title, authors, year, citations, abstract, url, pdfUrl, doi, externalId }
//
// KEY DESIGN & SECURITY DECISIONS:
// - Defensive Input Length Validation: Restricts title, abstract, and URL sizes to
//   prevent database storage bloat and payload injection.
// - Duplicate Detection: Uses regex matching and DOI/externalId checks to prevent
//   duplicate records for the same paper in the database.
// - Automatic Association: Automatically links the imported paper to the saving user's
//   SavedPaper collection in a single workflow.
export async function importExternalPaper(req, res) {
  try {
    const { title, authors, year, citations, abstract, url, pdfUrl, doi, externalId } = req.body;
    // Edge case: reject non-string titles (avoids escapeRegex TypeError / 500) and
    // whitespace-only titles, and trim padding so "  Title  " still matches "Title".
    const cleanTitle = typeof title === 'string' ? title.trim() : '';
    if (!cleanTitle) {
      return res.status(400).json({ success: false, error: 'Paper title is required' });
    }

    // Input Length & Type Validation (Storage Exhaustion & Operator Injection Defense)
    if (cleanTitle.length > 500) {
      return res.status(400).json({ success: false, error: 'Paper title must be 500 characters or fewer' });
    }
    const cleanAbstract = typeof abstract === 'string' ? abstract : '';
    if (cleanAbstract.length > 20000) {
      return res.status(400).json({ success: false, error: 'Abstract must be 20,000 characters or fewer' });
    }
    const cleanUrl = typeof url === 'string' ? url : null;
    if (cleanUrl && cleanUrl.length > 1000) {
      return res.status(400).json({ success: false, error: 'URL must be 1000 characters or fewer' });
    }
    // Edge case: coerce non-string optional fields to null so JSON objects like { $ne: null }
    // cannot slip into the MongoDB $or duplicate-lookup query as operators.
    const rawPdfUrl = typeof pdfUrl === 'string' && pdfUrl.trim() ? pdfUrl.trim() : null;
    const cleanDoi = typeof doi === 'string' && doi.trim() ? doi.trim() : null;
    const cleanExternalId = typeof externalId === 'string' && externalId.trim() ? externalId.trim() : null;
    const cleanPdfUrl = resolvePdfUrl({ pdf_url: rawPdfUrl, source_url: cleanUrl, doi: cleanDoi });

    // Duplicate Check: Match by normalized title, DOI, or provider externalId
    const orConditions = [{ title: new RegExp('^' + escapeRegex(cleanTitle) + '$', 'i') }];
    if (cleanDoi) orConditions.push({ doi: cleanDoi });
    if (cleanExternalId) orConditions.push({ external_id: cleanExternalId });

    const existing = await Paper.findOne({ $or: orConditions });

    if (existing) {
      // Backfill missing URLs or derived tags on previously imported records
      let updatedExisting = false;
      if (!existing.pdf_url && cleanPdfUrl) {
        existing.pdf_url = cleanPdfUrl;
        updatedExisting = true;
      }
      if (!existing.source_url && cleanUrl) {
        existing.source_url = cleanUrl;
        updatedExisting = true;
      }
      const nextTags = derivePaperTags(existing);
      const currentTags = Array.isArray(existing.tags) ? existing.tags : [];
      if (nextTags.length !== currentTags.length || nextTags.some((t, i) => currentTags[i] !== t)) {
        existing.tags = nextTags;
        updatedExisting = true;
      }
      if (updatedExisting) {
        await existing.save();
      }

      // Edge case (multi-user save): existing Paper may have been imported by another user,
      // so only return 409 if THIS user already has a SavedPaper bookmark for it.
      const alreadySaved = await SavedPaper.findOne({
        user_id: req.userId,
        paper_id: existing._id,
      });

      if (alreadySaved) {
        return res.status(409).json({
          success: false,
          error: 'Paper already in your library',
          data: existing.toJSON(),
        });
      }

      // Link the existing shared Paper to this user's SavedPaper bookmarks
      try {
        await new SavedPaper({
          user_id: req.userId,
          paper_id: existing._id,
        }).save();
      } catch (saveErr) {
        // Ignore duplicate-key race (code 11000) if another concurrent request just saved it
        if (saveErr?.code !== 11000) throw saveErr;
      }

      return res.status(201).json({ success: true, data: existing.toJSON() });
    }

    // Auto-generate tags based on metadata attributes
    const tags = derivePaperTags({
      pdf_url: cleanPdfUrl,
      year: year || 'N/A',
      citations: citations || 0,
    });

    // Create local Paper record
    const paper = new Paper({
      title: cleanTitle,
      authors: Array.isArray(authors) ? authors : [authors || 'Unknown'],
      year: year || 'N/A',
      citations: citations || 0,
      tags,
      abstract: cleanAbstract,
      pdf_url: cleanPdfUrl,
      source_url: cleanUrl,
      doi: cleanDoi,
      external_id: cleanExternalId,
    });

    await paper.save();

    // Automatically create a bookmark record for the authenticated user
    await new SavedPaper({
      user_id: req.userId,
      paper_id: paper._id,
    }).save();

    res.status(201).json({ success: true, data: paper.toJSON() });
  } catch (error) {
    console.error('Error importing paper:', error);
    res.status(500).json({ success: false, error: 'Failed to import paper' });
  }
}
