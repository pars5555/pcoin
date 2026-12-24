// Forms with changes that are not saved yet: say so next to their Save button, and ask before another button
// or a link on the page would lose them.
//
//   <form data-unsaved="the settings">     a form to watch; the words name it in the question
//   data-unsaved-now                       on the form: what stands in it is not saved (a save that was refused)
//   <span data-unsaved-mark hidden>        in the form: visible while it has changes
//
// window.unsavedForms() gives the forms with changes, for a script that wants to load the page again.
// The question itself is asked by confirm-modal.mjs. Without this script the forms work as before.
(function () {
  'use strict';

  const all = (sel, root) => [...(root || document).querySelectorAll(sel)];
  const forms = all('form[data-unsaved]');
  const textOf = (form) => new URLSearchParams(new FormData(form)).toString();
  const saved = new Map(forms.map((f) => [f, textOf(f)]));
  const changed = (f) => f.hasAttribute('data-unsaved-now') || textOf(f) !== saved.get(f);
  const question = new Map(all('form').map((f) => [f, f.getAttribute('data-confirm') || '']));
  const names = (list) => list.map((f) => f.dataset.unsaved).join(' and ');

  function look() {
    const open = forms.filter(changed);
    for (const f of forms) all('[data-unsaved-mark]', f).forEach((e) => { e.hidden = !open.includes(f); });
    // confirm-modal.mjs asks what stands in data-confirm. Sending one form drops what was typed in another.
    for (const [f, own] of question) {
      const lost = open.filter((x) => x !== f);
      const ask = [lost.length ? 'You changed ' + names(lost) + ' and did not save it. If you go on, that change is lost.' : '', own]
        .filter(Boolean).join('\n\n');
      if (ask) f.setAttribute('data-confirm', ask); else f.removeAttribute('data-confirm');
    }
    return open;
  }
  window.unsavedForms = look;

  let timer = 0;
  const lookSoon = () => { clearTimeout(timer); timer = setTimeout(look, 150); };     // a text can be long
  document.addEventListener('input', lookSoon);
  document.addEventListener('change', lookSoon);
  document.addEventListener('model-picker:change', look);
  // What is sent now is judged by what stands in the forms now, not 150 ms ago.
  window.addEventListener('submit', look, true);

  document.addEventListener('click', (ev) => {
    const a = ev.target instanceof Element ? ev.target.closest('a[href]') : null;
    if (!a || ev.defaultPrevented || ev.button || ev.ctrlKey || ev.metaKey || ev.shiftKey || a.target === '_blank') return;
    if (a.getAttribute('href').startsWith('#') || !window.pcoinConfirm) return;
    const open = look();
    if (!open.length) return;
    ev.preventDefault();
    window.pcoinConfirm('You changed ' + names(open) + ' and did not save it. Leave this page anyway?', { ok: 'Leave' })
      .then((yes) => { if (yes) window.location.href = a.href; });
  });

  look();
})();
