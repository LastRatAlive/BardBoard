const assert = require('node:assert/strict');
const { PassThrough, Readable } = require('node:stream');
const { describe, test } = require('node:test');
const { SoundMixer, FRAME_BYTES, MAX_SOUNDS } = require('../server/services/soundMixer');
const { createSpy } = require('../test-support/http');

function pcm(value, frames) {
  const buffer = Buffer.alloc(FRAME_BYTES * frames);
  for (let i = 0; i < buffer.length; i += 2) buffer.writeInt16LE(value, i);
  return buffer;
}

const streamOf = (value, frames) => Readable.from([pcm(value, frames)], { objectMode: false });
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

async function collect(mixer) {
  const chunks = [];
  for await (const chunk of mixer) chunks.push(chunk);
  const all = Buffer.concat(chunks);
  // One sample from the end of each 20 ms frame.
  const frames = [];
  for (let end = FRAME_BYTES; end <= all.length; end += FRAME_BYTES) frames.push(all.readInt16LE(end - 2));
  return frames;
}

describe('Sound mixer', () => {
  test('music without sounds passes through unchanged', async () => {
    assert.deepEqual(await collect(new SoundMixer(streamOf(1000, 4))), [1000, 1000, 1000, 1000]);
  });

  test('several sounds play together over the music, which dips and recovers', async () => {
    const mixer = new SoundMixer(streamOf(1000, 40));
    const first = new PassThrough();
    const second = new PassThrough();
    first.end(pcm(200, 15));
    second.end(pcm(30, 10));
    mixer.addSound(first);
    mixer.addSound(second, { gain: 2 });
    await nextTurn();
    const frames = await collect(mixer);
    assert.equal(frames.length, 40);
    assert.equal(frames[8], 500 + 200 + 60);
    assert.equal(frames[13], 500 + 200);
    assert.equal(frames.at(-1), 1000);
    assert.equal(mixer.soundCount, 0);
  });

  test('music and sounds have separate volumes that can change while playing', async () => {
    const mixer = new SoundMixer(streamOf(1000, 30));
    mixer.musicVolume = 0.2;
    mixer.soundVolume = 2;
    mixer.addSound(streamOf(200, 15));
    await nextTurn();
    const frames = await collect(mixer);
    assert.equal(frames[8], 100 + 400);
    assert.equal(frames.at(-1), 200);
  });

  test('sounds without music end the mix after the last one', async () => {
    const mixer = new SoundMixer();
    mixer.addSound(streamOf(200, 2));
    mixer.addSound(streamOf(30, 4));
    const frames = await collect(mixer);
    assert.equal(Math.max(...frames), 230);
    assert.equal(frames.filter(value => value >= 200).length, 2);
    assert.equal(mixer.addSound(new PassThrough()), false);
  });

  test('a sound that is slow to start does not hold back the music', async () => {
    const mixer = new SoundMixer(streamOf(1000, 3));
    mixer.addSound(new PassThrough());
    assert.equal((await collect(mixer)).length, 3);
  });

  test('loud sounds are turned down instead of clipping', async () => {
    const mixer = new SoundMixer();
    for (let i = 0; i < 4; i += 1) mixer.addSound(streamOf(30000, 3));
    const frames = await collect(mixer);
    assert.equal(Math.max(...frames) <= 32767 * 0.951, true);
    assert.equal(Math.min(...frames) > 25000, true);
  });

  test('the oldest sound makes room for a new one, and destroying stops them all', () => {
    const mixer = new SoundMixer();
    const stops = Array.from({ length: MAX_SOUNDS + 1 }, () => createSpy());
    const streams = stops.map(() => new PassThrough());
    stops.forEach((stop, i) => mixer.addSound(streams[i], { stop }));
    assert.equal(mixer.soundCount, MAX_SOUNDS);
    assert.deepEqual(stops.map(stop => stop.calls.length), [1, ...Array(MAX_SOUNDS).fill(0)]);
    mixer.destroy();
    return nextTurn().then(() => assert.equal(stops.every(stop => stop.calls.length === 1), true))
      .then(() => assert.equal(streams.every(stream => stream.destroyed), true));
  });

  test('a named sound can be cut off while the rest carries on', async () => {
    const mixer = new SoundMixer(streamOf(1000, 30));
    const stop = createSpy();
    const fuse = new PassThrough();
    const other = new PassThrough();
    fuse.write(pcm(200, 25));
    other.end(pcm(30, 25));
    mixer.addSound(fuse, { name: 'fuse', stop });
    mixer.addSound(other, { name: 'other' });
    await nextTurn();
    for (let i = 0; i < 10; i += 1) mixer.read(FRAME_BYTES);
    assert.equal(mixer.stopSounds('fuse'), 1);
    assert.equal(mixer.stopSounds('fuse'), 0);
    const frames = await collect(mixer);
    assert.equal(frames.at(-10), 500 + 30);
    assert.equal(stop.calls.length, 1);
    assert.equal(fuse.destroyed, true);
  });

  test('cutting off the only sound ends the mix, which then takes no more', async () => {
    for (const audio of [pcm(200, 50), null]) {
      const mixer = new SoundMixer();
      const fuse = new PassThrough();
      if (audio) fuse.write(audio);
      mixer.addSound(fuse, { name: 'fuse' });
      const frames = collect(mixer);
      await nextTurn();
      mixer.stopSounds('fuse');
      assert.equal(mixer.soundCount === 0 || (await frames).length < 50, true);
      await frames;
      assert.equal(mixer.addSound(new PassThrough()), false);
    }
  });

  test('a failing sound is dropped and the music continues', async () => {
    const mixer = new SoundMixer(streamOf(1000, 3));
    const broken = new PassThrough();
    mixer.addSound(broken);
    broken.destroy(new Error('decode failed'));
    assert.equal((await collect(mixer)).length, 3);
    assert.equal(mixer.soundCount, 0);
  });
});
