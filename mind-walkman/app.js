const topics = [
  { id: 'lixiong', title: '黎雄 · 生命分享', shortTitle: '黎雄 · 生命分享', speaker: '黎雄', tracks: [ORIGINAL_TRACK] },
  COURSE_TOPIC,
  HOPE_TOPIC,
  BIBLE_TOPIC,
  DIAMOND_TOPIC
];
let privateTracks = [];
try { privateTracks = readPrivateCatalog(); }
catch (error) {
  if (error instanceof Error) privateCatalogStatus(`私人目录读取失败：${error.message}。已保留原数据，修复前不能导入新目录。`);
  else throw error;
}
if (privateTracks.length) topics.push({ id: 'private-library', title: '私人录音', shortTitle: '私人录音', tracks: privateTracks });
const byId = id => document.getElementById(id);
const audio = byId('audioPlayer');
const canFetchTrack = item => !item.localOnly && (!item.privateAudio || ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname));
const allTracks = topics.flatMap(topic => topic.tracks);
let track = allTracks.find(item => item.id === localStorage.getItem('mw_lastTrack')) || ORIGINAL_TRACK;
let topic = topics.find(item => item.tracks.includes(track));
let selection = 0;
let sourceReady = false;
let blobURL = null;
let cacheKeys = new Set();
let downloadController = null;
let pendingPosition = 0;
let pendingAutoplay = false;
let loopMode = localStorage.getItem('mw_loop') === 'one' ? 'one' : 'normal';
const status = text => { byId('playerStatus').textContent = text; };
const formatTime = seconds => {
  const value = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const hrs = Math.floor(value / 3600);
  const mins = Math.floor((value % 3600) / 60);
  const secs = value % 60;
  return hrs > 0
    ? `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
    : `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
};
// Resume position and completion history are separate: replay must not erase completion.
function readProgress(item) {
  try {
    const value = JSON.parse(localStorage.getItem(`mw_progress_${item.id}`) || 'null');
    if (value && typeof value === 'object' && !Array.isArray(value)) return {
      completed: value.completed === true,
      furthest: Math.max(savedPosition(item), Number.isFinite(value.furthest) && value.furthest >= 0 ? value.furthest : 0),
      duration: Number.isFinite(value.duration) && value.duration > 0 ? value.duration : 0
    };
  } catch { /* A corrupt new record must not hide the legacy bookmark. */ }
  return { completed: false, furthest: savedPosition(item), duration: 0 };
}
function progressLabel(item) {
  const value = readProgress(item);
  if (value.completed) return '已听 100% · 已听完';
  const duration = value.duration || item.duration;
  if (!Number.isFinite(duration) || duration <= 0) return '进度未知';
  // Reserve 100% for an observed ended event, not rounding or seeking near the end.
  return `已听 ${Math.min(99, Math.max(0, Math.floor(value.furthest / duration * 100)))}%`;
}
function updateListProgress() {
  for (const button of byId('trackList').querySelectorAll('[data-track-id]')) {
    const item = allTracks.find(item => item.id === button.dataset.trackId);
    if (item) {
      button.querySelector('small').textContent = `${formatTime(item.duration)} · ${cacheKeys.has(item.id) ? '已缓存' : '未缓存'} · ${progressLabel(item)}`;
      const fill = button.querySelector?.('.track-row-bar-fill');
      if (fill && fill.style) {
        const prog = readProgress(item);
        const dur = prog.duration || item.duration;
        const pct = prog.completed ? 100 : (Number.isFinite(dur) && dur > 0 ? Math.min(99, Math.max(0, Math.floor(prog.furthest / dur * 100))) : 0);
        fill.style.width = `${pct}%`;
      }
    }
  }
}
// Local-only recency is paired with its position; it never orders cloud sync records.
let resumePlaybackTrack = null;
let playRequest = null;
function readResumeBookmark(item) {
  try { return JSON.parse(localStorage.getItem(`mw_resume_${item.id}`) || 'null'); }
  catch { return null; }
}
function clearResumeBookmark(item = track) {
  localStorage.removeItem(`mw_resume_${item.id}`);
  if (resumePlaybackTrack === item.id) resumePlaybackTrack = null;
}
function rememberResumeBookmark() {
  if (audio.ended || readProgress(track).completed) { clearResumeBookmark(); return; }
  // Paused interval/visibility saves must not restart the interruption clock.
  if (audio.paused === false || resumePlaybackTrack === track.id) {
    localStorage.setItem(`mw_resume_${track.id}`, JSON.stringify({ at: Date.now(), position: audio.currentTime }));
    resumePlaybackTrack = audio.paused === false ? track.id : null;
  }
}
function applySmartResume(now = Date.now()) {
  if (!sourceReady || audio.paused !== true || audio.ended || readProgress(track).completed || loopMode === 'ab') return 0;
  const bookmark = readResumeBookmark(track);
  // A projected remote position or a legacy record has no trustworthy local pause time.
  if (!bookmark || !Number.isFinite(bookmark.at) || !Number.isFinite(bookmark.position) ||
      bookmark.at <= 0 || bookmark.position <= 0 || Math.abs(bookmark.position - audio.currentTime) > 0.5) return 0;
  const elapsed = now - bookmark.at;
  const seconds = elapsed > 86400000 ? 30 : elapsed > 3600000 ? 15 : elapsed > 300000 ? 10 : 0;
  // Consume even when play() is rejected: retries must not rewind again.
  clearResumeBookmark();
  if (!seconds) return 0;
  const before = audio.currentTime;
  audio.currentTime = Math.max(0, before - seconds);
  updateProgressUI();
  return Math.round((before - audio.currentTime) * 10) / 10;
}
function savePosition() {
  if (!sourceReady || globalThis.ListeningSync?.isProjecting()) return;
  const position = audio.ended ? 0 : audio.currentTime;
  if (!Number.isFinite(position) || position < 0) return;
  const progress = readProgress(track);
  progress.completed ||= audio.ended;
  progress.furthest = Math.max(progress.furthest, audio.currentTime);
  if (Number.isFinite(audio.duration) && audio.duration > 0) progress.duration = audio.duration;
  localStorage.setItem(`mw_progress_${track.id}`, JSON.stringify(progress));
  localStorage.setItem(`mw_pos_${track.id}`, String(position));
  if (typeof topic !== 'undefined' && topic) localStorage.setItem(`mw_lastTrack_${topic.id}`, track.id);
  if (track.id === ORIGINAL_TRACK.id) localStorage.setItem('mw_pos', String(position));
  globalThis.ListeningSync?.observe({
    trackId: track.id, positionMs: Math.round(position * 1000),
    durationMs: Math.round(progress.duration * 1000), ended: audio.ended
  });
  rememberResumeBookmark();
  updateListProgress();
}
function findActiveTrack(targetTopic) {
  if (!targetTopic || !Array.isArray(targetTopic.tracks) || !targetTopic.tracks.length) return null;
  const rememberedId = localStorage.getItem(`mw_lastTrack_${targetTopic.id}`);
  if (rememberedId) {
    const remembered = targetTopic.tracks.find(item => item.id === rememberedId);
    if (remembered) return remembered;
  }
  const globalLastId = localStorage.getItem('mw_lastTrack');
  if (globalLastId) {
    const globalLast = targetTopic.tracks.find(item => item.id === globalLastId);
    if (globalLast) return globalLast;
  }
  const inProgress = targetTopic.tracks.filter(item => {
    const prog = readProgress(item);
    return savedPosition(item) > 0 && !prog.completed;
  });
  if (inProgress.length > 0) return inProgress[inProgress.length - 1];
  let lastCompletedIndex = -1;
  for (let i = 0; i < targetTopic.tracks.length; i++) {
    if (readProgress(targetTopic.tracks[i]).completed) lastCompletedIndex = i;
  }
  if (lastCompletedIndex >= 0) {
    if (lastCompletedIndex + 1 < targetTopic.tracks.length) {
      return targetTopic.tracks[lastCompletedIndex + 1];
    }
    return targetTopic.tracks[lastCompletedIndex];
  }
  return targetTopic.tracks[0];
}
let listFoldState = { expandPrev: false, expandFuture: false, forceAll: false };
let listFilterState = { query: '', mode: 'all' };
function conciseTopicTitle(item) {
  if (item.shortTitle) return item.shortTitle;
  const map = {
    'hope-workplace': '万力豪 · 职场法则',
    'bible': '《圣经》· 孙大中',
    'diamond': '聖嚴法師 · 金剛經导读'
  };
  return map[item.id] || item.title;
}
function renderTopicSegments() {
  const bar = byId('topicSegmentedBar');
  if (!bar) return;
  bar.replaceChildren(...topics.map(item => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `topic-pill ${item.id === topic?.id ? 'is-active' : ''}`;
    btn.dataset.topicId = item.id;
    btn.title = item.title;
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', item.id === topic?.id ? 'true' : 'false');
    const label = document.createElement('span');
    label.textContent = conciseTopicTitle(item);
    const count = document.createElement('span');
    count.className = 'topic-pill-count';
    count.textContent = item.tracks.length;
    btn.append(label, count);
    btn.addEventListener('click', () => {
      if (item.id === topic?.id) return;
      byId('topicSelect').value = item.id;
      byId('topicSelect').dispatchEvent(new Event('change'));
    });
    return btn;
  }));
}
function updateActiveTopicSegment() {
  const bar = byId('topicSegmentedBar');
  if (!bar) return;
  for (const pill of bar.querySelectorAll('.topic-pill')) {
    const isActive = pill.dataset.topicId === topic?.id;
    pill.classList.toggle('is-active', isActive);
    pill.setAttribute('aria-selected', isActive ? 'true' : 'false');
    if (isActive && pill.scrollIntoView) {
      pill.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
    }
  }
}
function syncThemeColorMeta(mode) {
  const meta = byId('metaThemeColor');
  if (!meta) return;
  const prefersDark = typeof window !== 'undefined' && typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches;
  const isDark = mode === 'dark' || (mode !== 'light' && prefersDark);
  meta.setAttribute('content', isDark ? '#16181e' : '#f4f0e8');
}
function applyTheme(mode) {
  const root = document.documentElement;
  if (!root) return;
  if (mode === 'light') {
    root.setAttribute('data-theme', 'light');
    localStorage.setItem('mw_theme', 'light');
  } else if (mode === 'dark') {
    root.setAttribute('data-theme', 'dark');
    localStorage.setItem('mw_theme', 'dark');
  } else {
    root.removeAttribute('data-theme');
    localStorage.removeItem('mw_theme');
  }
  syncThemeColorMeta(mode);
}
function setupSettingsModal() {
  const backdrop = byId('settingsBackdrop');
  const btnOpen = byId('btnOpenSettings');
  const btnClose = byId('btnCloseSettings');
  const openModal = (focusTargetId = null) => {
    if (!backdrop) return;
    backdrop.hidden = false;
    if (document.body?.style) document.body.style.overflow = 'hidden';
    if (focusTargetId) {
      requestAnimationFrame(() => {
        const target = byId(focusTargetId);
        target?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
      });
    }
  };
  const closeModal = () => {
    if (!backdrop) return;
    backdrop.hidden = true;
    if (document.body?.style) document.body.style.overflow = '';
  };
  globalThis.openSettingsModal = openModal;
  globalThis.closeSettingsModal = closeModal;

  if (btnOpen && backdrop) btnOpen.addEventListener('click', () => openModal());
  if (btnClose && backdrop) btnClose.addEventListener('click', closeModal);
  if (backdrop) {
    backdrop.addEventListener('click', event => {
      if (event.target === backdrop) closeModal();
    });
  }
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && backdrop && !backdrop.hidden) closeModal();
  });

  const grabber = byId('sheetGrabber');
  const header = byId('settingsHeader');
  let touchStartY = null;
  for (const dragArea of [grabber, header]) {
    if (!dragArea) continue;
    dragArea.addEventListener('touchstart', e => {
      if (e.touches?.length === 1) touchStartY = e.touches[0].clientY;
    }, { passive: true });
    dragArea.addEventListener('touchend', e => {
      if (touchStartY !== null && e.changedTouches?.length === 1) {
        const deltaY = e.changedTouches[0].clientY - touchStartY;
        if (deltaY > 55) closeModal();
      }
      touchStartY = null;
    }, { passive: true });
  }

  const savedTheme = localStorage.getItem('mw_theme') || 'system';
  applyTheme(savedTheme);
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
      syncThemeColorMeta(localStorage.getItem('mw_theme') || 'system');
    });
  }
  const themeBtns = document.querySelectorAll('.theme-pill-btn');
  themeBtns.forEach(btn => {
    btn.classList.toggle('active', btn.dataset.themeVal === savedTheme);
    btn.addEventListener('click', () => {
      const mode = btn.dataset.themeVal;
      applyTheme(mode);
      themeBtns.forEach(b => b.classList.toggle('active', b.dataset.themeVal === mode));
    });
  });
}

