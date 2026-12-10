// Minimal unit tests for the MP4 helpers in tiktok-bypass.js.
// Run with: npm test   (node --test test/)
// No dependencies, no network, no real video files needed.
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { _internals, transformMp4, probeMp4 } = require('../tiktok-bypass.js');

const { parseMdhd, buildMvhdClean, buildStco, buildCo64, buildChunkOffsetBox, buildAvcc } = _internals;

function u32be(value) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, value >>> 0);
    return b;
}

function u64be(value) {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, BigInt(value));
    return b;
}

function concat(...arrs) {
    const total = arrs.reduce((n, a) => n + a.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const a of arrs) { out.set(a, off); off += a.length; }
    return out;
}

function strBytes(s) {
    return Uint8Array.from([...s].map((c) => c.charCodeAt(0)));
}

function buildBox(type, payload) {
    return concat(u32be(8 + payload.length), strBytes(type), payload);
}

function buildMdhdBox(version, timescale, duration) {
    let payload;
    if (version === 0) {
        payload = concat(
            new Uint8Array([0, 0, 0, 0]), // version/flags
            u32be(0), u32be(0),           // creation, modification
            u32be(timescale), u32be(duration),
            new Uint8Array([0x55, 0xc4, 0, 0]), // language + pre_defined
        );
    } else {
        payload = concat(
            new Uint8Array([1, 0, 0, 0]), // version/flags
            u64be(0), u64be(0),           // creation, modification
            u32be(timescale), u64be(duration),
            new Uint8Array([0x55, 0xc4, 0, 0]),
        );
    }
    return buildBox('mdhd', payload);
}

function readU32At(buf, off) {
    return new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(off);
}

describe('parseMdhd', () => {
    it('reads version 0 (32-bit duration)', () => {
        const box = buildMdhdBox(0, 1000, 60000);
        const r = parseMdhd(box, { offset: 0, size: box.length });
        assert.equal(r.version, 0);
        assert.equal(r.timescale, 1000);
        assert.equal(r.duration, 60000);
        assert.equal(r.durationMs, 60000);
    });

    it('reads version 1 (64-bit duration, iPhone/HEVC style)', () => {
        const box = buildMdhdBox(1, 600, 36000);
        const r = parseMdhd(box, { offset: 0, size: box.length });
        assert.equal(r.version, 1);
        assert.equal(r.timescale, 600);
        assert.equal(r.duration, 36000);
        assert.equal(r.durationMs, 60000);
    });

    it('throws on missing box and unsupported version', () => {
        assert.throws(() => parseMdhd(new Uint8Array(0), null), /mdhd/);
        const bad = buildBox('mdhd', new Uint8Array([2, 0, 0, 0]));
        assert.throws(() => parseMdhd(bad, { offset: 0, size: bad.length }), /không hỗ trợ/);
    });
});

describe('buildMvhdClean', () => {
    it('writes a spec-correct version 1 mvhd (104-byte payload)', () => {
        const box = buildMvhdClean(1000, 3, 123456);
        assert.equal(box.length, 112); // 8-byte header + 104 payload
        assert.equal(String.fromCharCode(...box.subarray(4, 8)), 'mvhd');
        assert.equal(box[8], 1); // version
        assert.equal(readU32At(box, 8 + 20), 1000); // timescale
        assert.equal(
            new DataView(box.buffer).getBigUint64(8 + 24),
            123456n,
        ); // duration
        // unity matrix at payload offset 40
        const matrix = [];
        for (let i = 0; i < 9; i++) matrix.push(readU32At(box, 8 + 40 + i * 4));
        assert.deepEqual(matrix, [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000]);
        assert.equal(readU32At(box, 8 + 100), 3); // next_track_ID
    });
});

describe('chunk offsets (stco/co64)', () => {
    it('buildStco round-trips 32-bit offsets', () => {
        const box = buildStco([100, 200, 300]);
        assert.equal(String.fromCharCode(...box.subarray(4, 8)), 'stco');
        assert.equal(readU32At(box, 8 + 4), 3);
        assert.deepEqual(
            [0, 1, 2].map((i) => readU32At(box, 8 + 8 + i * 4)),
            [100, 200, 300],
        );
    });

    it('buildCo64 preserves offsets above 4 GiB', () => {
        const big = 0x100000005; // 4 GiB + 5
        const box = buildCo64([big, 42]);
        assert.equal(String.fromCharCode(...box.subarray(4, 8)), 'co64');
        const dv = new DataView(box.buffer);
        assert.equal(dv.getBigUint64(8 + 8), BigInt(big));
        assert.equal(dv.getBigUint64(8 + 16), 42n);
    });

    it('buildChunkOffsetBox picks co64 only when needed', () => {
        assert.equal(String.fromCharCode(...buildChunkOffsetBox([1, 2], false).subarray(4, 8)), 'stco');
        assert.equal(String.fromCharCode(...buildChunkOffsetBox([0x100000000], false).subarray(4, 8)), 'co64');
        assert.equal(String.fromCharCode(...buildChunkOffsetBox([1], true).subarray(4, 8)), 'co64');
    });
});

