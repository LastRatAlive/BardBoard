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
const { Readable } = require('stream');

// Everything is 48 kHz, stereo, signed 16-bit PCM, handled in 20 ms frames.
const FRAME_BYTES = 3840;
const FRAME_SAMPLES = FRAME_BYTES / 2;
const PEAK = 32767 * 0.95;
const DUCKED = 0.5;
const DUCK_STEP = 0.1;
const LIMIT_RELEASE = 0.02;
const MAX_SOUNDS = 8;

// Mixes any number of short sounds over an optional music stream while it plays.
// With music, the mix ends when the music does. Without music, it ends after the last sound.
class SoundMixer extends Readable {
  constructor(music = null) {
    super({ highWaterMark: FRAME_BYTES });
    this.music = music;
    this.musicEnded = false;
    this.musicGain = 1;
    // Set from outside at any time, so the music and the sounds can be turned up separately.
    this.musicVolume = 1;
    this.soundVolume = 1;
    this.limiterGain = 1;
    this.sounds = [];
    this.wanted = false;
    this.finished = false;
    if (music) {
      this.watch(music, () => { this.musicEnded = true; });
    }
  }

  get soundCount() {
    return this.sounds.length;
  }

  // `stop` is called once, when the sound ends, is pushed out, or the mixer is destroyed.
  addSound(stream, { gain = 1, name = null, stop = () => {} } = {}) {
    if (this.destroyed || this.finished) {
      stop();
      stream.destroy();
      return false;
    }
    if (this.sounds.length >= MAX_SOUNDS) this.removeSound(this.sounds[0]);
    const sound = { stream, gain, name, stop, ending: false };
    this.sounds.push(sound);
    this.watch(stream, () => this.removeSound(sound));
    return true;
  }

  // Cuts off every sound with this name. Each fades out over one frame, so it doesn't click.
  stopSounds(name) {
    const matching = this.sounds.filter(sound => sound.name === name && !sound.ending);
    for (const sound of matching) sound.ending = true;
    if (matching.length) this.pump();
    return matching.length;
  }

  removeSound(sound) {
    const index = this.sounds.indexOf(sound);
    if (index < 0) return;
    this.sounds.splice(index, 1);
    sound.stop();
    // A stream with unread audio would otherwise stay open.
    sound.stream.destroy();
  }

  watch(stream, onEnd) {
    let ended = false;
    const finish = () => {
      if (ended) return;
      ended = true;
      onEnd();
      this.pump();
    };
    stream.on('readable', () => this.pump());
    stream.once('end', finish);
    stream.once('close', finish);
    stream.once('error', finish);
  }

  _read() {
    this.wanted = true;
    this.pump();
  }

  pump() {
    if (!this.wanted || this.destroyed) return;

    let base = null;
    if (this.music) {
      base = this.musicEnded ? null : this.music.read(FRAME_BYTES);
      if (!base) {
        if (this.musicEnded) this.finish();
        return;
      }
    } else if (this.sounds.length === 0) {
      this.finish();
      return;
    }

    const layers = [];
    for (const sound of [...this.sounds]) {
      const chunk = sound.stream.read(FRAME_BYTES);
      if (chunk) layers.push({ chunk, gain: sound.gain, ending: sound.ending });
      if (sound.ending) this.removeSound(sound);
    }
    if (!base && !layers.length && !this.sounds.length) {
      this.finish();
      return;
    }
    // Sounds still starting up must not hold back the music, but alone there is nothing to play yet.
    if (!base && layers.length === 0) return;

    this.wanted = false;
    this.push(this.mix(base, layers));
  }

  finish() {
    this.finished = true;
    this.wanted = false;
    this.push(null);
  }

  mix(base, layers) {
    if (base && !layers.length && this.musicGain === 1 && this.musicVolume === 1 && this.limiterGain === 1) return base;

    const samples = base ? Math.floor(base.length / 2) : FRAME_SAMPLES;
    const mixed = new Float32Array(samples);

    if (base) {
      const target = layers.length ? DUCKED : 1;
      const from = this.musicGain;
      const to = Math.abs(target - from) <= DUCK_STEP ? target : from + Math.sign(target - from) * DUCK_STEP;
      for (let i = 0; i < samples; i += 1) {
        mixed[i] = base.readInt16LE(i * 2) * (from + ((to - from) * (i / samples))) * this.musicVolume;
      }
      this.musicGain = to;
    }
    for (const { chunk, gain, ending } of layers) {
      const count = Math.min(samples, Math.floor(chunk.length / 2));
      for (let i = 0; i < count; i += 1) {
        mixed[i] += chunk.readInt16LE(i * 2) * gain * this.soundVolume * (ending ? 1 - (i / count) : 1);
      }
    }

    // Turn the whole mix down when sounds pile up, then let it recover gradually.
    let peak = 0;
    for (let i = 0; i < samples; i += 1) peak = Math.max(peak, Math.abs(mixed[i]));
    const allowed = peak > PEAK ? PEAK / peak : 1;
    this.limiterGain = Math.min(allowed, this.limiterGain + LIMIT_RELEASE);

    const out = Buffer.allocUnsafe(samples * 2);
    for (let i = 0; i < samples; i += 1) {
      out.writeInt16LE(Math.round(mixed[i] * this.limiterGain), i * 2);
    }
    return out;
  }

  _destroy(error, callback) {
    for (const sound of [...this.sounds]) this.removeSound(sound);
    this.music?.destroy();
    callback(error);
  }
}

module.exports = { SoundMixer, FRAME_BYTES, MAX_SOUNDS };