function scrollToActiveTrack({ behavior = 'smooth', block = 'center', flash = true } = {}) {
  if (listFilterState.query || listFilterState.mode !== 'all') {
    listFilterState = { query: '', mode: 'all' };
    const searchInput = byId('trackSearchInput');
    if (searchInput) searchInput.value = '';
    const clearBtn = byId('btnClearSearch');
    if (clearBtn) clearBtn.hidden = true;
    document.querySelectorAll('.filter-chip').forEach(c => c.classList?.toggle?.('active', c.dataset.filter === 'all'));
    if (typeof renderList === 'function' && topic) renderList();
  }
  requestAnimationFrame(() => {
    const activeRow = byId('trackList')?.querySelector('[aria-current="true"]');
    if (!activeRow) return;
    const parentLi = activeRow.closest?.('li');
    if (parentLi && parentLi.dataset?.folded === 'true') {
      listFoldState.forceAll = true;
      renderList();
      const refreshed = byId('trackList')?.querySelector('[aria-current="true"]');
      if (refreshed) {
        refreshed.scrollIntoView({ behavior, block });
        if (flash) {
          refreshed.classList.remove('track-row-locate-pulse');
          void refreshed.offsetWidth;
          refreshed.classList.add('track-row-locate-pulse');
          setTimeout(() => refreshed.classList.remove('track-row-locate-pulse'), 1800);
        }
      }
      return;
    }
    activeRow.scrollIntoView({ behavior, block });
    if (flash) {
      activeRow.classList.remove('track-row-locate-pulse');
      void activeRow.offsetWidth;
      activeRow.classList.add('track-row-locate-pulse');
      setTimeout(() => activeRow.classList.remove('track-row-locate-pulse'), 1800);
    }
  });
}
function savedPosition(item) {
  const raw = localStorage.getItem(`mw_pos_${item.id}`) ??
    (item.id === ORIGINAL_TRACK.id ? localStorage.getItem('mw_pos') : null);
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 && (!Number.isFinite(item.duration) || item.duration <= 0 || value < item.duration) ? value : 0;
}
function renderList() {
  const total = topic.tracks.length;
  const activeIdx = Math.max(0, topic.tracks.findIndex(item => item.id === track.id));
  const hasFilter = Boolean(listFilterState.query.trim()) || listFilterState.mode !== 'all';
  const isFoldEnabled = total > 6 && !listFoldState.forceAll && !hasFilter;

  const btnToggleAll = byId('btnToggleAllFold');
  if (btnToggleAll) {
    btnToggleAll.textContent = listFoldState.forceAll ? '智能折叠' : '全部展开';
    btnToggleAll.hidden = total <= 6 || hasFilter;
  }

  const filterBar = byId('libraryFilterBar');
  if (filterBar) filterBar.hidden = total <= 6;

  const navBar = byId('trackNavigation');
  if (navBar && navBar.dataset) navBar.dataset.single = total <= 1 ? 'true' : 'false';

  const queryLower = listFilterState.query.trim().toLowerCase();
  const elements = [];
  const futureCutoff = activeIdx + 5;
  let visibleCount = 0;

  topic.tracks.forEach((item, index) => {
    const row = document.createElement('li');
    row.className = 'track-row track-row-item';
    let isFolded = false;
    if (isFoldEnabled) {
      if (index < activeIdx && !listFoldState.expandPrev) {
        isFolded = true;
      } else if (index >= futureCutoff && !listFoldState.expandFuture) {
        isFolded = true;
      }
    }
    row.dataset.folded = isFolded ? 'true' : 'false';

    let isFilteredOut = false;
    if (hasFilter) {
      const idxText = String(index + 1).padStart(3, '0');
      const matchesQuery = !queryLower || item.title.toLowerCase().includes(queryLower) || idxText.includes(queryLower);
      const prog = readProgress(item);
      const matchesMode = listFilterState.mode === 'all' ||
        (listFilterState.mode === 'uncompleted' && !prog.completed) ||
        (listFilterState.mode === 'cached' && cacheKeys.has(item.id));
      isFilteredOut = !(matchesQuery && matchesMode);
    }
    row.dataset.filteredOut = isFilteredOut ? 'true' : 'false';
    if (!isFilteredOut) visibleCount++;

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'track-row';
    button.dataset.trackId = item.id;
    button.setAttribute('aria-current', item.id === track.id ? 'true' : 'false');

    const topRow = document.createElement('span');
    topRow.className = 'track-row-top';
    const idxSpan = document.createElement('span');
    idxSpan.className = 'track-row-idx';
    idxSpan.textContent = String(index + 1).padStart(3, '0');
    const titleSpan = document.createElement('span');
    titleSpan.className = 'track-row-title';
    const cleanedTitle = String(item.title || '').replace(/mp3$/i, '').replace(/_/g, ' · ');
    titleSpan.textContent = cleanedTitle;
    topRow.append(idxSpan, titleSpan);

    const bottomRow = document.createElement('span');
    bottomRow.className = 'track-row-bottom';
    const detail = document.createElement('small');
    detail.className = 'track-row-meta';
    detail.textContent = `${formatTime(item.duration)} · ${cacheKeys.has(item.id) ? '已缓存' : '未缓存'} · ${progressLabel(item)}`;

    const prog = readProgress(item);
    const dur = prog.duration || item.duration;
    const pct = prog.completed ? 100 : (Number.isFinite(dur) && dur > 0 ? Math.min(99, Math.max(0, Math.floor(prog.furthest / dur * 100))) : 0);
    const barWrap = document.createElement('span');
    barWrap.className = 'track-row-bar';
    barWrap.setAttribute('aria-hidden', 'true');
    const barFill = document.createElement('span');
    barFill.className = 'track-row-bar-fill';
    if (barFill.style) barFill.style.width = `${pct}%`;
    barWrap.append(barFill);

    bottomRow.append(detail, barWrap);
    button.append(topRow, bottomRow);
    button.addEventListener('click', () => {
      globalThis.unlockAudioBridge?.();
      selectTrack(item, true, true);
    });
    row.append(button);
    elements.push(row);
  });

  byId('trackList').replaceChildren(...elements);

  const emptyHint = byId('trackFilterEmpty');
  if (emptyHint) emptyHint.hidden = !hasFilter || visibleCount > 0;

  const prevBanner = byId('foldPrevBanner');
  const btnPrevToggle = byId('btnTogglePrevTracks');
  if (prevBanner && btnPrevToggle) {
    if (activeIdx > 0 && isFoldEnabled) {
      prevBanner.hidden = false;
      btnPrevToggle.textContent = listFoldState.expandPrev ? `收起前面 ${activeIdx} 集 ▴` : `展开前面 ${activeIdx} 集 ▾`;
    } else {
      prevBanner.hidden = true;
    }
  }

  const futureBanner = byId('foldFutureBanner');
  const btnFutureToggle = byId('btnFutureTracks') || byId('btnToggleFutureTracks');
  if (futureBanner && btnFutureToggle) {
    if (futureCutoff < total && isFoldEnabled) {
      const remainingCount = total - futureCutoff;
      futureBanner.hidden = false;
      btnFutureToggle.textContent = listFoldState.expandFuture ? `收起后续 ${remainingCount} 集 ▴` : `展开后续 ${remainingCount} 集 ▾`;
    } else {
      futureBanner.hidden = true;
    }
  }
  const cachedCount = topic.tracks.filter(item => cacheKeys.has(item.id)).length;
  byId('topicCount').textContent = `${topic.tracks.length} 集 · 已缓存 ${cachedCount} 集`;
  byId('btnPrevious').disabled = topic.tracks.indexOf(track) === 0;
  byId('btnNext').disabled = topic.tracks.indexOf(track) === topic.tracks.length - 1;
  byId('importSection').hidden = !topic.tracks.some(item => item.privateAudio) || (track.localOnly && cacheKeys.has(track.id));
  byId('importInstructions').textContent = `在“文件”中选择 iCloud 云盘里的“应用备份 → 心智随身听 → ${topic.backupFolder || '正解道德经'}”文件夹。导入后可离线收听，音频不会上传。`;
  if (track.localOnly) byId('importInstructions').textContent = '选择私人目录对应的本地音频文件。目录和音频仅保存在当前浏览器，不会上传。';
  byId('btnCacheAll').hidden = !canFetchTrack(track);
  const canCacheWholeTopic = !topic.tracks.some(item => !canFetchTrack(item));
  byId('btnCacheTopic').hidden = !canCacheWholeTopic;
  byId('cacheStatus').hidden = !canFetchTrack(track);
  byId('btnCacheAll').disabled = !!importController || !!downloadController || cacheKeys.has(track.id);
  byId('btnCacheAll').textContent = cacheKeys.has(track.id) ? '本集已缓存' : '缓存本集';
  const allTopicCached = topic.tracks.every(item => cacheKeys.has(item.id));
  byId('btnCacheTopic').disabled = !!importController || !!downloadController || allTopicCached;
  if (canCacheWholeTopic && !downloadController) {
    const uncachedBytes = topic.tracks.filter(item => !cacheKeys.has(item.id) && Number.isFinite(item.bytes)).reduce((sum, item) => sum + item.bytes, 0);
    if (allTopicCached) {
      byId('btnCacheTopic').textContent = '整专题已缓存';
    } else if (uncachedBytes > 0) {
      const mb = Math.max(1, Math.round(uncachedBytes / (1024 * 1024)));
      byId('btnCacheTopic').textContent = `缓存整专题 (约 ${mb} MB)`;
    } else {
      byId('btnCacheTopic').textContent = '缓存整专题';
    }
  }
  updateActiveTopicSegment();
}
function updateOfflineStatus() {
  byId('offlineStatus').textContent = cacheKeys.has(track.id) ? '本集可离线' : navigator.onLine ? '本集未缓存' : '断网 · 本集未缓存';
}
async function refreshCache() {
  cacheKeys = new Set(await AudioStore.keys());
  if (typeof prunePrefetchedBlobs === 'function') prunePrefetchedBlobs();
  renderList();
  updateOfflineStatus();
  globalThis.updateQuickImportPrompt?.();
}
// Legacy v2 recordings live in CacheStorage rather than IndexedDB. Reuse the
// existing Blob playback lifecycle to avoid browser-specific synthetic Range errors.
async function readLegacyAudio(target) {
  if (target.id !== ORIGINAL_TRACK.id || typeof caches === 'undefined') return null;
  if (!(await caches.keys()).includes('mind-walkman-v2')) return null;
  const cache = await caches.open('mind-walkman-v2');
  const response = await cache.match(new URL(target.audioSrc, location.href).href);
  if (!response || response.status !== 200 || response.headers.has('content-range')) return null;
  const blob = await response.blob();
  const declaredLength = response.headers.get('content-length');
  if (!blob.size || (declaredLength !== null && Number(declaredLength) !== blob.size)) return null;
  return blob;
}
async function selectTrack(next, autoplay = false, intent = true) {
  savePosition();
  resumePlaybackTrack = null; // Switching away ends the previous playback session.
  const token = ++selection;
  sourceReady = false;
  const prevBlobURL = blobURL;
  blobURL = null;
  track = next;
  if (intent) globalThis.ListeningSync?.intent(track.id, 'select');
  if (topic !== topics.find(item => item.tracks.includes(track))) resetImportSelection();
  topic = topics.find(item => item.tracks.includes(track));
  if (intent) {
    localStorage.setItem('mw_lastTrack', track.id);
    if (topic) localStorage.setItem(`mw_lastTrack_${topic.id}`, track.id);
  }
  pendingPosition = savedPosition(track);
  pendingAutoplay = autoplay;
  byId('topicSelect').value = topic.id;
  byId('trackTitle').textContent = track.title;
  const speakerText = track.speaker || topic.speaker || '';
  const speakerEl = document.querySelector('.track-speaker');
  if (speakerEl) speakerEl.textContent = speakerText;
  const dotEl = document.querySelector('.dot');
  if (dotEl) dotEl.hidden = !speakerText;
  document.querySelector('.track-date').textContent = track.date || `${topic.tracks.indexOf(track) + 1} / ${topic.tracks.length} 集`;
  document.querySelector('.quote-box').hidden = track.id !== ORIGINAL_TRACK.id;
  clearAB();
  renderChapters();
  renderList();
  globalThis.renderTrackNotes?.();
  globalThis.syncMiniPlayer?.();
  status('正在载入音频…');

  // Synchronous handoff path for lock-screen / continuous autoplay:
  // swapping audio.src directly and calling audio.play() within the same event turn
  // keeps iOS WebKit AVAudioSession active across episode boundaries.
  const applyAutoplaySource = resolvedBlob => {
    if (resolvedBlob) {
      blobURL = URL.createObjectURL(resolvedBlob);
      audio.preload = 'auto';
      audio.src = blobURL;
    } else if (canFetchTrack(track)) {
      audio.preload = 'auto';
      audio.src = track.audioSrc;
    } else {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      if (prevBlobURL) URL.revokeObjectURL(prevBlobURL);
      pendingAutoplay = false;
      status(`本集尚未导入。请从 iCloud 的“${topic.backupFolder || '正解道德经'}”文件夹导入后播放。`);
      updateOfflineStatus();
      updateProgressUI();
      globalThis.updateQuickImportPrompt?.();
      return;
    }
    if (prevBlobURL) URL.revokeObjectURL(prevBlobURL);
    globalThis.updateQuickImportPrompt?.();
    audio.playbackRate = Number(localStorage.getItem('mw_speed')) || 1;
    byId('btnSpeed').textContent = `${audio.playbackRate}x`;
    setupMediaSession();
    updateOfflineStatus();
    globalThis.holdAudioBridge?.();
    globalThis.kickImmediateAutoplay?.(token);
  };

  const warmBlob = autoplay ? globalThis.takePrefetchedBlob?.(next.id) : null;
  if (warmBlob) {
    applyAutoplaySource(warmBlob);
    return;
  }
  if (autoplay && typeof cacheKeys !== 'undefined' && !cacheKeys.has(next.id) && next.id !== ORIGINAL_TRACK.id && canFetchTrack(next)) {
    applyAutoplaySource(null);
    return;
  }

  if (!autoplay) {
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    if (prevBlobURL) URL.revokeObjectURL(prevBlobURL);
  }
  let blob;
  try { blob = await AudioStore.get(next.id); if (!blob && token === selection) blob = await readLegacyAudio(next); }
  catch (error) { if (error instanceof Error) { if (token === selection) status(`本地缓存读取失败：${error.message}`); } else throw error; }
  if (token !== selection) {
    if (autoplay && prevBlobURL) URL.revokeObjectURL(prevBlobURL);
    return;
  }
  if (autoplay) {
    applyAutoplaySource(blob);
    return;
  }
  if (blob) { blobURL = URL.createObjectURL(blob); audio.preload = 'metadata'; audio.src = blobURL; }
  else if (canFetchTrack(track)) { audio.preload = 'metadata'; audio.src = track.audioSrc; }
  else {
    pendingAutoplay = false;
    status(`本集尚未导入。请从 iCloud 的“${topic.backupFolder || '正解道德经'}”文件夹导入后播放。`);
    updateOfflineStatus();
    updateProgressUI();
    globalThis.updateQuickImportPrompt?.();
    return;
  }
  globalThis.updateQuickImportPrompt?.();
  audio.playbackRate = Number(localStorage.getItem('mw_speed')) || 1;
  byId('btnSpeed').textContent = `${audio.playbackRate}x`;
  setupMediaSession();
  updateOfflineStatus();
  audio.load();
}

