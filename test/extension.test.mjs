import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadInjectHelpers(pathname = '/', opts = {}) {
  const src = fs.readFileSync(path.join(ROOT, 'src/inject.js'), 'utf8');
  const exported = src.replace(
    /\}\)\(\);\s*$/,
    `return { state, formatTime, selectQualityLevel, parseMediaPlaylist, avcKeyframe, tsKeyframe, mp4Boxes, mp4Init, mp4Keyframe, mp4VideoFragment, channelFromUrl, buildDirectVodUrl, hiddenRecording, hiddenRecordingPath, syncFfzAudio, onNativePause, onNativePlay, notePauseIntent, goLive };\n})();`,
  );

  const loc = { pathname };
  let now = opts.now ?? Date.now();
  const FakeDate = class extends Date {
    static now() { return now; }
  };
  const dataset = { trEnabled: 'false' };
  const events = [];
  const sandbox = {
    console: { log() {}, error() {} },
    URL,
    URLSearchParams,
    Uint8Array,
    TextEncoder,
    crypto: globalThis.crypto,
    Map,
    Set,
    Date: FakeDate,
    Math,
    Number,
    String,
    Array,
    Object,
    Promise,
    Error,
    parseInt,
    parseFloat,
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) { this.type = type; this.detail = init.detail; }
    },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    MutationObserver: class { observe() {} disconnect() {} },
    location: loc,
    history: { pushState() {}, replaceState() {} },
    window: { addEventListener() {} },
    document: {
      readyState: 'loading',
      cookie: '',
      documentElement: { dataset },
      addEventListener() {},
      dispatchEvent(ev) { events.push(ev); },
      querySelector: opts.querySelector || (() => null),
      getElementById: () => null,
    },
  };
  const helpers = vm.runInNewContext(exported, sandbox, { filename: 'src/inject.js' });
  return {
    helpers,
    dataset,
    events,
    setPathname: (p) => { loc.pathname = p; },
    advanceTime: (ms) => { now += ms; },
  };
}

// ─── Helper builders for binary parser tests ────────────────────────────────

