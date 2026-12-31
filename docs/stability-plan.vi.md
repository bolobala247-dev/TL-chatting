# Talo · Rà soát độ ổn định và kế hoạch nâng cấp

Phạm vi dựa trên mã nguồn tại `68432d1` và bản sửa trong nhánh làm việc. Chưa có dữ liệu sự cố từ thiết bị thật. Các tình huống dưới đây đến từ việc đọc mã và kiểm thử cục bộ. Cần đo riêng trên thiết bị trước khi kết luận nguyên nhân của từng phản ánh từ người dùng.

## Những thay đổi trong bản này

| Tình huống | Điều chỉnh | Cách kiểm tra trên bản thử nghiệm |
|---|---|---|
| Gửi tin khi mạng chập chờn | Tin thường và trả lời dùng chung luồng gửi. Khi thất bại, khôi phục vào ô trống hoặc giữ riêng phần văn bản nếu đang viết tiếp. Không tự gửi lại. | Ngắt mạng sau khi nhấn gửi, viết tin thứ hai và đổi phòng. Quay lại, kiểm tra cả hai nội dung và thử khôi phục. |
| Đổi tài khoản trên cùng thiết bị | Tách nháp theo người dùng và phòng. Khi đổi phiên, xóa trạng thái phòng, chat và bộ nhớ đệm. Bỏ qua kết quả cũ khi tải hồ sơ, danh sách và đồng bộ. | A và B cùng tham gia nhóm. A viết nháp rồi đăng xuất, B mở nhóm. B không thấy nháp của A. Đăng nhập lại A để kiểm tra. |
| Khởi động mạng yếu | Dùng sự kiện phiên ban đầu của Supabase, dọn đăng ký khi rời màn hình và tải hồ sơ sau khi xác định phiên. | Mô phỏng API hồ sơ chậm. Mở Cài đặt, kiểm tra tên hiển thị khi phản hồi về và khi người dùng đã nhập tên khác. |
| Mở phòng khi có tin mới | Gộp yêu cầu tải trùng, giữ các tin vừa nhận và đang gửi khi trang đầu trả về, bỏ qua tin vừa xóa. | Trì hoãn phản hồi trang đầu, nhận một tin và gửi một tin. Kiểm tra mỗi tin xuất hiện đúng một lần. |
| Mất kết nối rồi mở lại | Đồng bộ cả phòng đang mở khi quay về ứng dụng. Một sự kiện lẻ không đẩy mốc đồng bộ vượt qua tin bị bỏ lỡ. Cập nhật cả danh sách cảm xúc và phiếu bầu rỗng. | Trên máy B, gửi tin và bỏ cảm xúc khi A ngoại tuyến. Kết nối A lại, kiểm tra thứ tự và nội dung. |
| Số chưa đọc và bản xem trước sai | Dùng mốc đọc riêng, bỏ qua mốc cũ. Ghim và thay đổi vai trò không xóa số chưa đọc. Lỗi ghim hoặc xóa chỉ hoàn tác phần liên quan. | Ghim phòng còn tin chưa đọc. Trên B gửi liên tiếp hai tin, trì hoãn truy vấn tên người gửi đầu tiên. Tin cuối vẫn phải ở trên cùng. |
| Lỗi tải trông như danh sách trống | Hiển thị lỗi và cho phép thử lại danh sách, trang tin đầu hoặc trang lịch sử bị lỗi. Kéo làm mới lấy lại toàn bộ danh sách để loại phòng đã rời. | Chặn một yêu cầu rồi thử lại. Dữ liệu đã có phải còn nguyên và tin cũ phải nối đúng vị trí. |

**Lưu ý về nháp.** Nháp cũ chỉ có mã phòng nên không thể xác định chủ sở hữu. Dữ liệu cũ được giữ trong bộ nhớ ứng dụng và không tự hiển thị cho bất kỳ tài khoản nào. Phần văn bản được giữ riêng sau lỗi gửi không lưu quan hệ trả lời hoặc thông tin gắn thẻ. Khi phải khôi phục thủ công, cần chọn lại người được gắn thẻ hoặc tin cần trả lời. Cơ chế này chưa bảo đảm gửi đúng một lần khi máy chủ đã nhận tin nhưng thiết bị bị mất phản hồi.

## Kế hoạch theo thứ tự ưu tiên

### P0 · Trước khi phát hành