describe('buildAvcc', () => {
    it('keeps the original profile byte (no forced High Profile)', () => {
        const payload = new Uint8Array([0x01, 0x4d, 0x00, 0x1f, 0xff]);
        const box = buildAvcc(payload);
        assert.equal(String.fromCharCode(...box.subarray(4, 8)), 'avcC');
        assert.equal(box[8 + 1], 0x4d); // Main profile, untouched
    });
});

describe('transformMp4 guards', () => {
    it('refuses fragmented MP4 instead of producing a broken file', async () => {
        const file = concat(
            buildBox('ftyp', concat(strBytes('isom'), new Uint8Array(12))),
            buildBox('moov', new Uint8Array(0)),
            buildBox('moof', new Uint8Array(0)),
            buildBox('mdat', new Uint8Array(0)),
        );
        await assert.rejects(() => transformMp4(file), /fragmented/);
    });

    it('rejects files without moov/mdat', async () => {
        const file = buildBox('ftyp', concat(strBytes('isom'), new Uint8Array(12)));
        await assert.rejects(() => transformMp4(file), /moov\/mdat/);
    });
});

describe('probeMp4', () => {
    it('detects avcC vs hvcC from head/tail slices', async () => {
        const avc = await probeMp4(new Blob([concat(new Uint8Array(100), strBytes('avcC'))]));
        assert.equal(avc.isH265, false);
        const hevc = await probeMp4(new Blob([concat(new Uint8Array(100), strBytes('hvcC'))]));
        assert.equal(hevc.isH265, true);
        const none = await probeMp4(new Blob([new Uint8Array(100)]));
        assert.equal(none.isH265, null);
    });
});

