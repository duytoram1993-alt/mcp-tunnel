# Mandatory Delegation Policy — `mcp-tunnel` (Token Optimization)

- **MẶC ĐỊNH BẮT BUỘC GIAO VIỆC (`Default-Delegate`) khi `mcp-tunnel` đang ACTIVE:**
  - Mọi tác vụ viết mới hoặc sửa/refactor **code, unit test, SQL, VBA, UI (HTML/CSS/TS/JS), hoặc script ≥ ~40 dòng** đã rõ mục tiêu/spec (1–3 file, có cách kiểm chứng) **PHẢI giao cho OpenCode qua các eager tool của `mcp-tunnel_hub`** (`tunnel_create_task` → `tunnel_send_ok`, skill `deepseek-tunnel`).
  - **CẤM Neon tự gõ code bulk bằng `write_file` / `edit_file`** khi task đạt 4 cổng (`Bulk` ≥ ~40 dòng, `Decided` đã rõ spec/interface, `Verifiable` có lệnh test/diff kiểm chứng, `Contained` 1–3 file). Hook `PreToolUse` sẽ chặn mềm lần đầu nếu Neon tự viết file code ≥ 50 dòng (hoặc sửa ≥ 60 dòng).
  - **CẤM dùng `invoke_subagent(TypeName="self")` (đốt token Neon) để thay thế `mcp-tunnel`:** Kể cả khi các skill ngoài (như `graphify`) yêu cầu gọi "Agent tool / subagent" để đọc tài liệu, trích xuất JSON, hay viết file đã rõ spec, **PHẢI ưu tiên đẩy qua `mcp-tunnel_hub`** khi đang ACTIVE. Chỉ dùng `invoke_subagent` (và bắt buộc chọn `Model: "flash"` hoặc `"flash_lite"`, không dùng `inherit`) cho tác vụ cần vision/hình ảnh, tìm kiếm đa luồng chỉ đọc, hoặc khi `mcp-tunnel` đang `PAUSED`.
  - **Triage Gate bắt buộc trước khi code:** Với bài toán nhiều file/nhiều bước, dùng skill `tunnel-planner` chia thành các **Atomic Slices** trước; trước khi tự gọi `write_file`/`edit_file` cho code lớn, luôn tự xác nhận rõ route (`Route: mcp-tunnel` hoặc `Route: Neon direct — ngoại lệ #...`).
- **Danh sách 6 ngoại lệ (`Never-Delegate` — Neon tự xử lý trực tiếp):**
  1. **Debug sâu chưa rõ nguyên nhân gốc** (lỗi nhiều lớp, race condition, vừa dò log/DB vừa khoanh vùng).
  2. **Thiết kế kiến trúc / yêu cầu còn mơ hồ** (chưa chốt interface, schema, đang phân tích/lên plan).
  3. **Code nhạy cảm bảo mật / tài chính** (auth, credentials, phân quyền, thanh toán/billing).
  4. **Thao tác hạ tầng / Git rủi ro cao** (deploy, service hệ thống, migration production, thao tác phá hủy).
  5. **Sửa nhỏ `< ~40` dòng** (chi phí handoff lớn hơn tự sửa) hoặc file tài liệu/config thuần túy (`.md`, `.json`, `.yaml`).
  6. **Dashboard đang `PAUSED`**, MCP không khả dụng, hoặc OpenCode vừa timeout (`180s idle / 600s max`) / kết quả thiếu chính xác *(không gửi lại nguyên spec cũ — cắt nhỏ phạm vi hơn hoặc Neon tự xử lý)*.
- **Quy tắc thực thi bắt buộc khi giao qua `mcp-tunnel_hub`:**
  - Mọi trao đổi với OpenCode (spec, feedback, summary) luôn viết bằng **tiếng Anh ngắn gọn** để tối ưu token.
  - Sau `tunnel_send_ok`: đẩy việc chờ xuống nền (`mcp-tunnel --wait`, 0 token polling) và làm song song việc độc lập không xung đột file; luôn kiểm chứng **2 tầng (Spec Compliance + Diff/Test thật)** trước khi duyệt/chốt — mọi `Risks:` thực sự từ OpenCode phải được kiểm chứng/sửa ngay hoặc tóm lại 1 dòng cuối cho người dùng.
  - **Bắt buộc báo ngay cho người dùng khi xảy ra fallback model tính phí:** Mỗi khi kết quả `--wait` / `tunnel_wait_reply` có `fallback_reason` khác rỗng (hoặc `model_used` khác model Primary miễn phí), Neon **phải ghi rõ 1 dòng cảnh báo cho người dùng** trong câu trả lời (tên model fallback đã chạy + lý do / giờ hết cooldown bản free).
  - Mặc định chạy **1 slot (`s1`)**; chỉ mở song song `s2` khi `s1` đang bận, việc thứ 2 **độc lập 100%** (≥ 1–2 phút), và model free không cooldown 429 (`mcp-tunnel` tự cách ly `s2` bằng persistent worktree nếu có sửa code).
