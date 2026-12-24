// /pcnaibot — @PcoinAiBot, an AI chat that also makes and changes pictures and videos: its users and
// money, and every setting of its chat, its builder and its payments (owner, 2026-09-26: "separate
// subsections for the chat agent prompt and every configuration ... similar to webcrafter ...
// everything in admin").
//
//   /pcnaibot           Overview & users   — totals, credit a balance, a user's history
//   /pcnaibot/chat      Chat agent         — the free model + fallbacks and the paid models (tested live
//                                            when added), instructions, limits, preview
//   /pcnaibot/studio    Pictures & video   — models, video length/resolution, margin, cards, jobs
//   /pcnaibot/payments  Payments & Stars   — Stars packages, Telegram's books, refunds, support text
//   /pcnaibot/gifts     Gifts & invites    — the welcome gift, the invite reward, every invite
//
// The bot owns its database; this page reads and writes it only through the bot's own loopback
// admin API (contrib/pcnaibot/lib/admin-api.mjs). upstream.json:
// "pcnaibot": { "url": "http://127.0.0.1:8797", "token": … }.
//
// MONEY TAKES THE AUTHENTICATOR CODE (the panel's one gate, auth.mjs: a code works once): a credit
// creates money the bot will spend at our cost; a refund gives Stars back; the gift and invite amounts
// decide how much free money every new user and every inviter gets; the Stars packages decide how many
// dollars a Star buys, so a wrong one sells $100 for one Star. Other settings do not move money, and the
// bot itself refuses a model OonaCode does not serve and tests a new chat model before accepting it.
import { randomBytes } from 'node:crypto';
import { esc, card, note, tbl, tiles, failed, DASH } from './ui.mjs';
import { AI_PAGE_CSS, safeJsonScript, MODEL_ID_RE } from './ai.mjs';

const usd = (micro, dp = 2) => (typeof micro === 'number' && isFinite(micro))
  ? '$' + (micro / 1e6).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp }) : DASH;
const at = (s) => s ? esc(new Date(s * 1000).toISOString().replace('T', ' ').slice(0, 16)) : DASH;
// A small price the way the bot shows it to users (lib/chat-models.mjs smallMoney): at most four
// decimals, no zeros after the second, rounded UP: nobody pays more than they were shown.
const smallUsd = (micro) => {
  if (!(typeof micro === 'number' && isFinite(micro))) return DASH;
  if (micro > 0 && micro < 100) return '&lt;$0.0001';
  const [whole, frac] = (Math.ceil(micro / 100) / 1e4).toFixed(4).split('.');
  return `$${Number(whole).toLocaleString('en-US')}.${frac.replace(/0+$/, '').padEnd(2, '0')}`;
};
const opt = (v, cur, text) => `<option value="${esc(v)}"${String(v) === String(cur) ? ' selected' : ''}>${esc(text)}</option>`;

// The choices of a select, with the saved one kept in the list when it is not on sale right now.
// Without that the browser shows the first choice instead, and the next Save changes the model.
const options = (list, cur, text) => (cur && !list.some((m) => m.id === cur) ? opt(cur, cur, `${cur} — not on sale right now`) : '')
  + list.map((m) => opt(m.id, cur, text(m))).join('');

