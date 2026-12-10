# TikTok Video Optimizer [Clean Master 2026]

> **Công cụ tối ưu video trực tiếp trên trình duyệt (Client-Side), giúp hạn chế việc bị nén giảm chất lượng khi đăng tải video lên TikTok mà không làm hỏng tính năng tua video.**

🌐 **Trang web:** [https://datgaming1305.github.io/tiktok-quality-tool/](https://datgaming1305.github.io/tiktok-quality-tool/)

---

## Cập Nhật Mới (Clean Master 2026)

* **Sửa triệt để lỗi tua video (Seeking / Timeline Desync)**: Loại bỏ hoàn toàn phương pháp nhồi Track 3 dummy audio padding và thời lượng giả của chuẩn cũ. Video sau khi xử lý tua mượt 100%, đồng bộ khung hình hoàn hảo.
* **Chuẩn sạch 2-Track (Video + Audio)**: Bảo toàn 100% thời lượng thực tế của clip trong `mvhd`, `mdhd` và `tkhd`.
* **Blob Splicing cho file đầu ra**: Phần dữ liệu video gốc được ghép bằng Blob slice nên không tạo thêm một bản copy đầy đủ trong RAM. Lưu ý: chế độ passthrough vẫn nạp toàn bộ file vào RAM để đọc `moov` (xem mục Giới Hạn), giới hạn 1.5 GB.
* **FourCC Chuẩn hóa**: Ép tag `hvc1` cho H.265 (giúp điện thoại Android/iOS kích hoạt phần cứng giải mã) và `avc1` cho H.264, giữ nguyên profile/SPS gốc của video.
* **Tiện ích Userscript Hỗ trợ TikTok Studio (`tiktok-studio-helper.user.js`)**: Hook tự động tắt bộ nén Cloud Canvas trên web TikTok Studio, đảm bảo video được tải lên ở dạng Direct Raw Master.

---

## Tính Năng Chính

* **Xử lý trực tiếp trên trình duyệt (Client-Side)**: Video được xử lý ngay trong máy tính của bạn thông qua trình duyệt web. Video hoàn toàn không tải lên bất kỳ máy chủ bên ngoài nào.
* **Tối ưu nhanh (FastStart)**: Đưa `moov` lên đầu file, giữ nguyên 100% chất lượng hình ảnh và âm thanh gốc của clip. Chế độ passthrough xử lý gần như tức thì với file cỡ vừa.
* **Hỗ trợ nén giảm dung lượng (FFmpeg WebAssembly)**: Cung cấp tùy chọn nén lại clip về mức bitrate an toàn nếu video vượt trần TikTok, kèm bộ lọc khử nhiễu `hqdn3d` và làm nét `unsharp` (giá trị nhẹ), audio encode lại AAC 128k để tổng bitrate đúng mục tiêu. File lõi FFmpeg được thử tải từ `vendor/` trước, nếu không có sẽ tải từ CDN unpkg — video của bạn không bao giờ được tải lên máy chủ.

---

## Khuyến Nghị Khi Xuất Video (CapCut / Premiere)

1. **Độ phân giải**: 
   * **1080x1920 (Dọc 9:16)** hoặc **1920x1080 (Ngang 16:9)** tùy theo video gốc.
   * Tránh xuất chiều ngang lớn hơn 1920px để tránh bị hệ thống tự co nhỏ lại.
2. **Tốc độ khung hình (FPS)**: Khuyến nghị **60 fps** cho video mượt mà.
3. **Bitrate & Codec**:
   * Khuyến nghị xuất **HEVC / H.265** với Bitrate khoảng **10,000 – 17,000 kbps** (rất nét và nhẹ).
4. **Phương thức tải lên TikTok**:
   * Tải qua **TikTok Studio Web** ([tiktok.com/tiktokstudio](https://www.tiktok.com/tiktokstudio)) trên PC và cài thêm file `tiktok-studio-helper.user.js` vào Tampermonkey để bỏ qua cơ chế Cloud Canvas.

---

## Giới Hạn (bản 5.0)

* **Passthrough nạp toàn bộ file vào RAM**: giới hạn 1.5 GB; file lớn hơn sẽ bị từ chối, file trên 500 MB có thể chậm hoặc lỗi trên thiết bị ít RAM. Hãy dùng chế độ nén nếu gặp lỗi.
* **Không hỗ trợ fragmented MP4** (file có `moof`/`mvex` hoặc nhiều `mdat`): tool sẽ báo lỗi rõ ràng và gợi ý dùng chế độ nén để chuẩn hóa.
* **H.265 transcode về H.264 8-bit**: khi video H.265 vượt trần an toàn, chế độ nén dùng `libx264` + `yuv420p` nên sẽ mất HDR/10-bit. Tool cảnh báo trước khi encode và bạn có thể tick "Giữ nguyên bitrate gốc" để giữ H.265.
* **Ngưỡng an toàn TikTok** là giá trị thực nghiệm, TikTok có thể thay đổi.
* **Hỗ trợ offset 64-bit (`co64`)**: file lớn hơn 4 GB giữ nguyên được offset chunk (đã sửa ở bản 5.0).

## Sửa Lỗi Bản 5.0 (2026-12-10)

* Sửa parse `mdhd` version 1 (64-bit duration, thường gặp ở file iPhone/HEVC).
* Sửa `mvhd` ghi sai offset matrix / `next_track_ID`.
* Giữ nguyên `avcC` gốc (không ép High Profile), giữ nguyên loại `stco`/`co64` gốc.
* Từ chối fragmented MP4 thay vì tạo file hỏng; thêm null-check cho audio track.
* FFmpeg core thử tải local trước, fallback unpkg; thêm filter `hqdn3d`/`unsharp` thật và audio AAC 128k; cảnh báo H.265 trước khi encode; xử lý khi không đọc được thời lượng; sửa rò rỉ ObjectURL / FFmpeg worker; dọn dead CSS; đồng bộ version `?v=5.0`.
* Đề xuất: repo hiện chưa có LICENSE — chủ repo quyết định giấy phép (ví dụ MIT) trước khi công bố rộng rãi.

---

## Công Nghệ Sử Dụng

* **Vanilla JavaScript (ES6+)**: `DataView`, `Uint8Array`, `Blob`, `File API`
* **ISO Base Media File Format Parser**: Trình phân giải và tái cấu trúc container MP4
* **WebAssembly (WASM)**: `@ffmpeg/ffmpeg` cho chế độ nén bitrate
* **HTML5 & CSS3**: Giao diện tối giản, tương thích máy tính và thiết bị di động