function nextTrack(offset, autoplay = !audio.paused) {
  const next = topic.tracks[topic.tracks.indexOf(track) + offset];
  if (next) selectTrack(next, autoplay, true);
}
async function playAudio(intent = true) {
  globalThis.unlockAudioBridge?.();
  if (!sourceReady) {
    if (cacheKeys.has(track.id)) await selectTrack(track, true, intent);
    else if (!canFetchTrack(track)) {
      status('请先从 iCloud 文件夹导入本集。');
      globalThis.updateQuickImportPrompt?.();
    }
    return;
  }
  const token = selection;
  if (playRequest?.token === token) return playRequest.promise;
  const rewound = applySmartResume();
  if (intent || rewound) globalThis.ListeningSync?.intent(track.id, 'play');
  const request = { token, promise: null };
  playRequest = request;
  request.promise = (async () => {
  try {
    await audio.play();
    if (token === selection && !audio.paused) {
      resumePlaybackTrack = track.id;
      savePosition();
      status(rewound ? `接着上次听，已回听 ${rewound} 秒` : '正在播放');
      globalThis.warmAdjacentTracks?.();
    }
  }
  catch (error) {
    if (token !== selection || (error instanceof DOMException && error.name === 'AbortError')) return;
    if (error instanceof Error) status(`未能播放，请点击播放重试：${error.message}`); else throw error;
  } finally { if (playRequest === request) playRequest = null; }
  })();
  return request.promise;
}
async function downloadTracks(items) {
  if (downloadController || importController) return;
  const controller = new AbortController();
  downloadController = controller;
  byId('btnStopCache').hidden = false;
  renderList();
  let completed = 0;
  try {
    for (const item of items) {
      if (controller.signal.aborted) throw new DOMException('下载已停止', 'AbortError');
      if (!cacheKeys.has(item.id)) {
        const sizeLabel = Number.isFinite(item.bytes) && item.bytes > 0 ? ` (${(item.bytes / (1024 * 1024)).toFixed(1)} MB)` : '';
        byId('cacheStatus').textContent = `缓存 ${completed + 1}/${items.length}：${item.title}${sizeLabel}`;
        await AudioStore.download(item, controller.signal);
        cacheKeys.add(item.id);
      }
      completed++;
      renderList();
      updateOfflineStatus();
      if (!audio.paused) globalThis.warmAdjacentTracks?.();
    }
    byId('cacheStatus').textContent = `${completed} 集已缓存，可离线播放；浏览器清理存储会移除缓存。`;
  } catch (error) {
    if (error instanceof Error) byId('cacheStatus').textContent = `${error.name === 'AbortError' ? '缓存已停止' : `缓存失败：${error.message}`}；已完成 ${completed} 集，重试会保留已有缓存。`;
    else throw error;
  } finally {
    downloadController = null;
    byId('btnStopCache').hidden = true;
    renderList();
  }
}