async function call(creds, path, body = null, timeoutMs = 15000) {
  const c = (creds && creds.pcnaibot) || {};
  if (!c.url || !c.token) return { ok: false, error: 'no "pcnaibot" url/token in upstream.json' };
  try {
    const res = await fetch(c.url + path, {
      method: body ? 'POST' : 'GET',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${c.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const j = await res.json().catch(() => null);
    if (!j) return { ok: false, error: `unreadable reply (HTTP ${res.status})` };
    if (!res.ok) return { ok: false, error: j.error || `HTTP ${res.status}` };
    return { ok: true, data: j };
  } catch (e) {
    return { ok: false, error: e.name === 'TimeoutError' ? `the bot did not answer in ${timeoutMs / 1000} s` : e.message };
  }
}

// The sub-pages, as tabs across the top of each (the sidebar lists them too).
export const PCNAIBOT_SECTIONS = [
  ['', 'Overview & users'], ['chat', 'Chat agent'], ['studio', 'Pictures & video'], ['payments', 'Payments & Stars'],
  ['gifts', 'Gifts & invites'],
];
const tabsBar = (base, section) => `<div class="xtabs sub" style="margin-bottom:12px">${PCNAIBOT_SECTIONS.map(([slug, label]) =>
  `<a href="${base}/pcnaibot${slug ? '/' + slug : ''}" style="margin-right:14px;${slug === section ? 'font-weight:600' : ''}">${esc(label)}</a>`).join('')}</div>`;

const flashOf = (result) => (result && result.flash
  ? `<div class="card" style="border-left:3px solid ${result.bad ? 'var(--red)' : 'var(--green)'}"><p class="${result.bad ? 'bad' : 'ok'}">${esc(result.flash)}</p></div>` : '');

export async function fetchLiveOonaChatModels(creds) {
  const r = await call(creds, '/admin/chat-models', null, 8000);
  if (!r.ok || !r.data) return null;
  return r.data;
}

// ---- actions --------------------------------------------------------------------------------

async function saveSettings(creds, body, what) {
  // Newly added chat models are tested live by the bot (parallel, 5-25 s), hence the longer wait.
  const r = await call(creds, '/admin/settings', body, 120000);
  if (!r.ok) return { bad: true, flash: `${what} not saved: ${r.error}.` };
  return { flash: `${what} saved.` };
}

function parseChatModelsFromForm(form) {
  let raw = [];
  // Without JavaScript the text field is what the admin typed; the hidden list is what was saved before.
  const mj = form.has('models_text') ? '' : String(form.get('models_json') || '').trim();
  if (mj) {
    try {
      const parsed = JSON.parse(mj);
      if (Array.isArray(parsed)) raw = parsed;
      else return { ok: false, error: 'Malformed models_json payload' };
    } catch {
      return { ok: false, error: 'Malformed models_json payload' };
    }
  } else {
    const plain = String(form.get('models_text') || '').trim();
    if (plain) {
      raw = plain.split(/[\s,]+/);
    } else {
      const m1 = String(form.get('chatModel') || '').trim();
      const m2 = String(form.get('chatModelFallback') || '').trim();
      if (m1) raw.push(m1);
      if (m2) raw.push(m2);
    }
  }
  const models = [];
  for (const item of raw) {
    const id = String(item || '').trim();
    if (!id) continue;
    if (!MODEL_ID_RE.test(id)) return { ok: false, error: `Invalid model ID "${id.slice(0, 40)}"` };
    if (!models.includes(id) && models.length < 9) models.push(id);
  }
  if (!models.length) return { ok: false, error: 'Select at least 1 primary model' };
  return { ok: true, models };
}

// The paid models a user may choose, in the order of the bot's menu. Empty is allowed: then there is
// only the free one. The bot checks the rest (served, has a price, not the free model).
function parsePaidModelsFromForm(form) {
  let raw;
  // The text field exists only in a browser without JavaScript (<noscript>), where the hidden list
  // still holds what was saved before.
  if (form.has('paid_text')) {
    raw = String(form.get('paid_text')).split(/[\s,]+/);
  } else {
    try { raw = JSON.parse(String(form.get('paid_json') || '')); } catch { raw = null; }
    if (!Array.isArray(raw)) return { ok: false, error: 'the list of paid models could not be read' };
  }
  const models = [...new Set(raw.map((x) => String(x ?? '').trim()).filter(Boolean))];
  const wrong = models.find((id) => !MODEL_ID_RE.test(id));
  if (wrong) return { ok: false, error: `Invalid model ID "${wrong.slice(0, 40)}"` };
  if (models.length > MAX_PAID) return { ok: false, error: `at most ${MAX_PAID} paid models` };
  return { ok: true, models };
}

export async function pcnaibotAction(form, { verifyCode, creds }) {
  const kind = String(form.get('form') || 'credit');
  const g = (k) => String(form.get(k) ?? '');

  if (kind === 'chat') {
    const parsedModels = parseChatModelsFromForm(form);
    if (!parsedModels.ok) return { bad: true, flash: `Chat agent settings not saved: ${parsedModels.error}.` };
    const body = {
      chatModels: parsedModels.models,
      chatModel: parsedModels.models[0],
      chatModelFallback: parsedModels.models[1] || '',
      chatPerHour: g('chatPerHour'), chatDailyBudget: g('chatDailyBudget'),
      chatMaxChars: g('chatMaxChars'), historyMax: g('historyMax'),
    };
    // Like the instructions, the paid list travels only with its own form.
    if (form.has('paid_json') || form.has('paid_text')) {
      const paid = parsePaidModelsFromForm(form);
      if (!paid.ok) return { bad: true, flash: `Chat agent settings not saved: ${paid.error}.` };
      body.userChatModels = paid.models;
    }
    // The instructions travel only with their own form; the model form leaves them alone.
    if (form.get('resetPrompt')) body.chatPromptReset = true;
    else if (form.has('chatPrompt')) body.chatPrompt = g('chatPrompt').replace(/\r\n/g, '\n');
    return saveSettings(creds, body, form.get('resetPrompt') ? 'The instructions were reset to the built-in ones and the chat settings' : 'Chat agent settings');
  }
  if (kind === 'studio') {
    return saveSettings(creds, {
      pictureModel: g('pictureModel'), videoModel: g('videoModel'), videoSeconds: g('videoSeconds'),
      videoResolution: g('videoResolution'), videoEditModel: g('videoEditModel'), margin: g('margin'), cardTtlHours: g('cardTtlHours'),
    }, 'Pictures & video settings');
  }
  if (kind === 'payments') {
    const c = verifyCode(form.get('code'));
    if (!c.ok) return { bad: true, flash: `${c.why} Nothing was changed.` };
    const pk = [];
    for (let i = 0; i < 8; i++) {
      const u = g(`pkg_usd_${i}`).trim().replace(',', '.'), s = g(`pkg_stars_${i}`).trim();
      if (u === '' && s === '') continue;
      pk.push({ usd: Number(u), stars: Number(s) });
    }
    return saveSettings(creds, { starsEnabled: g('starsEnabled') === 'on', starsPackages: pk, paySupportText: g('paySupportText').replace(/\r\n/g, '\n') }, 'Payment settings');
  }
  if (kind === 'gifts') {
    // Free money: the same authenticator gate as a hand credit.
    const c = verifyCode(form.get('code'));
    if (!c.ok) return { bad: true, flash: `${c.why} Nothing was changed.` };
    const dollars = (k) => g(k).trim().replace(',', '.');
    return saveSettings(creds, {
      giftEnabled: g('giftEnabled') === 'on', giftUsd: dollars('giftUsd'), giftDailyCapUsd: dollars('giftDailyCapUsd'),
      invitesEnabled: g('invitesEnabled') === 'on', inviteRewardUsd: dollars('inviteRewardUsd'), inviteMinTopupUsd: dollars('inviteMinTopupUsd'),
    }, 'Gift and invite settings');
  }
  if (kind === 'test-chat') {
    const model = g('model').trim();
    if (!model || !MODEL_ID_RE.test(model)) return { bad: true, flash: 'Enter a valid model ID to test.' };
    const r = await call(creds, '/admin/test-chat', { model }, 60000);
    if (!r.ok) return { bad: true, flash: `Test failed: ${r.error}.` };
    return r.data.ok === true ? { flash: `${model} answered with a tool call — it can chat and propose pictures and videos.` }
      : { bad: true, flash: `${model} did not propose anything (${r.data.why || 'no tool call'}).` };
  }
  if (kind === 'refund') {
    const c = verifyCode(form.get('code'));
    if (!c.ok) return { bad: true, flash: `${c.why} Nothing was refunded.` };
    const r = await call(creds, '/admin/stars/refund', {
      payment_id: Number(g('payment_id')), note: g('note').slice(0, 200), clawback: g('clawback') === 'on',
    }, 30000);
    if (!r.ok) return { bad: true, flash: `Not refunded: ${r.error}` };
    return { flash: `Refunded ${r.data.stars} ⭐ to ${r.data.chatId}; ${usd(r.data.micro)} was taken off their balance, and they were told.`
      + (r.data.clawback ? ` The invite reward of ${usd(r.data.clawback.micro)} was taken back from ${r.data.clawback.inviter}.` : '') };
  }

  // A hand credit.
  const chatId = g('chat_id').trim();
  const raw = g('usd').trim().replace(',', '.');
  const noteText = g('note').trim().slice(0, 200);
  if (!/^-?\d+$/.test(chatId)) return { bad: true, flash: 'Pick a user.' };
  if (!/^\d+(\.\d{1,2})?$/.test(raw) || !(Number(raw) > 0)) return { bad: true, flash: 'Amount must be a positive number of dollars, at most 2 decimals.' };
  if (Number(raw) > 1000) return { bad: true, flash: 'One credit is at most $1,000. Do it in parts if you mean more.' };
  if (!noteText) return { bad: true, flash: 'Say what the credit is for.' };
  const c = verifyCode(form.get('code'));
  if (!c.ok) return { bad: true, flash: `${c.why} Nothing was credited.` };
  const [whole, frac = ''] = raw.split('.');
  const micro = String(BigInt(whole) * 1000000n + BigInt((frac + '000000').slice(0, 6)));
  const r = await call(creds, '/admin/credit', {
    chat_id: Number(chatId), micro_usd: micro, note: noteText, request_id: g('request_id'),
  });
  if (!r.ok) return { bad: true, flash: `Not credited: ${r.error}.` };
  const d = r.data;
  return d.duplicate
    ? { flash: `That form was already submitted; nothing more was credited. Balance of ${d.chatId} is ${usd(d.balance, 4)}.` }
    : { flash: `Credited ${usd(d.microUsd)} to ${d.chatId}. Their balance is now ${usd(d.balance, 4)}.` };
}

// ---- pages ----------------------------------------------------------------------------------

export async function pcnaibotPage({ base, creds, result = null, chat = null, section = '', query = null }) {
  const head = flashOf(result) + tabsBar(base, section);
  if (section === 'chat') return head + await chatPage({ base, creds, query });
  if (section === 'studio') return head + await studioPage({ base, creds });
  if (section === 'payments') return head + await paymentsPage({ base, creds });
  if (section === 'gifts') return head + await giftsPage({ base, creds });
  return head + await overviewPage({ base, creds, chat });
}

async function overviewPage({ base, creds, chat }) {
  const [r, st] = await Promise.all([call(creds, '/admin/users'), call(creds, '/admin/settings')]);
  if (!r.ok) return failed('@PcoinAiBot users', r.error);
  const users = r.data.users || [];
  const sum = (k) => users.reduce((s, u) => s + (u[k] || 0), 0);
  const label = (u) => u.name ? `${esc(u.name)} <span class="muted">${esc(u.chat_id)}</span>` : `<code>${esc(u.chat_id)}</code>`;
  const x = st.ok ? st.data.stats : null;
  const s = st.ok ? st.data.settings : null;

  const rows = users.map((u) => [
    label(u) + (u.invited_by ? `<br><span class="muted">invited by <code>${esc(u.invited_by)}</code></span>` : ''),
    `<b>${usd(u.balance_micro_usd, 4)}</b>` + (u.reserved_micro_usd ? ` <span class="muted">(+${usd(u.reserved_micro_usd, 4)} being made)</span>` : ''),
    usd(u.spent_micro_usd, 4), usd(u.deposited_micro_usd), usd(u.stars_micro_usd), usd(u.credited_micro_usd),
    usd(u.gift_micro_usd), usd(u.referral_micro_usd), esc(u.lang || DASH),
    esc(u.turns), at(u.last_turn_at), at(u.created_at),
    `<a href="${base}/pcnaibot?chat=${encodeURIComponent(u.chat_id)}">history</a>`,
  ]);

  let history = '';
  if (chat !== null) {
    const h = await call(creds, `/admin/ledger?chat_id=${encodeURIComponent(chat)}`);
    const who = users.find((u) => String(u.chat_id) === String(chat));
    history = h.ok
      ? card(`History — ${who && who.name ? who.name : chat}`, tbl(['When (UTC)', 'Kind', 'Amount', 'Note'],
          (h.data.ledger || []).map((l) => [at(l.created_at), esc(l.kind),
            `<span class="${l.delta_micro_usd < 0 ? 'bad' : 'ok'}">${l.delta_micro_usd < 0 ? '−' : '+'}${usd(Math.abs(l.delta_micro_usd), 4)}</span>`,
            esc(l.note || '')]), 'No ledger rows yet.'))
      : failed('that user\'s history', h.error);
  }

  const options = users.map((u) => `<option value="${esc(u.chat_id)}"${String(u.chat_id) === String(chat) ? ' selected' : ''}>`
    + `${esc(u.name || u.chat_id)} — ${esc(u.chat_id)} (${usd(u.balance_micro_usd)})</option>`).join('');

  return tiles([
      ['Users', esc(users.length)],
      ['Balances held', usd(sum('balance_micro_usd'))],
      ['Spent, all time', usd(sum('spent_micro_usd'))],
      ['Deposited, all time', usd(sum('deposited_micro_usd'))],
      ['of it by ⭐ Stars', usd(sum('stars_micro_usd'))],
      ['Credited by hand', usd(sum('credited_micro_usd'))],
      ['🎁 Welcome gifts', usd(sum('gift_micro_usd'))],
      ['🤝 Invite rewards', usd(sum('referral_micro_usd'))],
    ])
    + (x ? tiles([
      ['Pictures, 24 h', esc(x.picturesDay)], ['Videos, 24 h', esc(x.videosDay)], ['Cards, 24 h', esc(x.cardsDay)],
      ['Being made now', esc(x.running)], ['Failed, 24 h', esc(x.failedDay)], ['Spent, 24 h', usd(x.spentDay)],
      ['Free chat today', `${esc(x.chatToday)} / ${esc(s.chatDailyBudget)}`],
      ['Paid answers, 24 h', esc(x.paidChatDay ?? '—')], ['Paid for answers, 24 h', usd(x.paidChatMicroDay, 4)],
    ]) : failed('the studio figures', st.error))
    + card('Credit a balance', users.length ? `
      <form method="POST" action="${base}/pcnaibot" class="inline" autocomplete="off">
        <input type="hidden" name="form" value="credit">
        <input type="hidden" name="request_id" value="${randomBytes(12).toString('hex')}">
        <select name="chat_id" required><option value="">user…</option>${options}</select>
        <label class="muted">$ <input name="usd" type="text" inputmode="decimal" placeholder="100" style="width:7em" required></label>
        <input name="note" type="text" placeholder="what it is for" maxlength="200" required>
        <input name="code" type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" placeholder="authenticator" style="width:9em" required>
        <button type="submit">Credit</button>
      </form>` + note('Adds to the user\'s balance as an <code>adjust</code> ledger row, marked as an owner credit and not a deposit. '
        + 'They can spend it at once: on pictures, videos and paid chat models. At most $1,000 per credit. '
        + 'For a wPCN payment that waits for you, put its whole transaction hash in the note: the bot then tells the customer and marks the payment as used. '
        + 'A user appears here after they first message the bot.')
      : note('No users yet. A user appears here after they first message the bot.'))
    + history
    + card('Users', tbl(['User', 'Balance', 'Spent', 'Deposited', '⭐ Stars', 'Credited', '🎁 Gift', '🤝 Invites', 'Lang', 'Times charged', 'Last charge (UTC)', 'Joined (UTC)', ''],
        rows, 'No users yet.'));
}

async function giftsPage({ base, creds }) {
  const [st, rf, us] = await Promise.all([call(creds, '/admin/settings'), call(creds, '/admin/referrals'), call(creds, '/admin/users')]);
  if (!st.ok) return failed('the gift and invite settings', st.error);
  const s = st.data.settings;
  const users = us.ok ? us.data.users || [] : [];
  const sum = (k) => users.reduce((a, u) => a + (u[k] || 0), 0);
  const refs = rf.ok ? rf.data.referrals || [] : [];
  const nm = rf.ok ? rf.data.names || {} : {};
  const who = (id) => (nm[id] ? `${esc(nm[id])} <span class="muted">${esc(id)}</span>` : `<code>${esc(id)}</code>`);
  const counts = refs.reduce((a, r) => { a[r.status] = (a[r.status] || 0) + 1; return a; }, {});

  return tiles([
      ['🎁 Gifts given', usd(sum('gift_micro_usd'))],
      ['🎁 Given today (UTC)', `${usd(st.data.stats?.giftsTodayMicro ?? 0)}${s.giftDailyCapUsd > 0 ? ` of $${esc(s.giftDailyCapUsd)}` : ''}`],
      ['🤝 Rewards paid', usd(sum('referral_micro_usd'))],
      ['Invites waiting', esc(counts.pending || 0)],
      ['Invites paid', esc(counts.rewarded || 0)],
      ['Void', esc(counts.void || 0)],
    ])
    + card('Welcome gift and invite reward', `
      <form method="POST" action="${base}/pcnaibot/gifts" autocomplete="off">
        <input type="hidden" name="form" value="gifts">
        <p><label><input type="checkbox" name="giftEnabled"${s.giftEnabled ? ' checked' : ''}> Give every new user a welcome gift of</label>
          <label>$ <input name="giftUsd" type="text" inputmode="decimal" value="${esc(s.giftUsd)}" style="width:6em"></label>
          <label>— at most $ <input name="giftDailyCapUsd" type="text" inputmode="decimal" value="${esc(s.giftDailyCapUsd ?? 0)}" style="width:6em"> a day in total (0 = no cap)</label></p>
        <p><label><input type="checkbox" name="invitesEnabled"${s.invitesEnabled ? ' checked' : ''}> Pay an inviter</label>
          <label>$ <input name="inviteRewardUsd" type="text" inputmode="decimal" value="${esc(s.inviteRewardUsd)}" style="width:6em"></label>
          <label>when the person they invited makes their first video after topping up at least
            $ <input name="inviteMinTopupUsd" type="text" inputmode="decimal" value="${esc(s.inviteMinTopupUsd)}" style="width:6em"></label></p>
        <p><input name="code" type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" placeholder="authenticator" style="width:9em" required>
          <button type="submit">Save</button></p>
      </form>`
    + note('The gift is a <code>gift</code> ledger row, given once per Telegram account when it first messages the bot — never again, even if the account comes back. '
      + 'The invite reward is a <code>referral</code> row for the inviter, paid once per invited person, only for a person new to the bot, never for yourself. '
      + '"Topped up" counts Stars, PCN and wPCN deposits minus Stars refunds — never the gift — so an account living on its gift cannot pay its inviter. '
      + 'Set the top-up to $0 to pay on the first video alone. '
      + 'The daily cap counts gifts given since 00:00 UTC; an account opened after it is reached gets no gift, ever, and you are told once that day. '
      + 'Invite rewards have no cap. A Stars refund that would undo the top-up an invite reward was paid for is refused unless you take the reward back. '
      + 'At most $20 for a gift or a reward, $10,000 for the daily cap and $1,000 for the top-up.'))
    + card('Invites', rf.ok ? tbl(['#', 'Inviter', 'Invited', 'State', 'Paid', 'Joined (UTC)', 'Paid (UTC)'],
        refs.map((r) => [esc(r.id), who(r.referrer_chat_id), who(r.referred_chat_id),
          r.status === 'rewarded' ? '<span class="ok">paid</span>' : r.status === 'void' ? `<span class="muted">void — ${esc(r.void_reason || '')}</span>` : 'waiting',
          r.reward_micro_usd ? usd(r.reward_micro_usd) : DASH, at(r.created_at), at(r.rewarded_at)]), 'No invites yet.')
      : failed('the invites', rf.error));
}

function healthLine(h, model) {
  if (!h || h.model !== model) return '<span class="muted">not checked yet</span>';
  const when = `<span class="muted">(checked ${at(h.at)} UTC)</span>`;
  // ok, and yet a reason: this one failed and a fallback answers in its place.
  if (h.ok === true && h.why) return `<span class="warn">${esc(h.why)}</span> ${when}`;
  if (h.ok === true) return `<span class="ok">answers with a tool call</span> ${when}`;
  if (h.ok === false) return `<span class="bad">FAILING: ${esc(h.why || '')}</span>`;
  return `<span class="muted">unchecked: ${esc(h.why || '')}</span>`;
}

async function chatPage({ base, creds, query }) {
  // Always fetch fresh from OonaCode /v1/models on every page load (?fresh=1).
  const [st, us] = await Promise.all([call(creds, '/admin/settings?fresh=1', null, 20000), call(creds, '/admin/users')]);
  if (!st.ok) return failed('the chat agent settings', st.error);
  const { settings: s, defaults: d, choices: c, chatHealth: h } = st.data;
  const users = us.ok ? us.data.users || [] : [];
  const prompt = s.chatPrompt || d.chatPrompt;
  const paid = Array.isArray(s.userChatModels) ? s.userChatModels : [];

  // Ordered priority chain: primary + all unique fallbacks (up to 9).
  const selectedModels = [];
  const addSel = (m) => {
    const id = String(m || '').trim();
    if (id && !selectedModels.includes(id) && selectedModels.length < 9) selectedModels.push(id);
  };
  addSel(s.chatModel);
  if (Array.isArray(s.chatModelFallbacks) && s.chatModelFallbacks.length) {
    for (const fb of s.chatModelFallbacks) addSel(fb);
  } else if (s.chatModelFallback) {
    addSel(s.chatModelFallback);
  }

  // Strictly OonaCode API chat/text catalog (no hardcoded fallback list).
  const catalog = Array.isArray(c.chatCatalog) && c.chatCatalog.length
    ? c.chatCatalog
    : (Array.isArray(c.chat) ? c.chat.map((id) => ({ id, label: id, available: true })) : []);

  const catalogBadge = c.chatSource === 'live'
    ? `Live from OonaCode API (${catalog.length} chat/text models \u00B7 fetched fresh on page load)`
    : c.chatSource === 'cached'
      ? `OonaCode API unreachable (${c.chatError || 'error'}) \u2014 showing cached ${catalog.length} models`
      : `OonaCode API returned no models (${c.chatError || 'check OONACODE_KEY'})`;

  const pickerState = {
    catalog,
    selected: selectedModels,
    pending: false,
    statusUrl: '',
  };

  const pvChat = query && query.get('pv_chat');
  let preview = '';
  if (pvChat && /^-?\d+$/.test(pvChat)) {
    const p = await call(creds, `/admin/preview?chat_id=${encodeURIComponent(pvChat)}&text=${encodeURIComponent(query.get('pv_text') || '')}`);
    preview = p.ok
      ? `<h3>System prompt sent to <code>${esc(p.data.model)}</code></h3><pre style="white-space:pre-wrap;max-height:520px;overflow:auto">${esc(p.data.system)}</pre>`
        + `<h3>Conversation (${esc(p.data.messages.length)} messages, oldest first)</h3>`
        + tbl(['Role', 'Text'], p.data.messages.map((m) => [esc(m.role), `<span style="white-space:pre-wrap">${esc(messageText(m.content).slice(0, 1500))}</span>`]), 'Empty.')
      : failed('the preview', p.error);
  }

  return AI_PAGE_CSS
    + card('Chat models', `
      <div class="ga-section-head">
        <span>Primary health: <code>${esc(s.chatModel)}</code> &mdash; ${healthLine(h, s.chatModel)}</span>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <span class="${c.chatSource === 'live' ? 'ok' : 'warn'} small">${esc(catalogBadge)}</span>
          <a href="${esc(base)}/pcnaibot/chat" class="ghost small" style="padding:4px 10px;border:1px solid var(--border);border-radius:6px;text-decoration:none">\u21BB Refresh from OonaCode</a>
        </div>
      </div>
      ${c.chatError ? `<div class="ga-flash warn-f">OonaCode /v1/models fetch warning: ${esc(c.chatError)}</div>` : ''}
      <form method="POST" action="${esc(base)}/pcnaibot/chat" id="ga-config-form" autocomplete="off">
        <input type="hidden" name="form" value="chat">
        <input type="hidden" name="models_json" id="ga-models-json" value="${esc(JSON.stringify(selectedModels))}">

        <div class="model-picker">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
            <strong>Free model, then its fallbacks (we pay for these)</strong>
            <span id="ga-model-count" class="muted small"></span>
          </div>
          <div id="ga-model-chips" class="model-order-chips" aria-label="Chat model execution order"></div>
          <input type="search" id="ga-model-search" placeholder="Search models: id, name, provider\u2026" autocomplete="off">
          <select id="ga-model-select" multiple size="9" class="model-multiselect"></select>
          <div class="model-picker-custom">
            <input id="ga-model-custom" type="text" placeholder="Add custom model ID\u2026">
            <button type="button" id="ga-model-add" class="ghost" style="padding:6px 14px">Add</button>
          </div>
          <div id="ga-model-status" class="muted small"></div>
          <noscript>
            <label class="small">Models (comma-separated, primary first):
              <input name="models_text" type="text" value="${esc(selectedModels.join(', '))}" style="width:100%">
            </label>
          </noscript>
        </div>

        ${paidPicker({ catalog, paid, free: s.chatModel, margin: s.margin })}

        <div class="ga-grid" style="margin-top:12px">
          <div class="ga-field">
            <label for="pb-per-hour">Free msgs per user / hour</label>
            <input id="pb-per-hour" name="chatPerHour" type="number" min="1" max="10000" value="${esc(s.chatPerHour)}">
          </div>
          <div class="ga-field">
            <label for="pb-daily">Free chat msgs / day (whole bot)</label>
            <input id="pb-daily" name="chatDailyBudget" type="number" min="0" max="1000000" value="${esc(s.chatDailyBudget)}">
          </div>
          <div class="ga-field">
            <label for="pb-chars">Longest typed message (chars)</label>
            <input id="pb-chars" name="chatMaxChars" type="number" min="100" max="10000" value="${esc(s.chatMaxChars)}">
          </div>
          <div class="ga-field">
            <label for="pb-hist">Messages of a chat the model gets</label>
            <input id="pb-hist" name="historyMax" type="number" min="2" max="100" value="${esc(s.historyMax)}">
          </div>
        </div>

        <div class="ga-actions-bar">
          <button type="submit">Save Models &amp; Chat Limits</button>
          <span id="ga-config-dirty" class="warn small" style="display:none">Unsaved changes in the free models</span>
          <span id="pb-paid-dirty" class="warn small" hidden>Unsaved changes in the paid models</span>
          <span class="muted small">Every newly added model, free or paid, is tested live (tool call) before saving.</span>
        </div>
      </form>

      <form method="POST" action="${esc(base)}/pcnaibot/chat" class="ga-test-bar" autocomplete="off">
        <input type="hidden" name="form" value="test-chat">
        <label for="ga-test-model" class="small muted" style="font-weight:600">Test a model live:</label>
        <input id="ga-test-model" name="model" type="text" value="${esc(selectedModels[0] || '')}" placeholder="model id (e.g. mimo-v2.6-pro)">
        <button type="submit" class="ghost">Test model live</button>
        <span class="muted small">Asks the model to propose a card once without changing saved settings.</span>
      </form>
      <script type="application/json" id="ga-picker-data">${safeJsonScript(pickerState)}</script>
      <script src="${esc(base)}/ai-ui.js" defer></script>
      <script>(${paidPickerScript})();</script>`
    + note('Models are fetched fresh from OonaCode /v1/models on every page refresh (all chat/text models, unfiltered). '
      + 'Every user has the free model until they choose another one under 🧠 AI models. It also answers a sticker and 🎬 Bring it to life for users of a paid model. '
      + 'After the daily budget, only users with a balance get free answers, and the welcome gift alone does not count; paid models go on. '
      + 'A newly added model is tested live when you save: if it does not propose a card, nothing is saved. '
      + 'A fallback answers only when OonaCode says that the model before it did not run, so no message is answered twice.')
    + note('<b>A paid answer</b> costs what it really used: OonaCode\'s price × the margin (Pictures &amp; video page). The most it can cost is held before the call '
      + 'and the rest goes back after it; a small balance makes the longest answer shorter. No answer, no charge. The free model answers instead, and says so, when the chosen one is down, '
      + 'when the balance is too low, or when the message is about a photo that the chosen one cannot look at.')
    + note('<b>Limits.</b> A long text that Telegram cut into pieces may be four times the longest typed message, and so may forwarded text. '
      + 'Chats are saved; the model gets the newest part of one, never more than 40,000 characters. '
      + 'Voice messages are written down first, free for users: 5 minutes each and an hour a day per person, set in the code (contrib/pcnaibot/lib/voice.mjs).'))
    + card('Instructions (system prompt)', `
      <form method="POST" action="${esc(base)}/pcnaibot/chat" autocomplete="off">
        <input type="hidden" name="form" value="chat">
        <input type="hidden" name="models_json" id="ga-models-json-mirror" value="${esc(JSON.stringify(selectedModels))}">
        <input type="hidden" name="chatPerHour" value="${esc(s.chatPerHour)}"><input type="hidden" name="chatDailyBudget" value="${esc(s.chatDailyBudget)}">
        <input type="hidden" name="chatMaxChars" value="${esc(s.chatMaxChars)}"><input type="hidden" name="historyMax" value="${esc(s.historyMax)}">
        <textarea name="chatPrompt" rows="26" style="width:100%;font-family:monospace;font-size:12px">${esc(prompt)}</textarea>
        <p><button type="submit">Save instructions</button>
          <button type="submit" name="resetPrompt" value="1" onclick="return confirm('Replace these instructions with the built-in ones?')">Reset to the built-in ones</button>
          <span class="muted">${s.chatPrompt ? 'Custom instructions are in use.' : 'The built-in instructions are in use.'}</span></p>
      </form>`
    + note('After these instructions the bot always adds, for each message: the safety rules, the date, the model that answers, the live prices, the user\'s balance, '
      + 'what the bot can do and how to top up, the user\'s pictures and videos by number, the open card, and the rule that the answer is in the language the user writes in. '
      + 'So an edit here can neither drop a safety rule nor make the bot quote a stale price. '
      + 'Whatever the instructions say, a picture or video is charged only when the user presses ✅; the bot checks every card before it is shown, and sends one in letters the user does not read back to the model once. '
      + 'The same instructions go to the free model and to the paid ones, with every message, and users of a paid model pay for them: keep them short. At most 20,000 characters.'))
    + card('Preview — exactly what the model receives', `
      <form method="GET" action="${esc(base)}/pcnaibot/chat" class="inline">
        <select name="pv_chat" required><option value="">user…</option>${users.map((u) => opt(u.chat_id, pvChat, `${u.name || u.chat_id} — ${u.chat_id}`)).join('')}</select>
        <input name="pv_text" type="text" placeholder="their next message" value="${esc((query && query.get('pv_text')) || '')}" style="width:22em">
        <button type="submit">Show</button>
      </form>${preview}`
    + note('Built by the same code as a real message, so it is what would be sent right now, except that photos are left out.'));
}

// What a message says, without its pictures (a message with one is a list of blocks).
const messageText = (content) => (Array.isArray(content)
  ? content.map((b) => (b?.type === 'text' ? b.text : `[${b?.type ?? '?'}]`)).join('\n') : String(content ?? ''));

// ---- the paid chat models -------------------------------------------------------------------

const MAX_PAID = 20;
// "A typical message" is the bot's own definition (TYPICAL in contrib/pcnaibot/lib/chat-models.mjs), so
// this page and the bot's 🧠 AI models screen name the same price. Change both together.
const TYPICAL = { input: 4000, output: 400 };

const perM = (v) => (typeof v === 'number' && isFinite(v) && v >= 0 ? v : null);
function chatPrice(row) {
  const input = perM(row?.pricing?.input_per_mtok), output = perM(row?.pricing?.output_per_mtok);
  return input === null || output === null || (input === 0 && output === 0) ? null : { input, output };
}
// tokens x $ per 1M = micro-USD. Rounded up like the bot does it; the 1e-6 takes out a float's own error.
const typicalMicro = (p, margin) => Math.ceil(TYPICAL.input * p.input * margin - 1e-6) + Math.ceil(TYPICAL.output * p.output * margin - 1e-6);
const usdPerM = (n) => '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });

// One table row for every model that can be on the list. The browser only shows, hides and moves them
// (paidPickerScript), so what a row says is written in one place.
function paidPicker({ catalog, paid, free, margin }) {
  const byId = new Map(catalog.map((m) => [m.id, m]));
  const others = catalog.filter((m) => !paid.includes(m.id) && m.available !== false && chatPrice(m));
  const rows = [...paid.map((id) => byId.get(id) ?? { id, gone: true }), ...others].map((m, i) => {
    const p = chatPrice(m);
    const why = m.id === free ? 'it is the free model' : m.gone ? 'not in OonaCode\'s list' : m.available === false ? 'not served right now' : p ? null : 'OonaCode gives no price';
    return `<tr data-id="${esc(m.id)}"${i < paid.length ? '' : ' hidden'}>
      <td class="pb-n">${i < paid.length ? i + 1 : ''}</td>
      <td><b>${esc(m.label ?? m.id)}</b> <code>${esc(m.id)}</code>${why ? `<br><span class="warn small">users do not see it: ${esc(why)}</span>` : ''}${m.gone || m.vision ? '' : '<br><span class="muted small">cannot look at photos</span>'}</td>
      <td>${p ? `${esc(usdPerM(p.input))} / ${esc(usdPerM(p.output))}` : DASH}</td>
      <td>${p ? smallUsd(typicalMicro(p, margin)) : DASH}</td>
      <td style="white-space:nowrap"><button type="button" class="ghost" data-do="up" title="Earlier in the menu" aria-label="Move ${esc(m.id)} up">↑</button>
        <button type="button" class="ghost" data-do="down" title="Later in the menu" aria-label="Move ${esc(m.id)} down">↓</button>
        <button type="button" class="ghost" data-do="remove" title="Take it off the list" aria-label="Remove ${esc(m.id)}">✕</button></td></tr>`;
  }).join('');
  return `<div class="model-picker" id="pb-paid" data-max="${MAX_PAID}">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
            <strong>Paid chat models (the user chooses)</strong>
            <span id="pb-paid-count" class="muted small"></span>
          </div>
          <input type="hidden" name="paid_json" value="${esc(JSON.stringify(paid))}">
          <div style="overflow-x:auto"><table><thead><tr><th>#</th><th>Model</th><th>OonaCode, per 1M in / out</th><th>Our user pays, typical message</th><th></th></tr></thead>
            <tbody>${rows}</tbody></table></div>
          <p id="pb-paid-none" class="muted small"${paid.length ? ' hidden' : ''}>None: every user has only the free model.</p>
          <label class="small">Add a model <select id="pb-paid-add"><option value="">choose…</option>${others.map((m) =>
            `<option value="${esc(m.id)}">${esc(m.label ?? m.id)} — ${esc(m.id)}</option>`).join('')}</select></label>
          <span class="muted small">The order is the order of the user's menu. A typical message is ${TYPICAL.input.toLocaleString('en-US')} tokens in and ${TYPICAL.output} out, at OonaCode's price × ${esc(margin)}.</span>
          <noscript><label class="small">Paid models (comma-separated, in menu order):
            <input name="paid_text" type="text" value="${esc(paid.join(', '))}" style="width:100%"></label></noscript>
        </div>`;
}

// Runs in the BROWSER: its own source is written into the page (chatPage), so it can use nothing from
// this file. A real function rather than a string keeps `node --check` reading it, and no template
// eats its backslashes (what took the panel's script down on 2026-09-20).
function paidPickerScript() {
  const box = document.getElementById('pb-paid');
  const body = box.querySelector('tbody');
  const json = box.querySelector('[name=paid_json]');
  const add = document.getElementById('pb-paid-add');
  const max = Number(box.dataset.max);
  const saved = json.value;
  const shown = () => [...body.rows].filter((r) => !r.hidden);
  function draw() {
    const rows = shown();
    rows.forEach((r, i) => {
      r.querySelector('.pb-n').textContent = i + 1;
      r.querySelector('[data-do=up]').disabled = i === 0;
      r.querySelector('[data-do=down]').disabled = i === rows.length - 1;
    });
    const ids = rows.map((r) => r.dataset.id);
    json.value = JSON.stringify(ids);
    for (const o of add.options) o.disabled = o.value !== '' && ids.includes(o.value);
    add.disabled = ids.length >= max;
    document.getElementById('pb-paid-count').textContent = `${ids.length} of at most ${max}`;
    document.getElementById('pb-paid-none').hidden = ids.length > 0;
    document.getElementById('pb-paid-dirty').hidden = json.value === saved;
  }
  body.addEventListener('click', (e) => {
    const what = e.target.closest('[data-do]')?.dataset.do;
    if (!what) return;
    const row = e.target.closest('tr');
    const rows = shown();
    const i = rows.indexOf(row);
    if (what === 'up' && i > 0) rows[i - 1].before(row);
    if (what === 'down' && i < rows.length - 1) rows[i + 1].after(row);
    if (what === 'remove') {
      row.hidden = true;
      // One that was saved but cannot be added (no price, not served) has no line in the select yet.
      if (![...add.options].some((o) => o.value === row.dataset.id)) add.add(new Option(row.dataset.id, row.dataset.id));
    }
    draw();
  });
  add.addEventListener('change', () => {
    const row = [...body.rows].find((r) => r.dataset.id === add.value);
    add.value = '';
    if (!row) return;
    row.hidden = false;
    body.append(row);
    draw();
  });
  draw();
}

async function studioPage({ base, creds }) {
  const [st, jb] = await Promise.all([call(creds, '/admin/settings'), call(creds, '/admin/jobs?limit=40')]);
  if (!st.ok) return failed('the studio settings', st.error);
  const { settings: s, defaults: d, choices: c } = st.data;
  const vid = (c.video || []).find((v) => v.id === s.videoModel) || (c.video || [])[0] || null;

  const prices = [
    ...(c.picture || []).map((p) => [`🎨 <b>${esc(p.id)}</b>`, esc(p.label), `${esc(p.price)} a picture, ${p.editPrice ? `${esc(p.editPrice)} to change one` : 'cannot change one now'}`, p.id === s.pictureModel ? '<span class="ok">in use</span>' : '']),
    ...(c.video || []).flatMap((v) => v.resolutions.map((r) => [`🎬 <b>${esc(v.id)}</b>`, `${esc(v.label)} · ${esc(r.id)}${v.fromPhoto ? '' : ' · no photo-to-video now'}`,
      `${esc(r.perSecond)} a second`, v.id === s.videoModel && r.id === s.videoResolution ? '<span class="ok">in use</span>' : ''])),
    // The bot changes clips at 720P only. Both prices follow from the clip's own length.
    ...(c.videoEdit || []).flatMap((v) => (v.resolutions || []).filter((r) => r.id === '720P').flatMap((r) => {
      const used = v.id === s.videoEditModel ? '<span class="ok">in use</span>' : '';
      return [
        [`🎞 <b>${esc(v.id)}</b>`, `change what is in a clip · ${esc(r.id)}`, r.perSecond ? `${esc(r.perSecond)} a second of the clip` : DASH, used],
        [`⏩ <b>${esc(v.id)}</b>`, `make a clip longer · ${esc(r.id)}`, r.addedPerSecond && r.readPerSecond
          ? `${esc(r.addedPerSecond)} a second added + ${esc(r.readPerSecond)} a second of the clip` : DASH, used],
      ];
    })),
  ];
  // "same 4 s 720P" says little: for a clip that was changed, what was done to it.
  const what = (j) => (j.mode === 'edit' ? 'changed' : j.mode === 'extend' ? `made longer by ${esc(j.seconds)} s`
    : `${esc(j.shape)}${j.seconds ? ` ${esc(j.seconds)} s ${esc(j.resolution)}` : ''}`);
  const jobs = jb.ok ? jb.data.jobs : [];

  return card('Models and prices', `
      <form method="POST" action="${base}/pcnaibot/studio" autocomplete="off">
        <input type="hidden" name="form" value="studio">
        <p><label>Pictures <select name="pictureModel">${options(c.picture || [], s.pictureModel, (m) => `${m.id} — ${m.price} a picture, ${m.editPrice ? `${m.editPrice} to change one` : 'cannot change one now'}`)}</select></label>
          <span class="muted">for users who have not chosen another one under 🧠 AI models</span></p>
        <p><label>New videos <select name="videoModel">${options(c.video || [], s.videoModel, (m) => `${m.id} — ${m.label}`)}</select></label>
          <label>length <input name="videoSeconds" type="number" min="${vid ? esc(vid.durations.min) : 1}" max="${vid ? esc(vid.durations.max) : 15}" value="${esc(s.videoSeconds)}" style="width:5em"> s</label>
          <label>at <select name="videoResolution">${(vid ? vid.resolutions : []).map((r) => opt(r.id, s.videoResolution, `${r.id} — ${r.perSecond}/s`)).join('')}</select></label></p>
        <p><label>Changing videos <select name="videoEditModel">${opt('', s.videoEditModel ?? '', 'off — a clip can only be made again')}${
          options(c.videoEdit || [], s.videoEditModel, (m) => `${m.id} — ${m.label}`)}</select></label></p>
        <p><label>Margin, chat too (our price = OonaCode's × this) <input name="margin" type="number" step="0.1" min="1" max="20" value="${esc(s.margin)}" style="width:6em"></label>
          <label>A card stays open (hours) <input name="cardTtlHours" type="number" min="1" max="720" value="${esc(s.cardTtlHours)}" style="width:5em"></label></p>
        <button type="submit">Save</button>
      </form>`
    + note(`Prices come from OonaCode's live list × the margin (default ${esc(d.margin)}). For a picture or video a user pays exactly the price on the ✅ button, never more; `
      + 'a changed price shows a new price on the card instead of charging it. Users can change their own clips too: up to about 8 s to edit, 2 to 15 s to make longer. '
      + 'With "Changing videos" off they cannot send clips, and ⏩ Make it longer is gone. '
      + 'The examples under 🎨 Picture and 🎬 Video, 🔁 Again and ⏩ Make it longer show a card without asking a chat model.'
      + (c.listingFresh ? '' : ' <b>OonaCode\'s model list is stale right now — nothing is on sale until it refreshes.</b>')))
    + card('Price list (what users pay)', tbl(['Model', 'What', 'Price', 'Default'], prices, 'Nothing on sale.'))
    + card('Latest cards', jb.ok ? tbl(['Card', 'When (UTC)', 'User', 'What', 'Price', 'Card state', 'Job', 'Result'],
        jobs.map((j) => [`P${esc(j.id)}`, at(j.created_at), `<code>${esc(j.chat_id)}</code>`,
          `${j.kind === 'video' ? '🎬' : '🎨'} ${esc(j.api_model)} ${what(j)}<br><span class="muted">${j.summary ? esc(String(j.summary).slice(0, 90)) : 'the user deleted what it was'}</span>`,
          usd(j.price_micro, 3), esc(j.state), j.job_state ? `${esc(j.job_state)}${j.error ? ` <span class="bad">${esc(String(j.error).slice(0, 80))}</span>` : ''}` : DASH,
          j.item_id ? `#${esc(j.item_id)}` : DASH]), 'No cards yet.') : failed('the latest cards', jb.error));
}

async function paymentsPage({ base, creds }) {
  const [st, sr] = await Promise.all([call(creds, '/admin/settings'), call(creds, '/admin/stars', null, 30000)]);
  if (!st.ok) return failed('the payment settings', st.error);
  const s = st.data.settings;
  const pk = [...(s.starsPackages || [])];
  while (pk.length < 8) pk.push({ usd: '', stars: '' });

  let books = '';
  if (!sr.ok) {
    books = failed('the Stars report', sr.error);
  } else {
    const t = sr.data.telegram, tot = sr.data.totals;
    const ourStars = tot.stars - tot.refunded_stars;
    const theirs = t.ok ? t.incomingStars : null;
    books = tiles([
        ['Stars payments', esc(tot.n)], ['Stars received', `${esc(tot.stars)} ⭐`], ['Credited for them', usd(tot.micro)],
        ['Refunded', `${esc(tot.refunded_stars)} ⭐`],
        ['Bot balance (Telegram)', t.ok ? `${esc(t.balance)} ⭐` : DASH],
        ['Past the 21-day hold', t.ok ? `${esc(t.maturedStars)} ⭐` : DASH],
      ])
      + card('Does Telegram agree with our books?', t.ok
        ? (theirs === tot.stars
          ? `<p class="ok">Yes — Telegram shows ${esc(theirs)} ⭐ received, and our books record ${esc(tot.stars)} ⭐ in ${esc(tot.n)} payments.</p>`
          : `<p class="bad">No — Telegram shows ${esc(theirs)} ⭐ received, our books ${esc(tot.stars)} ⭐. A payment was taken that we did not credit, or the other way round: check the table below against Telegram's.</p>`)
          + note(`Withdrawable: Telegram holds Stars for 21 days and pays out from ${esc(t.withdrawMin)} matured Stars (via Fragment, from the bot's profile in Telegram). `
            + (t.maturedStars >= t.withdrawMin ? '<b>Enough has matured to withdraw.</b>' : `${esc(Math.max(0, t.withdrawMin - t.maturedStars))} more matured Stars needed.`)
            + (t.nextUnlockAt ? ` Next unlock: ${at(t.nextUnlockAt)} UTC.` : ''))
        : failed('Telegram\'s Stars report', t.error))
      + card('Every Stars payment', tbl(['When (UTC)', 'User', 'Stars', 'Credited', 'State', ''],
        (sr.data.payments || []).map((p) => [at(p.created_at), `<code>${esc(p.chat_id)}</code>`, `${esc(p.stars)} ⭐`, usd(p.micro_usd),
          p.refunded_at ? `<span class="muted">refunded ${at(p.refunded_at)}${p.refund_note ? ` — ${esc(p.refund_note)}` : ''}</span>`
            : p.refund_state === 'pending' ? `<span class="bad">refund pending since ${at(p.refund_started_at)} — Telegram did not answer; press Refund again</span>`
            : 'credited',
          p.refunded_at ? '' : `<form method="POST" action="${base}/pcnaibot/payments" class="inline" autocomplete="off"
              onsubmit="return confirm('Refund ${esc(p.stars)} Stars and take ${usd(p.micro_usd)} off this user\\'s balance?')">
              <input type="hidden" name="form" value="refund"><input type="hidden" name="payment_id" value="${esc(p.id)}">
              <input name="note" type="text" placeholder="why" maxlength="200" style="width:9em">
              <label class="muted" title="Only needed when this top-up paid someone an invite reward"><input type="checkbox" name="clawback"> take the invite reward back</label>
              <input name="code" type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" placeholder="authenticator" style="width:8em" required>
              <button type="submit">Refund</button></form>`]),
        'No Stars payments yet.')
        + note('A refund takes the credit off the user\'s balance FIRST, then gives the Stars back through Telegram; if Telegram refuses, the credit is put back. '
          + 'It is refused if the user has already spent it. It is also refused when this top-up is what earned the user\'s inviter an invite reward — '
          + 'tick "take the invite reward back" to refund anyway and take that reward off the inviter. '
          + `Invoices: ${(sr.data.invoices || []).map((i) => `${esc(i.state)} ${esc(i.n)}`).join(', ') || 'none yet'}.`));
  }

  return card('Telegram Stars', `
      <form method="POST" action="${base}/pcnaibot/payments" autocomplete="off">
        <input type="hidden" name="form" value="payments">
        <p><label><input type="checkbox" name="starsEnabled"${s.starsEnabled ? ' checked' : ''}> Sell top-ups for Telegram Stars</label></p>
        <table><tr><th>Package</th><th>User pays (Stars)</th><th>Credited (USD)</th></tr>
        ${pk.map((p, i) => `<tr><td>${i + 1}</td>
          <td><input name="pkg_stars_${i}" type="number" min="1" max="100000" value="${esc(p.stars)}" style="width:8em"> ⭐</td>
          <td>$ <input name="pkg_usd_${i}" type="text" inputmode="decimal" value="${esc(p.usd)}" style="width:7em"></td></tr>`).join('')}
        </table>
        <p><label>/paysupport text, at most 1,000 characters<br><textarea name="paySupportText" rows="3" style="width:100%">${esc(s.paySupportText)}</textarea></label></p>
        <input name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" placeholder="authenticator" style="width:9em" required>
        <button type="submit">Save</button>
      </form>`
    + note('Packages appear under ➕ Top up in this order; leave a row empty to remove it. A package is $0.50 to $1,000. webbuilderbot sells 50 Stars per dollar ($5 = 250 ⭐). '
      + 'Telegram pays the bot owner about $0.013 per Star after a 21-day hold, so 50 per dollar keeps roughly two thirds. '
      + 'The built-in /paysupport text is shown in the user\'s language, a text of your own as you write it. '
      + 'A message that starts with SUPPORT goes to the admin chats, with the photo or file it came with.'))
    + books
    + card('PCN and wPCN', note('Top-ups in PCN go to each user\'s own address and are credited by the watcher after 3 confirmations, '
      + 'at price.pc.am\'s rate when the deposit confirms. For wPCN everybody pays the same address, with an amount that ends in their own five-digit code, and pastes the transaction hash. '
      + 'A payment without the right code waits for you: the bot writes to the admin chats, and you can credit it on the Overview page. '
      + 'What is set for PCN and wPCN is in the bot\'s config file on the server, not here.'));
}