1. **Tách môi trường thử nghiệm.** Cấu hình EAS development và production đang trỏ cùng dự án Supabase. Dùng dự án riêng với dữ liệu giả và hai tài khoản thử. Đối chiếu phiên bản migration đang chạy trước khi thay đổi. Không dùng tài khoản thật cho bài thử mất mạng hay đổi người dùng.
2. **Kiểm tra quyền đọc phòng.** Hai hàm trong migration 00014 và 00017 dùng quyền của chủ hàm và nhận mã người dùng từ client. Bản sửa [20260812060504](../supabase/migrations/20260812060504_room_list_access.sql) đối chiếu với người đang đăng nhập, giới hạn quyền gọi và bổ sung thời điểm sửa tin cuối vào truy vấn đồng bộ. Chữ ký và kiểu trả về giữ nguyên. Kiểm tra trên staging cả phòng riêng, nhóm, tài khoản không có phiên và tài khoản khác. So sánh kết quả với danh sách chuẩn trước khi triển khai. Nếu cần khôi phục truy vấn, giữ nguyên kiểm tra chủ tài khoản và giới hạn quyền.
3. **Chạy kiểm thử hai thiết bị.** Chạy bảng trên với Android và web, gồm thoát hẳn ứng dụng, đổi Wi-Fi sang dữ liệu di động và mở từ thông báo. Hoãn phát hành nếu lộ dữ liệu giữa tài khoản hoặc mất nội dung tin mà không báo lỗi.

### P1 · Độ tin cậy của tin nhắn

- **Hàng đợi ngoại tuyến.** [Sóng 1](wave-1.vi.md) đã bật trong mã nguồn. Trước khi phát hành, kiểm tra lưu thành công xuống SQLite trước khi đánh thức tiến trình gửi, hành vi khi SQLite chưa sẵn sàng và đường dự phòng cho web. Thử mất phản hồi sau khi máy chủ ghi tin, khởi động lại và gửi lại cùng mã tin. Mỗi mã chỉ tạo một tin trên máy chủ.
- **Lịch sử và xóa tin.** Phân trang hiện dùng riêng `created_at`. Bổ sung thứ tự và con trỏ ghép thời gian với mã tin. Thử nhiều tin cùng thời điểm ở ranh giới trang. Bổ sung cách đối soát tin bị xóa hẳn trong lúc ngoại tuyến, phòng bị gỡ thành viên và thay đổi bỏ ghim. Kiểm tra danh sách sau kết nối lại so với tải mới toàn bộ.
- **Cách ly dữ liệu trên thiết bị.** Sóng 1 đã tách tệp SQLite và thư mục ảnh chờ theo tài khoản. Thử tắt ứng dụng giữa lúc xóa bộ nhớ đệm, hết phiên khi ứng dụng đang tắt và chuyển tài khoản khi đang tải tệp.
- **Tự động hóa.** Đưa kiểm tra TypeScript sau bước tạo kiểu Expo Router, bộ kiểm thử ứng dụng, kiểm thử SQL và bản xuất web vào CI. Thêm kiểm thử giao diện cho khôi phục nháp và thao tác thử lại.

### P2 · Thông báo, cuộc gọi và hiệu năng

- **Thông báo.** Kiểm tra Android máy thật và web với quyền bị từ chối, token thay đổi, ứng dụng chạy nền và bấm thông báo lúc khởi động. Xác nhận đúng phòng và không nhận thông báo tài khoản cũ. Đăng ký push iOS hiện chưa được hỗ trợ trong `notificationService.ts`, cần triển khai riêng nếu phát hành trên iOS.
- **Cuộc gọi.** Đo thời gian đổ chuông và kết nối trên hai mạng khác nhau. Thử người gọi hủy trong lúc tải hồ sơ, từ chối quyền mic, mất mạng và trường hợp không lấy được TURN. Sau kết thúc, cả hai máy phải về trạng thái rảnh, mic và camera phải tắt.
- **Đo trước khi tối ưu.** Ghi thời gian từ mở phòng đến tin đầu, từ gửi đến xác nhận, số lần thử lại và lỗi tải theo nền tảng. Dùng phân vị 50 và 95, tách lần mở đầu và lần mở lại. Không ghi nội dung tin, thông tin đăng nhập hay mã định danh thô. Lấy số đo gốc rồi mới chọn mục tiêu và bật từng cờ tính năng cho nhóm thử nhỏ.

## Chạy lại kiểm thử

Dùng Node 24 tại thư mục gốc. Sau `npm ci`, khởi động Expo để tạo `.expo/types/router.d.ts` trước khi chạy TypeScript. Dùng cấu hình Supabase thử nghiệm cho bản web.

```sh
npm test
npx tsc --noEmit
npm run build -- --max-workers 3
```

Bài kiểm thử PostgreSQL dùng PGlite trong bộ nhớ với bảng tối thiểu, hai vai trò và hàm mô phỏng phiên. Lệnh sau cài riêng công cụ thử trên Linux. Không cần truy cập dự án Supabase.

```sh
pg_test_dir="$(mktemp -d)"
npm install --prefix "$pg_test_dir" --ignore-scripts @electric-sql/pglite@0.3.14
NODE_PATH="$pg_test_dir/node_modules" node --test tests/room-list.pg.cjs
```

Bài thử này kiểm tra nâng cấp từ chữ ký cũ, chạy lại migration, quyền truy cập và đồng bộ tin chỉnh sửa. Chưa bao gồm toàn bộ lịch sử migration, chính sách RLS thực tế, Realtime hoặc cấu hình PostgREST trên máy chủ.