// --- iOS Lock-Screen Continuous Playback & Pre-Warming Engine ---
const prefetchedBlobs = new Map();
let warmInFlight = new Set();
let audioBridgeCtx = null;
let audioBridgeTimer = null;

function prunePrefetchedBlobs() {
  if (!topic || !track) { prefetchedBlobs.clear(); return; }
  const idx = topic.tracks.indexOf(track);
  const keep = new Set();
  if (idx > 0) keep.add(topic.tracks[idx - 1].id);
  if (idx >= 0 && idx + 1 < topic.tracks.length) keep.add(topic.tracks[idx + 1].id);
  for (const id of [...prefetchedBlobs.keys()]) {
    if (!keep.has(id) || (!cacheKeys.has(id) && id !== ORIGINAL_TRACK.id)) {
      prefetchedBlobs.delete(id);
    }
  }
}
globalThis.takePrefetchedBlob = id => {
  const b = prefetchedBlobs.get(id) || null;
  prefetchedBlobs.delete(id);
  return b;
};
globalThis.warmAdjacentTracks = async () => {
  if (!topic || !track || typeof AudioStore === 'undefined') return;
  prunePrefetchedBlobs();
  const idx = topic.tracks.indexOf(track);
  const neighbors = [];
  if (idx >= 0 && idx + 1 < topic.tracks.length) neighbors.push(topic.tracks[idx + 1]);
  if (idx > 0) neighbors.push(topic.tracks[idx - 1]);
  for (const item of neighbors) {
    if (prefetchedBlobs.has(item.id) || warmInFlight.has(item.id)) continue;
    if (!cacheKeys.has(item.id) && item.id !== ORIGINAL_TRACK.id) continue;
    warmInFlight.add(item.id);
    try {
      let b = await AudioStore.get(item.id);
      if (!b && item.id === ORIGINAL_TRACK.id) b = await readLegacyAudio(item);
      if (b) {
        prefetchedBlobs.set(item.id, b);
        prunePrefetchedBlobs();
      }
    } catch { /* Non-fatal background warmup */ }
    finally { warmInFlight.delete(item.id); }
  }
};

