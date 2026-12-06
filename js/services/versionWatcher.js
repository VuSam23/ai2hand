/**
 * js/services/versionWatcher.js — Tự động phát hiện & thông báo bản cập nhật mới
 */
import { escapeHtml } from '../ui/uiCommon.js';

const VERSION_RE = /\?v=([a-zA-Z0-9._-]+)/i;
const ASSET_TAG_RE = /<(?:script|link)\b[^>]*(?:src|href)=["'][^"']*\?v=([a-zA-Z0-9._-]+)[^"']*["']/i;

let currentVersion = '';
let dismissedVersion = '';
let initDelayTimer = null;
let pollIntervalTimer = null;
let isChecking = false;
let hasBoundBanner = false;
let hasVisibilityListener = false;

export function extractAssetVersion(htmlOrDoc) {
  if (!htmlOrDoc) return '';
  if (typeof htmlOrDoc === 'string') {
    const m = htmlOrDoc.match(ASSET_TAG_RE);
    return m ? String(m[1] || '').trim() : '';
  }
  const el = htmlOrDoc.querySelector?.('script[src*="?v="], link[href*="?v="]');
  const attr = el?.getAttribute?.('src') || el?.getAttribute?.('href') || '';
  const m = String(attr).match(VERSION_RE);
  return m ? String(m[1] || '').trim() : '';
}

function playSoftChime() {
  try {
    const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const now = ctx.currentTime;
    [659.25, 880].forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.11);
      gain.gain.setValueAtTime(0.001, now + idx * 0.11);
      gain.gain.exponentialRampToValueAtTime(0.04, now + idx * 0.11 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.11 + 0.24);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.11);
      osc.stop(now + idx * 0.11 + 0.26);
    });
  } catch {
    // Bỏ qua nếu trình duyệt chặn AudioContext trước tương tác người dùng
  }
}

async function hardReloadLatest() {
  try {
    if ('caches' in globalThis && globalThis.caches?.keys) {
      const keys = await globalThis.caches.keys();
      await Promise.all(keys.map((k) => globalThis.caches.delete(k)));
    }
  } catch {
    // Bỏ qua nếu Cache Storage không khả dụng
  }
  globalThis.location?.reload();
}

export function showUpdateNotificationBanner(remoteVersion) {
  const banner = document.getElementById('app-update-banner');
  if (!banner || !remoteVersion || dismissedVersion === remoteVersion) return;

  if (!hasBoundBanner) {
    hasBoundBanner = true;
    banner.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-update-action]');
      if (!btn) return;
      if (btn.dataset.updateAction === 'reload') return hardReloadLatest();
      if (btn.dataset.updateAction === 'dismiss') {
        dismissedVersion = banner.dataset.remoteVersion || remoteVersion;
        banner.hidden = true;
      }
    });
  }

  const wasHidden = banner.hidden;
  banner.dataset.remoteVersion = remoteVersion;
  banner.innerHTML = `<span class="app-update-text">✨ Code mới đã cập nhật (<strong>${escapeHtml(remoteVersion)}</strong>)</span><button type="button" class="app-update-reload-btn" data-update-action="reload">Tải lại ngay</button><button type="button" class="app-update-close-btn" data-update-action="dismiss" aria-label="Đóng thông báo">✕</button>`;
  banner.hidden = false;
  if (wasHidden) playSoftChime();
}

export async function checkForAppUpdate() {
  const banner = typeof document !== 'undefined' ? document.getElementById('app-update-banner') : null;
  if (typeof document === 'undefined' || document.hidden || isChecking || (banner && !banner.hidden)) return false;
  if (!currentVersion) currentVersion = extractAssetVersion(document);
  if (!currentVersion) return false;

  isChecking = true;
  try {
    const res = await fetch(`./index.html?_=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return false;
    const htmlText = await res.text();
    const remoteVersion = extractAssetVersion(htmlText);
    if (remoteVersion && remoteVersion !== currentVersion && remoteVersion !== dismissedVersion) {
      showUpdateNotificationBanner(remoteVersion);
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    isChecking = false;
  }
}

export function stopAppVersionWatcher() {
  if (initDelayTimer) { clearTimeout(initDelayTimer); initDelayTimer = null; }
  if (pollIntervalTimer) { clearInterval(pollIntervalTimer); pollIntervalTimer = null; }
}

export function startAppVersionWatcher() {
  if (typeof document === 'undefined') return;
  if (!currentVersion) currentVersion = extractAssetVersion(document);
  stopAppVersionWatcher();
  initDelayTimer = setTimeout(() => { checkForAppUpdate(); }, 15000);
  pollIntervalTimer = setInterval(() => { checkForAppUpdate(); }, 60000);
  if (!hasVisibilityListener) {
    hasVisibilityListener = true;
    document.addEventListener('visibilitychange', () => { if (!document.hidden) checkForAppUpdate(); });
  }
}

