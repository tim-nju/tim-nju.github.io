window.addEventListener('hashchange', () => {
  if (new URLSearchParams(location.hash.slice(1)).has('listen')) location.reload();
});
(() => {
  const fragment = new URLSearchParams(location.hash.slice(1));
  const fromLink = fragment.has('listen');
  const settings = byId('settingsPrivateContainer') || byId('settingsSyncContainer');
  if (!fromLink && !settings) return;
  const panel = document.createElement(fromLink ? 'section' : 'details');
  panel.className = fromLink ? 'import-section private-banner-card' : 'sync-panel';
  panel.setAttribute('aria-label', '私人收听');
  const message = document.createElement('p');
  message.setAttribute('role', 'status');
  message.setAttribute('aria-live', 'polite');
  const retry = document.createElement('button');
  retry.className = 'pill-toggle import-button';
  retry.type = 'button';
  retry.textContent = '重新准备';
  retry.hidden = true;
  let playReadyBtn = null;
  let pending;
  let busy = false;
  let form;
  let submit;

  function accept(value) {
    try {
      let token = value.trim();
      if (token.startsWith('https://') || token.startsWith('http://')) {
        const url = new URL(token);
        if (url.origin !== location.origin || url.pathname !== new URL('./listen.html', location.href).pathname ||
            url.search || url.username || url.password) throw new Error('私人收听入口不匹配');
        token = new URLSearchParams(url.hash.slice(1)).get('listen');
      }
      pending = SealedMedia.parseToken(token);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      pending = undefined;
      retry.hidden = true;
      message.textContent = '开通信息不完整。请选择私人收听入口文件，或粘贴完整开通码。';
      panel.dataset.ready = 'false';
    }
  }

  if (fromLink) {
    accept(fragment.get('listen'));
    history.replaceState(null, '', location.pathname + location.search);
    panel.append(message, retry);
    document.querySelector('.topic-picker').before(panel);
    if (pending) window.addEventListener('DOMContentLoaded', prepare, { once: true });
  } else {
    const summary = document.createElement('summary');
    summary.textContent = '私人录音';
    message.textContent = '首次选一次 iCloud 里的「私人收听.webloc」。准备完成后，从桌面打开 App 就能继续听。';
    const choose = document.createElement('button');
    choose.className = 'file-choice';
    choose.type = 'button';
    choose.textContent = '📂 选择私人收听入口 (.webloc)';
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = '.webloc';
    fileInput.hidden = true;
    choose.addEventListener('click', () => { if (!busy) fileInput.click(); });
    form = document.createElement('form');
    form.className = 'sync-form';
    const label = document.createElement('label');
    label.textContent = '私人收听开通码';
    const code = document.createElement('input');
    code.type = 'password';
    code.autocomplete = 'off';
    code.autocapitalize = 'off';
    code.spellcheck = false;
    code.required = true;
    label.append(code);
    submit = document.createElement('button');
    submit.type = 'submit';
    submit.textContent = '开通并下载';
    form.append(label, submit);
    playReadyBtn = document.createElement('button');
    playReadyBtn.type = 'button';
    playReadyBtn.className = 'pill-toggle active';
    playReadyBtn.textContent = '立即开始收听 ▶️';
    playReadyBtn.hidden = true;
    playReadyBtn.addEventListener('click', () => {
      globalThis.closeSettingsModal?.();
      playAudio(true);
    });
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files[0];
      fileInput.value = '';
      if (!file || busy) return;
      busy = true;
      try {
        if (file.size > 16384) throw new Error('私人入口文件过大');
        const plist = new DOMParser().parseFromString(await file.text(), 'application/xml');
        const field = plist.querySelector('plist > dict > key');
        const value = field?.nextElementSibling;
        accept(field?.textContent === 'URL' && value?.localName === 'string' ? value.textContent : '');
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        accept('');
      } finally { busy = false; }
      if (pending) await prepare();
    });
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (busy) return;
      accept(code.value);
      code.value = '';
      code.blur();
      if (pending) void prepare();
    });
    panel.append(summary, message, choose, fileInput, form, retry, playReadyBtn);
    settings.append(panel);
  }

  async function prepare() {
    if (!pending || busy) return;
    busy = true;
    if (submit) submit.disabled = true;
    retry.hidden = true;
    if (playReadyBtn) playReadyBtn.hidden = true;
    panel.dataset.ready = 'pending';
    message.textContent = '正在安全准备私人录音，请保持页面打开…';
    try {
      const envelope = pending;
      const readPart = await globalThis.ListeningSync.openPrivatePackage(envelope.id);
      const download = async label => SealedMedia.open(envelope, label, await readPart(label));
      const manifest = JSON.parse(new TextDecoder().decode(await download('manifest')));
      const partSize = manifest?.partSize ?? 8 * 1024 * 1024;
      const additional = manifest?.additionalTracks === undefined ? [] : manifest.additionalTracks;
      if (manifest?.version !== 1 || ![524288, 1048576, 8388608].includes(partSize) ||
          !Array.isArray(additional) || additional.length >= 1024) {
        throw new Error('私人收听包格式无效');
      }
      const entries = [{ track: manifest.track, firstPart: 0, parts: manifest.parts }, ...additional];
      const incoming = privateCatalog(entries.map(entry => entry?.track));
      // The original track still owns labels 0 through manifest.parts - 1.
      let nextPart = 0;
      let totalBytes = 0;
      const recordings = incoming.map((item, index) => {
        const { firstPart, parts } = entries[index];
        totalBytes += item.bytes;
        if (firstPart !== nextPart || parts !== Math.ceil(item.bytes / partSize) ||
            parts > 1024 - nextPart || totalBytes > 512 * 1024 * 1024) {
          throw new Error('私人收听包长度无效');
        }
        nextPart += parts;
        return { item, firstPart, parts };
      });
      const blobs = new Map();
      for (const { item, firstPart, parts } of recordings) {
        let recording = await AudioStore.get(item.id);
        if (!recording) {
          const pieces = [];
          for (let index = 0; index < parts; index++) {
            message.textContent = `正在准备 ${item.title}（${index + 1}/${parts}）…首次准备后可离线收听。`;
            const bytes = await download(String(firstPart + index));
            const expected = Math.min(partSize, item.bytes - index * partSize);
            if (bytes.byteLength !== expected) throw new Error('录音分块长度不符');
            pieces.push(new Blob([bytes]));
          }
          recording = new Blob(pieces, { type: item.mime });
        }
        blobs.set(item.id, recording);
      }
      let repeat = false;
      await mergePrivateCatalog(incoming, async () => {
        repeat = readPrivateCatalog().some(item => item.id === incoming[0].id);
        const { signal } = new AbortController();
        for (const item of incoming) {
          const cached = await AudioStore.get(item.id);
          await AudioStore.importFile(item, cached ?? blobs.get(item.id), signal);
        }
      });
      let library = topics.find(item => item.id === 'private-library');
      if (!library) {
        library = { id: 'private-library', title: '私人录音', tracks: [] };
        topics.push(library);
        byId('topicSelect').append(new Option(library.title, library.id));
      }
      const newTracks = incoming.filter(item => !allTracks.some(existing => existing.id === item.id));
      library.tracks.push(...newTracks);
      allTracks.push(...newTracks);
      if (newTracks.length && typeof renderTopicSegments === 'function') renderTopicSegments();
      const selected = track;
      const reloadSelected = !sourceReady && !cacheKeys.has(selected.id) && blobs.has(selected.id);
      await refreshCache();
      if (!repeat) {
        const target = allTracks.find(item => item.id === incoming[0].id);
        localStorage.setItem('mw_lastTrack', target.id);
        localStorage.setItem(`mw_lastTrack_${library.id}`, target.id);
        globalThis.ListeningSync.privateSelected(target.id);
        await selectTrack(target, false, false);
      } else if (reloadSelected && !sourceReady && selected === track) {
        await selectTrack(selected, false, false);
      }
      byId('importSection').hidden = true;
      pending = undefined;
      if (form) form.hidden = true;
      if (!fromLink) panel.querySelector('.file-choice').hidden = true;
      const selectedForPlayback = blobs.has(track.id);
      if (playReadyBtn) playReadyBtn.hidden = !selectedForPlayback;
      message.textContent = !selectedForPlayback
        ? '已准备好。可在「私人录音」选择收听。'
        : fromLink
        ? '已准备好，点击播放即可收听；以后打开播放器会续播。'
        : '已准备好。点击下方按钮即可收听；以后直接从桌面打开 App，可在「私人录音」继续听。';
      panel.dataset.ready = 'true';
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      message.textContent = error.status === 401
        ? '请先在同一个 App 的「收听记录同步」完成设备授权，再点重新准备。已有录音和进度保持不变。'
        : '准备未完成。请检查网络和开通码，再试一次。已有录音和进度保持不变。';
      retry.hidden = false;
      panel.dataset.ready = 'false';
    } finally {
      busy = false;
      if (submit) submit.disabled = false;
    }
  }
  retry.addEventListener('click', prepare);
})();
