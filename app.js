/**
 * TikTok Video Container Optimizer - Frontend Controller
 * Chế độ: Tự Động Tối Ưu Thông Minh (Chuẩn TikQuick Safe Cap)
 * - Tự động kiểm tra trần an toàn của TikTok (xem TIKQUICK_THRESHOLDS)
 * - Dung lượng <= trần: Giữ 100% bitrate gốc không nén (passthrough FastStart)
 * - Dung lượng > trần: Tự động hạ nhẹ bitrate về ngưỡng tối ưu để tránh bị TikTok bóp chất lượng
 * - Khắc phục lỗi tua video (Clean 2-Track, thời lượng thực tế)
 * - Video H.265: chế độ nén chuyển về H.264 8-bit (mất HDR/10-bit) nên
 *   tool cảnh báo trước và cho phép giữ nguyên H.265 bằng force passthrough.
 * - FFmpeg core: thử tải bản cục bộ trong vendor/ trước, fallback sang
 *   CDN unpkg khi không có. Video không bao giờ rời trình duyệt.
 */

document.addEventListener('DOMContentLoaded', () => {
    let selectedFile = null;
    let selectedVideoDuration = 0;
    let ffmpegInstance = null;
    let selectedIsH265 = null; // true = H.265, false = H.264, null = chưa xác định
    let currentDownloadUrl = null;

    // Ngưỡng an toàn TikTok (chuẩn TikQuick) — giá trị thực nghiệm, TikTok
    // có thể thay đổi theo thời gian. Mỗi mức là dung lượng tối đa (bytes)
    // cho một khoảng thời lượng, để video không bị máy chủ TikTok nén đè.
    const TIKQUICK_THRESHOLDS = [
        { maxDurationSec: 20, maxBytes: 32505856 },   // <20s: ~31.0 MB
        { maxDurationSec: 60, maxBytes: 53477376 },   // <60s: ~51.0 MB
        { maxDurationSec: 120, maxBytes: 95420416 },  // <120s: ~91.0 MB
        { maxDurationSec: Infinity, maxBytes: 126877696 }, // >=120s: ~121.0 MB
    ];
    const FFMPEG_CORE_VERSION = '0.12.6';
    const FFMPEG_CORE_CDN_BASE = `https://unpkg.com/@ffmpeg/core@${FFMPEG_CORE_VERSION}/dist/umd`;

    // DOM Elements
    const dropzone = document.getElementById('dropzone');
    const fileInput = document.getElementById('fileInput');
    const fileInfoBar = document.getElementById('fileInfoBar');
    const fileName = document.getElementById('fileName');
    const fileMeta = document.getElementById('fileMeta');
    const btnRemoveFile = document.getElementById('btnRemoveFile');
    const btnProcess = document.getElementById('btnProcess');
    const smartCapStatus = document.getElementById('smartCapStatus');
    const forcePassthroughToggle = document.getElementById('forcePassthroughToggle');

    const progressContainer = document.getElementById('progressContainer');
    const progressBar = document.getElementById('progressBar');
    const progressText = document.getElementById('progressText');
    const progressPercent = document.getElementById('progressPercent');
    const terminalBox = document.getElementById('terminalBox');

    const resultCard = document.getElementById('resultCard');
    const statOrigSize = document.getElementById('statOrigSize');
    const statNewSize = document.getElementById('statNewSize');
    const btnDownload = document.getElementById('btnDownload');

    // Drag & Drop handlers
    dropzone.addEventListener('click', () => fileInput.click());

    ['dragenter', 'dragover'].forEach(eventName => {
        dropzone.addEventListener(eventName, (e) => {
            e.preventDefault();
            dropzone.classList.add('dragover');
        });
    });

    ['dragleave', 'drop'].forEach(eventName => {
        dropzone.addEventListener(eventName, (e) => {
            e.preventDefault();
            dropzone.classList.remove('dragover');
        });
    });

    dropzone.addEventListener('drop', (e) => {
        const files = e.dataTransfer.files;
        if (files && files.length > 0) {
            handleFileSelection(files[0]);
        }
    });

    fileInput.addEventListener('change', (e) => {
        if (e.target.files && e.target.files.length > 0) {
            handleFileSelection(e.target.files[0]);
        }
    });

    btnRemoveFile.addEventListener('click', () => {
        if (currentDownloadUrl) {
            URL.revokeObjectURL(currentDownloadUrl);
            currentDownloadUrl = null;
        }
        cleanupFfmpeg();
        selectedFile = null;
        selectedVideoDuration = 0;
        selectedIsH265 = null;
        fileInput.value = '';
        dropzone.style.display = 'flex';
        fileInfoBar.style.display = 'none';
        btnProcess.disabled = true;
        resultCard.style.display = 'none';
        progressContainer.style.display = 'none';
        if (smartCapStatus) smartCapStatus.style.display = 'none';
    });

    if (forcePassthroughToggle) {
        forcePassthroughToggle.addEventListener('change', () => {
            updateSmartCapBadge();
        });
    }

    // Giải phóng worker FFmpeg khi không dùng nữa (đổi file / xóa file).
    function cleanupFfmpeg() {
        if (!ffmpegInstance) return;
        try {
            if (typeof ffmpegInstance.terminate === 'function') {
                ffmpegInstance.terminate();
            }
        } catch (e) {
            console.warn('Không thể terminate FFmpeg:', e);
        }
        ffmpegInstance = null;
    }

    // FFmpeg core: thử file cục bộ trong vendor/ trước, fallback sang CDN
    // unpkg khi không có bản local. Chỉ file lõi FFmpeg (JS/WASM) được tải
    // từ CDN; video của người dùng không bao giờ rời trình duyệt.
    async function loadFfmpegCore(instance, onStatus, onLog) {
        const { toBlobURL } = window.FFmpegUtil;
        try {
            const probe = await fetch('vendor/ffmpeg-core.js', { method: 'HEAD' });
            if (!probe.ok) throw new Error(`local core not found (HTTP ${probe.status})`);
            onStatus('Tải tệp lõi FFmpeg Core WASM (bản cục bộ)...', 10);
            await instance.load({
                coreURL: await toBlobURL('vendor/ffmpeg-core.js', 'text/javascript'),
                wasmURL: await toBlobURL('vendor/ffmpeg-core.wasm', 'application/wasm')
            });
            onLog('[ffmpeg] Đã tải FFmpeg core cục bộ từ vendor/.');
        } catch (localErr) {
            console.warn('Không tải được FFmpeg core cục bộ, fallback sang unpkg CDN:', localErr);
            onLog('[ffmpeg] Không có core cục bộ trong vendor/, tải từ unpkg CDN...');
            onStatus('Tải tệp lõi FFmpeg Core WASM (unpkg CDN)...', 10);
            await instance.load({
                coreURL: await toBlobURL(`${FFMPEG_CORE_CDN_BASE}/ffmpeg-core.js`, 'text/javascript'),
                wasmURL: await toBlobURL(`${FFMPEG_CORE_CDN_BASE}/ffmpeg-core.wasm`, 'application/wasm')
            });
        }
    }

    function formatBytes(bytes, decimals = 2) {
        if (bytes === 0) return '0 Bytes';
        const k = 1024;
        const dm = decimals < 0 ? 0 : decimals;
        const sizes = ['Bytes', 'KB', 'MB', 'GB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
    }

    function formatDuration(sec) {
        if (!sec || isNaN(sec)) return "00:00";
        const m = Math.floor(sec / 60);
        const s = Math.floor(sec % 60);
        return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
    }

    function getVideoDuration(file) {
        return new Promise((resolve) => {
            const tempVideo = document.createElement('video');
            tempVideo.preload = 'metadata';
            const url = URL.createObjectURL(file);
            tempVideo.onloadedmetadata = () => {
                URL.revokeObjectURL(url);
                resolve(tempVideo.duration || 0);
            };
            tempVideo.onerror = () => {
                URL.revokeObjectURL(url);
                resolve(0);
            };
            tempVideo.src = url;
        });
    }

    // Thuật toán xác định trần an toàn của TikTok (Chuẩn TikQuick).
    function getTikQuickThreshold(duration) {
        for (const t of TIKQUICK_THRESHOLDS) {
            if (duration < t.maxDurationSec) return t.maxBytes;
        }
        return TIKQUICK_THRESHOLDS[TIKQUICK_THRESHOLDS.length - 1].maxBytes;
    }

    // Công thức tính bitrate mục tiêu của TikQuick
    function calculateSafeBitrate(duration, targetBytes) {
        const d = Math.max(1, duration);
        const bps = Math.max(500000, Math.floor(((targetBytes * 8) / d) - 128000));
        return Math.round(bps / 1000); // kbps
    }

    function updateSmartCapBadge() {
        if (!selectedFile || !smartCapStatus) return;

        const duration = selectedVideoDuration || 0;
        const durationValid = Number.isFinite(duration) && duration > 0;
        const threshold = durationValid ? getTikQuickThreshold(duration) : 0;
        const isExceeded = durationValid && selectedFile.size > threshold;
        const isForced = forcePassthroughToggle ? forcePassthroughToggle.checked : false;

        smartCapStatus.style.display = 'block';

        // Không đọc được thời lượng thì không tính được trần/bitrate an toàn:
        // báo rõ và mặc định giữ nguyên bitrate gốc thay vì tính sai.
        if (!durationValid) {
            smartCapStatus.innerHTML = `
                <div style="display: flex; align-items: center; gap: 8px; font-weight: 600; color: #f59e0b; margin-bottom: 6px;">
                    <span>Không đọc được thời lượng video</span>
                </div>
                <div>Dung lượng: <strong>${formatBytes(selectedFile.size)}</strong>. Hệ thống sẽ giữ nguyên 100% bitrate gốc (passthrough) để tránh tính sai bitrate.</div>
            `;
            return;
        }

        const durStr = formatDuration(duration);
        const sizeStr = formatBytes(selectedFile.size);
        const threshStr = formatBytes(threshold);

        if (isForced) {
            smartCapStatus.innerHTML = `
                <div style="display: flex; align-items: center; gap: 8px; font-weight: 600; color: #ffeb3b; margin-bottom: 6px;">
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#ffeb3b" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink: 0;"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon></svg>
                    <span>Giữ nguyên bitrate gốc</span>
                </div>
                <div>Thời lượng: <strong>${durStr}</strong> | Dung lượng: <strong>${sizeStr}</strong>. Bảo toàn 100% khung hình và bitrate gốc của video.</div>
            `;
        } else if (isExceeded) {
            const targetKbps = calculateSafeBitrate(duration, threshold);
            smartCapStatus.innerHTML = `
                <div style="display: flex; align-items: center; gap: 8px; font-weight: 600; color: #25f4ee; margin-bottom: 6px;">
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#25f4ee" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink: 0;"><line x1="4" y1="21" x2="4" y2="14"></line><line x1="4" y1="10" x2="4" y2="3"></line><line x1="12" y1="21" x2="12" y2="12"></line><line x1="12" y1="8" x2="12" y2="3"></line><line x1="20" y1="21" x2="20" y2="16"></line><line x1="20" y1="12" x2="20" y2="3"></line><line x1="1" y1="14" x2="7" y2="14"></line><line x1="9" y1="8" x2="15" y2="8"></line><line x1="17" y1="16" x2="23" y2="16"></line></svg>
                    <span>Vượt trần an toàn TikTok: Tự động hạ nhẹ Bitrate</span>
                </div>
                <div>Thời lượng: <strong>${durStr}</strong> | Dung lượng: <strong>${sizeStr}</strong> (Trần an toàn: <strong>${threshStr}</strong>).</div>
                <div style="margin-top: 4px; font-size: 12px; color: #cbd5e1;">Hệ thống sẽ nén nhẹ về <strong>~${targetKbps.toLocaleString()} kbps</strong> (~${threshStr}) để video không bị máy chủ TikTok bóp mờ khi đăng.</div>
            `;
        } else {
            smartCapStatus.innerHTML = `
                <div style="display: flex; align-items: center; gap: 8px; font-weight: 600; color: #10b981; margin-bottom: 6px;">
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#10b981" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink: 0;"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path><polyline points="22 4 12 14.01 9 11.01"></polyline></svg>
                    <span>Nằm trong trần an toàn TikTok: Bảo toàn 100% Bitrate gốc</span>
                </div>
                <div>Thời lượng: <strong>${durStr}</strong> | Dung lượng: <strong>${sizeStr}</strong> (Trần an toàn: <strong>${threshStr}</strong>).</div>
                <div style="margin-top: 4px; font-size: 12px; color: #cbd5e1;">Video đạt chuẩn an toàn của TikTok, sẽ giữ nguyên 100% độ nét gốc và xử lý siêu tốc!</div>
            `;
        }

        // Cảnh báo H.265: chế độ nén sẽ chuyển về H.264 8-bit (mất HDR/10-bit).
        if (selectedIsH265 === true) {
            smartCapStatus.insertAdjacentHTML('beforeend', `
                <div style="margin-top: 8px; font-size: 12px; color: #fbbf24;">Lưu ý: video H.265 — nếu vượt trần, chế độ nén sẽ chuyển về H.264 8-bit (mất HDR/10-bit). Tick "Giữ nguyên bitrate gốc" để giữ H.265.</div>
            `);
        }
    }

    async function handleFileSelection(file) {
        if (!file.name.toLowerCase().endsWith('.mp4')) {
            alert('Vui lòng chọn tệp định dạng .mp4!');
            return;
        }

        selectedFile = file;
        fileName.textContent = file.name;
        fileMeta.textContent = formatBytes(file.size);

        dropzone.style.display = 'none';
        fileInfoBar.style.display = 'flex';
        btnProcess.disabled = false;
        resultCard.style.display = 'none';
        progressContainer.style.display = 'none';

        // Lấy thời lượng video
        selectedVideoDuration = await getVideoDuration(file);

        // Probe codec (chỉ đọc head/tail, không nạp hết file) để cảnh báo
        // trước nếu video H.265 sẽ bị chuyển về H.264 khi nén.
        selectedIsH265 = null;
        try {
            if (window.TikTokBypass && typeof window.TikTokBypass.probeMp4 === 'function') {
                const probe = await window.TikTokBypass.probeMp4(file);
                selectedIsH265 = probe.isH265;
            }
        } catch (e) {
            console.warn('Không probe được codec:', e);
            selectedIsH265 = null;
        }

        updateSmartCapBadge();
    }

    function logTerminal(message) {
        const line = document.createElement('div');
        line.textContent = `> ${message}`;
        terminalBox.appendChild(line);
        terminalBox.scrollTop = terminalBox.scrollHeight;
    }

    function updateProgress(message, percent) {
        progressBar.style.width = `${percent}%`;
        progressPercent.textContent = `${percent}%`;
        progressText.textContent = message;
        logTerminal(message);
    }

    // Process Action
    btnProcess.addEventListener('click', async () => {
        if (!selectedFile) return;

        btnProcess.disabled = true;
        resultCard.style.display = 'none';
        progressContainer.style.display = 'block';
        terminalBox.innerHTML = '';

        const duration = selectedVideoDuration || 0;
        const durationValid = Number.isFinite(duration) && duration > 0;
        const threshold = durationValid ? getTikQuickThreshold(duration) : 0;
        const isExceeded = durationValid && selectedFile.size > threshold;
        const isForced = forcePassthroughToggle ? forcePassthroughToggle.checked : false;

        try {
            if (!durationValid) {
                // Không đọc được thời lượng: không tính bitrate (tránh ra
                // bitrate khổng lồ từ duration=1), giữ nguyên bitrate gốc.
                logTerminal('[Cảnh báo] Không đọc được thời lượng video, giữ nguyên bitrate gốc.');
                await processInstantMode(selectedFile);
            } else if (!isExceeded || isForced) {
                // Passthrough tức thì
                await processInstantMode(selectedFile);
            } else {
                // Cảnh báo H.265 trước khi encode: libx264 + yuv420p sẽ
                // chuyển về H.264 8-bit, mất HDR/10-bit.
                if (selectedIsH265 === true && !window.confirm('Video này là H.265 (có thể HDR/10-bit). Chế độ nén sẽ chuyển về H.264 8-bit và làm mất HDR. Bạn có muốn tiếp tục không?\n\nChọn Cancel để giữ nguyên H.265 bằng cách tick "Giữ nguyên bitrate gốc".')) {
                    updateProgress('Đã hủy: giữ nguyên H.265, hãy tick "Giữ nguyên bitrate gốc" để xử lý.', 0);
                    btnProcess.disabled = false;
                    return;
                }
                // Tự động hạ nhẹ bitrate theo TikQuick
                const targetBitrate = calculateSafeBitrate(duration, threshold);
                await processTikQuickSafeCap(selectedFile, targetBitrate, duration);
            }
        } catch (error) {
            console.error(error);
            updateProgress(`Lỗi: ${error.message}`, 100);
            alert(`Có lỗi xảy ra trong quá trình xử lý: ${error.message}\nNếu nén WASM không khả dụng trên trình duyệt của bạn, bạn có thể tick chọn "Ép buộc giữ 100% bitrate gốc" để xử lý tức thì.`);
            btnProcess.disabled = false;
        }
    });

    async function processInstantMode(file) {
        updateProgress("Đang phân tích cấu trúc video và chuẩn hóa FastStart...", 20);
        const output = await window.TikTokBypass.transformMp4(file, {}, (msg, pct) => {
            updateProgress(msg, pct);
        });
        finishProcessing(file, output);
    }

    async function processTikQuickSafeCap(file, targetBitrate, duration) {
        updateProgress("Khởi tạo module FFmpeg WebAssembly...", 5);

        try {
            if (!ffmpegInstance) {
                if (!window.FFmpegWASM || !window.FFmpegUtil) {
                    throw new Error("Không tìm thấy thư viện FFmpeg WASM cục bộ!");
                }
                const { FFmpeg } = window.FFmpegWASM;

                ffmpegInstance = new FFmpeg();
                ffmpegInstance.on('log', ({ message }) => {
                    logTerminal(`[ffmpeg] ${message}`);
                });
                ffmpegInstance.on('progress', ({ progress, time }) => {
                    let ratio = 0;
                    if (typeof progress === 'number' && !isNaN(progress) && progress >= 0 && progress <= 1) {
                        ratio = progress;
                    } else if (typeof time === 'number' && duration > 0) {
                        const currentTimeSec = time / 1000000;
                        ratio = Math.max(0, Math.min(1, currentTimeSec / duration));
                    }

                    const currentPct = Math.min(85, Math.round(15 + ratio * 70));
                    progressBar.style.width = `${currentPct}%`;
                    progressPercent.textContent = `${currentPct}%`;
                    progressText.textContent = `Đang nén nhẹ về ${targetBitrate.toLocaleString()} kbps (${currentPct}%)...`;
                });

                await loadFfmpegCore(ffmpegInstance, updateProgress, logTerminal);
            }

            updateProgress("Nạp dữ liệu video vào bộ nhớ ảo...", 15);
            const { fetchFile } = window.FFmpegUtil;
            await ffmpegInstance.writeFile('input.mp4', await fetchFile(file));

            const brStr = `${targetBitrate}k`;
            const bufStr = `${targetBitrate * 2}k`;

            updateProgress(`Bắt đầu hạ nhẹ bitrate về ${targetBitrate.toLocaleString()} kbps...`, 20);

            const ffmpegArgs = [
                '-i', 'input.mp4',
                '-c:v', 'libx264',
                '-preset', 'fast',
                '-b:v', brStr,
                '-maxrate', brStr,
                '-bufsize', bufStr,
                '-pix_fmt', 'yuv420p',
                // Khử nhiễu nhẹ + làm nét nhẹ (giá trị nhẹ để tránh làm mờ chi tiết)
                '-vf', 'hqdn3d=1.5:1.5:6:6,unsharp=5:5:0.5:5:5:0.0',
                // Encode lại audio AAC 128k để tổng bitrate đúng mục tiêu.
                // Trước đây '-c:a copy' giữ nguyên audio gốc nên tổng bitrate
                // vẫn có thể vượt trần an toàn.
                '-c:a', 'aac',
                '-b:a', '128k',
                'output_transcoded.mp4'
            ];

            await ffmpegInstance.exec(ffmpegArgs);

            updateProgress("Đọc dữ liệu video đã tối ưu...", 86);
            const transcodedData = await ffmpegInstance.readFile('output_transcoded.mp4');

            try {
                await ffmpegInstance.deleteFile('input.mp4');
                await ffmpegInstance.deleteFile('output_transcoded.mp4');
            } catch (e) {}

            updateProgress("Đang hoàn thiện cấu trúc FastStart...", 90);
            const output = await window.TikTokBypass.transformMp4(new Blob([transcodedData.buffer], { type: 'video/mp4' }), {}, (msg, pct) => {
                const finalPct = Math.round(90 + (pct / 100) * 10);
                updateProgress(msg, finalPct);
            });

            finishProcessing(file, output);

        } catch (err) {
            console.warn("FFmpeg WASM error, fallback to instant mode:", err);
            logTerminal(`[Cảnh báo] Không thể chạy bộ nén WASM (${err.message}). Tự động chuyển sang chế độ Bảo toàn Bitrate gốc...`);
            await processInstantMode(file);
        }
    }

    function finishProcessing(origFile, output) {
        updateProgress("Hoàn tất xử lý.", 100);

        const blob = (output instanceof Blob) ? output : new Blob([output], { type: 'video/mp4' });
        if (currentDownloadUrl) URL.revokeObjectURL(currentDownloadUrl);
        const downloadUrl = URL.createObjectURL(blob);
        currentDownloadUrl = downloadUrl;

        statOrigSize.textContent = formatBytes(origFile.size);
        statNewSize.textContent = formatBytes(blob.size);

        const originalBase = origFile.name.replace(/\.[^/.]+$/, "");
        btnDownload.href = downloadUrl;
        btnDownload.download = `${originalBase}-optimize.mp4`;

        resultCard.style.display = 'block';
        btnProcess.disabled = false;

        resultCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
});