globalThis.unlockAudioBridge = () => {
  const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!Ctx) return;
  try {
    if (!audioBridgeCtx) {
      audioBridgeCtx = new Ctx();
      audioBridgeCtx.suspend?.().catch(() => {});
    }
  } catch { audioBridgeCtx = null; }
};

globalThis.holdAudioBridge = () => {
  if (!audioBridgeCtx) return;
  try {
    if (audioBridgeCtx.state === 'suspended') audioBridgeCtx.resume().catch(() => {});
    const sr = audioBridgeCtx.sampleRate || 22050;
    const buf = audioBridgeCtx.createBuffer(1, sr * 2, sr);
    const data = buf.getChannelData(0);
    // Sub-LSB 1e-5 offset prevents iOS CoreAudio silence culling while remaining -100dB inaudible.
    for (let i = 0; i < data.length; i++) data[i] = 0.00001;
    const src = audioBridgeCtx.createBufferSource();
    src.buffer = buf;
    src.connect(audioBridgeCtx.destination);
    src.start();
    clearTimeout(audioBridgeTimer);
    audioBridgeTimer = setTimeout(() => {
      if (audioBridgeCtx && audioBridgeCtx.state === 'running') {
        audioBridgeCtx.suspend().catch(() => {});
      }
    }, 2400);
  } catch { /* Ignore WebAudio restrictions */ }
};

