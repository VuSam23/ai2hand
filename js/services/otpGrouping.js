/**
 * js/services/otpGrouping.js — Chuẩn hóa tên ứng dụng & gom nhóm Accordion dịch vụ OTP
 */
import { POPULAR_OTP_KEYWORDS, isOtpOutOfStock } from './otpApi.js';

const TRAILING_TAG_RE = /\s*\((?:call\s*only|sms|voice|vip|new|vn|global|hot|otp|pro|plus|max|sv\s*\d*|server\s*\d*)\)\s*$/i;
const TRAILING_PAREN_RE = /\s*\([^)]*\)\s*$/;
const TRAILING_SERVER_RE = /(?:\s*[-–•|]+\s*|\s+)(?:server|sv)\s*\d*\s*$/i;
const TRAILING_TIER_RE = /\s+(?:call\s*only|sms|voice|vip|pro|plus|max|global|new|vn)\s*$/i;
const TRAILING_NUM_RE = /\s+\d{1,2}\s*$/;

export function normalizeAppGroupName(rawName = '') {
  let name = String(rawName || '').trim().replace(/\s+/g, ' ');
  if (!name) return 'Dịch vụ OTP';
  let prev = '';
  while (name !== prev) {
    prev = name;
    name = name
      .replace(TRAILING_SERVER_RE, '')
      .replace(TRAILING_TAG_RE, '')
      .replace(TRAILING_PAREN_RE, '')
      .replace(TRAILING_TIER_RE, '')
      .replace(TRAILING_NUM_RE, '')
      .replace(/\s*[-–•|]+\s*$/, '')
      .trim();
  }
  return name || String(rawName || '').trim() || 'Dịch vụ OTP';
}

function getGroupKeywordScore(groupName = '') {
  const lower = String(groupName || '').toLowerCase();
  for (let i = 0; i < POPULAR_OTP_KEYWORDS.length; i += 1) {
    const kw = POPULAR_OTP_KEYWORDS[i];
    const boundaryRe = new RegExp(`(^|[^a-z0-9])${kw}([^a-z0-9]|$)`, 'i');
    if (boundaryRe.test(lower)) return (POPULAR_OTP_KEYWORDS.length - i) * 10;
  }
  return 0;
}

export function getTopPopularGroupKeys(products = [], popularityMap = {}, limit = 8) {
  const scoreMap = new Map();
  for (const p of products) {
    const groupName = normalizeAppGroupName(p?.name);
    const key = groupName.toLowerCase();
    const prev = scoreMap.get(key) || { key, groupName, kwScore: getGroupKeywordScore(groupName), totalRent: 0 };
    prev.totalRent += Math.max(0, Number(popularityMap?.[p?.id] || 0));
    scoreMap.set(key, prev);
  }
  const ranked = [...scoreMap.values()]
    .map((g) => ({ ...g, score: g.totalRent * 1000 + g.kwScore }))
    .filter((g) => g.score > 0)
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.groupName.localeCompare(b.groupName, 'vi')));
  return new Set(ranked.slice(0, limit).map((g) => g.key));
}

export function groupOtpProducts(
  products = [],
  { popularityMap = {}, sortMode = 'anchor', getPrice = (p) => Number(p?.price) || 0, nowMs = Date.now(), popularKeys = null } = {}
) {
  const map = new Map();
  for (const p of products) {
    const groupName = normalizeAppGroupName(p?.name);
    const key = groupName.toLowerCase();
    const price = Math.max(0, Number(getPrice(p)) || 0);
    const rentCount = Math.max(0, Number(popularityMap?.[p?.id] || 0));
    const oos = isOtpOutOfStock(p, nowMs);
    const existing = map.get(key) || {
      groupName,
      items: [],
      minPrice: Infinity,
      maxPrice: 0,
      minActivePrice: Infinity,
      activeCount: 0,
      totalRent: 0,
      kwScore: getGroupKeywordScore(groupName),
      popularityScore: 0,
      isPopular: false,
    };
    existing.items.push(p);
    existing.totalRent += rentCount;
    if (price > 0) {
      existing.minPrice = Math.min(existing.minPrice, price);
      existing.maxPrice = Math.max(existing.maxPrice, price);
    }
    if (!oos) {
      existing.activeCount += 1;
      if (price > 0) existing.minActivePrice = Math.min(existing.minActivePrice, price);
    }
    map.set(key, existing);
  }

  const groups = [...map.values()].map((g) => {
    g.minPrice = Number.isFinite(g.minPrice) ? g.minPrice : 0;
    g.minActivePrice = Number.isFinite(g.minActivePrice) ? g.minActivePrice : g.minPrice;
    g.popularityScore = g.totalRent * 1000 + g.kwScore;
    g.items.sort((a, b) => {
      const oosDiff = (isOtpOutOfStock(a, nowMs) ? 1 : 0) - (isOtpOutOfStock(b, nowMs) ? 1 : 0);
      if (oosDiff !== 0) return oosDiff;
      const pa = Math.max(0, Number(getPrice(a)) || 0);
      const pb = Math.max(0, Number(getPrice(b)) || 0);
      if (pa !== pb) return sortMode === 'cheapest' ? pa - pb : pb - pa;
      return String(a?.name || '').localeCompare(String(b?.name || ''), 'vi');
    });
    return g;
  });

  if (popularKeys instanceof Set) {
    groups.forEach((g) => { g.isPopular = popularKeys.has(g.groupName.toLowerCase()); });
  } else {
    const popSorted = [...groups].sort((a, b) => (b.popularityScore !== a.popularityScore ? b.popularityScore - a.popularityScore : a.groupName.localeCompare(b.groupName, 'vi')));
    popSorted.slice(0, 8).forEach((g) => { if (g.popularityScore > 0) g.isPopular = true; });
  }

  if (sortMode === 'cheapest') {
    groups.sort((a, b) => {
      const actDiff = (a.activeCount > 0 ? 0 : 1) - (b.activeCount > 0 ? 0 : 1);
      if (actDiff !== 0) return actDiff;
      if (a.minActivePrice !== b.minActivePrice) return a.minActivePrice - b.minActivePrice;
      if (b.popularityScore !== a.popularityScore) return b.popularityScore - a.popularityScore;
      return a.groupName.localeCompare(b.groupName, 'vi');
    });
  } else {
    groups.sort((a, b) => {
      if (b.popularityScore !== a.popularityScore) return b.popularityScore - a.popularityScore;
      return a.groupName.localeCompare(b.groupName, 'vi');
    });
  }
  return groups;
}
