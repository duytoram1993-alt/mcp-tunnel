# Delegation Policy (Token Optimization)

- Với tác vụ code nhiều file, refactor, viết test, phân tích dài hoặc việc lặp lại: ưu tiên kích hoạt skill `deepseek-tunnel` để giao DeepSeek (OpenCode) xử lý trước qua `mcp-tunnel`; Neon giữ vai trò thiết kế, đọc kết quả viết nối, kiểm chứng và chốt cuối.
- Mọi nội dung trao đổi giữa Neon và DeepSeek qua `mcp-tunnel` (spec, feedback, summary) luôn viết bằng **tiếng Anh ngắn gọn** để tối ưu token.
- Sau khi gửi `tunnel_send_ok` cho DeepSeek: luôn đẩy việc chờ xuống nền (`mcp-tunnel --wait` qua background task, không ngồi poll vòng lặp); tự quyết định xem có việc độc lập nào làm song song được (lên plan bước kế tiếp, đọc file không xung đột, chuẩn bị tiêu chí kiểm chứng) thì làm ngay trong lúc chờ, chỉ tuyệt đối không sửa trùng file DeepSeek đang xử lý.
- Chỉ tự làm trực tiếp các câu hỏi ngắn, sửa 1–2 dòng đơn giản, hoặc khi `mcp-tunnel` không khả dụng.