globalThis.releaseAudioBridge = () => {
  clearTimeout(audioBridgeTimer);
  if (audioBridgeCtx && audioBridgeCtx.state === 'running') {
    audioBridgeCtx.suspend().catch(() => {});
  }
};

globalThis.kickImmediateAutoplay = token => {
  if (typeof audio.play !== 'function') return;
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
  let result;
  try { result = audio.play(); }
  catch (error) {
    if (token === selection && error instanceof Error && error.name !== 'AbortError') {
      status(`未能播放，请点击播放重试：${error.message}`);
    }
    return;
  }
  if (result && typeof result.then === 'function') {
    result.then(() => {
      if (token !== selection) return;
      pendingAutoplay = false;
      resumePlaybackTrack = track.id;
      if (sourceReady) {
        savePosition();
        status('正在播放');
      }
      globalThis.warmAdjacentTracks?.();
      globalThis.syncMiniPlayer?.();
    }).catch(error => {
      if (token !== selection || (error instanceof DOMException && error.name === 'AbortError')) return;
      if (sourceReady && error instanceof Error) {
        pendingAutoplay = false;
        status(`未能播放，请点击播放重试：${error.message}`);
      }
    });
  }
};

// --- Quick Unimported Track Action ---
globalThis.updateQuickImportPrompt = () => {
  const btn = byId('btnQuickOpenImport');
  if (!btn) return;
  const needsImport = !cacheKeys.has(track.id) && !canFetchTrack(track);
  btn.hidden = !needsImport;
  if (needsImport) {
    btn.textContent = track.localOnly ? '📥 打开私人音频导入' : `📥 前往导入「${topic?.backupFolder || topic?.title || '本专题'}」`;
  }
};
byId('btnQuickOpenImport')?.addEventListener('click', () => {
  globalThis.openSettingsModal?.('settingsImportContainer');
});

