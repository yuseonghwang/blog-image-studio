/* ==========================================================================
   블로그 이미지·썸네일 스튜디오 (Blog Image Studio) — app.js
   100% 브라우저 내 처리. 외부 요청·CDN·폰트·API 없음.
   - 이미지 최적화: Canvas 재인코딩(EXIF 제거), 리사이즈, WebP/JPG/원본 유지,
     투명 PNG→JPG 배경 합성, SEO 파일명, 용량 비교표, 개별/ZIP 다운로드
   - 썸네일 배치 생성: 1200×630 / 1080×1080 / 800×600, 자동 줄바꿈·자동 축소·말줄임,
     배경 테마, 실시간 미리보기, 개별/ZIP 다운로드
   - ZIP: 순수 JS CRC32 + 무압축(store) ZIP 바이너리 생성기 직접 구현
   ========================================================================== */
(function () {
  'use strict';

  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };

  var FONT_STACK = '"Pretendard Variable", Pretendard, "Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans KR", "Segoe UI", system-ui, -apple-system, sans-serif';
  var APP_NAME = '블로그 이미지·썸네일 스튜디오';
  var SUPPORTED = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
  var MAX_THUMB_ITEMS = 30;

  /* ------------------------------------------------------------------------
     공통 유틸
     ------------------------------------------------------------------------ */
  function pad2(n) { return n < 10 ? '0' + n : String(n); }

  function formatBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function el(tag, attrs) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v == null || v === false) return;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k === 'dataset') Object.keys(v).forEach(function (dk) { node.dataset[dk] = v[dk]; });
        else if (v === true) node.setAttribute(k, '');
        else node.setAttribute(k, v);
      });
    }
    for (var i = 2; i < arguments.length; i++) {
      var c = arguments[i];
      if (c == null) continue;
      if (Array.isArray(c)) c.forEach(function (x) { if (x != null) node.append(x); });
      else node.append(c);
    }
    return node;
  }

  function hexToRgba(hex, alpha) {
    var h = String(hex || '#000000').replace('#', '');
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    var r = parseInt(h.slice(0, 2), 16) || 0;
    var g = parseInt(h.slice(2, 4), 16) || 0;
    var b = parseInt(h.slice(4, 6), 16) || 0;
    return 'rgba(' + r + ', ' + g + ', ' + b + ', ' + alpha + ')';
  }

  function roundRectPath(ctx, x, y, w, h, r) {
    var rr = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  var toastTimer = null;
  function toast(msg) {
    var t = $('#toast');
    if (!t) return;
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 2600);
  }

  function canvasToBlob(canvas, mime, quality) {
    return new Promise(function (resolve, reject) {
      try {
        canvas.toBlob(function (blob) {
          if (blob) resolve(blob);
          else reject(new Error('이미지를 저장하지 못했어요.'));
        }, mime, typeof quality === 'number' ? quality : undefined);
      } catch (err) {
        reject(err);
      }
    });
  }

  function normalizeMime(type, name) {
    var t = String(type || '').toLowerCase();
    if (SUPPORTED[t]) return t;
    var m = /\.([a-z0-9]+)$/i.exec(String(name || ''));
    var ext = m ? m[1].toLowerCase() : '';
    if (ext === 'png') return 'image/png';
    if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
    if (ext === 'webp') return 'image/webp';
    return '';
  }

  function extForMime(mime) {
    if (mime === 'image/webp') return 'webp';
    if (mime === 'image/png') return 'png';
    return 'jpg';
  }

  var supportsWebp = (function () {
    try {
      var c = document.createElement('canvas');
      c.width = 1; c.height = 1;
      return c.toDataURL('image/webp').indexOf('data:image/webp') === 0;
    } catch (e) { return false; }
  })();

  function downloadBlob(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 15000);
  }

  /* ------------------------------------------------------------------------
     ZIP 생성기 (순수 JS · CRC32 · uncompressed/store)
     ------------------------------------------------------------------------ */
  var CRC_TABLE = (function () {
    var table = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    var c = 0xFFFFFFFF;
    for (var i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function dosDateTime(d) {
    d = d || new Date();
    var year = d.getFullYear();
    if (year < 1980) year = 1980;
    var time = ((d.getHours() & 0x1F) << 11) | ((d.getMinutes() & 0x3F) << 5) | ((d.getSeconds() & 0x3F) >> 1);
    var date = (((year - 1980) & 0x7F) << 9) | (((d.getMonth() + 1) & 0x0F) << 5) | (d.getDate() & 0x1F);
    return { time: time, date: date };
  }

  /**
   * entries: [{ name: string, data: Uint8Array }]
   * 반환: application/zip Blob (store, UTF-8 파일명 플래그 0x0800)
   */
  function buildZip(entries, when) {
    var enc = new TextEncoder();
    var dt = dosDateTime(when || new Date());
    var parts = [];
    var central = [];
    var offset = 0;
    var cdSize = 0;

    entries.forEach(function (entry) {
      var nameBytes = enc.encode(String(entry.name));
      var data = entry.data instanceof Uint8Array ? entry.data : new Uint8Array(entry.data);
      var size = data.length;
      var crc = crc32(data);

      // Local file header (30 bytes + name)
      var local = new Uint8Array(30 + nameBytes.length);
      var lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true);   // signature PK\x03\x04
      lv.setUint16(4, 20, true);            // version needed
      lv.setUint16(6, 0x0800, true);        // general purpose flags (UTF-8 filename)
      lv.setUint16(8, 0, true);             // method: 0 = store
      lv.setUint16(10, dt.time, true);
      lv.setUint16(12, dt.date, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, size, true);         // compressed size
      lv.setUint32(22, size, true);         // uncompressed size
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);            // extra length
      local.set(nameBytes, 30);

      parts.push(local, data);

      // Central directory header (46 bytes + name)
      var cd = new Uint8Array(46 + nameBytes.length);
      var cv = new DataView(cd.buffer);
      cv.setUint32(0, 0x02014b50, true);    // signature PK\x01\x02
      cv.setUint16(4, 20, true);            // version made by
      cv.setUint16(6, 20, true);            // version needed
      cv.setUint16(8, 0x0800, true);        // flags (UTF-8)
      cv.setUint16(10, 0, true);            // method store
      cv.setUint16(12, dt.time, true);
      cv.setUint16(14, dt.date, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, size, true);
      cv.setUint32(24, size, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);            // extra length
      cv.setUint16(32, 0, true);            // comment length
      cv.setUint16(34, 0, true);            // disk number start
      cv.setUint16(36, 0, true);            // internal attrs
      cv.setUint32(38, 0, true);            // external attrs
      cv.setUint32(42, offset, true);       // relative offset of local header
      cd.set(nameBytes, 46);

      central.push(cd);
      offset += local.length + size;
      cdSize += cd.length;
    });

    // End of central directory record (22 bytes)
    var eocd = new Uint8Array(22);
    var ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    return new Blob(parts.concat(central, [eocd]), { type: 'application/zip' });
  }

  /* ------------------------------------------------------------------------
     상태
     ------------------------------------------------------------------------ */
  var state = {
    files: [],
    results: [],
    processing: false,
    processSeq: 0,
    runId: 0,
    settings: { maxWidth: 1200, quality: 80, format: 'webp', bg: '#ffffff', prefix: '' },
    tab: 'optimizer',
    thumbPreset: 'og',
    thumbBg: 'indigo',
    thumbs: [],
    thumbSeq: 0,
    thumbZipping: false
  };
  var nextId = 1;

  /* ------------------------------------------------------------------------
     탭 전환
     ------------------------------------------------------------------------ */
  function switchTab(name) {
    if (name !== 'optimizer' && name !== 'thumbnail') return;
    state.tab = name;
    $$('.tab').forEach(function (btn) {
      var on = btn.dataset.tab === name;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
      btn.tabIndex = on ? 0 : -1;
    });
    $('#panelOptimizer').hidden = name !== 'optimizer';
    $('#panelThumbnail').hidden = name !== 'thumbnail';
    if (name === 'thumbnail' && state.thumbSeq === 0) renderThumbnails();
  }

  function bindTabs() {
    $$('.tab').forEach(function (btn) {
      btn.addEventListener('click', function () { switchTab(btn.dataset.tab); });
      btn.addEventListener('keydown', function (e) {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        var next = btn.dataset.tab === 'optimizer' ? 'thumbnail' : 'optimizer';
        switchTab(next);
        var target = $('.tab[data-tab="' + next + '"]');
        if (target) target.focus();
      });
    });
  }

  /* ------------------------------------------------------------------------
     이미지 최적화 — 디코딩·변환
     ------------------------------------------------------------------------ */
  function decodeImage(file) {
    if (typeof createImageBitmap === 'function') {
      return createImageBitmap(file, { imageOrientation: 'from-image' }).then(function (bmp) {
        return { source: bmp, w: bmp.width, h: bmp.height };
      }).catch(function () {
        return decodeWithImg(file);
      });
    }
    return decodeWithImg(file);
  }

  function decodeWithImg(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.decoding = 'async';
      img.onload = function () {
        resolve({
          source: img,
          w: img.naturalWidth,
          h: img.naturalHeight,
          cleanup: function () { URL.revokeObjectURL(url); }
        });
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error('이미지를 불러올 수 없어요.'));
      };
      img.src = url;
    });
  }

  function readSettings() {
    var s = state.settings;
    var mw = Number(s.maxWidth);
    if (!isFinite(mw) || mw <= 0) mw = 0;
    else mw = Math.min(8000, Math.max(16, Math.round(mw)));
    var q = Number(s.quality);
    if (!isFinite(q)) q = 80;
    q = Math.min(100, Math.max(10, Math.round(q)));
    var bg = /^#[0-9a-fA-F]{6}$/.test(String(s.bg)) ? s.bg : '#ffffff';
    return {
      maxWidth: mw,
      quality: q,
      quality01: q / 100,
      format: s.format === 'jpg' || s.format === 'original' ? s.format : 'webp',
      bg: bg,
      prefix: String(s.prefix == null ? '' : s.prefix)
    };
  }

  function sanitizePrefix(p) {
    return String(p || '').trim()
      .replace(/[\\/:*?"<>|\u0000-\u001F]/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60);
  }

  function buildOutputNames(results, prefixRaw) {
    var prefix = sanitizePrefix(prefixRaw);
    var used = Object.create(null);
    var idx = 0;
    results.forEach(function (r) {
      if (!r.blob) return;
      idx++;
      var ext = extForMime(r.outMime);
      var base = String(r.srcName).replace(/\.[^.]+$/, '') || 'image';
      var name = prefix
        ? prefix + '-' + pad2(idx) + '.' + ext
        : base + '_opt.' + ext;
      var finalName = name;
      var n = 2;
      while (used[finalName.toLowerCase()]) {
        finalName = name.replace(/(\.[^.]+)$/, '-' + n + '$1');
        n++;
      }
      used[finalName.toLowerCase()] = true;
      r.outName = finalName;
    });
  }

  function convertOne(rec, opts, createdUrls) {
    return decodeImage(rec.file).then(function (decoded) {
      var source = decoded.source;
      var srcW = decoded.w, srcH = decoded.h;
      var cleanup = function () {
        if (decoded.cleanup) { try { decoded.cleanup(); } catch (e) {} }
        if (source && typeof source.close === 'function') { try { source.close(); } catch (e2) {} }
      };
      if (!srcW || !srcH) {
        cleanup();
        return Promise.reject(new Error('이미지를 불러올 수 없어요.'));
      }
      var srcMime = rec.type || normalizeMime('', rec.name) || 'image/jpeg';
      var outMime;
      if (opts.format === 'webp') outMime = supportsWebp ? 'image/webp' : 'image/jpeg';
      else if (opts.format === 'jpg') outMime = 'image/jpeg';
      else outMime = SUPPORTED[srcMime] ? srcMime : 'image/jpeg';

      var scale = (opts.maxWidth > 0 && srcW > opts.maxWidth) ? opts.maxWidth / srcW : 1;
      var outW = Math.max(1, Math.round(srcW * scale));
      var outH = Math.max(1, Math.round(srcH * scale));

      var canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      var ctx = canvas.getContext('2d');
      if (!ctx) { cleanup(); return Promise.reject(new Error('이미지를 처리할 수 없어요.')); }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      if (outMime === 'image/jpeg') {
        // 투명 PNG → JPG: 검은 배경 대신 지정 배경색 합성
        ctx.fillStyle = opts.bg || '#ffffff';
        ctx.fillRect(0, 0, outW, outH);
      }
      ctx.drawImage(source, 0, 0, outW, outH);
      cleanup();

      return canvasToBlob(canvas, outMime, opts.quality01).then(function (blob) {
        if (!blob) throw new Error('이미지를 저장하지 못했어요.');
        var url = URL.createObjectURL(blob);
        createdUrls.push(url);
        var savings = rec.size > 0 ? ((rec.size - blob.size) / rec.size) * 100 : 0;
        return {
          id: rec.id,
          srcName: rec.name,
          srcSize: rec.size,
          srcW: srcW,
          srcH: srcH,
          outW: outW,
          outH: outH,
          outMime: outMime,
          outSize: blob.size,
          blob: blob,
          url: url,
          savings: savings
        };
      });
    });
  }

  var convertTimer = null;
  function scheduleConvert(delay) {
    if (!state.files.length) return;
    clearTimeout(convertTimer);
    convertTimer = setTimeout(function () { convertAll(); }, delay == null ? 280 : delay);
  }

  function setStatus(msg, kind) {
    var s = $('#optStatus');
    if (!s) return;
    s.textContent = msg;
    s.classList.remove('is-busy', 'is-done');
    if (kind === 'busy') s.classList.add('is-busy');
    else if (kind === 'done') s.classList.add('is-done');
  }

  function convertAll() {
    clearTimeout(convertTimer);
    var runId = ++state.runId;
    state.processing = true;
    var zipBtn = $('#zipBtn');
    if (zipBtn) zipBtn.disabled = true;

    if (!state.files.length) {
      state.results.forEach(function (r) { if (r.url) URL.revokeObjectURL(r.url); });
      state.results = [];
      state.processing = false;
      state.processSeq++;
      renderResults();
      setStatus('이미지를 추가하면 자동으로 변환돼요.', '');
      return Promise.resolve();
    }

    setStatus('변환 중… (' + state.files.length + '장)', 'busy');
    var createdUrls = [];
    var opts = readSettings();
    var results = [];

    var chain = Promise.resolve();
    state.files.forEach(function (rec) {
      chain = chain.then(function () {
        if (runId !== state.runId) return null;
        return convertOne(rec, opts, createdUrls).then(function (r) {
          results.push(r);
        }).catch(function (err) {
          results.push({
            id: rec.id,
            srcName: rec.name,
            srcSize: rec.size,
            srcW: 0, srcH: 0, outW: 0, outH: 0,
            error: (err && err.message) ? err.message : '변환에 실패했어요.'
          });
        });
      });
    });

    return chain.then(function () {
      if (runId !== state.runId) {
        createdUrls.forEach(function (u) { URL.revokeObjectURL(u); });
        return;
      }
      buildOutputNames(results, opts.prefix);
      state.results.forEach(function (r) { if (r.url) URL.revokeObjectURL(r.url); });
      state.results = results;
      state.processing = false;
      state.processSeq++;
      renderResults();

      var valid = results.filter(function (r) { return r.blob; });
      var errs = results.length - valid.length;
      if (valid.length) {
        var tSrc = valid.reduce(function (s, r) { return s + r.srcSize; }, 0);
        var tOut = valid.reduce(function (s, r) { return s + r.outSize; }, 0);
        var pct = tSrc ? (1 - tOut / tSrc) * 100 : 0;
        setStatus(
          valid.length + '장 변환 완료' + (errs ? ' · 실패 ' + errs + '장' : '') +
          ' · ' + formatBytes(tSrc) + ' → ' + formatBytes(tOut) +
          ' (' + (pct >= 0 ? pct.toFixed(1) + '% 절감' : Math.abs(pct).toFixed(1) + '% 증가') + ')',
          'done'
        );
      } else {
        setStatus('변환된 이미지가 없어요. 파일을 확인해 주세요.', '');
      }
    });
  }

  /* ------------------------------------------------------------------------
     이미지 최적화 — 결과 표 렌더링
     ------------------------------------------------------------------------ */
  function renderResults() {
    var tbody = $('#resultBody');
    var tableWrap = $('#tableWrap');
    var emptyState = $('#emptyState');
    var zipBtn = $('#zipBtn');
    var clearBtn = $('#clearBtn');
    var summary = $('#optSummary');
    if (!tbody) return;
    tbody.textContent = '';

    var hasAny = state.results.length > 0;
    if (tableWrap) tableWrap.hidden = !hasAny;
    if (emptyState) emptyState.hidden = hasAny;
    if (clearBtn) clearBtn.disabled = state.files.length === 0 && state.results.length === 0;

    var valid = state.results.filter(function (r) { return r.blob; });
    if (zipBtn) zipBtn.disabled = valid.length === 0;

    if (!hasAny) {
      if (summary) summary.textContent = '아직 변환한 이미지가 없어요.';
      return;
    }

    state.results.forEach(function (r) {
      var tr = el('tr', { dataset: { src: r.srcName } });
      if (r.error) {
        tr.append(
          el('td', { class: 'cell-preview', dataset: { label: '미리보기' } },
            el('span', { class: 'result-thumb is-error', 'aria-hidden': 'true', text: '⚠' })),
          el('td', { class: 'cell-name', dataset: { label: '파일명' } },
            el('div', { class: 'name-cell' },
              el('span', { class: 'name-src', text: r.srcName }),
              el('span', { class: 'name-err', text: r.error })
            )),
          el('td', { class: 'cell-res', dataset: { label: '해상도' }, text: '—' }),
          el('td', { class: 'cell-size', dataset: { label: '원본 용량' }, text: formatBytes(r.srcSize) }),
          el('td', { class: 'cell-size', dataset: { label: '변환 용량' }, text: '—' }),
          el('td', { class: 'cell-save', dataset: { label: '절감률' }, text: '—' }),
          el('td', { class: 'cell-actions', dataset: { label: '다운로드' } })
        );
        tbody.append(tr);
        return;
      }
      var pillClass = 'saving-pill';
      var pillText;
      if (r.savings > 0.05) pillText = '절감 ' + r.savings.toFixed(1) + '%';
      else if (r.savings < -0.05) { pillClass += ' is-up'; pillText = '+' + Math.abs(r.savings).toFixed(1) + '% 증가'; }
      else { pillClass += ' is-flat'; pillText = '0.0%'; }

      var img = el('img', { class: 'result-thumb', src: r.url, alt: '', decoding: 'async' });
      tr.append(
        el('td', { class: 'cell-preview', dataset: { label: '미리보기' } }, img),
        el('td', { class: 'cell-name', dataset: { label: '파일명' } },
          el('div', { class: 'name-cell' },
            el('span', { class: 'name-src', text: r.srcName + ' →' }),
            el('span', { class: 'name-out', text: r.outName })
          )),
        el('td', { class: 'cell-res', dataset: { label: '해상도' } },
          r.srcW + '×' + r.srcH, el('span', { class: 'arrow', text: '→' }), r.outW + '×' + r.outH),
        el('td', { class: 'cell-size is-src', dataset: { label: '원본 용량' }, text: formatBytes(r.srcSize) }),
        el('td', { class: 'cell-size is-out', dataset: { label: '변환 용량' }, text: formatBytes(r.outSize) }),
        el('td', { class: 'cell-save', dataset: { label: '절감률' } },
          el('span', { class: pillClass, text: pillText })),
        el('td', { class: 'cell-actions', dataset: { label: '다운로드' } },
          el('button', {
            type: 'button', class: 'btn btn-primary btn-sm btn-download',
            dataset: { download: String(r.id) },
            'aria-label': r.outName + ' 다운로드', text: '저장'
          }))
      );
      tbody.append(tr);
    });

    var errors = state.results.length - valid.length;
    var tSrc = valid.reduce(function (s, r) { return s + r.srcSize; }, 0);
    var tOut = valid.reduce(function (s, r) { return s + r.outSize; }, 0);
    var pct = tSrc ? (1 - tOut / tSrc) * 100 : 0;
    var pctText = pct >= 0 ? pct.toFixed(1) + '% 절감' : Math.abs(pct).toFixed(1) + '% 증가';
    if (summary) {
      summary.textContent = valid.length + '장 변환 완료' + (errors ? ' · 실패 ' + errors + '장' : '') +
        ' · ' + formatBytes(tSrc) + ' → ' + formatBytes(tOut) + ' (' + pctText + ')';
    }
  }

  /* ------------------------------------------------------------------------
     이미지 최적화 — 입력·이벤트
     ------------------------------------------------------------------------ */
  function addFiles(fileList, meta) {
    meta = meta || {};
    var incoming = Array.prototype.slice.call(fileList || []);
    if (!incoming.length) return;
    var accepted = [];
    var rejected = [];
    incoming.forEach(function (f) {
      var mime = normalizeMime(f.type, f.name);
      if (!mime) { rejected.push(f.name || '이름 없는 파일'); return; }
      accepted.push({
        id: nextId++,
        file: f,
        name: f.name || ('image-' + nextId),
        size: f.size,
        type: mime,
        sample: !!meta.sample
      });
    });
    var notice = $('#optNotice');
    if (notice) {
      if (rejected.length) {
        notice.hidden = false;
        notice.classList.remove('is-error');
        notice.textContent = '지원하지 않는 형식이라 제외했어요: ' +
          rejected.slice(0, 4).join(', ') +
          (rejected.length > 4 ? ' 외 ' + (rejected.length - 4) + '개' : '') +
          ' (PNG·JPG·WebP만 가능)';
      } else {
        notice.hidden = true;
        notice.textContent = '';
      }
    }
    if (!accepted.length) return;
    state.files.push.apply(state.files, accepted);
    convertAll();
  }

  function clearAll() {
    clearTimeout(convertTimer);
    state.runId++;
    state.processing = false;
    state.results.forEach(function (r) { if (r.url) URL.revokeObjectURL(r.url); });
    state.files = [];
    state.results = [];
    state.processSeq++;
    var notice = $('#optNotice');
    if (notice) { notice.hidden = true; notice.textContent = ''; }
    renderResults();
    setStatus('이미지를 추가하면 자동으로 변환돼요.', '');
  }

  function downloadOptimizedZip() {
    var valid = state.results.filter(function (r) { return r.blob; });
    if (!valid.length) return Promise.resolve();
    var zipBtn = $('#zipBtn');
    if (zipBtn) zipBtn.disabled = true;
    var entries = [];
    var chain = Promise.resolve();
    valid.forEach(function (r) {
      chain = chain.then(function () {
        return r.blob.arrayBuffer().then(function (buf) {
          entries.push({ name: r.outName, data: new Uint8Array(buf) });
        });
      });
    });
    return chain.then(function () {
      var zipBlob = buildZip(entries, new Date());
      downloadBlob(zipBlob, 'blog-image-studio-optimized.zip');
      if (zipBtn) zipBtn.disabled = false;
    }).catch(function (err) {
      if (zipBtn) zipBtn.disabled = false;
      toast('ZIP을 만들지 못했어요: ' + (err && err.message ? err.message : err));
    });
  }

  /* ------------------------------------------------------------------------
     샘플 이미지 (1클릭 테스트) — 브라우저에서 직접 그림
     ------------------------------------------------------------------------ */
  function makeCanvas(w, h) {
    var c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
  }

  function buildSampleFiles() {
    var jobs = [];

    // 1) 투명 배경 PNG (1600×900)
    (function () {
      var c = makeCanvas(1600, 900);
      var x = c.getContext('2d');
      var g = x.createLinearGradient(300, 140, 1300, 760);
      g.addColorStop(0, '#6366f1'); g.addColorStop(0.55, '#a855f7'); g.addColorStop(1, '#ec4899');
      roundRectPath(x, 300, 140, 1000, 620, 78); x.fillStyle = g; x.fill();
      x.fillStyle = 'rgba(255,255,255,.22)';
      x.beginPath(); x.arc(560, 450, 150, 0, Math.PI * 2); x.fill();
      x.fillStyle = '#ffffff';
      x.beginPath(); x.arc(560, 450, 96, 0, Math.PI * 2); x.fill();
      x.fillStyle = '#4f46e5';
      x.beginPath(); x.arc(560, 450, 56, 0, Math.PI * 2); x.fill();
      x.textAlign = 'left'; x.textBaseline = 'middle';
      x.fillStyle = '#ffffff';
      x.font = '800 92px ' + FONT_STACK;
      x.fillText('투명 PNG', 760, 390);
      x.font = '600 58px ' + FONT_STACK;
      x.fillStyle = 'rgba(255,255,255,.9)';
      x.fillText('1600 × 900 샘플', 760, 500);
      jobs.push(canvasToBlob(c, 'image/png').then(function (b) {
        return new File([b], 'sample_transparent.png', { type: 'image/png' });
      }));
    })();

    // 2) 풍경 JPG (2000×1250)
    (function () {
      var W = 2000, H = 1250;
      var c = makeCanvas(W, H);
      var x = c.getContext('2d');
      var sky = x.createLinearGradient(0, 0, 0, H);
      sky.addColorStop(0, '#1e1b4b'); sky.addColorStop(0.42, '#7c3aed');
      sky.addColorStop(0.72, '#fb7185'); sky.addColorStop(0.92, '#fdba74');
      x.fillStyle = sky; x.fillRect(0, 0, W, H);
      var glow = x.createRadialGradient(1500, 800, 0, 1500, 800, 520);
      glow.addColorStop(0, 'rgba(254,240,138,.95)'); glow.addColorStop(0.35, 'rgba(254,215,170,.55)');
      glow.addColorStop(1, 'rgba(254,215,170,0)');
      x.fillStyle = glow; x.fillRect(0, 0, W, H);
      x.fillStyle = '#fef08a';
      x.beginPath(); x.arc(1500, 800, 150, 0, Math.PI * 2); x.fill();
      // 산 실루엣
      x.fillStyle = '#4c1d95';
      x.beginPath(); x.moveTo(0, 980); x.lineTo(330, 700); x.lineTo(640, 930); x.lineTo(980, 620);
      x.lineTo(1330, 940); x.lineTo(1680, 720); x.lineTo(2000, 950); x.lineTo(2000, 1250); x.lineTo(0, 1250);
      x.closePath(); x.fill();
      x.fillStyle = '#2e1065';
      x.beginPath(); x.moveTo(0, 1080); x.lineTo(260, 900); x.lineTo(560, 1090); x.lineTo(860, 860);
      x.lineTo(1180, 1110); x.lineTo(1500, 920); x.lineTo(1820, 1120); x.lineTo(2000, 1040);
      x.lineTo(2000, 1250); x.lineTo(0, 1250); x.closePath(); x.fill();
      x.fillStyle = '#0f172a';
      x.fillRect(0, 1150, W, 100);
      x.fillStyle = 'rgba(255,255,255,.92)';
      x.font = '800 74px ' + FONT_STACK;
      x.textBaseline = 'alphabetic';
      x.fillText('SAMPLE PHOTO 2000×1250', 72, 1218);
      jobs.push(canvasToBlob(c, 'image/jpeg', 0.92).then(function (b) {
        return new File([b], 'sample_photo.jpg', { type: 'image/jpeg' });
      }));
    })();

    // 3) 정사각 WebP (1400×1400)
    (function () {
      var W = 1400, H = 1400;
      var c = makeCanvas(W, H);
      var x = c.getContext('2d');
      var g = x.createLinearGradient(0, 0, W, H);
      g.addColorStop(0, '#064e3b'); g.addColorStop(0.55, '#0d9488'); g.addColorStop(1, '#22d3ee');
      x.fillStyle = g; x.fillRect(0, 0, W, H);
      x.strokeStyle = 'rgba(255,255,255,.2)'; x.lineWidth = 6;
      for (var i = 0; i < 3; i++) {
        x.beginPath(); x.arc(W, H, 380 + i * 190, 0, Math.PI * 2); x.stroke();
      }
      x.fillStyle = 'rgba(255,255,255,.16)';
      roundRectPath(x, 120, 360, 740, 660, 64); x.fill();
      x.fillStyle = '#ffffff';
      x.font = '900 150px ' + FONT_STACK;
      x.textBaseline = 'top';
      x.fillText('SQUARE', 170, 480);
      x.fillText('1400', 170, 670);
      x.font = '700 62px ' + FONT_STACK;
      x.fillStyle = 'rgba(255,255,255,.9)';
      x.fillText('WebP 샘플', 176, 880);
      jobs.push(canvasToBlob(c, supportsWebp ? 'image/webp' : 'image/png', 0.9).then(function (b) {
        return supportsWebp
          ? new File([b], 'sample_square.webp', { type: 'image/webp' })
          : new File([b], 'sample_square.png', { type: 'image/png' });
      }));
    })();

    return Promise.all(jobs);
  }

  var sampleBusy = false;
  function onSampleClick() {
    if (sampleBusy) return;
    var btn = $('#sampleBtn');
    var originalLabel = btn ? btn.textContent : '';
    sampleBusy = true;
    if (btn) { btn.disabled = true; btn.textContent = '샘플 준비 중…'; }
    buildSampleFiles().then(function (files) {
      var fresh = files.filter(function (f) {
        return !state.files.some(function (x) { return x.sample && x.name === f.name; });
      });
      if (fresh.length) {
        addFiles(fresh, { sample: true });
      } else {
        toast('샘플 이미지는 이미 추가되어 있어요.');
      }
    }).catch(function (err) {
      toast('샘플을 만들지 못했어요: ' + (err && err.message ? err.message : err));
    }).then(function () {
      sampleBusy = false;
      if (btn) { btn.disabled = false; btn.textContent = originalLabel || '✨ 샘플 이미지로 바로 테스트'; }
    });
  }

  /* ------------------------------------------------------------------------
     이미지 최적화 — 설정 UI 바인딩
     ------------------------------------------------------------------------ */
  function updateBgHex() {
    var hex = $('#bgColorHex');
    if (hex) hex.textContent = String(state.settings.bg || '#ffffff').toUpperCase();
  }

  function bindOptimizer() {
    var dropzone = $('#dropzone');
    var fileInput = $('#fileInput');
    var clearBtn = $('#clearBtn');
    var sampleBtn = $('#sampleBtn');
    var convertBtn = $('#convertBtn');
    var maxWidth = $('#maxWidth');
    var quality = $('#quality');
    var qualityOut = $('#qualityOut');
    var bgColor = $('#bgColor');
    var prefix = $('#prefix');

    dropzone.addEventListener('click', function () { fileInput.click(); });
    dropzone.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
    });
    fileInput.addEventListener('change', function () {
      addFiles(fileInput.files);
      fileInput.value = '';
    });

    var dragDepth = 0;
    ['dragenter', 'dragover'].forEach(function (evt) {
      dropzone.addEventListener(evt, function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (evt === 'dragenter') dragDepth++;
        dropzone.classList.add('is-drag');
      });
    });
    dropzone.addEventListener('dragleave', function (e) {
      e.preventDefault();
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) dropzone.classList.remove('is-drag');
    });
    dropzone.addEventListener('drop', function (e) {
      e.preventDefault();
      e.stopPropagation();
      dragDepth = 0;
      dropzone.classList.remove('is-drag');
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
    });
    // 페이지 바깥에 떨어뜨렸을 때 브라우저가 파일을 열어 버리지 않도록
    window.addEventListener('dragover', function (e) { e.preventDefault(); });
    window.addEventListener('drop', function (e) { e.preventDefault(); });

    sampleBtn.addEventListener('click', onSampleClick);
    clearBtn.addEventListener('click', clearAll);
    convertBtn.addEventListener('click', function () { convertAll(); });

    maxWidth.addEventListener('input', function () {
      var raw = maxWidth.value;
      state.settings.maxWidth = raw === '' ? 0 : Number(raw);
      scheduleConvert(320);
    });
    maxWidth.addEventListener('change', function () {
      if (maxWidth.value !== '' && isFinite(Number(maxWidth.value))) {
        var v = Math.min(8000, Math.max(16, Math.round(Number(maxWidth.value))));
        if (Number(maxWidth.value) < 16) maxWidth.value = String(v);
      }
    });

    quality.addEventListener('input', function () {
      state.settings.quality = Number(quality.value);
      if (qualityOut) qualityOut.textContent = state.settings.quality + '%';
      scheduleConvert(200);
    });

    $$('.seg[data-format]').forEach(function (seg) {
      seg.addEventListener('click', function () {
        var f = seg.dataset.format;
        state.settings.format = f;
        $$('.seg[data-format]').forEach(function (s) {
          var on = s === seg;
          s.classList.toggle('is-active', on);
          s.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        if (state.files.length) convertAll();
      });
    });

    bgColor.addEventListener('input', function () {
      state.settings.bg = bgColor.value;
      updateBgHex();
      scheduleConvert(260);
    });
    bgColor.addEventListener('change', function () {
      state.settings.bg = bgColor.value;
      updateBgHex();
      scheduleConvert(120);
    });

    prefix.addEventListener('input', function () {
      state.settings.prefix = prefix.value;
      scheduleConvert(320);
    });

    $('#resultBody').addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('[data-download]') : null;
      if (!btn) return;
      var id = Number(btn.dataset.download);
      var r = state.results.filter(function (x) { return x.id === id; })[0];
      if (r && r.blob) downloadBlob(r.blob, r.outName);
    });

    $('#zipBtn').addEventListener('click', function () { downloadOptimizedZip(); });
    updateBgHex();
  }

  /* ------------------------------------------------------------------------
     썸네일 배치 생성 — 규격·배경 테마
     ------------------------------------------------------------------------ */
  var THUMB_PRESETS = {
    og: {
      id: 'og', label: '티스토리·OG', w: 1200, h: 630,
      padX: 64, badgeTop: 52, badgeFont: 26, badgeH: 50,
      titleTop: 146, titleBase: 84, titleMin: 44, lhRatio: 1.2, maxLines: 3,
      pointBottom: 66, pointBase: 34, pointMin: 21, pointBarGap: 16, barW: 52, barH: 6
    },
    square: {
      id: 'square', label: '정사각', w: 1080, h: 1080,
      padX: 92, badgeTop: 84, badgeFont: 31, badgeH: 60,
      titleTop: 228, titleBase: 112, titleMin: 56, lhRatio: 1.18, maxLines: 4,
      pointBottom: 104, pointBase: 42, pointMin: 25, pointBarGap: 22, barW: 64, barH: 7
    },
    list: {
      id: 'list', label: '목록형', w: 800, h: 600,
      padX: 50, badgeTop: 40, badgeFont: 21, badgeH: 40,
      titleTop: 112, titleBase: 62, titleMin: 32, lhRatio: 1.2, maxLines: 3,
      pointBottom: 42, pointBase: 26, pointMin: 17, pointBarGap: 13, barW: 40, barH: 5
    }
  };

  var BG_PRESETS = [
    {
      id: 'indigo', name: '인디고', from: '#1e1b4b', to: '#4f46e5',
      glow: '#a5b4fc', text: '#ffffff', sub: '#dbe3ff',
      badgeBg: 'rgba(255,255,255,0.16)', badgeText: '#ffffff', accent: '#a5b4fc', ring: 'rgba(255,255,255,0.14)'
    },
    {
      id: 'violet', name: '바이올렛', from: '#2e1065', to: '#9333ea',
      glow: '#e9d5ff', text: '#ffffff', sub: '#ede9fe',
      badgeBg: 'rgba(255,255,255,0.16)', badgeText: '#ffffff', accent: '#f0abfc', ring: 'rgba(255,255,255,0.14)'
    },
    {
      id: 'sunset', name: '선셋', from: '#7c2d12', to: '#f97316',
      glow: '#fed7aa', text: '#ffffff', sub: '#ffedd5',
      badgeBg: 'rgba(255,255,255,0.18)', badgeText: '#ffffff', accent: '#fde68a', ring: 'rgba(255,255,255,0.15)'
    },
    {
      id: 'rose', name: '로즈', from: '#831843', to: '#fb7185',
      glow: '#fecdd3', text: '#ffffff', sub: '#ffe4e6',
      badgeBg: 'rgba(255,255,255,0.18)', badgeText: '#ffffff', accent: '#fde68a', ring: 'rgba(255,255,255,0.15)'
    },
    {
      id: 'ocean', name: '오션', from: '#0c4a6e', to: '#0ea5e9',
      glow: '#bae6fd', text: '#ffffff', sub: '#e0f2fe',
      badgeBg: 'rgba(255,255,255,0.18)', badgeText: '#ffffff', accent: '#fef08a', ring: 'rgba(255,255,255,0.15)'
    },
    {
      id: 'emerald', name: '에메랄드', from: '#064e3b', to: '#10b981',
      glow: '#a7f3d0', text: '#ffffff', sub: '#d1fae5',
      badgeBg: 'rgba(255,255,255,0.18)', badgeText: '#ffffff', accent: '#fde68a', ring: 'rgba(255,255,255,0.15)'
    },
    {
      id: 'ink', name: '미드나잇', solid: '#0f172a',
      glow: '#6366f1', text: '#ffffff', sub: '#cbd5e1',
      badgeBg: 'rgba(255,255,255,0.14)', badgeText: '#ffffff', accent: '#818cf8', ring: 'rgba(255,255,255,0.12)'
    },
    {
      id: 'paper', name: '화이트', solid: '#f8fafc', light: true,
      glow: '#c7d2fe', text: '#0f172a', sub: '#475569',
      badgeBg: 'rgba(79,70,229,0.12)', badgeText: '#4338ca', accent: '#4f46e5', ring: 'rgba(15,23,42,0.08)'
    }
  ];

  var DEFAULT_THUMB_TEXT = [
    '티스토리 이미지 용량 줄이는 방법 | 블로그 팁 | WebP로 바꾸면 로딩이 3배 빨라져요',
    '초보 블로거 썸네일 만들기 | 블로거 가이드 | 1200×630 OG 이미지 한 번에 생성'
  ].join('\n');

  function buildBgButtons() {
    var wrap = $('#bgPresets');
    if (!wrap) return;
    wrap.textContent = '';
    BG_PRESETS.forEach(function (bg) {
      var dot = el('span', { class: 'bg-dot', 'aria-hidden': 'true' });
      dot.style.background = bg.solid
        ? bg.solid
        : 'linear-gradient(135deg, ' + bg.from + ', ' + bg.to + ')';
      var btn = el('button', {
        type: 'button', class: 'bg-swatch' + (bg.id === state.thumbBg ? ' is-active' : ''),
        dataset: { bg: bg.id }, 'aria-pressed': bg.id === state.thumbBg ? 'true' : 'false',
        'aria-label': bg.name + ' 배경 테마'
      }, dot, el('span', { class: 'bg-name', text: bg.name }));
      btn.addEventListener('click', function () {
        state.thumbBg = bg.id;
        $$('.bg-swatch').forEach(function (b) {
          var on = b === btn;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        renderThumbnails();
      });
      wrap.append(btn);
    });
  }

  /* ------------------------------------------------------------------------
     썸네일 텍스트 레이아웃 (자동 줄바꿈 · 자동 축소 · 말줄임)
     ------------------------------------------------------------------------ */
  function wrapText(ctx, text, maxWidth) {
    var words = String(text || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
    if (!words.length) return [''];
    var lines = [];
    var cur = '';

    function pushLongWord(word) {
      var chars = Array.from(word);
      var buf = '';
      chars.forEach(function (ch) {
        if (buf && ctx.measureText(buf + ch).width > maxWidth) {
          lines.push(buf);
          buf = ch;
        } else {
          buf += ch;
        }
      });
      cur = buf;
    }

    words.forEach(function (word) {
      var test = cur ? cur + ' ' + word : word;
      if (ctx.measureText(test).width <= maxWidth) { cur = test; return; }
      if (cur) { lines.push(cur); cur = ''; }
      if (ctx.measureText(word).width <= maxWidth) { cur = word; return; }
      pushLongWord(word);
    });
    if (cur) lines.push(cur);
    return lines.length ? lines : [''];
  }

  function layoutTitle(ctx, text, maxWidth, maxHeight, baseSize, minSize, lhRatio, maxLines) {
    var weight = 800;
    var size = baseSize;
    for (; size >= minSize; size -= 2) {
      ctx.font = weight + ' ' + size + 'px ' + FONT_STACK;
      var lines = wrapText(ctx, text, maxWidth);
      var lh = Math.round(size * lhRatio);
      if (lines.length <= maxLines && lines.length * lh <= maxHeight) {
        return { size: size, lines: lines, lh: lh, truncated: false };
      }
    }
    // 최소 크기에서도 넘치면 줄 수 제한 + 마지막 줄 말줄임(...)
    size = minSize;
    ctx.font = weight + ' ' + size + 'px ' + FONT_STACK;
    var lhMin = Math.round(size * lhRatio);
    var allowed = Math.max(1, Math.min(maxLines, Math.floor(maxHeight / lhMin)));
    var fitLines = wrapText(ctx, text, maxWidth);
    var truncated = false;
    if (fitLines.length > allowed) {
      truncated = true;
      fitLines = fitLines.slice(0, allowed);
      var ell = '...';
      var last = fitLines[allowed - 1];
      while (last.length > 1 && ctx.measureText(last + ell).width > maxWidth) {
        last = last.slice(0, -1);
      }
      last = last.replace(/\s+$/, '') + ell;
      fitLines[allowed - 1] = last;
    }
    return { size: size, lines: fitLines, lh: lhMin, truncated: truncated };
  }

  function fitSingleLine(ctx, text, maxWidth, baseSize, minSize, weight) {
    var size = baseSize;
    for (; size >= minSize; size -= 1) {
      ctx.font = weight + ' ' + size + 'px ' + FONT_STACK;
      if (ctx.measureText(text).width <= maxWidth) return { size: size, text: text, truncated: false };
    }
    size = minSize;
    ctx.font = weight + ' ' + size + 'px ' + FONT_STACK;
    var ell = '...';
    var t = text;
    while (t.length > 1 && ctx.measureText(t + ell).width > maxWidth) t = t.slice(0, -1);
    t = t.replace(/\s+$/, '') + ell;
    return { size: size, text: t, truncated: true };
  }

  /* ------------------------------------------------------------------------
     썸네일 그리기
     ------------------------------------------------------------------------ */
  function drawThumbnail(canvas, item, preset, bg) {
    var W = preset.w, H = preset.h;
    canvas.width = W;
    canvas.height = H;
    var ctx = canvas.getContext('2d');
    var minSide = Math.min(W, H);

    // 1) 배경
    if (bg.solid) {
      ctx.fillStyle = bg.solid;
      ctx.fillRect(0, 0, W, H);
    } else {
      var grad = ctx.createLinearGradient(0, 0, W, H);
      grad.addColorStop(0, bg.from);
      grad.addColorStop(1, bg.to);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, W, H);
    }

    // 2) 우상단 글로우
    var glowR = Math.max(W, H) * 0.64;
    var rg = ctx.createRadialGradient(W * 0.86, H * 0.08, 0, W * 0.86, H * 0.08, glowR);
    rg.addColorStop(0, hexToRgba(bg.glow, bg.light ? 0.4 : 0.5));
    rg.addColorStop(1, hexToRgba(bg.glow, 0));
    ctx.fillStyle = rg;
    ctx.fillRect(0, 0, W, H);

    // 3) 우하단 동심원 장식
    ctx.lineWidth = Math.max(2, Math.round(minSide * 0.0035));
    ctx.strokeStyle = bg.ring;
    [0.42, 0.62, 0.84].forEach(function (rr) {
      ctx.beginPath();
      ctx.arc(W, H, minSide * rr, 0, Math.PI * 2);
      ctx.stroke();
    });

    var padX = preset.padX;
    var maxW = W - padX * 2;
    ctx.textAlign = 'left';

    // 4) 카테고리 뱃지
    var badge = null;
    if (item.category) {
      var catText = item.category;
      var badgeFont = preset.badgeFont;
      var bh = preset.badgeH;
      var dotD = Math.round(badgeFont * 0.36);
      var gap = Math.round(badgeFont * 0.42);
      var padL = Math.round(badgeFont * 0.8);
      var padR = Math.round(badgeFont * 0.95);
      ctx.font = '700 ' + badgeFont + 'px ' + FONT_STACK;
      var maxCatW = maxW - padL - padR - dotD - gap;
      var catW = ctx.measureText(catText).width;
      if (catW > maxCatW) {
        var fittedCat = fitSingleLine(ctx, catText, maxCatW, badgeFont, Math.round(badgeFont * 0.72), 700);
        catText = fittedCat.text;
        badgeFont = fittedCat.size;
        catW = ctx.measureText(catText).width;
      }
      var bw = Math.min(maxW, Math.ceil(padL + dotD + gap + catW + padR));
      ctx.fillStyle = bg.badgeBg;
      roundRectPath(ctx, padX, preset.badgeTop, bw, bh, bh / 2);
      ctx.fill();
      ctx.fillStyle = bg.accent;
      ctx.beginPath();
      ctx.arc(padX + padL + dotD / 2, preset.badgeTop + bh / 2, dotD / 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.font = '700 ' + badgeFont + 'px ' + FONT_STACK;
      ctx.fillStyle = bg.badgeText;
      ctx.textBaseline = 'middle';
      ctx.fillText(catText, padX + padL + dotD + gap, preset.badgeTop + bh / 2 + 1);
      badge = { w: bw, h: bh };
    }

    // 5) 제목 — 자동 줄바꿈 + 자동 축소 + 말줄임
    var barTopMax = H - preset.pointBottom - preset.pointBase * 1.02 - preset.pointBarGap - preset.barH;
    var titleBottomLimit = item.point
      ? barTopMax - Math.round(minSide * 0.045)
      : H - Math.round(minSide * 0.1);
    var maxTitleH = Math.max(preset.titleBase, titleBottomLimit - preset.titleTop);
    var layout = layoutTitle(ctx, item.title, maxW, maxTitleH, preset.titleBase, preset.titleMin, preset.lhRatio, preset.maxLines);
    ctx.font = '800 ' + layout.size + 'px ' + FONT_STACK;
    ctx.fillStyle = bg.text;
    ctx.textBaseline = 'top';
    layout.lines.forEach(function (line, i) {
      ctx.fillText(line, padX, preset.titleTop + i * layout.lh);
    });

    // 6) 포인트 문구
    var pointInfo = null;
    if (item.point) {
      var p = fitSingleLine(ctx, item.point, maxW, preset.pointBase, preset.pointMin, 600);
      var baseY = H - preset.pointBottom;
      var barY = baseY - p.size * 1.02 - preset.pointBarGap - preset.barH;
      ctx.fillStyle = bg.accent;
      roundRectPath(ctx, padX, barY, preset.barW, preset.barH, preset.barH / 2);
      ctx.fill();
      ctx.font = '600 ' + p.size + 'px ' + FONT_STACK;
      ctx.fillStyle = bg.sub;
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(p.text, padX, baseY);
      pointInfo = { size: p.size, text: p.text, truncated: p.truncated };
    }

    return {
      preset: preset.id, w: W, h: H, bg: bg.id,
      title: item.title, category: item.category, point: item.point,
      titleFontSize: layout.size,
      titleLineHeight: layout.lh,
      titleLines: layout.lines.slice(),
      titleLineCount: layout.lines.length,
      titleTruncated: layout.truncated,
      pointFontSize: pointInfo ? pointInfo.size : 0,
      pointText: pointInfo ? pointInfo.text : '',
      pointTruncated: pointInfo ? pointInfo.truncated : false,
      badge: !!badge
    };
  }

  function parseThumbInput(raw) {
    var lines = String(raw || '').split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);
    var items = [];
    lines.slice(0, MAX_THUMB_ITEMS).forEach(function (line) {
      var parts = line.split('|').map(function (p) { return p.trim(); });
      var title = parts[0] || '';
      var category = parts[1] || '';
      var point = parts.slice(2).join(' | ').trim();
      if (!title && (category || point)) {
        title = [category, point].filter(Boolean).join(' ');
        category = '';
        point = '';
      }
      if (!title) return;
      items.push({ title: title, category: category, point: point });
    });
    return items;
  }

  var thumbTimer = null;
  function scheduleThumbRender(delay) {
    clearTimeout(thumbTimer);
    thumbTimer = setTimeout(function () { renderThumbnails(); }, delay == null ? 130 : delay);
  }

  function renderThumbnails() {
    clearTimeout(thumbTimer);
    var textarea = $('#thumbInput');
    var list = $('#thumbList');
    var empty = $('#thumbEmpty');
    var summary = $('#thumbSummary');
    var zipBtn = $('#thumbZipBtn');
    var status = $('#thumbStatus');
    if (!textarea || !list) return;

    var preset = THUMB_PRESETS[state.thumbPreset] || THUMB_PRESETS.og;
    var bg = BG_PRESETS.filter(function (b) { return b.id === state.thumbBg; })[0] || BG_PRESETS[0];
    var allItems = parseThumbInput(textarea.value);
    var items = allItems.slice(0, MAX_THUMB_ITEMS);
    list.textContent = '';

    if (!items.length) {
      if (empty) empty.hidden = false;
      if (summary) summary.textContent = '입력한 제목이 없어요.';
      if (zipBtn) zipBtn.disabled = true;
      if (status) status.textContent = '';
      state.thumbs = [];
      state.thumbSeq++;
      return;
    }
    if (empty) empty.hidden = true;

    var thumbs = [];
    items.forEach(function (item, i) {
      var canvas = document.createElement('canvas');
      canvas.className = 'thumb-canvas';
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', item.title + ' 썸네일 미리보기 (' + preset.w + '×' + preset.h + ')');
      var meta = drawThumbnail(canvas, item, preset, bg);
      var bar = el('div', { class: 'thumb-bar' },
        el('span', { class: 'thumb-index' }, '썸네일 ' + pad2(i + 1),
          el('small', { text: preset.w + '×' + preset.h + ' PNG' })),
        el('span', { class: 'thumb-title-text', text: item.title, title: item.title }),
        el('button', {
          type: 'button', class: 'btn btn-primary btn-sm thumb-dl',
          dataset: { thumbDownload: String(i) },
          'aria-label': item.title + ' PNG 저장', text: 'PNG 저장'
        })
      );
      var card = el('article', { class: 'thumb-item' }, canvas, bar);
      list.append(card);
      thumbs.push({ title: item.title, category: item.category, point: item.point, canvas: canvas, meta: meta });
    });

    state.thumbs = thumbs;
    state.thumbSeq++;
    if (summary) {
      summary.textContent = items.length + '장 · ' + preset.w + '×' + preset.h + ' · PNG · 배경 ' + bg.name;
    }
    if (zipBtn) zipBtn.disabled = false;
    if (status) status.textContent = '제목·규격·배경을 바꾸면 미리보기가 바로 바뀌어요.';
  }

  function downloadThumb(index) {
    var t = state.thumbs[index];
    if (!t) return;
    var c = t.canvas;
    canvasToBlob(c, 'image/png').then(function (blob) {
      downloadBlob(blob, 'thumbnail-' + pad2(index + 1) + '-' + c.width + 'x' + c.height + '.png');
    }).catch(function (err) {
      toast('썸네일을 저장하지 못했어요: ' + (err && err.message ? err.message : err));
    });
  }

  function downloadThumbsZip() {
    if (!state.thumbs.length || state.thumbZipping) return Promise.resolve();
    state.thumbZipping = true;
    var zipBtn = $('#thumbZipBtn');
    if (zipBtn) zipBtn.disabled = true;
    var entries = [];
    var chain = Promise.resolve();
    state.thumbs.forEach(function (t, i) {
      chain = chain.then(function () {
        var c = t.canvas;
        return canvasToBlob(c, 'image/png').then(function (blob) {
          return blob.arrayBuffer().then(function (buf) {
            entries.push({
              name: 'thumbnail-' + pad2(i + 1) + '-' + c.width + 'x' + c.height + '.png',
              data: new Uint8Array(buf)
            });
          });
        });
      });
    });
    return chain.then(function () {
      downloadBlob(buildZip(entries, new Date()), 'blog-image-studio-thumbnails.zip');
    }).catch(function (err) {
      toast('ZIP을 만들지 못했어요: ' + (err && err.message ? err.message : err));
    }).then(function () {
      state.thumbZipping = false;
      if (zipBtn) zipBtn.disabled = state.thumbs.length === 0;
    });
  }

  function bindThumbnail() {
    var textarea = $('#thumbInput');

    $$('.preset[data-preset]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.dataset.preset;
        if (!THUMB_PRESETS[id]) return;
        state.thumbPreset = id;
        $$('.preset[data-preset]').forEach(function (b) {
          var on = b === btn;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        renderThumbnails();
      });
    });

    buildBgButtons();

    textarea.value = DEFAULT_THUMB_TEXT;
    textarea.addEventListener('input', function () { scheduleThumbRender(140); });

    $('#thumbExampleBtn').addEventListener('click', function () {
      textarea.value = DEFAULT_THUMB_TEXT;
      renderThumbnails();
      textarea.focus();
    });

    $('#thumbList').addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('[data-thumb-download]') : null;
      if (!btn) return;
      downloadThumb(Number(btn.dataset.thumbDownload));
    });

    $('#thumbZipBtn').addEventListener('click', function () { downloadThumbsZip(); });
  }

  /* ------------------------------------------------------------------------
     초기화 & 테스트용 API
     ------------------------------------------------------------------------ */
  function init() {
    bindTabs();
    bindOptimizer();
    bindThumbnail();
    renderResults();
    switchTab('optimizer');
  }

  window.BlogImageStudio = {
    appName: APP_NAME,
    version: '1.0.0',
    state: state,
    convertAll: convertAll,
    addFiles: addFiles,
    clearAll: clearAll,
    downloadZip: downloadOptimizedZip,
    downloadThumbsZip: downloadThumbsZip,
    renderThumbnails: renderThumbnails,
    buildZip: buildZip,
    crc32: crc32,
    getThumbMeta: function () {
      return state.thumbs.map(function (t) {
        var m = {};
        Object.keys(t.meta).forEach(function (k) {
          m[k] = Array.isArray(t.meta[k]) ? t.meta[k].slice() : t.meta[k];
        });
        return m;
      });
    },
    internals: {
      wrapText: wrapText,
      layoutTitle: layoutTitle,
      fitSingleLine: fitSingleLine,
      sanitizePrefix: sanitizePrefix,
      THUMB_PRESETS: THUMB_PRESETS,
      BG_PRESETS: BG_PRESETS,
      supportsWebp: supportsWebp
    }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
