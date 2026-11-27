let pointA = null;
let pointB = null;
let isScrubbing = false;
let sleepMode = null;
let sleepDeadline = 0;
let sleepTimerId = null;

function applyLoop() {
  // Handle single-track repeat in ended so completion is persisted before replay.
  audio.loop = false;
  const loopBtn = byId('btnLoop');
  if (loopBtn) {
    loopBtn.textContent = loopMode === 'one' ? '🔂 单曲循环' : loopMode === 'ab' ? '🔁 A-B 复读' : '🔁 顺次播放';
    loopBtn.classList?.toggle?.('active', loopMode !== 'normal');
  }
  const abBtn = byId('btnAB');
  const abPanel = byId('abPanel');
  if (abBtn) {
    const abActive = loopMode === 'ab' || (abPanel && abPanel.style?.display === 'flex');
    abBtn.classList?.toggle?.('active', abActive);
  }
}
function clearAB() {
  pointA = null;
  pointB = null;
  byId('markerA').style.display = 'none';
  byId('markerB').style.display = 'none';
  const rangeFill = byId('abRangeFill');
  if (rangeFill && rangeFill.style) rangeFill.style.display = 'none';
  if (loopMode === 'ab') loopMode = localStorage.getItem('mw_loop') === 'one' ? 'one' : 'normal';
  byId('abStatusText').textContent = '点击【设为 A】选择复读起点';
  applyLoop();
}
function seekTo(seconds) {
  if (!sourceReady || !Number.isFinite(audio.duration)) return;
  clearResumeBookmark(); // Explicit seek wins over automatic rewind.
  globalThis.ListeningSync?.intent(track.id, 'seek');
  audio.currentTime = Math.min(Math.max(0, seconds), audio.duration);
  savePosition();
  updateProgressUI();
}
function renderChapters() {
  const chapters = track.chapters || [];
  document.querySelector('.chapters-section').hidden = !chapters.length;
  byId('activeChapterPill').hidden = !chapters.length;
  byId('chapterList').replaceChildren(...chapters.map((chapter, idx) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'chapter-card';
    button.dataset.chapterIdx = String(idx);
    const badge = document.createElement('span');
    badge.className = 'chapter-badge';
    badge.textContent = formatTime(chapter.start);
    const content = document.createElement('span');
    content.className = 'chapter-content';
    const title = document.createElement('span');
    title.className = 'chapter-title';
    title.textContent = chapter.title;
    const quote = document.createElement('span');
    quote.className = 'chapter-quote';
    quote.textContent = chapter.quote || '';
    content.append(title, quote);
    button.append(badge, content);
    button.addEventListener('click', () => { seekTo(chapter.start); playAudio(); });
    return button;
  }));
}
function updateProgressUI() {
  const duration = Number.isFinite(audio.duration) ? audio.duration : track.duration;
  const current = sourceReady ? audio.currentTime : 0;
  const percent = duration ? Math.min(100, Math.max(0, current / duration * 100)) : 0;
  if (!isScrubbing) {
    byId('progressCurrent').style.width = `${percent}%`;
    byId('progressHandle').style.left = `${percent}%`;
    byId('timeCurrent').textContent = formatTime(current);
    byId('seekInput').value = String(current);
  }
  byId('timeTotal').textContent = formatTime(duration);
  byId('seekInput').max = String(duration);

  const bufferedEl = byId('progressBuffered');
  if (bufferedEl && bufferedEl.style) {
    let bufferedEnd = 0;
    try {
      if (audio.buffered && audio.buffered.length > 0) {
        bufferedEnd = audio.buffered.end(audio.buffered.length - 1);
      }
    } catch { bufferedEnd = 0; }
    const bufPct = duration ? Math.min(100, Math.max(0, bufferedEnd / duration * 100)) : 0;
    bufferedEl.style.width = `${bufPct}%`;
  }

  const rangeFill = byId('abRangeFill');
  if (rangeFill && rangeFill.style) {
    if (pointA !== null && pointB !== null && duration > 0 && pointB > pointA) {
      const startPct = Math.min(100, Math.max(0, pointA / duration * 100));
      const widthPct = Math.min(100 - startPct, Math.max(0, (pointB - pointA) / duration * 100));
      rangeFill.style.left = `${startPct}%`;
      rangeFill.style.width = `${widthPct}%`;
      rangeFill.style.display = 'block';
    } else {
      rangeFill.style.display = 'none';
    }
  }

  if (loopMode === 'ab' && pointA !== null && pointB !== null && current >= pointB) audio.currentTime = pointA;
  const chapters = track.chapters || [];
  const active = chapters.findLastIndex(chapter => chapter.start <= current);
  document.querySelectorAll('.chapter-card').forEach((card, index) => card.classList.toggle('active', index === active));
  if (active >= 0) byId('activeChapterText').textContent = chapters[active].title;

  if (!audio.paused && sourceReady && Number.isFinite(audio.duration) && audio.duration > 0) {
    const remaining = audio.duration - current;
    if (remaining > 0 && remaining <= 2.8 && sleepMode !== 'episode') {
      const hasNext = loopMode === 'one' || (loopMode === 'normal' && topic && topic.tracks.indexOf(track) < topic.tracks.length - 1);
      if (hasNext) globalThis.holdAudioBridge?.();
    }
  }

  globalThis.syncMiniPlayer?.();
  if ('mediaSession' in navigator && Number.isFinite(audio.duration) && audio.duration > 0) {
    try {
      navigator.mediaSession.setPositionState({ duration: audio.duration, playbackRate: audio.playbackRate, position: Math.min(current, audio.duration) });
    } catch { /* Ignore transient NaN/position mismatch during source swap */ }
  }
}
function setupMediaSession() {
  if (!('mediaSession' in navigator)) return;
  const artworkUrl = typeof location !== 'undefined' && location.href
    ? new URL('./public/icons/icon-512.png', location.href).href
    : './public/icons/icon-512.png';
  navigator.mediaSession.metadata = new MediaMetadata({
    title: track.title, artist: track.speaker || topic.speaker || '心智随身听', album: topic.title,
    artwork: [
      { src: artworkUrl, sizes: '512x512', type: 'image/png' },
      { src: typeof location !== 'undefined' && location.href ? new URL('./public/icons/icon-192.png', location.href).href : './public/icons/icon-192.png', sizes: '192x192', type: 'image/png' }
    ]
  });
  const handlers = {
    play: () => playAudio(true),
    pause: () => audio.pause(),
    seekbackward: detail => seekTo(audio.currentTime - (detail.seekOffset || 15)),
    seekforward: detail => seekTo(audio.currentTime + (detail.seekOffset || 30)),
    seekto: detail => seekTo(detail.seekTime),
    previoustrack: () => {
      const shouldPlay = !audio.paused;
      if (shouldPlay) globalThis.holdAudioBridge?.();
      nextTrack(-1, shouldPlay);
    },
    nexttrack: () => {
      const shouldPlay = !audio.paused;
      if (shouldPlay) globalThis.holdAudioBridge?.();
      nextTrack(1, shouldPlay);
    }
  };
  for (const [action, handler] of Object.entries(handlers)) {
    try { navigator.mediaSession.setActionHandler(action, handler); }
    catch (error) { if (!(error instanceof DOMException && error.name === 'NotSupportedError')) throw error; }
  }
}