// --- Personal Moment Bookmarks (Purely Local) ---
function readTrackBookmarks(trackId = track?.id) {
  if (!trackId) return [];
  try {
    const parsed = JSON.parse(localStorage.getItem(`mw_notes_${trackId}`) || '[]');
    return Array.isArray(parsed) ? parsed.filter(x => x && Number.isFinite(x.at) && x.at >= 0) : [];
  } catch { return []; }
}
function writeTrackBookmarks(trackId, items) {
  if (!trackId) return;
  if (!items.length) localStorage.removeItem(`mw_notes_${trackId}`);
  else localStorage.setItem(`mw_notes_${trackId}`, JSON.stringify(items));
}
globalThis.renderTrackNotes = () => {
  const section = byId('bookmarksSection');
  const listEl = byId('bookmarkList');
  const ticksEl = byId('bookmarkTicks');
  if (!section || !listEl) return;
  const items = readTrackBookmarks(track?.id).sort((a, b) => a.at - b.at);
  section.hidden = items.length === 0;
  const duration = (Number.isFinite(audio.duration) && audio.duration > 0) ? audio.duration : (track?.duration || 0);
  if (ticksEl) {
    ticksEl.replaceChildren(...items.map(bm => {
      const dot = document.createElement('span');
      dot.className = 'bookmark-tick';
      const pct = duration > 0 ? Math.min(100, Math.max(0, bm.at / duration * 100)) : 0;
      if (dot.style) dot.style.left = `${pct}%`;
      return dot;
    }));
  }
  listEl.replaceChildren(...items.map(bm => {
    const card = document.createElement('div');
    card.className = 'bookmark-card';
    const top = document.createElement('div');
    top.className = 'bookmark-card-top';
    const jumpBtn = document.createElement('button');
    jumpBtn.type = 'button';
    jumpBtn.className = 'chapter-badge bookmark-jump-btn';
    jumpBtn.textContent = `▶ ${formatTime(bm.at)}`;
    jumpBtn.title = '跳转到此时间点播放';
    jumpBtn.addEventListener('click', () => { seekTo(bm.at); playAudio(true); });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'bookmark-del-btn';
    delBtn.setAttribute('aria-label', '删除此时间点书签');
    delBtn.textContent = '✕';
    delBtn.addEventListener('click', () => {
      const remaining = readTrackBookmarks(track.id).filter(x => x.id !== bm.id);
      writeTrackBookmarks(track.id, remaining);
      globalThis.renderTrackNotes();
    });
    top.append(jumpBtn, delBtn);

    const noteInput = document.createElement('input');
    noteInput.type = 'text';
    noteInput.className = 'bookmark-note-input';
    noteInput.placeholder = '写一句此刻的感悟或金句（仅存本机）…';
    noteInput.value = bm.note || '';
    noteInput.maxLength = 140;
    noteInput.addEventListener('change', () => {
      const all = readTrackBookmarks(track.id);
      const found = all.find(x => x.id === bm.id);
      if (found) {
        found.note = noteInput.value.trim();
        writeTrackBookmarks(track.id, all);
      }
    });
    card.append(top, noteInput);
    return card;
  }));
};

byId('btnAddBookmark')?.addEventListener('click', () => {
  const current = sourceReady ? Math.floor(audio.currentTime) : Math.floor(savedPosition(track));
  const items = readTrackBookmarks(track.id);
  const existing = items.find(x => Math.abs(x.at - current) <= 2);
  if (existing) {
    status(`已在 ${formatTime(existing.at)} 记录过书签`);
    byId('bookmarksSection')?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    return;
  }
  const chapters = track.chapters || [];
  const activeCh = chapters.findLast(ch => ch.start <= current);
  items.push({
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    at: Math.max(0, current),
    note: activeCh ? activeCh.title : ''
  });
  writeTrackBookmarks(track.id, items);
  globalThis.renderTrackNotes?.();
  status(`🔖 已记下 ${formatTime(current)} 触动时刻`);
});

// --- Library Search & Filter Controls ---
function setupLibraryFilter() {
  const searchInput = byId('trackSearchInput');
  const clearBtn = byId('btnClearSearch');
  const resetBtn = byId('btnResetFilter');
  if (searchInput) {
    searchInput.addEventListener('input', () => {
      listFilterState.query = searchInput.value;
      if (clearBtn) clearBtn.hidden = !searchInput.value;
      renderList();
    });
  }
  if (clearBtn && searchInput) {
    clearBtn.addEventListener('click', () => {
      searchInput.value = '';
      listFilterState.query = '';
      clearBtn.hidden = true;
      renderList();
    });
  }
  document.querySelectorAll('.filter-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      listFilterState.mode = chip.dataset.filter || 'all';
      document.querySelectorAll('.filter-chip').forEach(c => c.classList?.toggle?.('active', c === chip));
      renderList();
    });
  });
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      listFilterState = { query: '', mode: 'all' };
      if (searchInput) searchInput.value = '';
      if (clearBtn) clearBtn.hidden = true;
      document.querySelectorAll('.filter-chip').forEach(c => c.classList?.toggle?.('active', c.dataset.filter === 'all'));
      renderList();
    });
  }
}

