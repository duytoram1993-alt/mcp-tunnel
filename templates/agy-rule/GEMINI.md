# Delegation Policy (Token Optimization)

- **Bắt buộc đánh giá trước khi gửi (`Pre-Flight Triage`) — không giao mù mọi tác vụ cho OpenCode:**
  - Với bài toán nhiều file/nhiều bước: dùng skill `tunnel-planner` để chia thành các **Atomic Slices** và chọn tier model phù hợp trước khi code.
  - **Chỉ giao qua `mcp-tunnel` (`deepseek-tunnel`) các slice vượt qua 4 cổng (`Bulk` ≥~40 dòng, `Decided` đã rõ spec/interface, `Verifiable` có lệnh test cụ thể, `Contained` 1–3 file).**
  - **Không giao nguyên khối task nặng/phức tạp** (kiến trúc mơ hồ, debug sâu nhiều lớp, auth/security cốt lõi, sửa <~40 dòng): Neon tự xử lý trực tiếp hoặc cắt lát nhỏ độc lập rồi mới giao phần thực thi rõ ràng.
  - **Nếu gặp timeout (`180s idle / 600s max`) hoặc kết quả thiếu chính xác:** không gửi lại nguyên spec cũ — tách nhỏ phạm vi hơn nữa hoặc Neon tự làm.
- Mọi nội dung trao đổi giữa Neon và OpenCode qua `mcp-tunnel` (spec, feedback, summary) luôn viết bằng **tiếng Anh ngắn gọn** để tối ưu token.
- Sau khi gửi `tunnel_send_ok`: đẩy việc chờ xuống nền (`mcp-tunnel --wait`, 0 token polling) và làm song song việc độc lập không xung đột file; luôn kiểm chứng **2 tầng (Spec + Diff/Test thật)** trước khi duyệt/chốt.
- Mặc định chạy **1 slot (`s1`)**; chỉ mở song song `s2` khi `s1` đang bận, việc thứ 2 **độc lập 100%** (≥1–2 phút), và model free không cooldown 429 (`mcp-tunnel` tự cách ly `s2` bằng persistent worktree nếu có sửa code).
- Nếu `mcp-tunnel` đang ở trạng thái **PAUSED** trên Dashboard UI (hoặc không khả dụng): Neon xử lý trực tiếp ngay lập tức.