function clearSleepTimer(silent = false) {
  if (sleepTimerId) { clearInterval(sleepTimerId); sleepTimerId = null; }
  sleepMode = null;
  sleepDeadline = 0;
  try { audio.volume = 1; } catch { /* read-only on some iOS hardware outputs */ }
  const btn = byId('btnSleepTimer');
  if (btn) {
    btn.textContent = '🌙 定时';
    btn.classList?.toggle?.('active', false);
  }
  const statusEl = byId('sleepStatusText');
  if (statusEl && !silent) statusEl.textContent = '到点轻柔淡出并自动暂停';
  document.querySelectorAll('#sleepPanel .ab-btn').forEach(b => b.classList?.remove?.('active'));
}

function updateSleepTick() {
  if (sleepMode !== 'countdown') return;
  const remainingMs = sleepDeadline - Date.now();
  const btn = byId('btnSleepTimer');
  const statusEl = byId('sleepStatusText');
  if (remainingMs <= 0) {
    clearSleepTimer(true);
    audio.pause();
    try { audio.volume = 1; } catch {}
    if (statusEl) statusEl.textContent = '已按睡眠定时轻柔暂停';
    status('🌙 睡眠定时已到，已自动暂停');
    return;
  }
  if (remainingMs <= 5000) {
    try { audio.volume = Math.max(0.05, remainingMs / 5000); } catch {}
  }
  const secs = Math.ceil(remainingMs / 1000);
  const label = formatTime(secs);
  if (btn) {
    btn.textContent = `🌙 ${label}`;
    btn.classList?.toggle?.('active', true);
  }
  if (statusEl) statusEl.textContent = `将在 ${label} 后轻柔淡出暂停`;
}

