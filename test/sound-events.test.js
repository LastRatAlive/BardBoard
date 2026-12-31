const assert = require('node:assert/strict');
const http = require('node:http');
const { afterEach, beforeEach, describe, mock, test } = require('node:test');
const { createSoundEvents, parseEventMap } = require('../server/services/soundEvents');
const { createHttpSource } = require('../server/services/eventSources/http');
const { createFirestoreSource } = require('../server/services/eventSources/firestore');

const CHANNEL = '123456789012345678';

function createHarness({ env = {}, connected = [CHANNEL], files, now } = {}) {
  const played = [];
  const stopped = [];
  const audioService = {
    getNoiseFolderName: () => '!noises',
    getConnectedChannelIds: () => connected,
    playAudioInDiscord: async (file, channel) => { played.push([file, channel]); return true; },
    stopNoise: file => { stopped.push(file); return played.some(([name]) => name === file); }
  };
  const source = { stopped: false, start(onEvents, onError) { Object.assign(this, { onEvents, onError }); }, stop() { this.stopped = true; } };
  const events = createSoundEvents(audioService, {
    env: { EVENTS_SOURCE: 'fake', ...env },
    sources: { fake: () => source },
    listNoises: async () => files || ['Thunder.mp3', 'e11-blaster.m4a', 'rain.wav', 'notes.txt'],
    now
  });
  return { events, played, stopped, source };
}

