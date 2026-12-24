// The owner's settings as the bot reads them (lib/settings.mjs getSettings).
//
// Pinned: with a picture or video model this version of the bot does not have, nobody could make anything, so the
// default one is used; everything else the owner chose stays, and what is stored is never changed by reading it.

import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_SETTINGS, SETTINGS_KEY, getSettings } from '../lib/settings.mjs';
import { kvGetJson, kvSetJson } from '../lib/db.mjs';
import { PICTURE, VIDEO, VIDEO_EDIT, freshDb } from './fixtures.mjs';

// What the bot makes of a stored row.
function reader() {
  const db = freshDb();
  return (chosen) => { kvSetJson(db, SETTINGS_KEY, { ...DEFAULT_SETTINGS, ...chosen }); return getSettings(db); };
}

test('a picture or video model this version does not have, or one of another kind, gives the default one', () => {
  const read = reader();
  for (const [key, ...others] of [
    ['pictureModel', 'gpt-image-2', '', null, VIDEO],
    ['videoModel', 'sora-2', '', null, PICTURE, VIDEO_EDIT],
    ['videoEditModel', 'sora-2', null, VIDEO],
  ]) {
    for (const id of others) assert.equal(read({ [key]: id })[key], DEFAULT_SETTINGS[key], `${key} ${id}`);
  }
});

test('with a video model that is gone go the length and quality chosen for it, and nothing else', () => {
  const read = reader();
  const mine = { videoSeconds: 12, videoResolution: '1080P', margin: 4, chatModel: 'grok-4.7' };
  assert.deepEqual(read({ ...mine, videoModel: 'sora-2' }), { ...DEFAULT_SETTINGS, margin: 4, chatModel: 'grok-4.7' });
  // A picture model says nothing about videos.
  assert.deepEqual(read({ ...mine, pictureModel: 'gpt-image-2' }), { ...DEFAULT_SETTINGS, ...mine });
});

test('out of the box: OonaCode\'s own prices, nothing on top, and no Claude model', () => {
  assert.equal(DEFAULT_SETTINGS.margin, 1);
  const { chatModel, chatModelFallbacks, userChatModels } = DEFAULT_SETTINGS;
  assert.ok(userChatModels.length > 0);
  for (const id of [chatModel, ...chatModelFallbacks, ...userChatModels]) assert.ok(!id.startsWith('claude-'), id);
});

test('changing clips, once switched off, stays off', () => {
  const read = reader();
  assert.equal(read({ videoEditModel: '' }).videoEditModel, '');
  assert.equal(read({ videoEditModel: '', videoModel: 'sora-2', pictureModel: 'gpt-image-2' }).videoEditModel, '');
});

test('a model the bot has stays as it was chosen, with its length and quality', () => {
  const read = reader();
  for (const pictureModel of ['qwen-image-3.0-pro', 'oonacode-qwen']) {
    const mine = { ...DEFAULT_SETTINGS, pictureModel, videoModel: VIDEO, videoSeconds: 12, videoResolution: '1080P', videoEditModel: VIDEO_EDIT };
    assert.deepEqual(read(mine), mine);
  }
});

test('reading writes nothing: the choice is still there for a version that has the model', () => {
  const db = freshDb();
  const written = () => db.prepare('SELECT total_changes() n').get().n;
  const start = written();
  getSettings(db);
  assert.equal(kvGetJson(db, SETTINGS_KEY), null, 'nothing was stored, and nothing is');
  assert.equal(written(), start);

  const chosen = { ...DEFAULT_SETTINGS, pictureModel: 'gpt-image-2', videoModel: 'sora-2', videoSeconds: 12, videoEditModel: 'sora-2' };
  kvSetJson(db, SETTINGS_KEY, chosen);
  const before = written();
  assert.equal(getSettings(db).videoModel, VIDEO);
  assert.equal(written(), before);
  assert.deepEqual(kvGetJson(db, SETTINGS_KEY), chosen);
});
