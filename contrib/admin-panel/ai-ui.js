// ai-ui.js -- interactive Model Priority Picker, Prompt Editor, and live sync
// watcher for /ai (PCoin group answer bot configuration).
(function () {
  'use strict';

  var MODEL_MAKERS = [
    [/^claude-/, 'Anthropic (Claude)'],
    [/^gpt-|^o\d/, 'OpenAI (GPT)'],
    [/^gemini-/, 'Google (Gemini)'],
    [/^grok-/, 'xAI (Grok)'],
    [/^deepseek-/, 'DeepSeek'],
    [/^qwen/, 'Alibaba (Qwen)'],
    [/^kimi-/, 'Moonshot (Kimi)'],
    [/^glm-/, 'Zhipu (GLM)'],
    [/^mimo-/, 'Xiaomi (MiMo)'],
    [/^muse-/, 'Muse'],
    [/^copilot-/, 'GitHub (Copilot)'],
  ];

  var MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;

  function makerOf(id) {
    var s = String(id || '');
    for (var i = 0; i < MODEL_MAKERS.length; i++) {
      if (MODEL_MAKERS[i][0].test(s)) return MODEL_MAKERS[i][1];
    }
    return 'Other';
  }

  function init() {
    var dataEl = document.getElementById('ga-picker-data');
    if (!dataEl) return;

    var state;
    try {
      state = JSON.parse(dataEl.textContent || '{}');
    } catch (_) {
      return;
    }

    var catalog = Array.isArray(state.catalog) ? state.catalog : [];
    var modelIds = [];
    var modelLabels = Object.create(null);
    var modelMeta = Object.create(null);
    for (var i = 0; i < catalog.length; i++) {
      var item = catalog[i];
      if (!item || typeof item.id !== 'string') continue;
      var cid = item.id.trim();
      if (!cid || modelMeta[cid]) continue;
      modelIds.push(cid);
      modelLabels[cid] = (item.label && item.label !== cid) ? item.label : cid;
      modelMeta[cid] = item;
    }

    var selected = [];
    var initModels = Array.isArray(state.selected) ? state.selected : [];
    for (var j = 0; j < initModels.length; j++) {
      var mid = String(initModels[j] || '').trim();
      if (mid && selected.indexOf(mid) < 0 && selected.length < 9) {
        selected.push(mid);
      }
    }
    if (!selected.length && modelIds.length) selected.push(modelIds[0]);

    function getLabel(id) {
      var lbl = modelLabels[id];
      if (lbl && lbl !== id) return lbl + ' (' + id + ')';
      return id;
    }

    function fmtPrice(p) {
      if (!p || typeof p !== 'object') return '';
      var inp = p.input_per_mtok;
      var out = p.output_per_mtok;
      if (typeof inp === 'number' && typeof out === 'number') {
        return ' \u00B7 $' + inp + '/$' + out + ' per 1M';
      }
      return '';
    }

    var chipsEl = document.getElementById('ga-model-chips');
    var searchEl = document.getElementById('ga-model-search');
    var selectEl = document.getElementById('ga-model-select');
    var customEl = document.getElementById('ga-model-custom');
    var addBtn = document.getElementById('ga-model-add');
    var countEl = document.getElementById('ga-model-count');
    var statusEl = document.getElementById('ga-model-status');
    var hiddenEl = document.getElementById('ga-models-json');
    var hiddenMirror = document.getElementById('ga-models-json-mirror');
    var testInput = document.getElementById('ga-test-model');
    var testDirty = false;
    var saveHint = document.getElementById('ga-config-dirty');
    var initialSig = JSON.stringify(selected);

    if (testInput) {
      testInput.addEventListener('input', function () { testDirty = true; });
    }

    function setStatus(msg, bad) {
      if (!statusEl) return;
      statusEl.textContent = msg || '';
      statusEl.className = bad ? 'bad small' : 'muted small';
    }

    function syncHidden() {
      var jsonVal = JSON.stringify(selected);
      if (hiddenEl) hiddenEl.value = jsonVal;
      if (hiddenMirror) hiddenMirror.value = jsonVal;
      if (testInput && !testDirty && selected.length) {
        testInput.value = selected[0];
      }
      if (saveHint) {
        saveHint.style.display = (jsonVal !== initialSig) ? 'inline-block' : 'none';
      }
    }

    function renderOptions() {
      if (!selectEl) return;
      var scrollTop = selectEl.scrollTop;
      selectEl.innerHTML = '';

      // Show ONLY the models returned by OonaCode API (/v1/models); never inject stale/legacy IDs.
      var fullList = modelIds.slice();

      var rawSearch = (searchEl && searchEl.value ? searchEl.value : '').trim().toLowerCase();
      var terms = rawSearch ? rawSearch.split(/\s+/).filter(Boolean) : [];
      var shown = fullList.filter(function (id) {
        if (!terms.length) return true;
        var meta = modelMeta[id] || {};
        var hay = (id + ' ' + (modelLabels[id] || '') + ' ' + makerOf(id) + ' ' + (meta.available === false ? 'unavailable' : 'available')).toLowerCase();
        for (var t = 0; t < terms.length; t++) {
          if (hay.indexOf(terms[t]) < 0) return false;
        }
        return true;
      });

      var groupOrder = [];
      var groups = Object.create(null);
      for (var s = 0; s < shown.length; s++) {
        var gid = shown[s];
        var g = makerOf(gid);
        if (!groups[g]) {
          groups[g] = [];
          groupOrder.push(g);
        }
        groups[g].push(gid);
      }

      if (!fullList.length) {
        var noApiOpt = document.createElement('option');
        noApiOpt.disabled = true;
        noApiOpt.textContent = 'No models returned by OonaCode API yet';
        selectEl.appendChild(noApiOpt);
      } else if (!groupOrder.length) {
        var emptyOpt = document.createElement('option');
        emptyOpt.disabled = true;
        emptyOpt.textContent = 'No models match this search';
        selectEl.appendChild(emptyOpt);
      } else {
        for (var gi = 0; gi < groupOrder.length; gi++) {
          var gname = groupOrder[gi];
          var mids = groups[gname];
          var og = document.createElement('optgroup');
          og.label = gname + ' (' + mids.length + ')';
          for (var mi = 0; mi < mids.length; mi++) {
            var id = mids[mi];
            var meta = modelMeta[id] || {};
            var opt = document.createElement('option');
            opt.value = id;
            var idx = selected.indexOf(id);
            if (idx >= 0) opt.selected = true;
            var suffix = fmtPrice(meta.pricing) + (meta.available === false ? ' [unavailable]' : '');
            opt.textContent = (idx >= 0 ? '#' + (idx + 1) + ' \u00B7 ' : '') + getLabel(id) + suffix;
            og.appendChild(opt);
          }
          selectEl.appendChild(og);
        }
      }

      selectEl.scrollTop = scrollTop;
      if (countEl) {
        countEl.textContent = shown.length + ' of ' + fullList.length + ' API models (' + selected.length + ' of 9 selected)';
      }
    }

    function changeModel(index, move) {
      if (index < 0 || index >= selected.length) return;
      if (move === 0) {
        if (selected.length <= 1) {
          setStatus('Keep at least 1 primary model.', true);
          return;
        }
        selected.splice(index, 1);
      } else {
        var target = index + move;
        if (target < 0 || target >= selected.length) return;
        var tmp = selected[index];
        selected[index] = selected[target];
        selected[target] = tmp;
      }
      setStatus('');
      renderAll();
    }

    function toggleModel(id) {
      var idx = selected.indexOf(id);
      if (idx >= 0) {
        if (selected.length <= 1) {
          setStatus('Keep at least 1 primary model.', true);
          return;
        }
        selected.splice(idx, 1);
        setStatus('');
      } else {
        if (selected.length >= 9) {
          setStatus('Maximum of 9 models reached.', true);
          return;
        }
        selected.push(id);
        setStatus('');
      }
      renderAll();
    }

    function addCustom() {
      if (!customEl) return;
      var id = customEl.value.trim();
      if (!id || id.toLowerCase() === 'none') {
        setStatus('Enter a model ID.', true);
        return;
      }
      if (!MODEL_ID_RE.test(id)) {
        setStatus('Invalid model ID format.', true);
        return;
      }
      if (selected.indexOf(id) >= 0) {
        setStatus('Model already in priority list.', true);
        return;
      }
      if (selected.length >= 9) {
        setStatus('Maximum of 9 models reached.', true);
        return;
      }
      selected.push(id);
      customEl.value = '';
      setStatus('Added ' + id + ' \u2014 click Save Settings to apply.');
      renderAll();
    }

    function renderChips() {
      if (!chipsEl) return;
      chipsEl.innerHTML = '';
      if (!selected.length) {
        var empty = document.createElement('span');
        empty.className = 'muted small';
        empty.textContent = 'No models selected. Click models below to add.';
        chipsEl.appendChild(empty);
        return;
      }
      selected.forEach(function (id, index) {
        var inApi = !modelIds.length || !!modelMeta[id];
        var unavail = !!(modelMeta[id] && modelMeta[id].available === false);
        var chip = document.createElement('span');
        chip.className = 'model-order-chip' + (index === 0 ? ' primary' : '') + (!inApi ? ' stale' : '');
        chip.setAttribute('data-model', id);

        var num = document.createElement('span');
        num.className = 'prio-num';
        num.textContent = String(index + 1);
        chip.appendChild(num);

        var lbl = document.createElement('span');
        var roleTag = index === 0 ? ' \u2014 Primary' : ' \u2014 Fallback ' + index;
        var extraTag = !inApi ? ' (not in OonaCode API)' : (unavail ? ' (unavailable)' : '');
        lbl.textContent = getLabel(id) + roleTag + extraTag;
        chip.appendChild(lbl);

        if (index > 0) {
          var up = document.createElement('button');
          up.type = 'button';
          up.textContent = '\u2190';
          up.title = 'Move higher priority';
          up.addEventListener('click', function () { changeModel(index, -1); });
          chip.appendChild(up);
        }
        if (index < selected.length - 1) {
          var down = document.createElement('button');
          down.type = 'button';
          down.textContent = '\u2192';
          down.title = 'Move lower priority';
          down.addEventListener('click', function () { changeModel(index, 1); });
          chip.appendChild(down);
        }
        var rm = document.createElement('button');
        rm.type = 'button';
        rm.textContent = '\u2715';
        rm.title = 'Remove';
        rm.addEventListener('click', function () { changeModel(index, 0); });
        chip.appendChild(rm);

        chipsEl.appendChild(chip);
      });
    }

    function renderAll() {
      renderChips();
      renderOptions();
      syncHidden();
    }

    if (searchEl) {
      searchEl.addEventListener('input', renderOptions);
    }

    if (selectEl) {
      // Single-click toggle without requiring Ctrl/Cmd.
      selectEl.addEventListener('mousedown', function (ev) {
        var target = ev.target;
        if (!target || target.tagName !== 'OPTION' || target.disabled || !target.value) return;
        ev.preventDefault();
        selectEl.focus();
        toggleModel(target.value);
      });
      selectEl.addEventListener('keydown', function (ev) {
        if (ev.key === ' ' || ev.key === 'Enter') {
          var idx = selectEl.selectedIndex;
          var opt = idx >= 0 ? selectEl.options[idx] : null;
          if (opt && !opt.disabled && opt.value) {
            ev.preventDefault();
            toggleModel(opt.value);
          }
        }
      });
    }

    if (addBtn) {
      addBtn.addEventListener('click', addCustom);
    }
    if (customEl) {
      customEl.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          addCustom();
        }
      });
    }

    var configForm = document.getElementById('ga-config-form');
    if (configForm) {
      configForm.addEventListener('submit', function (ev) {
        if (!selected.length) {
          ev.preventDefault();
          setStatus('Select at least 1 primary model before saving.', true);
          return;
        }
        syncHidden();
      });
    }

    renderAll();

    // ── Prompt editor helpers ──────────────────────────────────────────────
    var promptArea = document.getElementById('ga-prompt-textarea');
    var promptMeta = document.getElementById('ga-prompt-meta');
    var promptSearch = document.getElementById('ga-prompt-search');
    var promptFindBtn = document.getElementById('ga-prompt-find');
    var promptResetBtn = document.getElementById('ga-prompt-reset');
    var promptCopyBtn = document.getElementById('ga-prompt-copy');
    var promptOrig = promptArea ? promptArea.value : '';
    var lastSearchPos = 0;

    function updatePromptMeta() {
      if (!promptArea || !promptMeta) return;
      var v = promptArea.value;
      var lines = v ? v.split('\n').length : 0;
      var dirty = v !== promptOrig;
      promptMeta.textContent = v.length.toLocaleString() + ' chars \u00B7 ' +
        lines.toLocaleString() + ' lines' + (dirty ? ' \u00B7 UNSAVED CHANGES' : '');
      promptMeta.className = dirty ? 'warn small' : 'muted small';
    }

    function findInPrompt() {
      if (!promptArea || !promptSearch) return;
      var q = promptSearch.value.trim().toLowerCase();
      if (!q) return;
      var hay = promptArea.value.toLowerCase();
      var pos = hay.indexOf(q, lastSearchPos);
      if (pos < 0) pos = hay.indexOf(q, 0);
      if (pos < 0) {
        promptSearch.style.borderColor = 'var(--red)';
        return;
      }
      promptSearch.style.borderColor = '';
      lastSearchPos = pos + q.length;
      promptArea.focus();
      promptArea.setSelectionRange(pos, pos + q.length);
      var linesBefore = promptArea.value.slice(0, pos).split('\n').length;
      var totalLines = Math.max(1, promptArea.value.split('\n').length);
      promptArea.scrollTop = Math.max(0, (linesBefore / totalLines) * promptArea.scrollHeight - 100);
    }

    if (promptArea) {
      promptArea.addEventListener('input', updatePromptMeta);
      updatePromptMeta();
    }
    if (promptFindBtn) {
      promptFindBtn.addEventListener('click', findInPrompt);
    }
    if (promptSearch) {
      promptSearch.addEventListener('input', function () {
        lastSearchPos = 0;
        promptSearch.style.borderColor = '';
      });
      promptSearch.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          findInPrompt();
        }
      });
    }
    if (promptResetBtn && promptArea) {
      promptResetBtn.addEventListener('click', function () {
        promptArea.value = promptOrig;
        updatePromptMeta();
      });
    }
    if (promptCopyBtn && promptArea) {
      promptCopyBtn.addEventListener('click', function () {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(promptArea.value).then(function () {
            promptCopyBtn.textContent = 'Copied!';
            setTimeout(function () { promptCopyBtn.textContent = 'Copy prompt'; }, 1500);
          });
        }
      });
    }

    // ── Auto-poll while a control change / test / refresh is pending ───────
    if (state.pending && state.statusUrl && window.fetch) {
      var polls = 0;
      var pollTimer = setInterval(function () {
        polls++;
        if (polls > 15) {
          clearInterval(pollTimer);
          return;
        }
        fetch(state.statusUrl, { headers: { accept: 'application/json' }, cache: 'no-store' })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (j) {
            if (!j) return;
            if (!j.pending) {
              clearInterval(pollTimer);
              window.location.replace(window.location.pathname + window.location.hash);
            }
          })
          .catch(function () {});
      }, 3000);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
