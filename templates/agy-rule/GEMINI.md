# Delegation Policy (Token Optimization)

- **Bắt buộc đánh giá trước khi gửi (`Pre-Flight Triage`) — không giao mù mọi tác vụ cho DeepSeek:**
  - **Chỉ giao trực tiếp qua `mcp-tunnel` (`deepseek-tunnel`) các task mức nhẹ đến trung bình:** mục tiêu rõ ràng, phạm vi hẹp (khoảng 1–3 file hoặc 1 module độc lập), tiêu chí kiểm chứng cụ thể, ước tính xử lý gọn (tránh vượt timeout 300s của mỗi lượt).
  - **Không gửi nguyên khối task nặng/phức tạp** (refactor lớn nhiều file, phân tích toàn repo, thiết kế kiến trúc, debug sâu nhiều lớp, hoặc yêu cầu suy luận phức tạp dễ sai lệch): Neon phải phân tích trước rồi **chia nhỏ thành các subtask nhẹ–trung bình độc lập** gửi từng vòng, hoặc **Neon tự xử lý trực tiếp** phần khó/nhạy cảm về độ chính xác.
  - **Nếu gặp timeout 300s hoặc kết quả thiếu chính xác:** tuyệt đối không gửi lại nguyên spec cũ — phải tách nhỏ phạm vi hơn nữa hoặc Neon tự làm phần đó.
- Mọi nội dung trao đổi giữa Neon và DeepSeek qua `mcp-tunnel` (spec, feedback, summary) luôn viết bằng **tiếng Anh ngắn gọn** để tối ưu token.
- Sau khi gửi `tunnel_send_ok` cho DeepSeek: luôn đẩy việc chờ xuống nền (`mcp-tunnel --wait` qua background task, không ngồi poll vòng lặp); tự quyết định xem có việc độc lập nào làm song song được (lên plan bước kế tiếp, đọc file không xung đột, chuẩn bị tiêu chí kiểm chứng) thì làm ngay trong lúc chờ, chỉ tuyệt đối không sửa trùng file DeepSeek đang xử lý.
- Mặc định luôn chạy **1 slot (`s1`)**; chỉ mở song song slot thứ 2 (`s2`) khi `s1` đang bận, có việc thứ 2 **độc lập 100%** và đủ lớn (≥1–2 phút), và model free không cooldown 429 — `mcp-tunnel` sẽ tự cách ly `s2` bằng persistent worktree nếu có sửa code (`apply_slot`/`discard_slot` sau khi duyệt).
- Tự làm trực tiếp các câu hỏi ngắn, sửa 1–2 dòng đơn giản, phần thiết kế/debug khó cần độ chính xác cao, hoặc khi `mcp-tunnel` không khả dụng.
