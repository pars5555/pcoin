#!/usr/bin/env node
// Pure unit tests for contrib/admin-panel/contacts.mjs.
// Run: node contrib/admin-panel/contacts-test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  contactsFile, loadContacts, saveContacts, mergeContacts, applyContactAction, contactsPage,
  countryName, flagHtml, renderOrigin,
} from './contacts.mjs';

const dir = mkdtempSync(join(tmpdir(), 'pcoin-contacts-test-'));
let n = 0;
function check(name, fn) {
  fn();
  n++;
  console.log('  PASS ', name);
}

try {
  check('missing file returns clean empty state', () => {
    const st = loadContacts(dir);
    assert.equal(st.syncedAt, null);
    assert.equal(st.spamCount, null);
    assert.deepEqual(st.items, []);
  });

  check('mergeContacts ingests submissions, deduplicates by id, and preserves owner status', () => {
    const payload = {
      host: '35.239.156.16',
      spamCount: 54,
      submissions: [
        {
          id: 'C-20261121-80a52b',
          at: '2026-11-21T16:33:48.308Z',
          ip: '50.38.72.120',
          country: 'US',
          topic: 'bug',
          topicLabel: 'Bug report / Security',
          name: 'Nastyasiwannabe',
          replyTo: 'kurplooey@gmail.com',
          message: 'Installer <script>alert(1)</script> hardening note',
          deliveredCount: 2,
        },
        {
          id: 'C-20261205-7ecc35',
          at: '2026-12-05T22:53:20.137Z',
          ip: '89.208.197.23',
          country: 'RU',
          topic: 'promo',
          topicLabel: 'Promotion / Marketing offer',
          name: 'Anna',
          replyTo: 'weesti255@gmail.com',
          message: 'Write to WhatsApp +79202736575',
          deliveredCount: 2,
        },
      ],
      spamRecent: [
        { at: '2026-12-05T19:05:00Z', ip: '1.2.3.4', country: 'RU', reason: 'spam_phrase:seo', name: 'Bot', replyTo: 'x@y.z', messageSnippet: 'buy seo' },
      ],
    };

    const m1 = mergeContacts(loadContacts(dir), payload, '35.239.156.16');
    assert.equal(m1.added, 2);
    assert.equal(m1.state.items.length, 2);
    assert.equal(m1.state.items[0].id, 'C-20261205-7ecc35'); // newest first
    assert.equal(m1.state.spamCount, 54);
    saveContacts(dir, m1.state);

    // Owner marks Anna as spam and deletes it; re-sync must NOT resurrect deleted or overwrite status!
    let st = applyContactAction(loadContacts(dir), { id: 'C-20261121-80a52b', action: 'done' });
    st = applyContactAction(st, { id: 'C-20261205-7ecc35', action: 'delete' });
    saveContacts(dir, st);

    const m2 = mergeContacts(loadContacts(dir), { ...payload, spamCount: 55 }, '35.239.156.16');
    assert.equal(m2.added, 0);
    assert.equal(m2.state.items.length, 1);
    assert.equal(m2.state.items[0].id, 'C-20261121-80a52b');
    assert.equal(m2.state.items[0].status, 'done');
    assert.equal(m2.state.spamCount, 55);
    saveContacts(dir, m2.state);
  });

  check('contactsPage escapes HTML, renders mailto, country flags, filters, searches, and shows spam log when toggled', () => {
    const html = contactsPage(dir, '', { filter: 'all', q: '', showSpam: true });
    assert.ok(html.includes('C-20261121-80a52b'));
    assert.ok(html.includes('mailto:kurplooey@gmail.com'));
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(html.includes('Blocked spam log'));
    assert.ok(html.includes('spam_phrase:seo'));
    assert.ok(html.includes('<svg viewBox="0 0 21 14"'));
    assert.ok(html.includes('United States'));
    assert.ok(html.includes('Russia'));

    // Search matches full country name too
    const byCountry = contactsPage(dir, '', { filter: 'all', q: 'united states', showSpam: false });
    assert.ok(byCountry.includes('C-20261121-80a52b'));

    // Fallback emoji for non-SVG country codes
    assert.ok(flagHtml('AM').includes('<svg'));
    assert.equal(countryName('AM'), 'Armenia');
    assert.ok(flagHtml('IS').includes('🇮🇸'));
    assert.ok(renderOrigin('1.2.3.4', 'RU').includes('Russia'));

    const openOnly = contactsPage(dir, '', { filter: 'open', q: '', showSpam: false });
    assert.ok(!openOnly.includes('C-20261121-80a52b'));
    assert.ok(openOnly.includes('No contacts match that filter.'));
  });

  check('corrupted contacts.json renders unreadable error instead of empty inbox', () => {
    writeFileSync(contactsFile(dir), '{broken json');
    const st = loadContacts(dir);
    assert.equal(st.unreadable, true);
    const html = contactsPage(dir, '');
    assert.ok(html.includes('Contacts — unreadable'));
  });

  console.log(`ALL ${n} CHECKS PASSED`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