function startCountdownSleep(minutes) {
  clearSleepTimer(true);
  sleepMode = 'countdown';
  sleepDeadline = Date.now() + minutes * 60000;
  updateSleepTick();
  sleepTimerId = setInterval(updateSleepTick, 500);
  document.querySelectorAll('#sleepPanel .ab-btn').forEach(b => {
    b.classList?.toggle?.('active', Number(b.dataset.sleepMin) === minutes);
  });
}

function startEpisodeSleep() {
  clearSleepTimer(true);
  sleepMode = 'episode';
  const btn = byId('btnSleepTimer');
  const statusEl = byId('sleepStatusText');
  if (btn) {
    btn.textContent = '🌙 本集完停';
    btn.classList?.toggle?.('active', true);
  }
  if (statusEl) statusEl.textContent = '本集播放完毕后将自动停止，不再连播下一集';
  document.querySelectorAll('#sleepPanel .ab-btn').forEach(b => {
    b.classList?.toggle?.('active', b.dataset.sleepMode === 'episode');
  });
}

globalThis.isEpisodeSleepActive = () => sleepMode === 'episode';
globalThis.consumeEpisodeSleepTimer = () => {
  if (sleepMode !== 'episode') return false;
  clearSleepTimer(true);
  const statusEl = byId('sleepStatusText');
  if (statusEl) statusEl.textContent = '本集已播完并自动暂停';
  status('🌙 本集播放完毕，已按睡眠定时暂停');
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
  return true;
};

