/**
 * TikTok Video Optimizer Engine (Clean 2-Track & FastStart)
 * ISO Base Media File Format (MP4) Container Optimization
 *
 * Tiêu chuẩn Clean Master:
 * 1. 2-Track sạch 100% (Track 1: Video, Track 2: Audio).
 * 2. LOẠI BỎ HOÀN TOÀN Track 3 dummy audio padding và fake duration (khắc phục triệt để lỗi tua/seeking).
 * 3. Đồng bộ thời lượng mvhd, tkhd, mdhd chuẩn xác 100% theo thời lượng thực tế của video.
 * 4. FastStart chuẩn quốc tế (đưa moov lên đầu tệp) giúp TikTok đọc video tức thì.
 * 5. Chuẩn hóa FourCC (hvc1 cho H.265, avc1 cho H.264, giữ nguyên profile/SPS gốc) + btrt box tối ưu.
 * 6. File đầu ra được ghép bằng Blob slicing nên không tạo thêm một bản copy
 *    đầy đủ trong RAM. GIỚI HẠN: file đầu vào vẫn được nạp toàn bộ vào RAM
 *    qua arrayBuffer() (vì moov có thể nằm ở cuối file), tối đa 1.5 GB
 *    (xem MAX_INPUT_BYTES). Không hỗ trợ fragmented MP4 (moof/mvex).
 */

