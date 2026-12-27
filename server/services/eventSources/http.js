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
const TIMEOUT_MS = 35 * 1000;
const MAX_BACKOFF_MS = 30 * 1000;

// Asks a web address for new events over and over. It should answer with JSON:
//   { "events": [{ "id": "42", "sound": "thunder", "at": 1767225600000 }], "cursor": "42" }
// `at` and `cursor` are optional. A cursor is sent back as ?since= on the next request.
// The first answer only marks the starting point, so nothing old is played.
function createHttpSource(env, { fetch: fetchImpl = fetch } = {}) {
  const url = new URL(String(env.EVENTS_URL || '').trim() || missing('EVENTS_URL'));
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('EVENTS_URL must start with http:// or https://');
  const token = String(env.EVENTS_TOKEN || '').trim();
  const pollMs = Math.max(250, Number(env.EVENTS_POLL_MS) || 1000);
  const known = new Set();
  let started = false;
  let cursor = null;
  let failures = 0;
  let timer = null;
  let stopped = false;
  let request = null;

  async function poll(onEvents, onError) {
    request = new AbortController();
    const timeout = setTimeout(() => request.abort(), TIMEOUT_MS);
    try {
      const target = new URL(url);
      if (cursor !== null) target.searchParams.set('since', cursor);
      const response = await fetchImpl(target, {
        headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        signal: request.signal
      });
      if (!response.ok) throw new Error(`the event address answered ${response.status}`);
      const body = await response.json();
      if (stopped) return;
      const events = Array.isArray(body?.events) ? body.events.filter(event => event && event.id !== undefined) : [];
      if (body?.cursor !== undefined && body.cursor !== null) cursor = String(body.cursor);

      const fresh = events.filter(event => !known.has(String(event.id)));
      known.clear();
      events.forEach(event => known.add(String(event.id)));
      if (started && fresh.length) onEvents(fresh);
      started = true;
      failures = 0;
    } catch (error) {
      if (stopped) return;
      failures += 1;
      onError(error);
    } finally {
      clearTimeout(timeout);
      if (!stopped) {
        const wait = failures ? Math.min(MAX_BACKOFF_MS, pollMs * (2 ** failures)) : pollMs;
        timer = setTimeout(() => poll(onEvents, onError), wait);
      }
    }
  }

  return {
    start: (onEvents, onError) => { void poll(onEvents, onError); },
    stop: () => {
      stopped = true;
      clearTimeout(timer);
      request?.abort();
    }
  };
}

function missing(key) {
  throw new Error(`${key} is not set`);
}

module.exports = { createHttpSource };
