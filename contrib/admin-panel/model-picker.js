// The half of the model picker that runs in the browser. model-picker.mjs draws the HTML on the server
// and says what each part is.
//
// One set of listeners on the document serves every picker on the page. Each picker keeps its own state,
// and its hidden field always holds the choice, so an ordinary form sends it.
//
// Names of models and everything else that comes from outside go in with textContent, never as HTML.
//
// A page that wants to know about a change listens for "model-picker:change" (it bubbles; detail is
// { name, value, chosen }).
(function () {
  'use strict';

  const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;      // MODEL_ID_RE on the server
  const states = new WeakMap();                              // the picker's element -> its state
  let opened = null;                                         // the picker whose list is open: one at most
  let drag = null;                                           // { root, from } while a chip is dragged

  const part = (root, name) => root.querySelector('[data-mp-' + name + ']');
  const rootOf = (node) => (node instanceof Element ? node.closest('[data-mp]') : null);
  const make = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };

  // ---- the state of one picker ----------------------------------------------------------------

  function start(root) {
    if (states.has(root)) return;
    let s;
    // Unreadable: the button stays off, and the form still sends what was saved.
    try { s = JSON.parse(part(root, 'data').textContent); } catch (e) { return; }
    s.byId = new Map(s.options.map((o) => [o.id, o]));
    s.extra = [];                                            // chosen models that the live list does not have
    s.savedValue = valueOf(s, s.saved);
    // The field, not `saved`: after "back" some browsers put the last choice into it again.
    s.chosen = idsIn(s, part(root, 'value').value);
    s.chosen.forEach((id) => entryOf(s, id));
    states.set(root, s);
    part(root, 'open').disabled = false;
    draw(root, s);
  }

  const valueOf = (s, ids) => (s.single ? ids[0] || '' : JSON.stringify(ids));

  function idsIn(s, value) {
    if (s.single) return value ? [value] : [];
    try { return [...new Set(JSON.parse(value).map(String))]; } catch (e) { return s.saved.slice(); }
  }

  function entryOf(s, id) {
    let e = s.byId.get(id);
    if (!e) {
      // A list that could not be read says nothing about this model.
      e = { id, label: id, group: s.read ? s.lost.group : 'Chosen', price: '', missing: s.read };
      s.byId.set(id, e);
      s.extra.push(e);
    }
    return e;
  }

  const nameOf = (s, id) => entryOf(s, id).label;

  // ---- changing the choice --------------------------------------------------------------------

  // Every change ends here. `words` says what happened, also to a screen reader.
  function choose(root, s, ids, words) {
    s.chosen = ids;
    part(root, 'value').value = valueOf(s, ids);
    draw(root, s);
    if (root === opened && s.listed !== s.extra.length) drawList(root, s);      // one that was added by hand
    say(root, words);
    root.dispatchEvent(new CustomEvent('model-picker:change', {
      bubbles: true, detail: { name: part(root, 'value').name, value: valueOf(s, ids), chosen: ids.slice() },
    }));
    return true;
  }

  function add(root, s, id) {
    if (s.single) {
      choose(root, s, id ? [id] : [], id ? nameOf(s, id) + ' is chosen.' : s.none);
      close(root, true);
      return true;
    }
    if (s.chosen.includes(id)) return refuse(root, nameOf(s, id) + ' is chosen already.');
    if (s.chosen.length >= s.max) return refuse(root, 'At most ' + s.max + ' models. Remove one first.');
    return choose(root, s, s.chosen.concat(id), nameOf(s, id) + ' is now number ' + (s.chosen.length + 1) + '.');
  }

  function remove(root, s, id) {
    if (!s.chosen.includes(id)) return false;
    if (s.chosen.length <= (s.single && s.none ? 0 : s.min)) {
      return refuse(root, s.min === 1 ? 'One model has to stay. Add another one first.' : 'At least ' + s.min + ' models have to stay.');
    }
    return choose(root, s, s.chosen.filter((x) => x !== id), nameOf(s, id) + ' is removed.');
  }

  function move(root, s, from, to) {
    if (from === to || !(from in s.chosen) || !(to in s.chosen)) return false;
    const ids = s.chosen.slice();
    const [id] = ids.splice(from, 1);
    ids.splice(to, 0, id);
    return choose(root, s, ids, nameOf(s, id) + ' is now number ' + (to + 1) + '.');
  }

  function addTyped(root, s) {
    const field = part(root, 'custom');
    const id = field.value.trim();
    if (!id) return refuse(root, 'Write the id of a model first.');
    if (!ID_RE.test(id)) return refuse(root, 'That is not a model id: letters, digits and . _ : / - only.');
    const e = s.byId.get(id);
    if (e && e.cannot && !s.chosen.includes(id)) return refuse(root, e.label + ' cannot be added: ' + e.cannot + '.');
    if (!add(root, s, id)) return false;
    field.value = '';
    if (entryOf(s, id).missing) say(root, id + ' is added. The live list does not have it: is it spelled right?');
    return true;
  }

  const refuse = (root, words) => { say(root, words, true); return false; };
  function say(root, words, bad) {
    const line = part(root, 'status');
    line.textContent = words || '';
    line.classList.toggle('bad', !!bad);
  }

  // ---- drawing --------------------------------------------------------------------------------

  function draw(root, s) {
    drawChips(root, s);
    drawRows(root, s);
    paint(root, s);
    const free = s.options.filter((o) => !o.down && !o.cannot).length;
    const list = s.read ? free + ' available' : 'the live list could not be read';
    part(root, 'opentext').textContent = s.single
      ? (s.chosen.length ? 'Choose another model (' : 'Choose a model (') + list + ')'
      : '+ Add or remove models (' + s.chosen.length + ' chosen, ' + list + ')';
    if (!s.single) part(root, 'count').textContent = s.chosen.length + ' chosen, at most ' + s.max;
    part(root, 'dirty').hidden = !s.mark || valueOf(s, s.chosen) === s.savedValue;
  }

  const BUTTONS = [
    ['first', '⇤', 'Make first', (i) => i > 0],
    ['left', '←', 'One place earlier', (i) => i > 0],
    ['right', '→', 'One place later', (i, n) => i < n - 1],
    ['remove', '✕', 'Remove', () => true],
  ];

  function drawChips(root, s) {
    const box = part(root, 'chips');
    box.textContent = '';
    const n = s.chosen.length;
    s.chosen.forEach((id, i) => {
      const e = entryOf(s, id);
      const chip = make('li', 'mp-chip' + (i === 0 && !s.single ? ' first' : '') + (e.missing || e.down ? ' warn' : ''));
      chip.dataset.mpChip = id;
      chip.draggable = n > 1;
      chip.title = (e.label === id ? id : e.label + ' (' + id + ')') + (e.price ? ', ' + e.price : '')
        + (s.single ? '' : '. Number ' + (i + 1) + '.') + (n > 1 ? ' Drag it to another place.' : '');
      if (!s.single) chip.append(make('span', 'mp-num', String(i + 1)));
      chip.append(make('span', 'mp-name', e.label));
      if (s.single && e.price) chip.append(make('span', 'mp-price', e.price));
      if (e.missing || e.down) chip.append(make('span', 'mp-tag', e.missing ? s.lost.tag : 'not available now'));
      for (const [act, sign, words, when] of BUTTONS) {
        // One model that may not be taken away, only replaced, has no buttons.
        if (s.single ? act !== 'remove' || !s.none : !when(i, n)) continue;
        const b = make('button', '', sign);
        b.type = 'button';
        b.dataset.mpAct = act;
        b.title = words;
        b.setAttribute('aria-label', words + ': ' + e.label);
        chip.append(b);
      }
      box.append(chip);
    });
    if (!n) box.append(make('li', 'muted small', (s.single && s.none) || 'None chosen.'));
  }

  function drawList(root, s) {
    const list = part(root, 'list');
    const at = list.scrollTop;
    const words = part(root, 'search').value.toLowerCase().split(/\s+/).filter(Boolean);
    const fits = (text) => words.every((w) => text.toLowerCase().includes(w));
    list.textContent = '';
    if (!s.read) list.append(make('p', 'warn small', 'The live list could not be read just now. Reload the page to try again.'));
    if (s.single && s.none && fits(s.none)) list.append(item(s, { id: '', label: s.none, price: '' }));

    // Models that need a look come first: chosen ones that the live list does not have.
    const groups = new Map();
    for (const e of s.extra.concat(s.options)) {
      if (!fits(e.id + ' ' + e.label + ' ' + e.group)) continue;
      if (!groups.has(e.group)) groups.set(e.group, []);
      groups.get(e.group).push(e);
    }
    // "Other" says nothing about a model: it comes last, and alone it needs no heading.
    for (const [group, entries] of [...groups].sort(([a], [b]) => (a === 'Other') - (b === 'Other'))) {
      if (group !== 'Other' || groups.size > 1) list.append(make('div', 'mp-group', group + ' (' + entries.length + ')'));
      entries.forEach((e) => list.append(item(s, e)));
    }
    if (!groups.size && s.options.length) list.append(make('p', 'muted small', 'No model fits this search.'));
    s.listed = s.extra.length;
    paint(root, s);
    list.scrollTop = at;
  }

  function item(s, e) {
    const row = make('label', 'mp-item');
    row.dataset.mpItem = e.id;
    const box = make('input');
    box.type = s.single ? 'radio' : 'checkbox';              // no name: the list itself is never sent
    box.value = e.id;
    box.dataset.mpBox = '';
    const text = make('span', 'mp-text', e.label);
    if (e.id && e.label !== e.id) text.append(' ', make('span', 'mp-id', e.id));
    row.append(box, make('span', 'mp-num'), text);
    if (e.price) row.append(make('span', 'mp-price', e.price));
    const tag = e.missing ? s.lost.tag : e.cannot || (e.down ? 'not available now' : '');
    if (tag) row.append(make('span', 'mp-tag', tag));
    return row;
  }

  // Ticks and numbers in the open list. The rows stay where they are, so the focus does too.
  function paint(root, s) {
    root.querySelectorAll('[data-mp-item]').forEach((row) => {
      const id = row.dataset.mpItem;
      const at = id ? s.chosen.indexOf(id) : s.chosen.length ? -1 : 0;
      const box = row.querySelector('[data-mp-box]');
      const num = row.querySelector('.mp-num');
      box.checked = at >= 0;
      box.disabled = at < 0 && !!(id && s.byId.get(id).cannot);
      row.classList.toggle('on', at >= 0);
      row.classList.toggle('off', box.disabled);
      num.hidden = at < 0 || s.single;
      num.textContent = at < 0 ? '' : String(at + 1);
    });
  }

  // The optional table under the picker: one row for every chosen model, in their order.
  function drawRows(root, s) {
    const body = part(root, 'rows');
    if (!body) return;
    const rows = new Map([...body.querySelectorAll('[data-mp-row]')].map((r) => [r.dataset.id, r]));
    s.chosen.forEach((id, i) => {
      let r = rows.get(id);
      if (!r) {
        r = part(root, 'rowtpl').content.querySelector('[data-mp-row]').cloneNode(true);
        r.dataset.id = id;
        r.querySelectorAll('[data-mp-rowid]').forEach((e) => { e.textContent = id; });
        r.querySelectorAll('[data-mp-rowval]').forEach((e) => { e.value = id; });
      }
      rows.delete(id);
      r.hidden = false;
      part(r, 'rownum').textContent = String(i + 1);
      body.append(r);
    });
    rows.forEach((r) => { r.hidden = true; });
    const none = part(root, 'norows');
    if (none) none.hidden = s.chosen.length > 0;
  }

  // ---- opening and closing the list -------------------------------------------------------------

  function open(root, s) {
    if (opened) close(opened);
    opened = root;
    const panel = part(root, 'panel');
    panel.hidden = false;
    part(root, 'open').setAttribute('aria-expanded', 'true');
    drawList(root, s);
    part(root, 'search').focus({ preventScroll: true });
    panel.scrollIntoView({ block: 'nearest' });
  }

  function close(root, focusBack) {
    if (opened === root) opened = null;
    part(root, 'panel').hidden = true;
    part(root, 'search').value = '';
    const button = part(root, 'open');
    button.setAttribute('aria-expanded', 'false');
    if (focusBack) button.focus();
  }

  // The list stays open while somebody works in it or with the chips above it, and closes for anything else.
  const inUse = (root, node) => part(root, 'chips').contains(node) || part(root, 'panel').contains(node) || part(root, 'open').contains(node);
  const closeUnlessUsed = (node) => { if (opened && !inUse(opened, node)) close(opened); };

  // After the chips are drawn again the focus goes to the same button of the same model, or the nearest one.
  function focusChip(root, at, act) {
    const chips = root.querySelectorAll('[data-mp-chip]');
    const chip = chips[Math.min(at, chips.length - 1)];
    const buttons = chip ? [...chip.querySelectorAll('[data-mp-act]')] : [];
    (buttons.find((b) => b.dataset.mpAct === act) || buttons[0] || part(root, 'open')).focus();
  }

  function press(root, s, button) {
    const id = button.closest('[data-mp-chip]').dataset.mpChip;
    const act = button.dataset.mpAct;
    const from = s.chosen.indexOf(id);
    if (act === 'remove') {
      if (remove(root, s, id)) focusChip(root, from, 'remove');
      return;
    }
    const to = act === 'first' ? 0 : from + (act === 'left' ? -1 : 1);
    if (move(root, s, from, to)) focusChip(root, to, act);
  }

  // ---- what the user does -------------------------------------------------------------------------

  document.addEventListener('click', (ev) => {
    // Asked first: a chip that is pressed is drawn again, and then it is no longer inside its picker.
    const root = rootOf(ev.target);
    closeUnlessUsed(ev.target);
    const s = root && states.get(root);
    if (!s) return;
    const button = ev.target.closest('button');
    if (button && button.hasAttribute('data-mp-open')) {
      if (opened === root) close(root); else open(root, s);
    } else if (button && button.hasAttribute('data-mp-add')) {
      addTyped(root, s);
    } else if (button && button.dataset.mpAct) {
      press(root, s, button);
    } else if (s.single && ev.target.matches('[data-mp-box]') && ev.target.value === (s.chosen[0] || '')) {
      close(root, true);                                     // the model that is chosen already: nothing changes
    }
  });

  document.addEventListener('change', (ev) => {
    const root = rootOf(ev.target);
    const s = root && states.get(root);
    if (!s || !ev.target.matches('[data-mp-box]')) return;
    if (s.single || ev.target.checked) add(root, s, ev.target.value);
    else remove(root, s, ev.target.value);
    paint(root, s);                                          // a refused change puts the tick back
  });

  document.addEventListener('input', (ev) => {
    const root = rootOf(ev.target);
    if (root && states.has(root) && ev.target.matches('[data-mp-search]')) {
      part(root, 'list').scrollTop = 0;
      drawList(root, states.get(root));
    }
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.isComposing) return;
    if (ev.key === 'Escape' && opened) {
      ev.preventDefault();
      close(opened, true);
      return;
    }
    const root = rootOf(ev.target);
    const s = root && states.get(root);
    if (!s) return;
    const here = ev.target;
    if (here.matches('[data-mp-custom]')) {
      if (ev.key === 'Enter') { ev.preventDefault(); addTyped(root, s); }
      return;
    }
    if (!here.matches('[data-mp-search],[data-mp-box]')) return;
    // Enter would send the whole form: in the search it goes to the first model, on a model it ticks it.
    const boxes = [...root.querySelectorAll('[data-mp-box]')].filter((b) => !b.disabled);
    const at = boxes.indexOf(here);
    let to = null;
    if (ev.key === 'Enter' && at >= 0) { ev.preventDefault(); here.click(); return; }
    if (ev.key === 'Enter' || ev.key === 'ArrowDown') to = at + 1;
    else if (ev.key === 'ArrowUp') to = at - 1;
    else if (ev.key === 'Home' && at >= 0) to = 0;
    else if (ev.key === 'End' && at >= 0) to = boxes.length - 1;
    if (to === null) return;
    ev.preventDefault();
    if (to < 0) part(root, 'search').focus();
    else if (boxes[to]) boxes[to].focus();
  });

  // Leaving the list with the Tab key closes it, like a click outside does.
  document.addEventListener('focusin', (ev) => closeUnlessUsed(ev.target));

  // ---- drag and drop ------------------------------------------------------------------------------

  const chipOf = (node) => (node instanceof Element ? node.closest('[data-mp-chip]') : null);
  const unmark = (cls) => document.querySelectorAll('.mp-chip.' + cls).forEach((c) => c.classList.remove(cls));

  document.addEventListener('dragstart', (ev) => {
    const chip = chipOf(ev.target);
    const root = rootOf(ev.target);
    if (!chip || !states.has(root)) return;
    drag = { root, from: states.get(root).chosen.indexOf(chip.dataset.mpChip) };
    chip.classList.add('dragging');
    ev.dataTransfer.effectAllowed = 'move';
    ev.dataTransfer.setData('text/plain', chip.dataset.mpChip);
  });
  document.addEventListener('dragover', (ev) => {
    if (!drag) return;
    unmark('drag-over');
    const chip = chipOf(ev.target);
    if (!chip || rootOf(chip) !== drag.root) return;         // a chip belongs to its own picker only
    ev.preventDefault();
    ev.dataTransfer.dropEffect = 'move';
    chip.classList.add('drag-over');
  });
  document.addEventListener('drop', (ev) => {
    const chip = chipOf(ev.target);
    if (!drag || !chip || rootOf(chip) !== drag.root) return;
    ev.preventDefault();
    const { root, from } = drag;
    const s = states.get(root);
    endDrag();
    move(root, s, from, s.chosen.indexOf(chip.dataset.mpChip));
  });
  function endDrag() { drag = null; unmark('dragging'); unmark('drag-over'); }
  document.addEventListener('dragend', endDrag);

  const startAll = () => document.querySelectorAll('[data-mp]').forEach(start);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startAll);
  else startAll();
})();