(function (root, factory) {
    if (typeof define === 'function' && define.amd) {
        define([], factory);
    } else if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.TikTokBypass = factory();
    }
}(typeof self !== 'undefined' ? self : this, function () {

    // Passthrough loads the whole input into RAM (see transformMp4).
    const MAX_INPUT_BYTES = 1536 * 1024 * 1024; // 1.5 GiB — refused above this
    const LARGE_INPUT_WARN_BYTES = 512 * 1024 * 1024; // warn above 512 MiB

    // Metadata tag identifying this tool. Previously this faked the
    // FFmpeg/Lavf encoder string ("Lavf61.7.100"); use our own tag instead.
    const UDTA_CLEAN = new Uint8Array([
        0, 0, 0, 71, 117, 100, 116, 97, // udta (size 71)
        0, 0, 0, 63, 109, 101, 116, 97, // meta
        0, 0, 0, 0, 0, 0, 0, 33, 104, 100, 108, 114,
        0, 0, 0, 0, 0, 0, 0, 0, 109, 100, 105, 114,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 44, 105, 108, 115, 116,
        0, 0, 0, 36, 169, 116, 111, 111,
        0, 0, 0, 28, 100, 97, 116, 97,
        0, 0, 0, 1, 0, 0, 0, 0,
        84, 105, 107, 84, 111, 107, 79, 112, 116, 53, 46, 48 // TikTokOpt5.0
    ]);

    function readU16(bytes, offset) {
        return (bytes[offset] << 8) | bytes[offset + 1];
    }

    function readU32(bytes, offset) {
        return ((bytes[offset] << 24) >>> 0) +
               (bytes[offset + 1] << 16) +
               (bytes[offset + 2] << 8) +
               bytes[offset + 3];
    }

    function readU64(bytes, offset) {
        const hi = readU32(bytes, offset);
        const lo = readU32(bytes, offset + 4);
        return hi * 4294967296 + lo;
    }

    function writeU32(bytes, offset, value) {
        bytes[offset] = (value >>> 24) & 0xFF;
        bytes[offset + 1] = (value >>> 16) & 0xFF;
        bytes[offset + 2] = (value >>> 8) & 0xFF;
        bytes[offset + 3] = value & 0xFF;
    }

    function writeU64(bytes, offset, value) {
        const hi = Math.floor(value / 4294967296);
        const lo = value % 4294967296;
        writeU32(bytes, offset, hi);
        writeU32(bytes, offset + 4, lo);
    }

    function concatBytes(...arrays) {
        let totalLen = 0;
        for (let i = 0; i < arrays.length; i++) {
            totalLen += arrays[i].length;
        }
        const out = new Uint8Array(totalLen);
        let offset = 0;
        for (let i = 0; i < arrays.length; i++) {
            out.set(arrays[i], offset);
            offset += arrays[i].length;
        }
        return out;
    }

    function stringToBytes(str) {
        const out = new Uint8Array(str.length);
        for (let i = 0; i < str.length; i++) {
            out[i] = str.charCodeAt(i) & 0xFF;
        }
        return out;
    }

    function buildBox(typeStr, payloadBytes) {
        const payload = payloadBytes instanceof Uint8Array ? payloadBytes : new Uint8Array(payloadBytes);
        const size = 8 + payload.length;
        const out = new Uint8Array(size);
        writeU32(out, 0, size);
        out[4] = typeStr.charCodeAt(0);
        out[5] = typeStr.charCodeAt(1);
        out[6] = typeStr.charCodeAt(2);
        out[7] = typeStr.charCodeAt(3);
        out.set(payload, 8);
        return out;
    }

    function parseBoxHeader(data, offset, end) {
        if (offset + 8 > end) return null;
        let size = readU32(data, offset);
        const typeStr = String.fromCharCode(data[offset + 4], data[offset + 5], data[offset + 6], data[offset + 7]);
        let headerLen = 8;
        if (size === 1) {
            if (offset + 16 > end) return null;
            size = readU64(data, offset + 8);
            headerLen = 16;
        } else if (size === 0) {
            size = end - offset;
        }
        return { type: typeStr, offset, size, headerLen };
    }

    function findBox(data, boxType, start = 0, end = null) {
        const limit = end === null ? data.length : end;
        let pos = start;
        while (pos < limit) {
            const b = parseBoxHeader(data, pos, limit);
            if (!b || b.size < 8 || pos + b.size > limit) break;
            if (b.type === boxType) return b;
            pos += b.size;
        }
        return null;
    }

    function findBoxPath(data, path, start = 0, end = null) {
        let curStart = start;
        let curEnd = end === null ? data.length : end;
        let foundBox = null;
        for (let i = 0; i < path.length; i++) {
            foundBox = findBox(data, path[i], curStart, curEnd);
            if (!foundBox) return null;
            curStart = foundBox.offset + (foundBox.headerLen || 8);
            curEnd = foundBox.offset + foundBox.size;
        }
        return foundBox;
    }

    function findTrackByHandler(data, moovStart, moovSize, handlerTypeStr) {
        const moovEnd = moovStart + moovSize;
        let pos = moovStart + 8;
        while (pos < moovEnd) {
            const b = parseBoxHeader(data, pos, moovEnd);
            if (!b || b.size < 8) break;
            if (b.type === 'trak') {
                const trakEnd = b.offset + b.size;
                const hdlr = findBoxPath(data, ['mdia', 'hdlr'], b.offset + 8, trakEnd);
                if (hdlr) {
                    const htype = String.fromCharCode(
                        data[hdlr.offset + 16],
                        data[hdlr.offset + 17],
                        data[hdlr.offset + 18],
                        data[hdlr.offset + 19]
                    );
                    if (htype === handlerTypeStr) {
                        return b;
                    }
                }
            }
            pos += b.size;
        }
        return null;
    }

    function parseChunkOffsets(data, stcoBox) {
        const offset = stcoBox.offset;
        const is64 = (stcoBox.type === 'co64');
        const count = readU32(data, offset + 12);
        const chunkOffsets = [];
        let ptr = offset + 16;
        for (let i = 0; i < count; i++) {
            if (is64) {
                chunkOffsets.push(readU64(data, ptr));
                ptr += 8;
            } else {
                chunkOffsets.push(readU32(data, ptr));
                ptr += 4;
            }
        }
        return chunkOffsets;
    }

    function parseStsz(data, stszOffset) {
        const defaultSize = readU32(data, stszOffset + 12);
        const count = readU32(data, stszOffset + 16);
        if (defaultSize !== 0) {
            return new Array(count).fill(defaultSize);
        }
        const sizes = [];
        let ptr = stszOffset + 20;
        for (let i = 0; i < count; i++) {
            sizes.push(readU32(data, ptr));
            ptr += 4;
        }
        return sizes;
    }

    // Parse an mdhd box, handling both version 0 (32-bit duration) and
    // version 1 (64-bit duration, common in iPhone/HEVC files).
    // v0: version/flags(4) creation(4) modification(4) timescale(4) duration(4)
    // v1: version/flags(4) creation(8) modification(8) timescale(4) duration(8)
    // Offsets below are relative to the box start (8-byte box header).
    function parseMdhd(data, mdhdBox) {
        if (!mdhdBox) {
            throw new Error('Không tìm thấy hộp mdhd trong track!');
        }
        const base = mdhdBox.offset;
        const version = data[base + 8];
        let timescale;
        let duration;
        if (version === 0) {
            if (mdhdBox.size < 32) throw new Error('Hộp mdhd version 0 quá ngắn!');
            timescale = readU32(data, base + 20);
            duration = readU32(data, base + 24);
        } else if (version === 1) {
            if (mdhdBox.size < 40) throw new Error('Hộp mdhd version 1 quá ngắn!');
            timescale = readU32(data, base + 28);
            duration = readU64(data, base + 32);
        } else {
            throw new Error(`Phiên bản mdhd không hỗ trợ: ${version}`);
        }
        const durationSec = timescale > 0 ? duration / timescale : 0;
        return { version, timescale, duration, durationSec, durationMs: Math.round(durationSec * 1000) };
    }

    // Count top-level boxes of a given type (used for fragmented-MP4 detection).
    function countTopLevelBoxes(data, boxType) {
        let count = 0;
        let pos = 0;
        while (pos < data.length) {
            const b = parseBoxHeader(data, pos, data.length);
            if (!b || b.size < 8 || pos + b.size > data.length) break;
            if (b.type === boxType) count++;
            pos += b.size;
        }
        return count;
    }

    function buildBtrt(bufferSizeDB, maxBitrate, avgBitrate) {
        const payload = new Uint8Array(12);
        writeU32(payload, 0, bufferSizeDB);
        writeU32(payload, 4, maxBitrate);
        writeU32(payload, 8, avgBitrate);
        return buildBox('btrt', payload);
    }

    function buildFtyp(isH265 = false) {
        const payload = isH265
            ? stringToBytes('isom\x00\x00\x02\x00isomiso2mp41')
            : stringToBytes('isom\x00\x00\x02\x00isomiso2avc1mp41');
        return buildBox('ftyp', payload);
    }

    function buildFree() {
        const payload = new Uint8Array(4); // 8 bytes total
        return buildBox('free', payload);
    }

    // Keep the original avcC untouched: the SPS/PPS (including the profile
    // byte) must stay consistent with the bitstream. Only the FourCC is
    // normalised to avc1 by the caller. Previously this forced byte[1] to
    // 0x64 (High Profile), which could disagree with the SPS.
    function buildAvcc(origAvccPayload) {
        return buildBox('avcC', new Uint8Array(origAvccPayload));
    }

    function buildStsdVideo(visualFixed78Bytes, codecBox, colrBox, paspBox, btrtBox, entryType = 'avc1') {
        const entryPayload = concatBytes(visualFixed78Bytes, codecBox, colrBox, paspBox, btrtBox);
        const sampleEntryBox = buildBox(entryType, entryPayload);
        const stsdPayload = new Uint8Array(8 + sampleEntryBox.length);
        writeU32(stsdPayload, 0, 0); // version/flags
        writeU32(stsdPayload, 4, 1); // entry count = 1
        stsdPayload.set(sampleEntryBox, 8);
        return buildBox('stsd', stsdPayload);
    }

    function buildStco(offsets) {
        const count = offsets.length;
        const payload = new Uint8Array(8 + count * 4);
        writeU32(payload, 0, 0);
        writeU32(payload, 4, count);
        for (let i = 0; i < count; i++) {
            writeU32(payload, 8 + i * 4, offsets[i]);
        }
        return buildBox('stco', payload);
    }

    function buildCo64(offsets) {
        const count = offsets.length;
        const payload = new Uint8Array(8 + count * 8);
        writeU32(payload, 0, 0);
        writeU32(payload, 4, count);
        for (let i = 0; i < count; i++) {
            writeU64(payload, 8 + i * 8, offsets[i]);
        }
        return buildBox('co64', payload);
    }

    // Build the chunk-offset box in the same flavour as the source file
    // (stco or co64). Falls back to co64 when any offset exceeds 32 bits,
    // so files larger than 4 GB keep valid offsets.
    function buildChunkOffsetBox(offsets, use64) {
        const needs64 = !!use64 || offsets.some((o) => o > 0xFFFFFFFF);
        return needs64 ? buildCo64(offsets) : buildStco(offsets);
    }

    // Same-size placeholder used while estimating the final moov size.
    // Must match buildChunkOffsetBox() byte-for-byte in size for the
    // same chunk count, otherwise the moov size check below would fail.
    function buildChunkOffsetPlaceholder(count, use64) {
        const entrySize = use64 ? 8 : 4;
        const size = 16 + count * entrySize;
        const out = new Uint8Array(size);
        writeU32(out, 0, size);
        const type = use64 ? 'co64' : 'stco';
        out[4] = type.charCodeAt(0);
        out[5] = type.charCodeAt(1);
        out[6] = type.charCodeAt(2);
        out[7] = type.charCodeAt(3);
        return out;
    }

    /**
     * Build mvhd with REAL video duration (Không fake 0xFF để đảm bảo tính năng tua hoạt động 100%)
     */
    // mvhd version 1 layout (payload 104 bytes):
    // version/flags(4) creation(8) modification(8) timescale(4) duration(8)
    // rate(4) volume(2) reserved(2) matrix(36) pre_defined(24) next_track_ID(4)
    // Offsets: timescale 20, duration 24, rate 32, volume 36, matrix 40,
    // next_track_ID 100.
    function buildMvhdClean(timescale = 1000, nextTrackId = 3, durationMs = 0) {
        const payload = new Uint8Array(104);
        payload[0] = 1; // Version 1 (64-bit)
        writeU32(payload, 20, timescale);
        writeU64(payload, 24, durationMs); // Thời lượng thực tế chính xác!
        writeU32(payload, 32, 0x00010000); // rate 1.0
        payload[36] = 0x01; payload[37] = 0x00; // volume 1.0
        // Unity matrix: [0x00010000,0,0, 0,0x00010000,0, 0,0,0x40000000]
        const matrix = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000];
        for (let i = 0; i < 9; i++) {
            writeU32(payload, 40 + i * 4, matrix[i]);
        }
        writeU32(payload, 100, nextTrackId);
        return buildBox('mvhd', payload);
    }

    function updateTkhd(origBoxBytes, newTrackId, newDurationMs, newAltGroup, volume) {
        const out = new Uint8Array(origBoxBytes);
        const ver = out[8];
        if (ver === 0) {
            if (newTrackId !== undefined) writeU32(out, 20, newTrackId);
            if (newDurationMs !== undefined) writeU32(out, 28, newDurationMs);
            if (newAltGroup !== undefined) {
                out[42] = (newAltGroup >> 8) & 0xFF;
                out[43] = newAltGroup & 0xFF;
            }
            if (volume !== undefined) {
                out[44] = (volume >> 8) & 0xFF;
                out[45] = volume & 0xFF;
            }
        } else {
            if (newTrackId !== undefined) writeU32(out, 28, newTrackId);
            if (newDurationMs !== undefined) {
                writeU32(out, 36, 0);
                writeU32(out, 40, newDurationMs);
            }
            if (newAltGroup !== undefined) {
                out[54] = (newAltGroup >> 8) & 0xFF;
                out[55] = newAltGroup & 0xFF;
            }
            if (volume !== undefined) {
                out[56] = (volume >> 8) & 0xFF;
                out[57] = volume & 0xFF;
            }
        }
        return out;
    }

    /**
     * Clean 2-Track Container Optimization
     * @param {Uint8Array|File|Blob} input
     * @param {Object} options
     * @param {Function} onProgress
     * @returns {Blob|Uint8Array}
     */
    async function transformMp4(input, options = {}, onProgress = null) {
        const log = (msg, pct) => {
            if (onProgress) onProgress(msg, pct);
        };

        const isBlobInput = (typeof Blob !== 'undefined' && input instanceof Blob);
        let data = null;

        if (isBlobInput) {
            log("Đang phân tích cấu trúc Atom MP4...", 10);
            // LIMITATION: the whole file is loaded into RAM via arrayBuffer()
            // because moov can sit at the end of the file. Files above
            // MAX_INPUT_BYTES are refused; files above
            // LARGE_INPUT_WARN_BYTES may be slow or fail on low-memory
            // devices. Only the *output* uses zero-copy Blob slicing.
            if (input.size > MAX_INPUT_BYTES) {
                throw new Error(`File quá lớn (${(input.size / 1048576).toFixed(0)} MB). Giới hạn passthrough là 1.5 GB — hãy dùng chế độ 'Nén giảm dung lượng' hoặc chia nhỏ video.`);
            }
            if (input.size > LARGE_INPUT_WARN_BYTES) {
                log('Cảnh báo: file lớn, quá trình xử lý nạp toàn bộ file vào RAM và có thể chậm hoặc lỗi trên thiết bị ít bộ nhớ.', 10);
            }
            const buf = await input.arrayBuffer();
            data = new Uint8Array(buf);
        } else {
            data = input;
        }

        log("Phân tích các bảng điều khiển container...", 15);
        const moovBox = findBox(data, 'moov');
        const mdatBox = findBox(data, 'mdat');
        if (!moovBox || !mdatBox) {
            throw new Error("Không thể phân tích cấu trúc video (không tìm thấy moov/mdat). Bạn hãy chọn chế độ 'Nén giảm dung lượng' để chuẩn hóa video này.");
        }

        // Fragmented MP4 (moof/mvex, or more than one mdat) cannot be
        // rebuilt by this container rewriter — refuse instead of silently
        // producing a broken file.
        const hasMoof = !!findBox(data, 'moof');
        const hasMvex = !!findBox(data, 'mvex', moovBox.offset, moovBox.offset + moovBox.size);
        const mdatCount = countTopLevelBoxes(data, 'mdat');
        if (hasMoof || hasMvex || mdatCount > 1) {
            throw new Error("File fragmented MP4 chưa được hỗ trợ, hãy dùng chế độ 'Nén giảm dung lượng' để chuẩn hóa video này.");
        }

        const origMdatDataStart = mdatBox.offset + (mdatBox.headerLen || 8);
        const origMdatPayloadLen = mdatBox.size - (mdatBox.headerLen || 8);

        // 1. VIDEO TRACK (TRACK 1)
        log("Tối ưu hóa Video Track (bảo toàn 100% frame gốc, FourCC hvc1/avc1)...", 25);
        const vt = findTrackByHandler(data, moovBox.offset, moovBox.size, 'vide');
        if (!vt) throw new Error("Không tìm thấy luồng Video trong tệp!");

        const vtStart = vt.offset + 8;
        const vtEnd = vt.offset + vt.size;
        const vStbl = findBoxPath(data, ['mdia', 'minf', 'stbl'], vtStart, vtEnd);
        if (!vStbl) throw new Error("Không tìm thấy bảng stbl trong luồng Video!");

        const vsbStart = vStbl.offset + 8;
        const vsbEnd = vStbl.offset + vStbl.size;

        const vStco = findBox(data, 'stco', vsbStart, vsbEnd) || findBox(data, 'co64', vsbStart, vsbEnd);
        const vStsz = findBox(data, 'stsz', vsbStart, vsbEnd);
        const vStsc = findBox(data, 'stsc', vsbStart, vsbEnd);
        const vStts = findBox(data, 'stts', vsbStart, vsbEnd);
        const vStsd = findBox(data, 'stsd', vsbStart, vsbEnd);
        const vStss = findBox(data, 'stss', vsbStart, vsbEnd);
        const vSdtp = findBox(data, 'sdtp', vsbStart, vsbEnd);
        const vCtts = findBox(data, 'ctts', vsbStart, vsbEnd);

        if (!vStco || !vStsz || !vStsc || !vStts || !vStsd) {
            throw new Error("Thiếu các bảng metadata video thiết yếu.");
        }

        const videoChunks = parseChunkOffsets(data, vStco);
        const videoSizes = parseStsz(data, vStsz.offset);
        const origFrames = videoSizes.length;

        const vMdhd = findBoxPath(data, ['mdia', 'mdhd'], vtStart, vtEnd);
        // Handles both mdhd v0 (32-bit duration) and v1 (64-bit duration).
        const { durationSec: vDurationSec, durationMs: vDurationMs } = parseMdhd(data, vMdhd);

        // Detect Codec: H.264 (avcC) or H.265 (hvcC)
        const stsdContent = data.subarray(vStsd.offset + 8, vStsd.offset + vStsd.size);
        const visualFixed = stsdContent.subarray(16, 94); // 78-byte VisualSampleEntry

        let isH265 = false;
        let codecBoxNew = null;
        let sampleEntryType = 'avc1';

        let avccRel = -1;
        for (let i = 0; i < stsdContent.length - 4; i++) {
            if (stsdContent[i] === 97 && stsdContent[i+1] === 118 && stsdContent[i+2] === 99 && stsdContent[i+3] === 67) {
                avccRel = i;
                break;
            }
        }

        let hvccRel = -1;
        for (let i = 0; i < stsdContent.length - 4; i++) {
            if (stsdContent[i] === 104 && stsdContent[i+1] === 118 && stsdContent[i+2] === 99 && stsdContent[i+3] === 67) {
                hvccRel = i;
                break;
            }
        }

        if (avccRel !== -1) {
            isH265 = false;
            sampleEntryType = 'avc1';
            const avccStart = avccRel - 4;
            const avccOrigSize = readU32(stsdContent, avccStart);
            codecBoxNew = buildAvcc(stsdContent.subarray(avccStart + 8, avccStart + avccOrigSize));
            log(`Video H.264/AVC: ${origFrames} frames (${(origFrames / (vDurationSec || 1)).toFixed(0)} fps, ${vDurationSec.toFixed(1)}s)`, 35);
        } else if (hvccRel !== -1) {
            isH265 = true;
            sampleEntryType = 'hvc1';
            const hvccStart = hvccRel - 4;
            const hvccOrigSize = readU32(stsdContent, hvccStart);
            codecBoxNew = data.subarray(vStsd.offset + 8 + hvccStart, vStsd.offset + 8 + hvccStart + hvccOrigSize);
            log(`Video H.265/HEVC (tag hvc1): ${origFrames} frames (${(origFrames / (vDurationSec || 1)).toFixed(0)} fps, ${vDurationSec.toFixed(1)}s)`, 35);
        } else {
            throw new Error("Không tìm thấy chuẩn H.264 (avcC) hoặc H.265 (hvcC). Vui lòng chọn chế độ 'Nén giảm dung lượng'!");
        }

        let colrBox = new Uint8Array(0);
        for (let i = 0; i < stsdContent.length - 4; i++) {
            if (stsdContent[i] === 99 && stsdContent[i+1] === 111 && stsdContent[i+2] === 108 && stsdContent[i+3] === 114) {
                const cs = i - 4;
                colrBox = stsdContent.subarray(cs, cs + readU32(stsdContent, cs));
                break;
            }
        }

        let paspBox = new Uint8Array(0);
        for (let i = 0; i < stsdContent.length - 4; i++) {
            if (stsdContent[i] === 112 && stsdContent[i+1] === 97 && stsdContent[i+2] === 115 && stsdContent[i+3] === 112) {
                const ps = i - 4;
                paspBox = stsdContent.subarray(ps, ps + readU32(stsdContent, ps));
                break;
            }
        }

        let totalVBytes = 0;
        for (let i = 0; i < videoSizes.length; i++) totalVBytes += videoSizes[i];
        const newVAvgBr = vDurationSec > 0 ? Math.floor(totalVBytes * 8 / vDurationSec) : 3500000;

        let maxBr = newVAvgBr;
        for (let i = 0; i < stsdContent.length - 4; i++) {
            if (stsdContent[i] === 98 && stsdContent[i+1] === 116 && stsdContent[i+2] === 114 && stsdContent[i+3] === 116) {
                maxBr = readU32(stsdContent, i + 8) || newVAvgBr;
                break;
            }
        }

        const btrtNew = buildBtrt(0, maxBr, newVAvgBr);
        const videoStsdNew = buildStsdVideo(visualFixed, codecBoxNew, colrBox, paspBox, btrtNew, sampleEntryType);

        // Video Tkhd: track_id = 1, alternate_group = 0, giữ thời lượng thực
        const vTkhdBoxOrig = data.subarray(vtStart, vtStart + readU32(data, vtStart));
        const vTkhdNew = updateTkhd(vTkhdBoxOrig, 1, vDurationMs, 0);

        const vEdtsBox = findBox(data, 'edts', vtStart, vtEnd);
        const videoEdts = vEdtsBox ? data.subarray(vEdtsBox.offset, vEdtsBox.offset + vEdtsBox.size) : new Uint8Array(0);
        const videoMdhd = data.subarray(vMdhd.offset, vMdhd.offset + vMdhd.size);

        const vHdlr = findBoxPath(data, ['mdia', 'hdlr'], vtStart, vtEnd);
        const vmhd = findBoxPath(data, ['mdia', 'minf', 'vmhd'], vtStart, vtEnd);
        const dinf = findBoxPath(data, ['mdia', 'minf', 'dinf'], vtStart, vtEnd);
        if (!vHdlr || !vmhd || !dinf) {
            throw new Error('Thiếu các hộp metadata video thiết yếu (hdlr/vmhd/dinf).');
        }
        const videoHdlr = data.subarray(vHdlr.offset, vHdlr.offset + vHdlr.size);
        const videoVmhd = data.subarray(vmhd.offset, vmhd.offset + vmhd.size);
        const videoDinf = data.subarray(dinf.offset, dinf.offset + dinf.size);

        // Giữ nguyên 100% các bảng khung hình gốc
        const videoSttsBox = data.subarray(vStts.offset, vStts.offset + vStts.size);
        const videoStscBox = data.subarray(vStsc.offset, vStsc.offset + vStsc.size);
        const videoStszBox = data.subarray(vStsz.offset, vStsz.offset + vStsz.size);
        const videoStssBox = vStss ? data.subarray(vStss.offset, vStss.offset + vStss.size) : new Uint8Array(0);
        const videoSdtpBox = vSdtp ? data.subarray(vSdtp.offset, vSdtp.offset + vSdtp.size) : new Uint8Array(0);
        const videoCttsBox = vCtts ? data.subarray(vCtts.offset, vCtts.offset + vCtts.size) : new Uint8Array(0);

        // Video chunk-offset placeholder (same flavour/size as the final box)
        const vUseCo64 = vStco.type === 'co64';
        const vStcoPh = buildChunkOffsetPlaceholder(videoChunks.length, vUseCo64);

        const vStblParts = [videoStsdNew, videoSttsBox];
        if (videoStssBox.length > 0) vStblParts.push(videoStssBox);
        if (videoSdtpBox.length > 0) vStblParts.push(videoSdtpBox);
        if (videoCttsBox.length > 0) vStblParts.push(videoCttsBox);
        vStblParts.push(videoStscBox, videoStszBox, vStcoPh);

        let videoStbl = buildBox('stbl', concatBytes(...vStblParts));
        let videoMinf = buildBox('minf', concatBytes(videoVmhd, videoDinf, videoStbl));
        let videoMdia = buildBox('mdia', concatBytes(videoMdhd, videoHdlr, videoMinf));
        let videoTrak = buildBox('trak', concatBytes(vTkhdNew, videoEdts, videoMdia));

        // 2. AUDIO TRACK (TRACK 2)
        log("Chuẩn hóa luồng Audio Track gốc (Track 2)...", 50);
        const at = findTrackByHandler(data, moovBox.offset, moovBox.size, 'soun');
        let audioTrak = new Uint8Array(0);
        let audioChunks = [];
        let hasAudio = false;
        let aUseCo64 = false; // set inside the audio-track block, read by the rebuild below

        if (at) {
            hasAudio = true;
            const atStart = at.offset + 8;
            const atEnd = at.offset + at.size;
            const aStbl = findBoxPath(data, ['mdia', 'minf', 'stbl'], atStart, atEnd);
            if (!aStbl) throw new Error('Không tìm thấy bảng stbl trong luồng Audio!');
            const asbStart = aStbl.offset + 8;
            const asbEnd = aStbl.offset + aStbl.size;

            const aStco = findBox(data, 'stco', asbStart, asbEnd) || findBox(data, 'co64', asbStart, asbEnd);
            const aStsz = findBox(data, 'stsz', asbStart, asbEnd);
            const aStsc = findBox(data, 'stsc', asbStart, asbEnd);
            const aStts = findBox(data, 'stts', asbStart, asbEnd);
            const aStsd = findBox(data, 'stsd', asbStart, asbEnd);
            const aSgpd = findBox(data, 'sgpd', asbStart, asbEnd);
            const aSbgp = findBox(data, 'sbgp', asbStart, asbEnd);
            if (!aStco || !aStsz || !aStsc || !aStts || !aStsd) {
                throw new Error('Thiếu các bảng metadata audio thiết yếu (stco/stsz/stsc/stts/stsd).');
            }

            audioChunks = parseChunkOffsets(data, aStco);

            const aMdhd = findBoxPath(data, ['mdia', 'mdhd'], atStart, atEnd);
            // Handles both mdhd v0 and v1, like the video track.
            const { durationMs: aDurationMsParsed } = parseMdhd(data, aMdhd);
            const aDurationMs = aDurationMsParsed || vDurationMs;

            const aTkhdOrig = data.subarray(atStart, atStart + readU32(data, atStart));
            const aTkhdNew = updateTkhd(aTkhdOrig, 2, aDurationMs, 1, 0x0100); // track_id = 2, alt_group = 1, volume 1.0

            const aEdtsBox = findBox(data, 'edts', atStart, atEnd);
            const audioEdts = aEdtsBox ? data.subarray(aEdtsBox.offset, aEdtsBox.offset + aEdtsBox.size) : new Uint8Array(0);
            const audioMdhd = data.subarray(aMdhd.offset, aMdhd.offset + aMdhd.size);

            const aHdlr = findBoxPath(data, ['mdia', 'hdlr'], atStart, atEnd);
            const aSmhd = findBoxPath(data, ['mdia', 'minf', 'smhd'], atStart, atEnd);
            const aDinf = findBoxPath(data, ['mdia', 'minf', 'dinf'], atStart, atEnd);
            if (!aHdlr || !aSmhd || !aDinf) {
                throw new Error('Thiếu các hộp metadata audio thiết yếu (hdlr/smhd/dinf).');
            }
            const audioHdlr = data.subarray(aHdlr.offset, aHdlr.offset + aHdlr.size);
            const audioSmhd = data.subarray(aSmhd.offset, aSmhd.offset + aSmhd.size);
            const audioDinf = data.subarray(aDinf.offset, aDinf.offset + aDinf.size);

            const aStsdBox = data.subarray(aStsd.offset, aStsd.offset + aStsd.size);
            const aSttsBox = data.subarray(aStts.offset, aStts.offset + aStts.size);
            const aStscBox = data.subarray(aStsc.offset, aStsc.offset + aStsc.size);
            const aStszBox = data.subarray(aStsz.offset, aStsz.offset + aStsz.size);
            const aSgpdBox = aSgpd ? data.subarray(aSgpd.offset, aSgpd.offset + aSgpd.size) : new Uint8Array(0);
            const aSbgpBox = aSbgp ? data.subarray(aSbgp.offset, aSbgp.offset + aSbgp.size) : new Uint8Array(0);

            aUseCo64 = aStco.type === 'co64';
            const aStcoPh = buildChunkOffsetPlaceholder(audioChunks.length, aUseCo64);

            const aStblParts = [aStsdBox, aSttsBox, aStscBox, aStszBox, aStcoPh];
            if (aSgpdBox.length > 0) aStblParts.push(aSgpdBox);
            if (aSbgpBox.length > 0) aStblParts.push(aSbgpBox);

            let audioStbl = buildBox('stbl', concatBytes(...aStblParts));
            let audioMinf = buildBox('minf', concatBytes(audioSmhd, audioDinf, audioStbl));
            let audioMdia = buildBox('mdia', concatBytes(audioMdhd, audioHdlr, audioMinf));
            audioTrak = buildBox('trak', concatBytes(aTkhdNew, audioEdts, audioMdia));
        }

        // 3. FASTSTART & OFFSET CALCULATION (CLEAN 2-TRACK CHUẨN XÁC)
        log("Tính toán lại địa chỉ Chunk Offsets chuẩn FastStart...", 70);
        const ftyp = buildFtyp(isH265);
        const free = buildFree();
        const mvhd = buildMvhdClean(1000, hasAudio ? 3 : 2, vDurationMs);
        const udta = UDTA_CLEAN;

        // Ước tính moov ban đầu với placeholder STCO
        let traks = hasAudio ? concatBytes(videoTrak, audioTrak) : videoTrak;
        let moov = buildBox('moov', concatBytes(mvhd, traks, udta));
        const moovSizeFinal = moov.length;

        // Tính toán vị trí mới của mdat
        const is64Mdat = (8 + origMdatPayloadLen > 0xFFFFFFFF);
        const newMdatHdrLen = is64Mdat ? 16 : 8;
        const newMdatDataStart = ftyp.length + moovSizeFinal + free.length + newMdatHdrLen;

        // Video offsets mới (giữ nguyên stco/co64 gốc, co64 nếu offset > 4 GB)
        const newVOffsets = videoChunks.map(off => newMdatDataStart + (off - origMdatDataStart));
        const vStcoNew = buildChunkOffsetBox(newVOffsets, vUseCo64);

        // Rebuild Video Track
        vStblParts[vStblParts.length - 1] = vStcoNew;
        videoStbl = buildBox('stbl', concatBytes(...vStblParts));
        videoMinf = buildBox('minf', concatBytes(videoVmhd, videoDinf, videoStbl));
        videoMdia = buildBox('mdia', concatBytes(videoMdhd, videoHdlr, videoMinf));
        videoTrak = buildBox('trak', concatBytes(vTkhdNew, videoEdts, videoMdia));

        // Audio offsets mới nếu có
        if (hasAudio) {
            const newAOffsets = audioChunks.map(off => newMdatDataStart + (off - origMdatDataStart));
            const aStcoNew = buildChunkOffsetBox(newAOffsets, aUseCo64);

            const aStblPartsNew = [
                findBox(audioTrak, 'stsd') ? audioTrak.subarray(findBox(audioTrak, 'stsd').offset, findBox(audioTrak, 'stsd').offset + findBox(audioTrak, 'stsd').size) : new Uint8Array(0)
            ];
            // Ta có thể rebuild trực tiếp từ audioChunks
            const aStblBox = findBoxPath(audioTrak, ['mdia', 'minf', 'stbl'], 8, audioTrak.length);
            const aSubboxes = [];
            let p = aStblBox.offset + 8;
            const pEnd = aStblBox.offset + aStblBox.size;
            while (p < pEnd) {
                const b = parseBoxHeader(audioTrak, p, pEnd);
                if (!b) break;
                if (b.type === 'stco' || b.type === 'co64') {
                    aSubboxes.push(aStcoNew);
                } else {
                    aSubboxes.push(audioTrak.subarray(b.offset, b.offset + b.size));
                }
                p += b.size;
            }

            const newAStbl = buildBox('stbl', concatBytes(...aSubboxes));
            const aMinfBox = findBoxPath(audioTrak, ['mdia', 'minf'], 8, audioTrak.length);
            const aMinfParts = [];
            let mp = aMinfBox.offset + 8;
            const mpEnd = aMinfBox.offset + aMinfBox.size;
            while (mp < mpEnd) {
                const b = parseBoxHeader(audioTrak, mp, mpEnd);
                if (!b) break;
                if (b.type === 'stbl') {
                    aMinfParts.push(newAStbl);
                } else {
                    aMinfParts.push(audioTrak.subarray(b.offset, b.offset + b.size));
                }
                mp += b.size;
            }

            const newAMinf = buildBox('minf', concatBytes(...aMinfParts));
            const aMdiaBox = findBoxPath(audioTrak, ['mdia'], 8, audioTrak.length);
            const aMdiaParts = [];
            let mdp = aMdiaBox.offset + 8;
            const mdpEnd = aMdiaBox.offset + aMdiaBox.size;
            while (mdp < mdpEnd) {
                const b = parseBoxHeader(audioTrak, mdp, mdpEnd);
                if (!b) break;
                if (b.type === 'minf') {
                    aMdiaParts.push(newAMinf);
                } else {
                    aMdiaParts.push(audioTrak.subarray(b.offset, b.offset + b.size));
                }
                mdp += b.size;
            }

            const newAMdia = buildBox('mdia', concatBytes(...aMdiaParts));
            const aTrakParts = [];
            let tp = 8;
            const tpEnd = audioTrak.length;
            while (tp < tpEnd) {
                const b = parseBoxHeader(audioTrak, tp, tpEnd);
                if (!b) break;
                if (b.type === 'mdia') {
                    aTrakParts.push(newAMdia);
                } else {
                    aTrakParts.push(audioTrak.subarray(b.offset, b.offset + b.size));
                }
                tp += b.size;
            }
            audioTrak = buildBox('trak', concatBytes(...aTrakParts));
        }

        // Rebuild moov chính xác
        traks = hasAudio ? concatBytes(videoTrak, audioTrak) : videoTrak;
        moov = buildBox('moov', concatBytes(mvhd, traks, udta));

        if (moov.length !== moovSizeFinal) {
            throw new Error(`Lệch kích thước moov: dự kiến ${moovSizeFinal}, thực tế ${moov.length}`);
        }

        // 4. XUẤT TỆP HOÀN CHỈNH
        log("Đóng gói tệp video chuẩn sạch 2-Track...", 85);

        // Tạo mdat header
        let mdatHdrBytes = null;
        if (!is64Mdat) {
            mdatHdrBytes = new Uint8Array(8);
            writeU32(mdatHdrBytes, 0, 8 + origMdatPayloadLen);
            mdatHdrBytes[4] = 109; mdatHdrBytes[5] = 100; mdatHdrBytes[6] = 97; mdatHdrBytes[7] = 116;
        } else {
            mdatHdrBytes = new Uint8Array(16);
            writeU32(mdatHdrBytes, 0, 1);
            mdatHdrBytes[4] = 109; mdatHdrBytes[5] = 100; mdatHdrBytes[6] = 97; mdatHdrBytes[7] = 116;
            writeU64(mdatHdrBytes, 8, 16 + origMdatPayloadLen);
        }

        log("Hoàn tất tối ưu hóa video chuẩn FastStart sạch 100%!", 100);

        // Nếu là Blob đầu vào, dùng Blob Splicing không tốn RAM
        if (isBlobInput) {
            const mdatPayloadBlob = input.slice(origMdatDataStart, origMdatDataStart + origMdatPayloadLen);
            return new Blob([ftyp, moov, free, mdatHdrBytes, mdatPayloadBlob], { type: 'video/mp4' });
        } else {
            // Uint8Array fallback
            const finalSize = ftyp.length + moov.length + free.length + mdatHdrBytes.length + origMdatPayloadLen;
            const out = new Uint8Array(finalSize);
            let cur = 0;
            out.set(ftyp, cur); cur += ftyp.length;
            out.set(moov, cur); cur += moov.length;
            out.set(free, cur); cur += free.length;
            out.set(mdatHdrBytes, cur); cur += mdatHdrBytes.length;
            out.set(data.subarray(origMdatDataStart, origMdatDataStart + origMdatPayloadLen), cur);
            return out;
        }
    }

    // Heuristic codec probe using only head/tail slices (no full load).
    // Returns { isH265: true | false | null, found: 'hvcC' | 'avcC' | null }.
    // null means the moov was not inside the probed slices (inconclusive).
    // Note: this is a byte-pattern heuristic — a coincidental match inside
    // mdat payload is possible, so treat it as a hint, not proof.
    async function probeMp4(input) {
        const blob = (typeof Blob !== 'undefined' && input instanceof Blob)
            ? input
            : new Blob([input]);
        const PROBE_BYTES = 4 * 1024 * 1024;
        const head = new Uint8Array(await blob.slice(0, PROBE_BYTES).arrayBuffer());
        const tailStart = Math.max(0, blob.size - PROBE_BYTES);
        const tail = tailStart > 0
            ? new Uint8Array(await blob.slice(tailStart).arrayBuffer())
            : new Uint8Array(0);
        let foundHvcC = false;
        let foundAvcC = false;
        for (const buf of [head, tail]) {
            for (let i = 0; i + 4 <= buf.length; i++) {
                if (buf[i] === 104 && buf[i + 1] === 118 && buf[i + 2] === 99 && buf[i + 3] === 67) foundHvcC = true;
                if (buf[i] === 97 && buf[i + 1] === 118 && buf[i + 2] === 99 && buf[i + 3] === 67) foundAvcC = true;
            }
        }
        if (foundHvcC) return { isH265: true, found: 'hvcC' };
        if (foundAvcC) return { isH265: false, found: 'avcC' };
        return { isH265: null, found: null };
    }

    return {
        transformMp4,
        probeMp4,
        // Exposed for unit tests (test/mp4.test.js); not part of the UI API.
        _internals: {
            parseMdhd,
            buildMvhdClean,
            buildStco,
            buildCo64,
            buildChunkOffsetBox,
            buildAvcc,
            parseBoxHeader,
            findBox,
            countTopLevelBoxes,
            MAX_INPUT_BYTES,
        },
    };
}));
