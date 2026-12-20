## Looma 1.0.0

Bản phát hành đầu tiên của LOOMA, bản fork của [OpenMausBot](https://github.com/milind-soni/OpenMausBot) (Apache 2.0).

### Kênh cập nhật riêng
- App tự cập nhật từ Release của repo này, không còn nhận bản OpenMausBot gốc.
- Đánh số từ 1.0.0, nên các bản OpenMausBot 0.1.x không bao giờ được coi là "mới hơn".
- Link Releases, GitHub và bảng tin "Có gì mới" trỏ về repo này.

### Work Tasks
- Chặn chạy trùng một task (nút Run, `/run` trên Telegram, API).
- Task cha tự sang In Review và được gửi QA khi subtask cuối cùng xong.
- Kiểm tra task cha khi sửa: phải tồn tại, cùng phòng, không tạo vòng lặp. Xoá task cha thì subtask được giữ lại.
- QA được nhận theo chức danh hoặc QA được chọn cho task, và không tự duyệt task mình làm.

### Jira và Telegram
- Site URL Jira bắt buộc `https://`. Đổi site hoặc email thì token cũ bị xoá.
- Token Jira và Telegram được mã hoá khi lưu, file cũ tự chuyển sang dạng mã hoá.
- Webhook Jira có địa chỉ bí mật riêng, xem trong Jira Settings.
- Đồng bộ trạng thái Jira đi qua từng bước hợp lệ. "Not Done" và "Won't Do" không còn bị hiểu là Done.
- Telegram từ chối mọi lệnh, trừ `/myid`, khi danh sách Chat ID được phép còn trống.

### Cài đặt
Tải `OpenMausBot-1.0.0-setup.exe` và chạy. Bộ cài thay thế bản Looma hoặc OpenMausBot đang có trên máy và giữ nguyên dữ liệu trong `~/.openmausbot`. Windows có thể hiện cảnh báo "Unknown publisher": chọn **More info → Run anyway**.