function u32be(n) {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

function makeBox(type, payload) {
  const body = Array.from(payload);
  const size = 8 + body.length;
  return new Uint8Array([
    ...u32be(size),
    type.charCodeAt(0), type.charCodeAt(1), type.charCodeAt(2), type.charCodeAt(3),
    ...body,
  ]);
}

function concatBytes(...arrays) {
  const total = arrays.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function encodePts(pts) {
  const p = BigInt(pts);
  return [
    0x21 | Number(((p >> 30n) & 0x07n) << 1n),
    Number((p >> 22n) & 0xffn),
    0x01 | Number(((p >> 15n) & 0x7fn) << 1n),
    Number((p >> 7n) & 0xffn),
    0x01 | Number((p & 0x7fn) << 1n),
  ];
}

function makeTsPacket(pid, unitStart, payload) {
  const pkt = new Uint8Array(188);
  pkt.fill(0xff);
  pkt[0] = 0x47;
  pkt[1] = (unitStart ? 0x40 : 0x00) | ((pid >> 8) & 0x1f);
  pkt[2] = pid & 0xff;
  pkt[3] = 0x10; // payload only
  pkt.set(payload, 4);
  return pkt;
}

// ─── Tests: inject.js ───────────────────────────────────────────────────────

describe('inject.js helpers', () => {
  const { helpers, setPathname } = loadInjectHelpers();

  it('formatTime always formats as hh:mm:ss', () => {
    assert.equal(helpers.formatTime(0), '00:00:00');
    assert.equal(helpers.formatTime(-5), '00:00:00');
    assert.equal(helpers.formatTime(59.9), '00:00:59');
    assert.equal(helpers.formatTime(3661), '01:01:01');
  });

  it('channelFromUrl parses logins case-insensitively and ignores Twitch routes', () => {
    setPathname('/XQC');
    assert.equal(helpers.channelFromUrl(), 'xqc');
    setPathname('/directory');
    assert.equal(helpers.channelFromUrl(), null);
    setPathname('/videos/12345');
    assert.equal(helpers.channelFromUrl(), null);
    setPathname('/');
    assert.equal(helpers.channelFromUrl(), null);
  });

  it('selectQualityLevel picks highest bitrate for Source, matches fps, and handles Auto', () => {
    // hls.js orders levels ascending by bitrate/height
    const levels = [
      { height: 160, bitrate: 300_000, frameRate: 30 },
      { height: 720, bitrate: 3_500_000, frameRate: 60 },
      { height: 1080, bitrate: 4_500_000, frameRate: 30 },
      { height: 1080, bitrate: 8_500_000, frameRate: 60 },
    ];

    assert.equal(helpers.selectQualityLevel(levels, 'Auto'), -1);
    assert.equal(helpers.selectQualityLevel(levels, '1080p60 (Source)'), 3);
    assert.equal(helpers.selectQualityLevel(levels, '1080p30'), 2);
    assert.equal(helpers.selectQualityLevel(levels, '720p60'), 1);
    assert.equal(helpers.selectQualityLevel(levels, 'Source'), 3);
    assert.equal(helpers.selectQualityLevel(levels, '1440p60 (Source)'), 3);
    assert.equal(helpers.selectQualityLevel(levels, '480p30'), null);
  });

  it('parseMediaPlaylist resolves URLs, accumulates duration, and rewrites -unmuted to -muted', () => {
    const m3u8 = [
      '#EXTM3U',
      '#EXT-X-MAP:URI="init-0.mp4"',
      '#EXTINF:10.0,',
      '0.ts',
      '#EXTINF:10.0,',
      '1-unmuted.ts',
    ].join('\n');
    const parsed = helpers.parseMediaPlaylist(m3u8, 'https://cdn.example/vod/160p30/index-dvr.m3u8');
    assert.equal(parsed.init, 'https://cdn.example/vod/160p30/init-0.mp4');
    assert.equal(parsed.end, 20);
    assert.deepEqual(structuredClone(parsed.segments), [
      { start: 0, url: 'https://cdn.example/vod/160p30/0.ts' },
      { start: 10, url: 'https://cdn.example/vod/160p30/1-muted.ts' },
    ]);
  });

  it('avcKeyframe extracts codec from SPS + IDR and rejects non-IDR slices', () => {
    const idr = new Uint8Array([0, 0, 1, 0x67, 0x4d, 0x40, 0x1e, 0, 0, 1, 0x65, 0x88, 0, 0, 0, 0]);
    assert.deepEqual(structuredClone(helpers.avcKeyframe(idr)), { codec: 'avc1.4d401e' });

    const nonIdr = new Uint8Array([0, 0, 1, 0x41, 0x9a, 0x00, 0x00, 0x00, 0, 0]);
    assert.equal(helpers.avcKeyframe(nonIdr), null);
  });

  it('tsKeyframe parses PAT/PMT and extracts H.264 IDR keyframe and PTS', () => {
    // PAT pointing program 1 -> PMT PID 0x100
    const pat = makeTsPacket(0, true, new Uint8Array([
      0x00, // pointer field
      0x00, 0xb0, 0x0d, // table_id=0, section_length=13
      0x00, 0x01, 0xc1, 0x00, 0x00,
      0x00, 0x01, 0xe1, 0x00, // program 1 -> PID 0x100
      0x00, 0x00, 0x00, 0x00, // CRC placeholder
    ]));
    // PMT pointing H.264 (0x1b) -> video PID 0x101
    const pmt = makeTsPacket(0x100, true, new Uint8Array([
      0x00, // pointer field
      0x02, 0xb0, 0x12, // table_id=2, section_length=18
      0x00, 0x01, 0xc1, 0x00, 0x00,
      0xe1, 0x01, 0xf0, 0x00, // PCR PID, program_info_length=0
      0x1b, 0xe1, 0x01, 0xf0, 0x00, // H.264 stream on PID 0x101
      0x00, 0x00, 0x00, 0x00, // CRC placeholder
    ]));
    const pts1 = 90000 * 10; // 10s
    const pes1 = new Uint8Array([
      0x00, 0x00, 0x01, 0xe0, 0x00, 0x00, 0x80, 0x80, 0x05,
      ...encodePts(pts1),
      0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x1f, // SPS
      0x00, 0x00, 0x01, 0x65, 0x88,             // IDR
    ]);
    const pts2 = 90000 * 12; // 12s (next PES flushes pes1)
    const pes2 = new Uint8Array([
      0x00, 0x00, 0x01, 0xe0, 0x00, 0x00, 0x80, 0x80, 0x05,
      ...encodePts(pts2),
    ]);
    const stream = concatBytes(
      pat,
      pmt,
      makeTsPacket(0x101, true, pes1),
      makeTsPacket(0x101, true, pes2),
    );

    const origin = helpers.tsKeyframe(stream, null);
    assert.deepEqual(structuredClone(origin), { videoPid: 0x101, ticks: pts1, rate: 90000 });

    const kf = helpers.tsKeyframe(stream, 0x101);
    assert.equal(kf.codec, 'avc1.64001f');
    assert.equal(kf.ticks, pts1);
    assert.equal(kf.rate, 90000);
    assert.equal(kf.byte, 188 * 2);
  });

  it('mp4Init and mp4Keyframe parse fMP4 init + moof/mdat sync sample', () => {
    // Build minimal moov -> trak (tkhd + mdia (mdhd + hdlr('vide') + minf/stbl/stsd/avc1/avcC))
    const tkhdPayload = new Uint8Array(24);
    tkhdPayload.set(u32be(1), 12); // trackId = 1 (v0)
    const tkhd = makeBox('tkhd', tkhdPayload);

    const mdhdPayload = new Uint8Array(24);
    mdhdPayload.set(u32be(90000), 12); // timescale = 90000 (v0)
    const mdhd = makeBox('mdhd', mdhdPayload);

    const hdlrPayload = new Uint8Array(16);
    hdlrPayload.set([0x76, 0x69, 0x64, 0x65], 8); // 'vide'
    const hdlr = makeBox('hdlr', hdlrPayload);

    const avcC = makeBox('avcC', new Uint8Array([0x01, 0x64, 0x00, 0x28, 0xff]));
    const avc1 = makeBox('avc1', concatBytes(new Uint8Array(78), avcC));
    const stsd = makeBox('stsd', concatBytes(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]), avc1));
    const stbl = makeBox('stbl', stsd);
    const minf = makeBox('minf', stbl);
    const mdia = makeBox('mdia', concatBytes(mdhd, hdlr, minf));
    const trak = makeBox('trak', concatBytes(tkhd, mdia));
    const moov = makeBox('moov', trak);

    const init = helpers.mp4Init(moov);
    assert.equal(init.trackId, 1);
    assert.equal(init.timescale, 90000);
    assert.equal(init.codec, 'avc1.640028');

    // Build moof + mdat with 4-byte sample payload
    const mfhd = makeBox('mfhd', new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]));
    const tfhd = makeBox('tfhd', new Uint8Array([0, 0, 0, 0, ...u32be(1)])); // trackId=1
    const tfdt = makeBox('tfdt', new Uint8Array([0, 0, 0, 0, ...u32be(180000)])); // dts=2s
    const sampleData = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);

    // Compute moof size with placeholder trun so dataOffset points right into mdat body
    const buildMoof = (dataOffset) => {
      // trFlags: 0x000205 = data_offset (0x1) | first_sample_flags (0x4) | sample_size (0x200)
      const trun = makeBox('trun', new Uint8Array([
        0x00, 0x00, 0x02, 0x05,
        ...u32be(1),          // sample_count = 1
        ...u32be(dataOffset), // data_offset
        ...u32be(0x00000000), // first_sample_flags (sync = !(flags & 0x10000) -> true)
        ...u32be(sampleData.length),
      ]));
      const traf = makeBox('traf', concatBytes(tfhd, tfdt, trun));
      return makeBox('moof', concatBytes(mfhd, traf));
    };
    const moofSize = buildMoof(0).length;
    const moof = buildMoof(moofSize + 8); // +8 for mdat header
    const mdat = makeBox('mdat', sampleData);
    const frag = concatBytes(moof, mdat);

    const kf = helpers.mp4Keyframe(frag, init, true);
    assert.equal(kf.codec, 'avc1.640028');
    assert.equal(kf.ticks, 180000);
    assert.deepEqual(Array.from(kf.data), [0xde, 0xad, 0xbe, 0xef]);
  });

  it('hiddenRecording derives the CDN path of an unpublished live recording', async () => {
    const { helpers } = loadInjectHelpers();
    const vod = helpers.hiddenRecording('abby_', { id: 318483098595, createdAt: '2026-11-26T12:24:16Z' }, [
      { node: { seekPreviewsURL: 'https://d3stzm2eumvgb4.cloudfront.net/x/storyboards/1-info.json' } },
      { node: { seekPreviewsURL: 'https://d3stzm2eumvgb4.cloudfront.net/y/storyboards/2-info.json' } },
      { node: { seekPreviewsURL: null } },
    ]);
    assert.equal(vod.id, 'stream-318483098595');
    assert.deepEqual([...vod.hidden.hosts], ['d3stzm2eumvgb4.cloudfront.net']);
    // Path of a real (published) VOD of that broadcast
    assert.equal(await helpers.hiddenRecordingPath(vod.hidden), 'e013a02297fd13cad55a_abby__318483098595_1795695856');
  });

  it('syncFfzAudio routes vodVideo through FFZ compressor, handles bypass toggle and AudioContext reset', () => {
    function makeMockAudioContext() {
      const dest = { name: 'destination' };
      return {
        state: 'running',
        destination: dest,
        sourcesCreated: 0,
        createMediaElementSource() {
          this.sourcesCreated++;
          return {
            connectedTo: null,
            connect(target) { this.connectedTo = target; },
            disconnect() { this.connectedTo = null; },
          };
        },
        createDynamicsCompressor() {
          return {
            threshold: { value: -24 },
            knee: { value: 30 },
            ratio: { value: 12 },
            attack: { value: 0.003 },
            release: { value: 0.25 },
            connect() {},
          };
        },
        createGain() {
          return { gain: { value: 1 }, connect() {} };
        },
      };
    }

    const ctx1 = makeMockAudioContext();
    const comp1 = ctx1.createDynamicsCompressor();
    comp1.threshold.value = -50;
    const nv = { _ffz_context: ctx1, _ffz_compressor: comp1, _ffz_compressed: false };
    const container = {
      querySelector: (sel) => (sel === 'video:not(.tr-vod-video)' ? nv : null),
      closest: () => null,
      querySelectorAll: () => [],
    };
    const { helpers: h } = loadInjectHelpers('/', {
      querySelector: (sel) => (sel === '.video-player__container' ? container : null),
    });
    const vod = {};
    h.state.vodVideo = vod;

    // Compressor off: should not bind Web Audio at all
    h.syncFfzAudio();
    assert.equal(ctx1.sourcesCreated, 0);

    // Compressor on: binds vodVideo into FFZ's AudioContext and connects to FFZ's compressor
    nv._ffz_compressed = true;
    h.syncFfzAudio();
    assert.equal(ctx1.sourcesCreated, 1);
    assert.equal(vod._trAudioSrc.connectedTo, comp1);

    // Compressor toggled off mid-rewind: routes straight to destination
    nv._ffz_compressed = false;
    h.syncFfzAudio();
    assert.equal(vod._trAudioSrc.connectedTo, ctx1.destination);

    // FFZ resets to a new AudioContext: mirrors compressor + gain in vodVideo's existing context
    const ctx2 = makeMockAudioContext();
    const comp2 = ctx2.createDynamicsCompressor();
    comp2.threshold.value = -42;
    nv._ffz_context = ctx2;
    nv._ffz_compressor = comp2;
    nv._ffz_gain = { gain: { value: 1.5 } };
    nv._ffz_compressed = true;
    h.syncFfzAudio();
    assert.equal(vod._trFallbackComp.threshold.value, -42);
    assert.equal(vod._trFallbackGain.gain.value, 1.5);
    assert.equal(vod._trAudioSrc.connectedTo, vod._trFallbackComp);
  });

  it('live pause-and-resume records pausedAt, ignores brief pauses, and rewinds on resume', () => {
    const startMs = Date.UTC(2026, 0, 1, 12, 0, 0);
    const nv = {
      volume: 0.8,
      muted: false,
      paused: false,
      addEventListener() {},
      removeEventListener() {},
      play: () => Promise.resolve(),
    };
    const container = {
      querySelector: (sel) => (sel === 'video:not(.tr-vod-video)' ? nv : null),
      closest: () => null,
      querySelectorAll: () => [],
    };
    const { helpers: h, dataset, events, advanceTime } = loadInjectHelpers('/', {
      now: startMs + 600_000, // 10 minutes into stream
      querySelector: (sel) => (sel === '.video-player__container' ? container : null),
    });

    let startedAt = null;
    h.state.enabled = true;
    h.state.vodId = '12345';
    h.state.vodCreatedAt = new Date(startMs).toISOString();
    h.state.hlsReady = true;
    h.state.hlsInstance = {
      startLoad(pos) { startedAt = pos; },
      stopLoad() {},
    };
    h.state.vodVideo = {
      isConnected: true,
      currentTime: 0,
      duration: 620,
      volume: 1,
      muted: false,
      style: { display: 'none' },
      play: () => Promise.resolve(),
      pause() {},
    };

    const button = { closest: () => ({}) };
    const viewerPause = () => {
      h.notePauseIntent({ type: 'click', target: button });
      h.onNativePause();
    };

    // The player pausing by itself (stall, reconnect) -> recovers live, no rewind
    h.onNativePause();
    assert.equal(h.state.pausedAt, null);
    h.onNativePlay();
    assert.equal(h.state.isRewinding, false);

    // Same when a click to resume precedes the player's own pause
    nv.paused = true;
    h.notePauseIntent({ type: 'click', target: button });
    nv.paused = false;
    h.onNativePause();
    assert.equal(h.state.pausedAt, null);

    // Typing in chat is not a pause request; the K shortcut is
    h.notePauseIntent({ type: 'keydown', key: 'k', target: { tagName: 'TEXTAREA' } });
    h.onNativePause();
    assert.equal(h.state.pausedAt, null);
    h.notePauseIntent({ type: 'keydown', key: 'k', target: { tagName: 'BODY' } });
    h.onNativePause();
    assert.equal(h.state.pausedAt, 600);
    h.onNativePlay();

    // Pause at 600s, resume after 1s -> stays live (no rewind)
    viewerPause();
    assert.equal(h.state.pausedAt, 600);
    advanceTime(1000);
    h.onNativePlay();
    assert.equal(h.state.pausedAt, null);
    assert.equal(h.state.isRewinding, false);

    // Pause at 601s, click goLive -> clears pausedAt, stays live
    viewerPause();
    assert.equal(h.state.pausedAt, 601);
    h.goLive();
    assert.equal(h.state.pausedAt, null);

    // Pause at 601s, wait 30s, resume -> starts rewind right at 601s
    viewerPause();
    assert.equal(h.state.pausedAt, 601);
    advanceTime(30_000);
    h.onNativePlay();
    assert.equal(h.state.pausedAt, null);
    assert.equal(h.state.isRewinding, true);
    assert.equal(startedAt, 601);
    assert.equal(h.state.vodVideo.currentTime, 601);

    // Exposes dataset attributes + CustomEvent for companion extensions (e.g. Overchat)
    assert.equal(dataset.trRewinding, 'true');
    assert.equal(dataset.trVodId, '12345');
    assert.equal(events.at(-1)?.type, 'twitch-rewind-state');
    assert.deepEqual(structuredClone(events.at(-1)?.detail), { rewinding: true, vodId: '12345' });

    // Returning to live clears dataset attributes and emits state update
    h.goLive();
    assert.equal(dataset.trRewinding, undefined);
    assert.equal(dataset.trVodId, undefined);
    assert.deepEqual(structuredClone(events.at(-1)?.detail), { rewinding: false, vodId: '' });
  });
});