describe('Sound events', () => {
  let warnings;
  beforeEach(() => {
    warnings = mock.method(console, 'warn', () => {});
    mock.method(console, 'error', () => {});
    mock.method(console, 'log', () => {});
  });
  afterEach(() => mock.restoreAll());

  test('reads event names and their sounds', () => {
    assert.deepEqual([...parseEventMap(' Laser = e11-blaster | Other.wav, jump=whoosh,, bad, =x, y= ')], [
      ['laser', ['e11-blaster', 'other.wav']], ['jump', ['whoosh']]
    ]);
  });

  test('plays the mapped noise, or the one with the same name', async () => {
    const { events, played } = createHarness({ env: { EVENTS_MAP: 'laser=e11-blaster' } });
    assert.equal(await events.play({ id: 1, sound: 'laser' }), true);
    assert.equal(await events.play({ id: 2, sound: 'THUNDER' }), true);
    assert.deepEqual(played, [['!noises/e11-blaster.m4a', CHANNEL], ['!noises/Thunder.mp3', CHANNEL]]);
  });

  test('a stop event cuts off the noise its sound plays', async () => {
    const { events, played, stopped } = createHarness({ env: { EVENTS_MAP: 'fuse=rain|thunder' }, files: ['rain.wav', 'thunder.mp3', 'stop-sign.mp3'] });
    const [started, ended] = await Promise.all([events.play({ id: 1, sound: 'fuse' }), events.play({ id: 2, sound: 'stop-fuse' })]);
    assert.deepEqual([started, ended, played.length], [true, true, 1]);
    assert.deepEqual(stopped, ['!noises/rain.wav', '!noises/thunder.mp3']);
    assert.equal(await events.play({ id: 3, sound: 'stop-missing' }), false);
    assert.equal(await events.play({ id: 4, sound: 'stop-sign' }), true);
    assert.deepEqual(played.at(-1), ['!noises/stop-sign.mp3', CHANNEL]);
  });

  test('an event cannot reach anything but the noises', async () => {
    const { events, played } = createHarness();
    for (const sound of ['../secret.mp3', 'notes', 'notes.txt', '', null, { a: 1 }, 'missing']) {
      assert.equal(await events.play({ sound }), false);
    }
    assert.deepEqual(played, []);
  });

  test('skips repeats and old events', async () => {
    const { events, played } = createHarness({ now: () => 100000 });
    await events.play({ id: 'a', sound: 'rain' });
    await events.play({ id: 'a', sound: 'rain' });
    await events.play({ id: 'b', sound: 'rain', at: 60000 });
    await events.play({ id: 'c', sound: 'rain', at: 95000 });
    assert.equal(played.length, 2);
  });

  test('uses the configured channel only when the bot is not in one', async () => {
    const away = createHarness({ connected: [], env: { EVENTS_CHANNEL_ID: '999' } });
    await away.events.play({ sound: 'rain' });
    assert.deepEqual(away.played, [['!noises/rain.wav', '999']]);
    const nowhere = createHarness({ connected: [] });
    assert.equal(await nowhere.events.play({ sound: 'rain' }), false);
    assert.match(warnings.mock.calls[0].arguments[0], /EVENTS_CHANNEL_ID/);
  });

  test('a flood of events is limited', async () => {
    let time = 0;
    const { events, played } = createHarness({ now: () => time });
    for (let i = 0; i < 50; i += 1) await events.play({ id: i, sound: 'rain' });
    assert.equal(played.length, 30);
    time = 10000;
    await events.play({ id: 'later', sound: 'rain' });
    assert.equal(played.length, 31);
  });

  test('starts and stops the chosen source, and stays off otherwise', async () => {
    const { events, played, source } = createHarness();
    assert.equal(events.start(), true);
    assert.equal(events.start(), false);
    source.onEvents([{ id: 1, sound: 'rain' }]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(played.length, 1);
    await events.stop();
    assert.equal(source.stopped, true);
    for (const EVENTS_SOURCE of ['', 'off', 'carrier-pigeon', 'constructor']) {
      assert.equal(createHarness({ env: { EVENTS_SOURCE } }).events.start(), false);
    }
  });

  test('a badly configured source leaves the bot running', () => {
    const service = { getNoiseFolderName: () => '!noises', getConnectedChannelIds: () => [] };
    assert.equal(createSoundEvents(service, { env: { EVENTS_SOURCE: 'http' } }).start(), false);
    assert.equal(createSoundEvents(service, { env: { EVENTS_SOURCE: 'http', EVENTS_URL: 'file:///etc' } }).start(), false);
    assert.equal(createSoundEvents(service, { env: { EVENTS_SOURCE: 'firestore', EVENTS_FIRESTORE_PROJECT: 'p' } }).start(), false);
  });
});

describe('Web address event source', () => {
  test('ignores what is already there, then reports new events once', async () => {
    const requests = [];
    const answers = [
      { events: [{ id: 1, sound: 'old' }], cursor: 'c1' },
      { events: [{ id: 1, sound: 'old' }, { id: 2, sound: 'new' }], cursor: 'c2' },
      null,
      { events: [{ id: 2, sound: 'new' }, { id: 3, sound: 'newer' }, { sound: 'no id' }] }
    ];
    const server = http.createServer((req, res) => {
      const answer = requests.length < answers.length ? answers[requests.length] : { events: [] };
      requests.push([req.url, req.headers.authorization]);
      if (!answer) { res.statusCode = 503; return res.end(); }
      res.end(JSON.stringify(answer));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const got = [];
    const errors = [];
    const source = createHttpSource({
      EVENTS_URL: `http://127.0.0.1:${server.address().port}/feed?game=1`, EVENTS_TOKEN: 'token', EVENTS_POLL_MS: '250'
    });
    try {
      await new Promise(resolve => {
        source.start(events => { got.push(...events.map(event => event.id)); if (got.includes(3)) resolve(); }, error => errors.push(error.message));
      });
    } finally {
      source.stop();
      server.close();
    }
    assert.deepEqual(got, [2, 3]);
    assert.deepEqual(errors, ['the event address answered 503']);
    assert.deepEqual(requests.slice(0, 3), [
      ['/feed?game=1', 'Bearer token'], ['/feed?game=1&since=c1', 'Bearer token'], ['/feed?game=1&since=c2', 'Bearer token']
    ]);
  });
});

describe('Firestore event source', () => {
  const env = { EVENTS_FIRESTORE_PROJECT: 'demo', EVENTS_FIRESTORE_COLLECTION: 'games/one/sounds' };
  const change = (id, sound, type = 'added') => ({ type, doc: { id, get: key => (key === 'sound' ? sound : { toMillis: () => 5 }) } });

  test('skips the first answer and reports later additions, oldest first', async () => {
    let send;
    const closed = [];
    const sdk = {
      initializeApp: () => 'app', getFirestore: () => 'db', collection: (_db, name) => name, orderBy: () => {}, limit: () => {},
      query: name => name, deleteApp: async () => closed.push('app'),
      onSnapshot: (name, next) => { assert.equal(name, 'games/one/sounds'); send = next; return () => closed.push('listener'); }
    };
    const got = [];
    const source = createFirestoreSource(env, { loadSdk: () => sdk });
    source.start(events => got.push(...events), () => {});
    send({ docChanges: () => [change('old', 'rain')] });
    send({ docChanges: () => [change('b', 'thunder'), change('a', 'rain'), change('old', 'rain', 'removed')] });
    assert.deepEqual(got, [{ id: 'a', sound: 'rain', at: 5 }, { id: 'b', sound: 'thunder', at: 5 }]);
    await source.stop();
    assert.deepEqual(closed, ['listener', 'app']);
  });

  test('needs a project and a collection path', () => {
    assert.throws(() => createFirestoreSource({}), /PROJECT/);
    assert.throws(() => createFirestoreSource({ ...env, EVENTS_FIRESTORE_COLLECTION: 'games/one' }), /not a document/);
  });
});
