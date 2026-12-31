/**
  BardBoard - A DiscordJS bot soundboard
  Copyright (C) 2024 Giovanbattista Abbate

  This program is free software: you can redistribute it and/or modify
  it under the terms of the GNU General Public License as published by
  the Free Software Foundation, either version 3 of the License, or
  (at your option) any later version.

  This program is distributed in the hope that it will be useful,
  but WITHOUT ANY WARRANTY; without even the implied warranty of
  MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
  GNU General Public License for more details.

  You should have received a copy of the GNU General Public License
  along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/
const fs = require('fs');
const path = require('path');
const { AUDIO_DIR } = require('../constants');
const { hasAllowedExt } = require('../utils/path');
const { createHttpSource } = require('./eventSources/http');
const { createFirestoreSource } = require('./eventSources/firestore');

const SOURCES = { http: createHttpSource, firestore: createFirestoreSource };
const STALE_MS = 30 * 1000;
const RATE_WINDOW_MS = 10 * 1000;
const RATE_MAX = 30;
const REMEMBERED_IDS = 500;
const STOP_PREFIX = 'stop-';

// "laser=e11-blaster|other-blaster, jump=hyperspace" -> Map { laser => [...], jump => [...] }
function parseEventMap(raw) {
  const map = new Map();
  for (const entry of String(raw || '').split(',')) {
    const split = entry.indexOf('=');
    if (split < 0) continue;
    const name = entry.slice(0, split).trim().toLowerCase();
    const files = entry.slice(split + 1).split('|').map(file => file.trim().toLowerCase()).filter(Boolean);
    if (name && files.length) map.set(name, files);
  }
  return map;
}

// Listens to an outside app and plays a sound for each event it reports.
//
// A source is { start(onEvents, onError), stop() }. It calls onEvents with a list of
// { id, sound, at }, where `at` is optional milliseconds since 1970, and is responsible for
// leaving out whatever happened before it started.
//
// An event named stop-<sound> cuts that sound off, unless there is a noise with the whole name.
//
// Events only ever name a sound. They are looked up in the noises folder, so an outside app
// can't play music, reach other files or choose a voice channel.
function createSoundEvents(audioService, options = {}) {
  const env = options.env || process.env;
  const sources = options.sources || SOURCES;
  const now = options.now || Date.now;
  const listNoises = options.listNoises || (() => fs.promises.readdir(path.join(AUDIO_DIR, audioService.getNoiseFolderName())));
  const seen = new Set();
  const recent = [];
  const warned = new Set();
  const starting = new Map();
  let source = null;

  function warnOnce(message) {
    if (warned.has(message)) return;
    warned.add(message);
    console.warn(message);
  }

  async function findNoises(name) {
    if (!name) return [];
    const wanted = parseEventMap(env.EVENTS_MAP).get(name) || [name];
    const files = (await listNoises().catch(() => [])).filter(hasAllowedExt);
    return files.filter(file => {
      const lower = file.toLowerCase();
      return wanted.includes(lower) || wanted.includes(path.parse(lower).name);
    }).map(file => `${audioService.getNoiseFolderName()}/${file}`);
  }

  function findChannel() {
    return audioService.getConnectedChannelIds()[0] || String(env.EVENTS_CHANNEL_ID || '').trim() || null;
  }

  function isFresh(event) {
    if (event.id !== undefined) {
      const id = String(event.id);
      if (seen.has(id)) return false;
      seen.add(id);
      if (seen.size > REMEMBERED_IDS) seen.delete(seen.values().next().value);
    }
    return !Number.isFinite(event.at) || now() - event.at < STALE_MS;
  }

  function isWithinRate() {
    while (recent.length && now() - recent[0] >= RATE_WINDOW_MS) recent.shift();
    if (recent.length >= RATE_MAX) return false;
    recent.push(now());
    return true;
  }

  async function play(event) {
    if (!event || !isFresh(event)) return false;
    const name = String(event.sound || '').trim().toLowerCase();
    if (name.startsWith(STOP_PREFIX) && !(await findNoises(name)).length) return stopSound(name.slice(STOP_PREFIX.length));
    const playing = playSound(name);
    starting.set(name, playing);
    try {
      return await playing;
    } finally {
      if (starting.get(name) === playing) starting.delete(name);
    }
  }

  async function stopSound(name) {
    // The start and the stop can arrive together.
    await starting.get(name)?.catch(() => {});
    const files = await findNoises(name);
    return files.map(file => audioService.stopNoise(file)).some(Boolean);
  }

  async function playSound(name) {
    const channelId = findChannel();
    if (!channelId) {
      warnOnce('Sound event ignored: BardBoard is not in a voice channel and EVENTS_CHANNEL_ID is not set.');
      return false;
    }
    const matches = await findNoises(name);
    if (!matches.length) {
      warnOnce(`Sound event ignored: no noise is set up for ${JSON.stringify(name.slice(0, 60))}.`);
      return false;
    }
    if (!isWithinRate()) {
      warnOnce(`Sound events are arriving too fast; playing at most ${RATE_MAX} every ${RATE_WINDOW_MS / 1000} seconds.`);
      return false;
    }
    return audioService.playAudioInDiscord(matches[Math.floor(Math.random() * matches.length)], channelId);
  }

  function start() {
    const type = String(env.EVENTS_SOURCE || '').trim().toLowerCase();
    if (!type || type === 'off' || source) return false;
    if (!Object.prototype.hasOwnProperty.call(sources, type)) {
      console.error(`Unknown EVENTS_SOURCE "${type}". Use ${Object.keys(sources).join(' or ')}.`);
      return false;
    }
    try {
      source = sources[type](env);
      source.start(
        events => events.forEach(event => {
          play(event).catch(error => console.error('Sound event failed:', error.message));
        }),
        error => warnOnce(`Sound event source: ${error.message}`)
      );
      console.log(`Listening for sound events (${type})`);
      return true;
    } catch (error) {
      source = null;
      console.error(`Sound events are off: ${error.message}`);
      return false;
    }
  }

  async function stop() {
    const stopping = source;
    source = null;
    await stopping?.stop();
  }

  return { start, stop, play };
}

module.exports = { createSoundEvents, parseEventMap };