// ─── Tests: vod-unlock.js ───────────────────────────────────────────────────

describe('vod-unlock.js Worker patch and playlist builder', () => {
  it('patches blob: workers, skips unrelated workers, and builds playlist with per-quality bandwidth', async () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/vod-unlock.js'), 'utf8');
    const createdWorkers = [];
    const blobs = new Map();
    const revoked = [];
    let blobSeq = 0;

    class FakeWorker {
      constructor(url, options) {
        createdWorkers.push({ url, options });
      }
    }

    class FakeXHR {
      open(_method, url) { this._url = url; }
      overrideMimeType() {}
      send() {
        this.status = 200;
        this.responseText = '// original ivs worker';
      }
    }

    const sandbox = {
      console: { log() {}, error() {} },
      window: { Worker: FakeWorker },
      XMLHttpRequest: FakeXHR,
      Blob: class FakeBlob {
        constructor(parts) { this.text = parts.join(''); }
      },
      URL: {
        createObjectURL(blob) {
          const id = `blob:patched-${++blobSeq}`;
          blobs.set(id, blob.text);
          return id;
        },
        revokeObjectURL(url) { revoked.push(url); },
      },
      setTimeout(fn) { fn(); return 0; },
    };

    vm.runInNewContext(src, sandbox, { filename: 'src/vod-unlock.js' });

    // Unrelated non-blob worker should NOT be wrapped
    new sandbox.window.Worker('https://static.twitchcdn.net/other-worker.js', { type: 'module' });
    assert.equal(createdWorkers[0].url, 'https://static.twitchcdn.net/other-worker.js');
    assert.deepEqual(createdWorkers[0].options, { type: 'module' });

    // Blob worker SHOULD be patched and its blob URL revoked
    new sandbox.window.Worker('blob:https://www.twitch.tv/ivs-123', { name: 'ivs' });
    assert.equal(createdWorkers[1].url, 'blob:patched-1');
    assert.deepEqual(createdWorkers[1].options, { name: 'ivs' });
    assert.deepEqual(revoked, ['blob:patched-1']);

    // Execute the patched worker script in a mock worker scope and test sub-only unlock
    const patchedCode = blobs.get('blob:patched-1');
    const workerSelf = {
      console: { log() {}, error() {} },
      URL,
      Request,
      Response,
      Promise,
      Date,
      fetch: async (url) => {
        if (url.includes('usher.ttvnw.net/vod/999.m3u8')) {
          return new Response('Forbidden', { status: 403 });
        }
        if (url === 'https://gql.twitch.tv/gql') {
          return new Response(JSON.stringify({
            data: {
              video: {
                broadcastType: 'ARCHIVE',
                createdAt: '2026-01-01T00:00:00Z',
                seekPreviewsURL: 'https://d2nvs31859zcd8.cloudfront.net/abc123/storyboards/999-info.json',
                owner: { login: 'streamer' },
              },
            },
          }), { status: 200 });
        }
        if (url.includes('vod-secure.twitch.tv') && url.endsWith('.m3u8')) {
          return new Response('#EXTM3U\n0-unmuted.ts\n', { status: 200 });
        }
        if (url.endsWith('/chunked/index-dvr.m3u8') || url.endsWith('/720p60/index-dvr.m3u8')) {
          return new Response('#EXTM3U\n0.ts\n', { status: 200 });
        }
        return new Response('Not Found', { status: 404 });
      },
    };
    workerSelf.self = workerSelf;

    vm.runInNewContext(patchedCode, workerSelf, { filename: 'patched-worker.js' });

    const res = await workerSelf.fetch('https://usher.ttvnw.net/vod/999.m3u8');
    assert.equal(res.status, 200);
    const playlist = await res.text();
    assert.match(playlist, /BANDWIDTH=8534030[\s\S]*\/chunked\/index-dvr\.m3u8/);
    assert.match(playlist, /BANDWIDTH=3500000[\s\S]*\/720p60\/index-dvr\.m3u8/);

    const mutedRes = await workerSelf.fetch('https://vod-secure.twitch.tv/abc/chunked/index-dvr.m3u8');
    assert.equal(await mutedRes.text(), '#EXTM3U\n0-muted.ts\n');
  });
});