describe('transformMp4 end-to-end (synthetic file)', () => {
    function buildTkhd(trackId, durationMs) {
        const payload = concat(
            new Uint8Array([0, 0, 0, 0]), // version/flags
            u32be(0), u32be(0),           // creation, modification
            u32be(trackId), u32be(0),     // track ID, reserved
            u32be(durationMs),            // duration
            new Uint8Array(8),            // reserved
            new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0]), // layer, alt_group, volume, reserved
            new Uint8Array(36),           // matrix
            u32be(1920 << 16), u32be(1080 << 16), // width, height
        );
        return buildBox('tkhd', payload);
    }

    function buildHdlr(kind) {
        const payload = concat(
            u32be(0), u32be(0), strBytes(kind),
            new Uint8Array(12), strBytes('Handler\0'),
        );
        return buildBox('hdlr', payload);
    }

    function buildDinf() {
        const url = buildBox('url ', u32be(1));
        return buildBox('dinf', buildBox('dref', concat(u32be(0), u32be(1), url)));
    }

    function buildVideoStsd() {
        const visual = concat(
            new Uint8Array(6), // reserved
            new Uint8Array([0, 1]), // data_reference_index
            new Uint8Array(16), // pre_defined + reserved
            new Uint8Array([0x07, 0x80, 0x04, 0x38]), // width 1920, height 1080
            u32be(0x00480000), u32be(0x00480000), u32be(0), // resolutions, reserved
            new Uint8Array([0, 1]), // frame_count
            new Uint8Array(32), // compressorname
            new Uint8Array([0, 0x18, 0xff, 0xff]), // depth, pre_defined
        );
        assert.equal(visual.length, 78);
        const avcc = buildBox('avcC', new Uint8Array([0x01, 0x64, 0x00, 0x1f, 0xff, 0xe1, 0x00, 0x01, 0x00]));
        const entry = buildBox('avc1', concat(visual, avcc));
        return buildBox('stsd', concat(u32be(0), u32be(1), entry));
    }

    function buildAudioStsd() {
        const entryBody = concat(
            new Uint8Array(6), new Uint8Array([0, 1]), // reserved, data ref
            new Uint8Array(8), // reserved
            new Uint8Array([0, 2, 0, 16, 0, 0, 0, 0]), // channels, samplesize, predef, reserved
            u32be(48000 << 16), // sample rate
        );
        const entry = buildBox('mp4a', concat(entryBody, buildBox('esds', u32be(0))));
        return buildBox('stsd', concat(u32be(0), u32be(1), entry));
    }

    function stts(count, delta) {
        return buildBox('stts', concat(u32be(0), u32be(1), u32be(count), u32be(delta)));
    }
    function stsc() {
        return buildBox('stsc', concat(u32be(0), u32be(1), u32be(1), u32be(1), u32be(1)));
    }
    function stsz(sizes) {
        return buildBox('stsz', concat(u32be(0), u32be(0), u32be(sizes.length), ...sizes.map((s) => u32be(s))));
    }
    function stco(offsets) {
        return buildBox('stco', concat(u32be(0), u32be(offsets.length), ...offsets.map((o) => u32be(o))));
    }

    function buildMoov(videoChunkOff, audioChunkOff) {
        const videoTrak = buildBox('trak', concat(
            buildTkhd(1, 2000),
            buildBox('mdia', concat(
                buildMdhdBox(0, 1000, 2000),
                buildHdlr('vide'),
                buildBox('minf', concat(
                    buildBox('vmhd', new Uint8Array(12)),
                    buildDinf(),
                    buildBox('stbl', concat(
                        buildVideoStsd(), stts(2, 1000), stsc(), stsz([5, 7]), stco([videoChunkOff]),
                    )),
                )),
            )),
        ));
        const audioTrak = buildBox('trak', concat(
            buildTkhd(2, 2000),
            buildBox('mdia', concat(
                buildMdhdBox(0, 48000, 96000),
                buildHdlr('soun'),
                buildBox('minf', concat(
                    buildBox('smhd', new Uint8Array(8)),
                    buildDinf(),
                    buildBox('stbl', concat(
                        buildAudioStsd(), stts(2, 1024), stsc(), stsz([4, 4]), stco([audioChunkOff]),
                    )),
                )),
            )),
        ));
        const mvhd = _internals.buildMvhdClean(1000, 3, 2000);
        return buildBox('moov', concat(mvhd, videoTrak, audioTrak));
    }

    it('rebuilds a valid FastStart file with correct chunk offsets', async () => {
        const ftyp = buildBox('ftyp', concat(strBytes('isom'), u32be(0x200), strBytes('isomiso2')));
        const moovDummy = buildMoov(0, 0);
        const mdatDataStart = ftyp.length + moovDummy.length + 8;
        const moov = buildMoov(mdatDataStart, mdatDataStart + 12);
        assert.equal(moov.length, moovDummy.length);
        const payload = concat(new Uint8Array(12).fill(0xaa), new Uint8Array(8).fill(0xbb));
        const file = concat(ftyp, moov, buildBox('mdat', payload));

        const out = await transformMp4(file);
        assert.ok(out instanceof Uint8Array);

        // Layout: ftyp, moov, free, mdat — moov before mdat (FastStart).
        const { findBox } = _internals;
        assert.equal(String.fromCharCode(...out.subarray(4, 8)), 'ftyp');
        const outMoov = findBox(out, 'moov');
        assert.ok(outMoov, 'output has moov');
        const outMdat = findBox(out, 'mdat');
        assert.ok(outMdat, 'output has mdat');
        assert.ok(outMoov.offset < outMdat.offset, 'moov comes before mdat');
        assert.equal(out.length, 32 + outMoov.size + 12 + 8 + payload.length);

        // mvhd keeps the real duration (2000 ms).
        const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf']);
        function findAllBoxes(buf, type, start, end) {
            const found = [];
            let pos = start;
            while (pos + 8 <= end) {
                const size = readU32At(buf, pos);
                const t = String.fromCharCode(...buf.subarray(pos + 4, pos + 8));
                if (size < 8 || pos + size > end) break;
                if (t === type) found.push({ offset: pos, size });
                if (CONTAINERS.has(t)) found.push(...findAllBoxes(buf, type, pos + 8, pos + size));
                pos += size;
            }
            return found;
        }
        const mvhdBoxes = findAllBoxes(out, 'mvhd', outMoov.offset, outMoov.offset + outMoov.size);
        assert.equal(mvhdBoxes.length, 1);
        assert.equal(new DataView(out.buffer).getBigUint64(mvhdBoxes[0].offset + 8 + 24), 2000n);

        // Chunk offsets point at the new mdat payload; payload bytes intact.
        const newMdatStart = 32 + outMoov.size + 12 + 8;
        const stcoBoxes = findAllBoxes(out, 'stco', outMoov.offset, outMoov.offset + outMoov.size);
        assert.equal(stcoBoxes.length, 2); // video track, then audio track
        assert.equal(readU32At(out, stcoBoxes[0].offset + 16), newMdatStart);
        assert.equal(readU32At(out, stcoBoxes[1].offset + 16), newMdatStart + 12);
        assert.deepEqual([...out.subarray(newMdatStart, newMdatStart + 12)], new Array(12).fill(0xaa));
        assert.deepEqual([...out.subarray(newMdatStart + 12, newMdatStart + 20)], new Array(8).fill(0xbb));
    });
});
