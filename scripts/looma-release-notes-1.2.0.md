## Looma 1.2.0: duyệt task theo từng bước

### Task nhiều bước, bạn duyệt từng bước
- Khi tạo task, ghi các bước bạn muốn duyệt, mỗi dòng một bước (tối đa 10 bước), ví dụ:
  `Phác thảo: các khung hình minh hoạ thô` → `Thiết kế chi tiết` → `Hoàn thiện video`.
- Agent chỉ làm bước hiện tại và lưu sản phẩm vào thư mục riêng của bước (`<MÃ-TASK>-stage-<n>`). Làm xong bước, agent **dừng lại chờ bạn**: task nằm ở In Review với nhãn "Bước 1/3 · chờ bạn duyệt".
- Các file của bước hiện ngay trong tab **Sản phẩm**, có khung "Các bước chờ bạn duyệt" và nút "Chỉ xem file của bước này".
- Quyết định của bạn trên từng file được gom lại, theo từng lượt duyệt: khi agent làm lại một bước, mọi file của bước (kể cả file không đổi) cần được quyết định lại trong lượt mới. Muốn nhanh thì dùng nút duyệt cả bước. Khi mọi file của bước đã có quyết định trong lượt hiện tại:
  - tất cả **Duyệt**: agent tự bắt đầu bước sau (duyệt bước cuối thì task hoàn tất);
  - có file **Yêu cầu sửa** hoặc **Từ chối**: agent làm lại chính bước đó, kèm mọi nhận xét của bạn.
- Có thể quyết định cả bước một lần bằng nút "Duyệt bước, chạy bước sau" hoặc "Gửi lại bước này", ở tab Sản phẩm hoặc trong chi tiết task (dùng được cả khi bước không có file).
- Có thể thêm hoặc sửa các bước trong chi tiết task khi task không chạy, không ở In Review và chưa xong (chuyển task về Rework hoặc Blocked trước). Các bước đã duyệt được giữ nguyên.

### Cổng duyệt không bị vượt qua
- Task nhiều bước chỉ sang **Done** khi bạn duyệt bước cuối: không qua menu trạng thái, không qua Jira, không qua "chạy lại" (kể cả chạy cưỡng bức) và không qua điều phối viên (`coordinate_bots`).
- Với task nhiều bước, Auto-QA tắt; trạng thái Jira không làm task đổi bước (ghi lại trong hoạt động của task).
- Agent không tự đổi trạng thái của task nhiều bước: bước được nộp khi lượt chạy kết thúc. Bạn cũng không chuyển tay sang In Review khi agent còn đang làm bước.
- Task nhiều bước được tạo ở Backlog hoặc To do.
- Task cha chỉ được coi là xong khi các task con nhiều bước đã xong hết các bước. Task cha nhiều bước chỉ được đưa sang duyệt, và chỉ được duyệt bước cuối, khi mọi task con đã xong.
- Mỗi lượt chờ duyệt có mã riêng: quyết định đưa ra trên trang cũ (cửa sổ khác, hoặc trước khi agent làm lại) bị từ chối với thông báo "bước đã chuyển đi", và danh sách tự cập nhật. Hộp thoại đang mở cũng báo khi file chuyển sang lượt duyệt mới và chờ bạn xem lại.
- Mỗi file chỉ thuộc một bước. Khi không chắc đã liệt kê đủ file của bước (thư mục quá lớn, thư mục con quá sâu, có thư mục không đọc được, có file bạn không được xem, bước đã được giao cho agent khác hay bỏ giao giữa chừng, agent làm bước đã rời phòng, hoặc có file từng thuộc bước giờ không còn tìm thấy), bước không tự chạy tiếp mà chờ bạn quyết định cả bước. Lịch sử quyết định ghi rõ quyết định nào thuộc lượt trước.
- Bước đang được làm thì không chạy lần thứ hai (kể cả Run cưỡng bức) và không giao được cho agent khác. Muốn dừng: chuyển task sang Blocked, khi đó kết quả của lượt đang chạy sẽ bị bỏ qua; sau đó có thể giao lại, sửa bước hoặc bấm Run.
- Nếu agent từ chối nhận lượt chạy (đang bận, lỗi), task chuyển sang Failed và được đánh dấu cần bạn xử lý, kèm lý do. Nếu không bắt đầu được vì hết ngân sách, task nằm ở Rework và được đánh dấu cần bạn xử lý, kèm lý do. Nhận xét của bạn được giữ cho lần chạy sau. Bấm Run để chạy tiếp.
- Kết quả của một lượt chạy cũ (đã bị thay bằng lượt mới, bị dừng, hoặc task đã bỏ các bước) không làm task đổi trạng thái.
- Task thường: Run cưỡng bức trong lúc agent đang chạy mà bị từ chối thì không còn làm task đang chạy chuyển sang Failed.
- Task cha đã làm xong phần mình và đang chờ task con thì không chạy lại được, kể cả Run cưỡng bức; muốn chạy lại thì chuyển sang Blocked trước.
- Task con tạo bằng mã task cha (ví dụ `LOOMA-101`, viết hoa hay thường) giờ được gắn đúng với task cha, kể cả các task con đã tạo theo cách đó ở bản cũ.
- Task cha nào (kể cả task thường) cũng không sang Done khi còn task con nhiều bước chưa xong.
- Task cha đang chờ task con sẽ tự sang duyệt khi task con cuối cùng bị xoá hoặc chuyển sang task cha khác.

### Ghi chú
- File thuộc một bước là file trong thư mục `<MÃ-TASK>-stage-<n>` (ở thư mục task, thư mục phòng hoặc thư mục riêng của agent, trong 3 cấp thư mục đầu; thư mục bước nằm trong cùng quyết định), và file trong thư mục của chính task được sửa từ lúc bước bắt đầu. File gửi trong chat không tính. Agent được dặn tạo thư mục bước ngay trong thư mục làm việc của nó.
- Mọi quản trị viên xem được phòng đều duyệt được các bước của task trong phòng đó.
- Thư mục rất lớn: tab Sản phẩm giờ báo rõ khi danh sách chưa đủ file (chỉ hiện 300 file mới nhất mỗi thư mục).
