(() => {
  const form = document.getElementById('contactForm');
  const banner = document.getElementById('statusBanner');
  const btn = document.getElementById('submitBtn');
  const msgEl = document.getElementById('message');
  const countEl = document.getElementById('charCount');
  const topicEl = document.getElementById('topic');

  function showBanner(kind, text) {
    banner.className = `banner show ${kind}`;
    banner.textContent = text;
    banner.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  // Handle non-JS redirect params (?sent=1&id=... or ?err=...) and ?topic=...
  const qs = new URLSearchParams(window.location.search);
  const preTopic = qs.get('topic');
  if (preTopic && topicEl && [...topicEl.options].some((o) => o.value === preTopic)) {
    topicEl.value = preTopic;
  }
  if (qs.get('sent') === '1') {
    const id = qs.get('id');
    showBanner('ok', id
      ? `Message sent to the PCoin team (reference ${id}). We will follow up via the contact you provided.`
      : 'Message sent to the PCoin team.');
  } else if (qs.get('err')) {
    showBanner('err', qs.get('err'));
  }

  if (msgEl && countEl) {
    const updateCount = () => {
      countEl.textContent = `${msgEl.value.length} / 3000`;
    };
    msgEl.addEventListener('input', updateCount);
    updateCount();
  }

  let challengePromise = null;
  let challengeData = null;

  async function sha256Hex(str) {
    const bytes = new TextEncoder().encode(str);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  async function solvePow(token, difficulty) {
    const prefix = '0'.repeat(difficulty || 3);
    for (let i = 0; i < 200000; i++) {
      const proof = String(i);
      const h = await sha256Hex(`${token}:${proof}`);
      if (h.startsWith(prefix)) return proof;
      if (i % 500 === 499) {
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    throw new Error('Could not complete security verification');
  }

  function loadChallenge() {
    challengeData = null;
    const fetchedAt = Date.now();
    challengePromise = (async () => {
      const res = await fetch('/api/contact/challenge', {
        headers: { Accept: 'application/json' },
        cache: 'no-store',
      });
      const j = await res.json();
      if (!res.ok || !j.ok || !j.token) {
        throw new Error('Challenge fetch failed');
      }
      const proof = await solvePow(j.token, j.difficulty || 3);
      challengeData = { token: j.token, proof, fetchedAt };
      return challengeData;
    })();
    return challengePromise;
  }

  if (form && window.crypto?.subtle) {
    loadChallenge().catch(() => {});
  }

  if (!form) return;

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    banner.className = 'banner';

    const name = form.name.value.trim();
    const replyTo = form.reply_to.value.trim();
    const message = form.message.value.trim();

    if (!name) {
      showBanner('err', 'Please enter your name or handle.');
      form.name.focus();
      return;
    }
    if (replyTo.length < 2) {
      showBanner('err', 'Please enter an email address or Telegram/Discord handle so we can reply.');
      form.reply_to.focus();
      return;
    }
    if (message.length < 10) {
      showBanner('err', 'Please enter a message of at least 10 characters.');
      form.message.focus();
      return;
    }

    btn.disabled = true;
    const origText = btn.textContent;
    btn.textContent = 'Verifying...';
    try {
      const ch = challengeData || await (challengePromise || loadChallenge());
      const elapsed = Date.now() - ch.fetchedAt;
      if (elapsed < 3200) {
        await new Promise((r) => setTimeout(r, 3200 - elapsed));
      }

      btn.textContent = 'Sending...';
      const payload = {
        topic: form.topic.value,
        name,
        reply_to: replyTo,
        message,
        website: form.website.value,
        company: form.company ? form.company.value : '',
        form_token: ch.token,
        form_proof: ch.proof,
      };

      const res = await fetch('/api/contact', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Requested-With': 'fetch',
        },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        form.reset();
        if (countEl) countEl.textContent = '0 / 3000';
        showBanner('ok', data.id && data.id !== 'ok'
          ? `Message sent to the PCoin team (reference ${data.id}). We will follow up via the contact you provided.`
          : 'Message sent to the PCoin team.');
      } else {
        showBanner('err', data.error || 'Could not send message. Please try again or email pcoin@pc.am.');
      }
    } catch {
      showBanner('err', 'Network error while sending. Please try again or email pcoin@pc.am.');
    } finally {
      btn.disabled = false;
      btn.textContent = origText;
      if (window.crypto?.subtle) {
        loadChallenge().catch(() => {});
      }
    }
  });
})();
