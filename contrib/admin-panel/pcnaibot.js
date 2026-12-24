// The browser half of /pcnaibot/studio (pcnaibot.mjs): how long a video may be, and in which resolutions,
// depends on the model. Another model in the picker changes both fields; without that the bot refuses to
// save a model together with a resolution it does not have.
(function () {
  'use strict';

  const data = document.querySelector('[data-video-lengths]');
  if (!data) return;
  const models = JSON.parse(data.textContent);
  const res = document.querySelector('[data-video-res]');
  const seconds = document.querySelector('[data-video-seconds]');

  document.addEventListener('model-picker:change', (ev) => {
    const m = ev.detail.name === 'videoModel' && Object.hasOwn(models, ev.detail.value) ? models[ev.detail.value] : null;
    if (!m) return;                                          // not on sale: nothing is known about it
    const before = res.value;
    res.replaceChildren(...m.resolutions.map(([id, text]) => new Option(text, id, false, id === before)));
    seconds.min = m.min;
    seconds.max = m.max;
    seconds.value = Math.min(m.max, Math.max(m.min, Number(seconds.value) || m.min));
    document.querySelector('[data-video-range]').textContent = 'This model makes ' + m.min + ' to ' + m.max + ' seconds.';
  });
})();
