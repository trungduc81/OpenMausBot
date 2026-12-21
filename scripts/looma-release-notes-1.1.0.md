## Looma 1.1.0: duyệt sản phẩm của agent

### Tab "Sản phẩm" trong Tasks của mỗi phòng
- Xem mọi file các agent trong phòng tạo ra, xếp theo từng agent: tài liệu, hình ảnh, video, âm thanh.
- Nguồn file: thư mục riêng của agent, thư mục làm việc của phòng, thư mục của từng task (kể cả của agent QA do Auto-QA tự chọn), và file agent đính kèm trong chat (ảnh chụp màn hình do công cụ trả về không tính).
- Xem trước ngay trong app: ảnh, video (tua được), âm thanh, PDF, Markdown, văn bản và code. File Office có nút tải về.
- **Duyệt**, **Yêu cầu sửa** (bắt buộc ghi nhận xét) hoặc **Từ chối** từng file, có lịch sử quyết định.
- Khi yêu cầu sửa hoặc từ chối, nhận xét được gửi *như tin nhắn của chính bạn*, nên agent nhận đúng yêu cầu với thẩm quyền của bạn: file của task đi vào đúng luồng của task đó, các file khác vào phòng kèm tên agent. Có thể bỏ tick để chỉ ghi quyết định mà không nhắn gì. Nếu quyết định đã lưu mà tin nhắn chưa gửi được, Looma nói rõ và có nút gửi lại nhận xét, không bắt quyết định lại.
- File được lưu lại sau quyết định (dù sớm hơn hay muộn hơn, to hơn hay nhỏ hơn) sẽ chuyển sang **"Đã sửa, chờ duyệt lại"**. Nếu agent lưu bản mới trong lúc bạn đang xem, Looma báo có bản mới và khoá nút quyết định cho tới khi bạn bấm xem bản mới; nhận xét đang gõ vẫn được giữ.
- Quyết định gắn với chính file, nên một file trong thư mục riêng của agent hiện cùng một trạng thái ở mọi phòng có agent đó.
- Giới hạn: Looma nhận ra bản mới qua thời gian sửa và kích thước file. Một bản thay thế có đúng cùng kích thước và cùng thời gian sửa sẽ không bị phát hiện, nên "Duyệt" ở đây là ghi chú duyệt của bạn, không phải chữ ký bảo đảm nội dung.
- Lọc theo trạng thái, loại file, agent; tìm theo tên; chuyển file bằng phím ← →.

### Bảo mật
- File chỉ được mở qua mã định danh, không bao giờ qua đường dẫn. Không liệt kê bộ nhớ, kỹ năng, file ẩn, thư mục build, `node_modules`, thư mục bí mật hay file khoá/credential của agent. Không đi theo symlink.
- Mỗi thư mục được quét tối đa 5.000 file và hiện 300 file mới nhất; thư mục lớn hơn thế có ghi chú là chỉ quét một phần. Danh sách được lưu đệm ngắn, và làm mới ngay khi thành viên, thư mục hay luồng của task thay đổi.
- Tên file không thể nhắc (@) ai trong tin nhắn gửi đi thay bạn; agent được nhắc đúng theo mã, kể cả khi hai agent trùng tên.
- Thư mục của agent hay của task bị đổi thành liên kết (kể cả trỏ sang thư mục của agent khác) sẽ không được đọc; liên kết bên trong thư mục không mở được file ẩn, khoá hay thư mục bí mật.
- Thư mục làm việc của phòng không bao giờ đọc vào thư mục riêng của agent, thư mục task hay thư mục dữ liệu của Looma; file ở đó chỉ hiện dưới tên agent sở hữu, khi agent đó còn trong phòng.
- Trên Team Cloud, mỗi người chỉ thấy file của agent và luồng hội thoại mà họ được phép xem.

### Sửa lỗi
- Nút chuyển Board / Timeline / Sản phẩm không còn bị thanh tiêu đề che mất.
- Script phát hành liệt kê các file sắp commit và hỏi xác nhận trước khi commit; tiêu đề commit tiếng Việt không còn lỗi font.
- Script build ghi lại dấu vân của toàn bộ mã nguồn đã build; script phát hành chỉ commit và phát hành khi mã nguồn hiện tại đúng là mã nguồn đó, nên commit trên GitHub luôn khớp với bộ cài.
