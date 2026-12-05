/* eslint-env browser */
(() => {
  "use strict";

  const DEFAULT_BUNDLE_ID = "20261129-aaronson";
  const state = {
    bundleId: DEFAULT_BUNDLE_ID,
    cryptoKey: null,
    manifest: null,
    blobUrls: {},
    inflight: {},
    unlocked: false,
    activeScheme: "B",
  };

  const $ = (id) => document.getElementById(id);

  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add("hidden"), 2600);
  }

  function b64urlToBytes(token) {
    const cleaned = token.trim().replace(/-/g, "+").replace(/_/g, "/");
    const pad = "=".repeat((4 - (cleaned.length % 4)) % 4);
    const bin = atob(cleaned + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }

  async function sha256Hex(buffer) {
    const digest = await crypto.subtle.digest("SHA-256", buffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }

  async function decryptAsset(sealedBuffer, cryptoKey, bundleId, assetKey) {
    const bytes = new Uint8Array(sealedBuffer);
    if (bytes.byteLength < 28) {
      throw new Error("密文长度异常");
    }
    const iv = bytes.slice(0, 12);
    const ctAndTag = bytes.slice(12);
    const aad = new TextEncoder().encode(`news-workbench:v1:${bundleId}:${assetKey}`);
    return crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: aad, tagLength: 128 },
      cryptoKey,
      ctAndTag
    );
  }

  async function ensureAssetLoaded(assetKey) {
    if (state.blobUrls[assetKey]) {
      return state.blobUrls[assetKey];
    }
    if (state.inflight[assetKey]) {
      return state.inflight[assetKey];
    }
    const info = state.manifest?.assets?.[assetKey];
    if (!info) {
      return null;
    }
    const baseDir = `./sealed/${encodeURIComponent(state.bundleId)}`;
    const promise = (async () => {
      const res = await fetch(`${baseDir}/${info.chunkFile}`);
      if (!res.ok) {
        throw new Error(`媒体分块下载失败: ${assetKey}`);
      }
      const plainBuf = await decryptAsset(await res.arrayBuffer(), state.cryptoKey, state.bundleId, assetKey);
      const hex = await sha256Hex(plainBuf);
      if (hex !== info.sha256) {
        throw new Error(`SHA-256 完整性校验未通过: ${assetKey}`);
      }
      const blob = new Blob([plainBuf], { type: info.mime });
      const entry = {
        url: URL.createObjectURL(blob),
        fileName: info.fileName,
        mime: info.mime,
      };
      state.blobUrls[assetKey] = entry;
      return entry;
    })();
    state.inflight[assetKey] = promise;
    try {
      return await promise;
    } finally {
      delete state.inflight[assetKey];
    }
  }

  // Strict allowlist sanitizer for WeChat inline-styled rich HTML
  function sanitizeWechatHtml(rawHtml) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(rawHtml, "text/html");
    const allowedTags = new Set([
      "SECTION", "P", "STRONG", "EM", "SPAN", "H2", "H3", "BLOCKQUOTE", "BR", "CODE", "UL", "OL", "LI"
    ]);
    const walk = (node) => {
      const children = Array.from(node.childNodes);
      for (const child of children) {
        if (child.nodeType === Node.ELEMENT_NODE) {
          if (!allowedTags.has(child.tagName)) {
            child.remove();
            continue;
          }
          for (const attr of Array.from(child.attributes)) {
            const name = attr.name.toLowerCase();
            const val = attr.value || "";
            if (name !== "style" || /url\s*\(|expression\s*\(|javascript:/i.test(val)) {
              child.removeAttribute(attr.name);
            }
          }
          walk(child);
        } else if (child.nodeType !== Node.TEXT_NODE) {
          child.remove();
        }
      }
    };
    walk(doc.body);
    return doc.body.innerHTML;
  }

  async function copyPlainText(text, label = "内容") {
    await navigator.clipboard.writeText(text);
    showToast(`✅ 已复制${label}`);
  }

  async function copyRichWechatHtml(cleanHtml) {
    const tmp = document.createElement("div");
    tmp.innerHTML = cleanHtml;
    const plain = tmp.innerText || tmp.textContent || "";
    if (window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
      const item = new ClipboardItem({
        "text/html": new Blob([cleanHtml], { type: "text/html" }),
        "text/plain": new Blob([plain], { type: "text/plain" }),
      });
      await navigator.clipboard.write([item]);
      showToast("✅ 已带全套排版复制！去公众号后台直接 Ctrl+V 粘贴即可");
    } else {
      await copyPlainText(plain, "正文纯文本");
    }
  }

  function parseInputCredentials(raw) {
    let b = DEFAULT_BUNDLE_ID;
    let k = raw.trim();
    if (k.includes("#")) {
      k = k.split("#")[1];
    }
    if (k.includes("k=")) {
      const params = new URLSearchParams(k.replace(/^[#?]/, ""));
      b = params.get("b") || DEFAULT_BUNDLE_ID;
      k = params.get("k") || "";
    }
    return { bundleId: b, keyToken: k.trim() };
  }

  async function unlockBundle(bundleId, keyToken) {
    const statusEl = $("vault-status");
    statusEl.style.color = "#1f4e43";
    statusEl.textContent = "正在校验 256-bit 密钥并秒开审发工作台...";

    const rawKey = b64urlToBytes(keyToken);
    if (rawKey.byteLength !== 32) {
      throw new Error("口令长度不正确（需要 32 字节 AES-256 密钥）");
    }
    const cryptoKey = await crypto.subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, ["decrypt"]);

    const baseDir = `./sealed/${encodeURIComponent(bundleId)}`;
    const metaResp = await fetch(`${baseDir}/meta.json`, { cache: "no-store" });
    if (!metaResp.ok) {
      throw new Error(`找不到加密交付包 (${bundleId})`);
    }
    const meta = await metaResp.json();

    const manResp = await fetch(`${baseDir}/${meta.manifestFile}`, { cache: "no-store" });
    if (!manResp.ok) {
      throw new Error("加密清单下载失败");
    }
    const manPlain = await decryptAsset(await manResp.arrayBuffer(), cryptoKey, bundleId, "manifest");
    const manifest = JSON.parse(new TextDecoder().decode(manPlain));

    state.bundleId = bundleId;
    state.cryptoKey = cryptoKey;
    state.manifest = manifest;
    state.unlocked = true;

    // Preload Scheme B cards + avatars first (~1.5 MB) for instant visual readiness, then warm remaining assets in background
    const priorityKeys = ["xhs_b_1", "xhs_b_2", "xhs_b_3", "xhs_b_4", "avatar1_img", "avatar2_img", "avatar3_img", "avatar4_img"];
    await Promise.all(priorityKeys.filter((k) => manifest.assets[k]).map((k) => ensureAssetLoaded(k)));

    // Kick off non-blocking background prefetch of videos and high-res wardrobe photos
    const remainingKeys = Object.keys(manifest.assets).filter((k) => !priorityKeys.includes(k));
    (async () => {
      for (const k of remainingKeys) {
        try {
          await ensureAssetLoaded(k);
        } catch (_err) {
          // Individual asset retry handled on-demand
        }
      }
    })();
  }

  function openLightbox(src) {
    $("lightbox-img").src = src;
    $("lightbox").classList.remove("hidden");
  }

  function renderSandboxD(sandboxCfg, container) {
    const wrap = document.createElement("div");
    const title = document.createElement("div");
    title.style.fontWeight = "700";
    title.style.fontSize = "15px";
    title.style.marginBottom = "4px";
    title.textContent = `🛡️ ${sandboxCfg.title}`;
    wrap.appendChild(title);

    const sub = document.createElement("div");
    sub.style.fontSize = "12.5px";
    sub.style.color = "#4c5860";
    sub.style.marginBottom = "12px";
    sub.textContent = sandboxCfg.subtitle;
    wrap.appendChild(sub);

    const selected = new Set(sandboxCfg.items.filter((i) => i.defaultChecked).map((i) => i.id));
    const verdictBox = document.createElement("div");
    verdictBox.className = "sandbox-verdict";

    const updateVerdict = () => {
      verdictBox.innerHTML = "";
      const activeItems = sandboxCfg.items.filter((i) => selected.has(i.id));
      const dangerCount = activeItems.filter((i) => i.riskLevel === "danger").length;
      const warnCount = activeItems.filter((i) => i.riskLevel === "warn").length;

      const head = document.createElement("div");
      head.style.fontWeight = "700";
      head.style.marginBottom = "6px";
      if (dangerCount > 0) {
        head.style.color = "#9e3b33";
        head.textContent = `实测结论：检测到 ${dangerCount} 项远期高危旧协议资产，建议按下方说明迁移升级；日常网银余额安全。`;
      } else if (warnCount > 0) {
        head.style.color = "#8c6239";
        head.textContent = "实测结论：你的银行存款不怕本次 AI 数学突破！但建议顺手打开手机「通行密钥 Passkey」防日常钓鱼。";
      } else {
        head.style.color = "#1f4e43";
        head.textContent = "实测结论：🟢 全绿灯通过！你的账户处在抗量子平滑升级保护区内，今晚安心睡觉。";
      }
      verdictBox.appendChild(head);

      activeItems.forEach((item) => {
        const line = document.createElement("div");
        line.style.fontSize = "12.5px";
        line.style.marginTop = "6px";
        line.textContent = `${item.badge}：${item.detail}`;
        verdictBox.appendChild(line);
      });

      const shareBtn = document.createElement("button");
      shareBtn.type = "button";
      shareBtn.className = "btn btn-emerald btn-sm";
      shareBtn.style.marginTop = "10px";
      shareBtn.textContent = "📋 一键生成《家庭防恐慌体检卡》发微信群";
      shareBtn.addEventListener("click", () => {
        const summaryText = [
          "【AI 攻破银行密码传闻 · 20 秒自测结果】",
          head.textContent,
          "1. 爆料科学家 Scott Aaronson 已澄清：现行网银立即被破属未证实传闻；",
          "2. 银行 RSA 公钥管传输握手，不用去瞎改 6 位取款密码或取现金；",
          "3. 顺手在手机设置开启「通行密钥 Passkey」防钓鱼就够稳啦！",
        ].join("\n");
        copyPlainText(summaryText, "家庭辟谣体检卡");
      });
      verdictBox.appendChild(shareBtn);
    };

    sandboxCfg.items.forEach((item) => {
      const label = document.createElement("label");
      label.className = "sandbox-item";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = selected.has(item.id);
      cb.addEventListener("change", () => {
        if (cb.checked) selected.add(item.id);
        else selected.delete(item.id);
        updateVerdict();
      });
      const textWrap = document.createElement("div");
      const strong = document.createElement("div");
      strong.style.fontWeight = "600";
      strong.style.fontSize = "13.2px";
      strong.textContent = item.label;
      const badge = document.createElement("div");
      badge.style.fontSize = "12px";
      badge.style.color = "#5a666e";
      badge.textContent = item.badge;
      textWrap.appendChild(strong);
      textWrap.appendChild(badge);
      label.appendChild(cb);
      label.appendChild(textWrap);
      wrap.appendChild(label);
    });

    wrap.appendChild(verdictBox);
    updateVerdict();
    container.appendChild(wrap);
  }

  async function renderScheme(code) {
    state.activeScheme = code;
    document.querySelectorAll(".scheme-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.scheme === code);
    });

    const s = state.manifest.schemes[code];
    const summaryBar = $("scheme-summary-bar");
    summaryBar.innerHTML = "";
    const mSpan = document.createElement("div");
    mSpan.innerHTML = `<strong>💰 变现逻辑：</strong>`;
    mSpan.appendChild(document.createTextNode(s.monetization));
    const tSpan = document.createElement("div");
    tSpan.innerHTML = `<strong>👩‍💻 主理人操作耗时：</strong>`;
    tSpan.appendChild(document.createTextNode(s.operatorTime));
    summaryBar.appendChild(mSpan);
    summaryBar.appendChild(tSpan);

    $("outfit-used-label").textContent = `${s.outfitUsed} · MLX 音素口型同步`;

    const videoEl = $("scheme-video");
    videoEl.removeAttribute("src");
    ensureAssetLoaded(s.videoAssetKey).then((vidAsset) => {
      if (!vidAsset || state.activeScheme !== code) return;
      videoEl.src = vidAsset.url;
      const dlVid = $("download-video-btn");
      dlVid.href = vidAsset.url;
      dlVid.download = vidAsset.fileName;
    });
    ensureAssetLoaded(s.audioAssetKey).then((audAsset) => {
      if (!audAsset || state.activeScheme !== code) return;
      const dlAud = $("download-audio-btn");
      dlAud.href = audAsset.url;
      dlAud.download = audAsset.fileName;
    });

    $("scheme-script-text").textContent = s.voiceScript;
    $("copy-script-btn").onclick = () => copyPlainText(s.voiceScript, `${s.code} 口播逐字稿`);

    // Titles
    const titlesList = $("wechat-titles-list");
    titlesList.innerHTML = "";
    (s.wechatTitleCandidates || []).forEach((titleStr) => {
      const row = document.createElement("div");
      row.className = "title-row";
      const span = document.createElement("span");
      span.textContent = titleStr;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn-link";
      btn.textContent = "复制标题";
      btn.addEventListener("click", () => copyPlainText(titleStr, "公众号标题"));
      row.appendChild(span);
      row.appendChild(btn);
      titlesList.appendChild(row);
    });

    // Special module for Scheme C or D
    const specialSlot = $("scheme-special-slot");
    specialSlot.innerHTML = "";
    if (s.sandboxConfig) {
      specialSlot.classList.remove("hidden");
      renderSandboxD(s.sandboxConfig, specialSlot);
    } else if (s.industryPacks) {
      specialSlot.classList.remove("hidden");
      const head = document.createElement("div");
      head.style.fontWeight = "700";
      head.style.marginBottom = "10px";
      head.textContent = "📦 方案 C 专属交付物：一键切好的 4 大行业博主防翻车提词卡";
      specialSlot.appendChild(head);
      s.industryPacks.forEach((p) => {
        const card = document.createElement("div");
        card.className = "industry-pack-card";
        const rTitle = document.createElement("strong");
        rTitle.textContent = p.role;
        const hookP = document.createElement("div");
        hookP.style.margin = "4px 0";
        hookP.textContent = `黄金前 3 秒：「${p.hook}」`;
        const angP = document.createElement("div");
        angP.style.color = "#5c6870";
        angP.textContent = `变现切口：${p.angle}`;
        card.appendChild(rTitle);
        card.appendChild(hookP);
        card.appendChild(angP);
        specialSlot.appendChild(card);
      });
    } else {
      specialSlot.classList.add("hidden");
    }

    // WeChat Rich HTML
    const cleanHtml = sanitizeWechatHtml(s.wechatArticleHtml || "");
    $("wechat-article-preview").innerHTML = cleanHtml;
    $("copy-wechat-html-btn").onclick = () => copyRichWechatHtml(cleanHtml);

    // XHS Cards & Copy
    const xhs = s.xhsCopy || { title: "", body: "", cardAssetKeys: [] };
    $("xhs-title-text").textContent = xhs.title;
    $("xhs-body-text").textContent = xhs.body;
    $("copy-xhs-copy-btn").onclick = () => copyPlainText(`${xhs.title}\n\n${xhs.body}`, "小红书标题与正文");

    const cardsGrid = $("xhs-cards-grid");
    cardsGrid.innerHTML = "";
    (xhs.cardAssetKeys || []).forEach((k, idx) => {
      const item = document.createElement("div");
      item.className = "xhs-card-item";
      const img = document.createElement("img");
      img.alt = `图卡 ${idx + 1}`;
      const foot = document.createElement("div");
      foot.className = "xhs-card-foot";
      const lbl = document.createElement("span");
      lbl.textContent = `第 ${idx + 1} 页`;
      const dl = document.createElement("a");
      dl.className = "btn-link";
      dl.textContent = "下载原图";
      foot.appendChild(lbl);
      foot.appendChild(dl);
      item.appendChild(img);
      item.appendChild(foot);
      cardsGrid.appendChild(item);

      ensureAssetLoaded(k).then((asset) => {
        if (!asset) return;
        img.src = asset.url;
        img.addEventListener("click", () => openLightbox(asset.url));
        dl.href = asset.url;
        dl.download = asset.fileName;
      });
    });

    // Comment Replies
    const repliesList = $("comment-replies-list");
    repliesList.innerHTML = "";
    (s.commentReplies || []).forEach((item) => {
      const box = document.createElement("div");
      box.className = "reply-card";
      const q = document.createElement("div");
      q.className = "reply-q";
      q.textContent = item.q;
      const a = document.createElement("div");
      a.className = "reply-a";
      a.textContent = item.a;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn-link";
      btn.textContent = "📋 复制这条回复";
      btn.addEventListener("click", () => copyPlainText(item.a, "评论回复"));
      box.appendChild(q);
      box.appendChild(a);
      box.appendChild(btn);
      repliesList.appendChild(box);
    });
  }

  function populateWardrobeView() {
    const wGrid = $("wardrobe-grid");
    if (wGrid.childElementCount > 0) return;
    state.manifest.persona.outfits.forEach((o) => {
      const card = document.createElement("div");
      card.className = "wardrobe-card";
      const img = document.createElement("img");
      img.alt = o.name;
      const info = document.createElement("div");
      info.className = "wardrobe-info";
      const title = document.createElement("div");
      title.style.fontWeight = "700";
      title.style.fontSize = "14px";
      title.style.marginBottom = "8px";
      title.textContent = o.name;
      const dl = document.createElement("a");
      dl.className = "btn btn-outline btn-sm";
      dl.textContent = "⬇ 下载 2K 定妆母版";
      info.appendChild(title);
      info.appendChild(dl);
      card.appendChild(img);
      card.appendChild(info);
      wGrid.appendChild(card);

      ensureAssetLoaded(o.assetKey).then((asset) => {
        if (!asset) return;
        img.src = asset.url;
        img.addEventListener("click", () => openLightbox(asset.url));
        dl.href = asset.url;
        dl.download = asset.fileName;
      });
    });
  }

  function renderWorkbench() {
    const m = state.manifest;
    $("vault-gate").classList.add("hidden");
    $("workbench-app").classList.remove("hidden");

    $("event-meta-line").textContent = `${m.persona.name} ｜ 生成时间：${m.generatedAt.slice(0, 16).replace("T", " ")}`;
    $("event-window-pill").textContent = m.event.window;
    $("event-slope-pill").textContent = m.event.heatSlope;
    $("event-headline").textContent = m.event.title;
    $("event-misconception").textContent = `🎯 全网最高赞认知错位：${m.event.publicMisconception}`;

    const srcList = $("verified-sources-list");
    srcList.innerHTML = "";
    m.event.verifiedSources.forEach((src) => {
      const div = document.createElement("div");
      div.className = "source-item";
      const strong = document.createElement("strong");
      strong.textContent = `${src.outlet} (${src.date})：`;
      div.appendChild(strong);
      div.appendChild(document.createTextNode(src.summary));
      srcList.appendChild(div);
    });

    // Onboarding View
    const ob = m.onboarding;
    $("onboarding-strategy").textContent = ob.recommendedStrategy;
    const stepsEl = $("onboarding-steps");
    stepsEl.innerHTML = "";
    ob.humanStepsForHer.forEach((st) => {
      const li = document.createElement("li");
      li.textContent = st;
      stepsEl.appendChild(li);
    });

    const namesEl = $("onboarding-names");
    namesEl.innerHTML = "";
    ob.nameCandidates.forEach((nc) => {
      const row = document.createElement("div");
      row.className = "title-row";
      row.style.marginBottom = "8px";
      const left = document.createElement("div");
      const b = document.createElement("strong");
      b.textContent = nc.name;
      const sub = document.createElement("div");
      sub.style.fontSize = "12px";
      sub.style.color = "#68737a";
      sub.textContent = nc.vibe;
      left.appendChild(b);
      left.appendChild(sub);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn-link";
      btn.textContent = "复制名字";
      btn.addEventListener("click", () => copyPlainText(nc.name, "账号名"));
      row.appendChild(left);
      row.appendChild(btn);
      namesEl.appendChild(row);
    });

    const biosEl = $("onboarding-bios");
    biosEl.innerHTML = "";
    ob.bioTemplates.forEach((bio) => {
      const row = document.createElement("div");
      row.className = "reply-card";
      const p = document.createElement("div");
      p.className = "reply-a";
      p.textContent = bio;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn-link";
      btn.textContent = "复制简介";
      btn.addEventListener("click", () => copyPlainText(bio, "个人简介"));
      row.appendChild(p);
      row.appendChild(btn);
      biosEl.appendChild(row);
    });

    const avEl = $("onboarding-avatars");
    avEl.innerHTML = "";
    m.persona.outfits.forEach((o, idx) => {
      const card = document.createElement("div");
      card.className = "avatar-card";
      const img = document.createElement("img");
      img.alt = `头像 ${idx + 1}`;
      const dl = document.createElement("a");
      dl.className = "btn btn-outline btn-sm";
      dl.style.width = "100%";
      dl.textContent = `下载头像 ${idx + 1}`;
      card.appendChild(img);
      card.appendChild(dl);
      avEl.appendChild(card);

      ensureAssetLoaded(o.avatarKey).then((avAsset) => {
        if (!avAsset) return;
        img.src = avAsset.url;
        dl.href = avAsset.url;
        dl.download = avAsset.fileName;
      });
    });

    renderScheme("B");
  }

  async function tryAutoUnlockFromHash() {
    if (state.unlocked) return;
    if (window.location.hash && window.location.hash.includes("k=")) {
      try {
        const { bundleId, keyToken } = parseInputCredentials(window.location.hash);
        await unlockBundle(bundleId, keyToken);
        window.history.replaceState(null, "", `${window.location.pathname}#unlocked=${encodeURIComponent(bundleId)}`);
        renderWorkbench();
      } catch (err) {
        $("vault-status").style.color = "#9e3b33";
        $("vault-status").textContent = `❌ 链接自动解密失败：${err.message || "请检查口令是否完整"}`;
      }
    }
  }

  function bindEvents() {
    document.querySelectorAll(".top-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        document.querySelectorAll(".top-tab").forEach((t) => t.classList.remove("active"));
        tab.classList.add("active");
        const target = tab.dataset.view;
        if (target === "wardrobe") {
          populateWardrobeView();
        }
        ["studio", "wardrobe", "onboarding"].forEach((v) => {
          $(`view-${v}`).classList.toggle("hidden", v !== target);
        });
      });
    });

    document.querySelectorAll(".scheme-btn").forEach((btn) => {
      btn.addEventListener("click", () => renderScheme(btn.dataset.scheme));
    });

    $("lightbox-close").addEventListener("click", () => $("lightbox").classList.add("hidden"));
    $("lightbox").addEventListener("click", (e) => {
      if (e.target === $("lightbox")) $("lightbox").classList.add("hidden");
    });

    $("unlock-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const raw = $("unlock-input").value;
      if (!raw.trim()) return;
      try {
        const { bundleId, keyToken } = parseInputCredentials(raw);
        await unlockBundle(bundleId, keyToken);
        renderWorkbench();
      } catch (err) {
        $("vault-status").style.color = "#9e3b33";
        $("vault-status").textContent = `❌ 解密未通过：${err.message || "口令无效或数据已损坏"}`;
      }
    });

    // Support unlocking when hash is appended/modified on an already-open tab
    window.addEventListener("hashchange", () => {
      tryAutoUnlockFromHash();
    });
  }

  function boot() {
    bindEvents();
    tryAutoUnlockFromHash();
  }

  boot();
})();