function setupControls() {
  applyLoop();
  byId('btnPlay').addEventListener('click', () => {
    globalThis.unlockAudioBridge?.();
    if (audio.paused) playAudio();
    else {
      globalThis.releaseAudioBridge?.();
      audio.pause();
    }
  });
  byId('btnSkipBack').addEventListener('click', () => seekTo(audio.currentTime - 15));
  byId('btnSkipForward').addEventListener('click', () => seekTo(audio.currentTime + 30));

  const seekEl = byId('seekInput');
  const beginScrub = () => {
    isScrubbing = true;
    byId('progressBar')?.classList?.add?.('is-scrubbing');
  };
  const endScrub = () => {
    if (!isScrubbing) return;
    isScrubbing = false;
    byId('progressBar')?.classList?.remove?.('is-scrubbing');
    seekTo(Number(seekEl.value));
  };
  seekEl.addEventListener('pointerdown', beginScrub);
  seekEl.addEventListener('touchstart', beginScrub, { passive: true });
  seekEl.addEventListener('input', event => {
    const val = Number(event.target.value);
    if (isScrubbing) {
      const duration = Number.isFinite(audio.duration) ? audio.duration : track.duration;
      const pct = duration ? Math.min(100, Math.max(0, val / duration * 100)) : 0;
      byId('progressCurrent').style.width = `${pct}%`;
      byId('progressHandle').style.left = `${pct}%`;
      byId('timeCurrent').textContent = formatTime(val);
    } else {
      seekTo(val);
    }
  });
  seekEl.addEventListener('change', endScrub);
  seekEl.addEventListener('pointerup', endScrub);
  seekEl.addEventListener('pointercancel', endScrub);
  seekEl.addEventListener('touchend', endScrub);

  byId('activeChapterPill')?.addEventListener('click', () => {
    const targetCard = document.querySelector('.chapter-card.active') || document.querySelector('.chapter-card');
    if (targetCard && targetCard.scrollIntoView) {
      targetCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
      targetCard.classList.remove('chapter-locate-pulse');
      void targetCard.offsetWidth;
      targetCard.classList.add('chapter-locate-pulse');
      setTimeout(() => targetCard.classList.remove('chapter-locate-pulse'), 1600);
    }
  });

  byId('btnSpeed').addEventListener('click', () => {
    const speeds = [0.8, 1, 1.25, 1.5, 2];
    audio.playbackRate = speeds[(speeds.indexOf(audio.playbackRate) + 1) % speeds.length];
    localStorage.setItem('mw_speed', String(audio.playbackRate));
    globalThis.ListeningSync?.preference('speed', audio.playbackRate);
    byId('btnSpeed').textContent = `${audio.playbackRate}x`;
  });
  byId('btnLoop').addEventListener('click', () => {
    clearAB();
    loopMode = loopMode === 'one' ? 'normal' : 'one';
    localStorage.setItem('mw_loop', loopMode);
    globalThis.ListeningSync?.preference('loop', loopMode);
    applyLoop();
  });
  byId('btnAB').addEventListener('click', () => {
    const panel = byId('abPanel');
    const opened = panel.style.display !== 'none';
    if (!opened) {
      const sp = byId('sleepPanel');
      if (sp) sp.style.display = 'none';
      byId('btnSleepTimer')?.setAttribute('aria-expanded', 'false');
    }
    panel.style.display = opened ? 'none' : 'flex';
    byId('btnAB').setAttribute('aria-expanded', String(!opened));
    if (opened) clearAB();
    else applyLoop();
  });
  byId('btnSetA').addEventListener('click', () => {
    pointA = audio.currentTime;
    pointB = null;
    const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : track.duration;
    byId('markerA').style.left = `${duration ? pointA / duration * 100 : 0}%`;
    byId('markerA').style.display = 'block';
    byId('markerB').style.display = 'none';
    const rangeFill = byId('abRangeFill');
    if (rangeFill) rangeFill.style.display = 'none';
    byId('abStatusText').textContent = `A ${formatTime(pointA)}；请选择更晚的 B 点`;
  });
  byId('btnSetB').addEventListener('click', () => {
    const start = pointA ?? 0;
    if (audio.currentTime <= start) { byId('abStatusText').textContent = 'B 点必须晚于 A 点'; return; }
    pointA = start;
    pointB = audio.currentTime;
    loopMode = 'ab';
    applyLoop();
    const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : track.duration;
    byId('markerA').style.left = `${duration ? pointA / duration * 100 : 0}%`;
    byId('markerA').style.display = 'block';
    byId('markerB').style.left = `${duration ? pointB / duration * 100 : 0}%`;
    byId('markerB').style.display = 'block';
    byId('abStatusText').textContent = `复读 ${formatTime(pointA)} 至 ${formatTime(pointB)}`;
    seekTo(pointA);
  });
  byId('btnClearAB').addEventListener('click', clearAB);

  const sleepBtn = byId('btnSleepTimer');
  const sleepPanel = byId('sleepPanel');
  if (sleepBtn && sleepPanel) {
    sleepBtn.addEventListener('click', () => {
      const opened = sleepPanel.style.display !== 'none';
      if (!opened) {
        const abPanel = byId('abPanel');
        if (abPanel && loopMode !== 'ab') {
          abPanel.style.display = 'none';
          byId('btnAB')?.setAttribute('aria-expanded', 'false');
          applyLoop();
        }
      }
      sleepPanel.style.display = opened ? 'none' : 'flex';
      sleepBtn.setAttribute('aria-expanded', String(!opened));
    });
    sleepPanel.querySelectorAll('[data-sleep-min]').forEach(btn => {
      btn.addEventListener('click', () => startCountdownSleep(Number(btn.dataset.sleepMin)));
    });
    sleepPanel.querySelector('[data-sleep-mode="episode"]')?.addEventListener('click', startEpisodeSleep);
    sleepPanel.querySelector('[data-sleep-off]')?.addEventListener('click', () => clearSleepTimer(false));
  }

  audio.addEventListener('progress', updateProgressUI);
  audio.addEventListener('timeupdate', updateProgressUI);
  for (const event of ['play', 'pause']) audio.addEventListener(event, () => {
    const willAutoAdvance = audio.ended && sleepMode !== 'episode' && (
      loopMode === 'one' || (loopMode === 'normal' && topic && topic.tracks.indexOf(track) < topic.tracks.length - 1)
    );
    if (event === 'pause' && willAutoAdvance) return;
    document.querySelector('.icon-play').style.display = audio.paused ? 'block' : 'none';
    document.querySelector('.icon-pause').style.display = audio.paused ? 'none' : 'block';
    document.querySelector('.player-card').classList.toggle('is-playing', !audio.paused);
    byId('btnPlay').setAttribute('aria-label', audio.paused ? '播放' : '暂停');
    if (!audio.paused) {
      try { if (sleepMode !== 'countdown' || sleepDeadline - Date.now() > 5000) audio.volume = 1; } catch {}
    }
    if (sourceReady) status(audio.ended ? '本集播放完毕' : audio.paused ? '已暂停' : '正在播放');
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing';
    globalThis.syncMiniPlayer?.();
  });
}