// --- Floating Mini-Player Bar when Scrolled Down ---
let mainCardVisible = true;
globalThis.syncMiniPlayer = () => {
  const bar = byId('miniPlayerBar');
  if (!bar) return;
  bar.hidden = mainCardVisible;
  const titleEl = byId('miniTrackTitle');
  const timeEl = byId('miniTrackTime');
  const playBtn = byId('miniBtnPlay');
  const dotEl = byId('miniPlayingDot');
  if (titleEl && track) titleEl.textContent = track.title;
  if (timeEl && track) {
    const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : track.duration;
    const cur = sourceReady ? audio.currentTime : savedPosition(track);
    timeEl.textContent = `${formatTime(cur)} / ${formatTime(dur)}`;
  }
  if (playBtn) {
    playBtn.textContent = audio.paused ? '▶' : '⏸';
    playBtn.setAttribute('aria-label', audio.paused ? '播放' : '暂停');
  }
  if (dotEl) dotEl.classList?.toggle?.('is-playing', !audio.paused);
};

function setupMiniPlayer() {
  const mainCard = byId('mainPlayerCard') || document.querySelector?.('.player-card');
  const bar = byId('miniPlayerBar');
  if (!mainCard || !bar || typeof IntersectionObserver === 'undefined') return;
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      mainCardVisible = entry.isIntersecting;
      globalThis.syncMiniPlayer?.();
    }
  }, { threshold: 0.08 });
  observer.observe(mainCard);

  byId('miniBtnScrollTop')?.addEventListener('click', () => {
    window.scrollTo?.({ top: 0, behavior: 'smooth' });
  });
  byId('miniBtnSkipBack')?.addEventListener('click', () => seekTo(audio.currentTime - 15));
  byId('miniBtnPlay')?.addEventListener('click', () => {
    globalThis.unlockAudioBridge?.();
    if (audio.paused) playAudio(true);
    else {
      globalThis.releaseAudioBridge?.();
      audio.pause();
    }
  });
}

byId('topicSelect').replaceChildren(...topics.map(item => new Option(item.title, item.id)));
byId('topicSelect').addEventListener('change', event => {
  const nextTopic = topics.find(item => item.id === event.target.value);
  if (!nextTopic) return;
  listFoldState = { expandPrev: false, expandFuture: false, forceAll: false };
  listFilterState = { query: '', mode: 'all' };
  const searchInput = byId('trackSearchInput');
  if (searchInput) searchInput.value = '';
  const clearBtn = byId('btnClearSearch');
  if (clearBtn) clearBtn.hidden = true;
  document.querySelectorAll('.filter-chip').forEach(c => c.classList?.toggle?.('active', c.dataset.filter === 'all'));
  const targetTrack = findActiveTrack(nextTopic);
  selectTrack(targetTrack, false, true);
  scrollToActiveTrack({ behavior: 'smooth', block: 'center', flash: true });
});
renderTopicSegments();
byId('btnToggleAllFold')?.addEventListener('click', () => {
  listFoldState.forceAll = !listFoldState.forceAll;
  renderList();
  scrollToActiveTrack({ behavior: 'smooth', block: 'center', flash: false });
});
setupSettingsModal();
setupLibraryFilter();
setupMiniPlayer();
byId('btnTogglePrevTracks')?.addEventListener('click', () => {
  listFoldState.expandPrev = !listFoldState.expandPrev;
  renderList();
});
byId('btnToggleFutureTracks')?.addEventListener('click', () => {
  listFoldState.expandFuture = !listFoldState.expandFuture;
  renderList();
});

byId('btnPrevious').addEventListener('click', () => { globalThis.unlockAudioBridge?.(); nextTrack(-1); });
byId('btnNext').addEventListener('click', () => { globalThis.unlockAudioBridge?.(); nextTrack(1); });
byId('btnLocateInList')?.addEventListener('click', () => scrollToActiveTrack({ behavior: 'smooth', block: 'center', flash: true }));
byId('btnLocateTrack')?.addEventListener('click', () => scrollToActiveTrack({ behavior: 'smooth', block: 'center', flash: true }));
byId('btnCacheAll').addEventListener('click', () => downloadTracks([track]));
byId('btnCacheTopic').addEventListener('click', () => downloadTracks([...topic.tracks]));
byId('btnStopCache').addEventListener('click', () => downloadController?.abort());
audio.addEventListener('loadedmetadata', () => {
  if (!audio.getAttribute('src') || audio.readyState < 1) return;
  const targetPos = Math.min(pendingPosition, Math.max(0, audio.duration - 0.1));
  if (targetPos > 0 || audio.paused) {
    audio.currentTime = targetPos;
  }
  pendingPosition = 0;
  sourceReady = true;
  audio.playbackRate = Number(localStorage.getItem('mw_speed')) || 1;
  if (pendingAutoplay) {
    pendingAutoplay = false;
    if (audio.paused) playAudio(false);
  }
  if (!audio.paused) {
    resumePlaybackTrack = track.id;
    savePosition();
    globalThis.warmAdjacentTracks?.();
  }
  status(audio.paused ? '已就绪' : '正在播放');
  updateProgressUI();
  globalThis.renderTrackNotes?.();
});
audio.addEventListener('playing', () => {
  globalThis.warmAdjacentTracks?.();
});
audio.addEventListener('error', () => { if (audio.getAttribute('src')) status(cacheKeys.has(track.id) ? '音频解码失败，请核对媒体文件。' : '音频加载失败；请联网重试或先缓存本集。'); });
audio.addEventListener('ended', () => {
  if (!sourceReady) return;
  savePosition();
  if (globalThis.consumeEpisodeSleepTimer?.()) return;
  if (loopMode === 'one') {
    globalThis.holdAudioBridge?.();
    audio.currentTime = 0;
    playAudio(false);
  } else if (loopMode === 'normal') nextTrack(1, true);
});
audio.addEventListener('pause', savePosition);
setInterval(savePosition, 5000);
window.addEventListener('pagehide', savePosition);
document.addEventListener('visibilitychange', () => { if (document.hidden) savePosition(); });
window.addEventListener('online', updateOfflineStatus);
window.addEventListener('offline', updateOfflineStatus);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js?v=21').catch(error => {
  if (error instanceof Error) byId('cacheStatus').textContent = `应用离线壳未就绪：${error.message}`; else throw error;
});
setupControls();
setupImporter();
refreshCache().catch(error => { if (error instanceof Error) status(`缓存不可用：${error.message}`); else throw error; });
selectTrack(track, false, false);
