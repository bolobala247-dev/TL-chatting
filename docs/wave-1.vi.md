# Talo · Sóng 1 — kiểm thử trước khi phát hành

## Phạm vi

Hai cờ `FEATURE_OFFLINE_OUTBOX` và `FEATURE_MEDIA_PIPELINE` bật trong mã nguồn. Đây là cờ lúc đóng gói, áp dụng cho mọi bản dựng từ nhánh này. Chỉ phát bản thử nội bộ cho tới khi các ca bên dưới đạt. Không có cơ chế tự bật theo tỷ lệ người dùng.

| Luồng | Khi bật | Khi tắt hoặc không đủ điều kiện |
|---|---|---|
| Văn bản, trả lời, bình chọn | UUID cố định, ghi SQLite rồi đánh thức worker. Thử lại cùng UUID. | Khi không có SQLite đúng tài khoản, dùng gửi trực tiếp với ID tạm. Nếu đang ghi mà lỗi, hoàn tác và báo lỗi để tránh gửi hai lần. |
| Album | Chép ảnh vào thư mục ứng dụng, ghi danh sách tác vụ, tải tối đa hai ảnh song song, chuyển sang hàng đợi tin khi có đủ URL từ xa. | Web hoặc thiếu thư mục/SQLite dùng `sendAlbumMessage`. Không tự gửi lại sau khi đóng trang. |
| Khởi động | Chờ tài khoản và SQLite sẵn sàng rồi khôi phục hai hàng đợi. Tệp riêng theo người dùng. | Không đọc lại tệp dùng chung `talo-local.db`. Lần mở đầu sau nâng cấp cần mạng để lấy lại lịch sử. |
| Sóng 2 | `FEATURE_LOCAL_SEARCH`, `FEATURE_SCROLL_RESTORE`, `FEATURE_SCROLL_TO_MESSAGE` đã bật trên `work`. SQLite hiển thị kết quả cục bộ trước, khi có mạng máy chủ trả trang đầy đủ. | Tìm kiếm qua máy chủ. DateSeparator nằm trong từng dòng tin nên chỉ số cuộn vẫn tính theo tin nhắn. |
| Sóng 3 | `FEATURE_INTELLIGENT_PREFETCH`, `FEATURE_PUSH_PRESENCE` đã bật trên `work`. Chỉ phát trạng thái trong phòng khi quyền `everyone` đã được xác nhận. | Giữ heartbeat 45 giây và đọc hồ sơ mỗi 30 giây khi app ở foreground. Không tải trước khi mất mạng. |

Không bật bộ chẩn đoán thường trực. Không chạy thử lỗi giả trên hàng đợi thật. Bộ chaos bỏ qua khi có chủ sở hữu SQLite. Khi thử Sóng 2 trên thiết bị, kiểm tra tìm kiếm sau khi rời nhóm, vùng kết quả chưa được lưu cục bộ và vị trí nhảy qua nhiều ngày. Khi kiểm thử Sóng 3 cần đo pin, băng thông, quyền hiển thị và kết nối lại trên hai thiết bị.

## Đối chiếu máy chủ

| Lệnh hoặc chức năng | Nguồn trong dự án |
|---|---|
| `get_room_messages_since` | Không có lời gọi RPC tên này. `messageService.getRoomMessagesSince` đọc bảng messages theo updated_at, migration 00017 cập nhật mốc và chỉ mục. |
| `get_messages_around` | `getMessagesAround` dùng hai truy vấn theo created_at. Cả hai đường đọc dùng quyền SELECT của tài khoản và lấy kèm cảm xúc, phiếu bầu. |
| `get_user_rooms`, `get_rooms_delta` | 00014, 00017 và bản siết quyền 20260812060504 trong nhánh làm việc. |
| `send_message_idempotent` | 00018 tạo bản 7 tham số, 00019 thay bằng bản 9 tham số có p_attachments và p_media_url. Phải có 00019 cho album. |
| `search_messages`, `mark_room_read`, `get_peer_profile` | 00012 và 00010. Presence dùng Realtime và ghi user_presence. Prefetch dùng lại syncService. |
| `remove_room_for_user`, `transition_voice_call` | 00021 và nhóm migration cuộc gọi. Không thay đổi giao thức cuộc gọi. |

Đã kiểm tra tệp trong kho mã. Chưa xác minh phiên bản đã triển khai. Trên **staging**, kiểm tra lịch sử migration, bucket chat-media và các quyền đọc, ghi, cập nhật của thành viên phòng. Có thể dùng truy vấn chỉ đọc sau để rà chữ ký.

```sql
select proname, pg_get_function_arguments(oid)
from pg_proc
where pronamespace = 'public'::regnamespace
  and proname in ('send_message_idempotent', 'get_user_rooms', 'get_rooms_delta',
                  'search_messages', 'get_peer_profile', 'mark_room_read',
                  'remove_room_for_user', 'transition_voice_call')
order by proname;
```

Chỉ nên có một chữ ký gửi 9 tham số. Kiểu sinh tự động hiện vẫn ghi bản 7 tham số. Sau khi xác nhận staging, chạy lại công cụ sinh kiểu Supabase theo AGENTS.md. Không sửa thủ công database.ts.

## Chuẩn bị

1. Dùng hai tài khoản thử A và B trên hai thiết bị, một phòng riêng và một nhóm thử. Cấu hình development và production trong eas.json đang dùng chung dự án. Trỏ bản thử sang staging trước khi gửi dữ liệu. Dùng ảnh không nhạy cảm vì bucket có URL công khai.
2. Dùng APK nội bộ có sẵn gói JavaScript để có thể khởi động không cần Metro. Mở cả hai phòng khi có mạng, kiểm tra đúng tên và ít nhất 20 tin lịch sử. Mở thêm web bằng trình duyệt để đối chứng.
3. Đặt nhãn duy nhất cho từng ca, ghi thời điểm và phiên bản app. Quan sát từ B và đối chiếu trong Dashboard theo phòng, người gửi và mã tin. Không đưa token hoặc nội dung riêng tư vào báo cáo.

## Các ca cần chạy

### 1. Mất mạng, kết nối lại, thử lại

- Trên A bật chế độ máy bay và tắt cả Wi-Fi. Gửi lần lượt A1, A2, câu trả lời A3 vào một tin đã đồng bộ, sau đó tạo bình chọn. Đổi phòng rồi quay lại. Kiểm tra từng bong bóng có trạng thái Đang gửi, chưa có dấu đã đọc. B chưa nhận được.
- Sau khoảng 5 giây bật lại mạng. Đợi qua lần thử kế tiếp. Kiểm tra B thấy từng tin đúng một lần, đúng trích dẫn, thứ tự văn bản và phương án bình chọn. Kiểm tra A không còn bản sao khi phản hồi HTTP và Realtime cùng về.
- Lặp lại, giữ ngoại tuyến tới khi tin đầu báo thất bại. Văn bản thử tối đa 6 lần, khoảng nghỉ 2, 4, 8, 16, 30 giây ngoài thời gian chờ mạng. Khi đã thất bại, kết nối lại và nhấn Thử lại. UUID phải giữ nguyên. Thử Xóa trên một tin thất bại khác rồi mở lại app, tin đó không được tự gửi.
- Nếu có công cụ mô phỏng mạng ở staging, làm mất phản hồi sau khi DB đã ghi. Thử lại phải trả về cùng bản ghi. Không dùng số lần hiện bong bóng làm bằng chứng duy nhất.

### 2. Buộc dừng ứng dụng

- Khi ngoại tuyến, gửi K1 và K2. Chờ giao dịch SQLite hoàn tất, rồi buộc dừng trong cài đặt Android. Không đăng xuất, xóa dữ liệu hay gỡ ứng dụng.
- Mở lại khi vẫn ngoại tuyến. Kiểm tra tin còn ở phòng đúng tài khoản. Bật mạng, mở phòng và kéo tải lịch sử khi đang gửi. Kiểm tra K1, K2 không biến mất khi nhận trang đầu. Đóng mở thêm một lần và đối chiếu B.
- Lặp với một tin đã báo lỗi. Tin phải giữ trạng thái thất bại và cho thử lại. **Giới hạn** là nội dung chưa ghi xong xuống đĩa có thể mất nếu hệ điều hành dừng ứng dụng ngay sau thao tác gửi.

### 3. Album và khởi động lại giữa chừng

- Chọn 3–5 ảnh dễ phân biệt theo thứ tự, gồm PNG, JPEG nhỏ và ảnh lớn. Ghi chú AL1. Bật mạng chậm. Kiểm tra tiến độ n/N, tối đa hai lượt tải đồng thời. B chỉ nhận một album sau khi tất cả ảnh đã tải xong.
- Khi đã có ít nhất một ảnh hoàn tất nhưng còn ảnh dở, ngắt mạng và buộc dừng app. Mở lại, bật mạng. Kiểm tra ảnh hoàn tất không bị thêm lần hai, ảnh dang dở dùng lại cùng đường dẫn. B phải mở được tất cả ảnh đúng thứ tự, chú thích và không có URI file:// trong bản ghi máy chủ.
- Thử ngắt sau ảnh cuối, trước khi máy chủ xác nhận tin. Khởi động lại, kiểm tra đúng một tin và đủ URL. Thử lỗi tải kéo dài tới giới hạn 5 lần rồi nhấn Thử lại. Chỉ ảnh lỗi cần tải lại. Khi ổ đĩa đầy phải báo lỗi, không treo bong bóng vô hạn.
- Phân biệt giai đoạn chuẩn bị ảnh với giai đoạn tải lên. Nếu dừng khi đang nén hoặc chép ảnh trước giao dịch lưu toàn bộ album, chưa có bảo đảm phục hồi. Gửi một tin chữ ngay sau album chậm có thể đến trước album.

### 4. Web và trường hợp thiếu SQLite

- Trên web gửi văn bản, trả lời, bình chọn và album khi có mạng. Mở Network, xác nhận gửi trực tiếp và không chờ hàng đợi SQLite. B nhận đủ dữ liệu.
- Chuyển trình duyệt sang Offline sau khi trang đã tải. Gửi văn bản, tiếp tục gõ tin mới trong lúc chờ lỗi. Văn bản cũ phải được khôi phục hoặc có nút khôi phục riêng. Album lỗi phải có thông báo. Không có trạng thái Đang gửi vô hạn.
- Bật mạng và gửi lại thủ công. Tải lại trang không được tự phát lại tin. Lặp với bản native mô phỏng SQLite không khởi tạo được nếu có thiết bị thử.

### 5. Hồi quy và quyền riêng tư

- Giữ lâu và vuốt trên tin đang chờ hoặc lỗi. Không mở MessageActions hay trả lời tin chưa tồn tại trên máy chủ. Sau xác nhận, kiểm tra lại menu, phản ứng, bình chọn, ghim và chia sẻ. Cuộn qua mốc ngày và kiểm tra DateSeparator.
- Xóa hội thoại còn tin chưa gửi phải có cảnh báo. Gửi xong hoặc bỏ tin lỗi rồi thử xóa lại. B vẫn giữ phòng của B. Kiểm tra gọi thoại và gọi video nếu bản thử đã bật video, nhận cuộc gọi khi đang tải ảnh rồi trở về phòng.
- Dùng dữ liệu có thể bỏ để thử đăng xuất khi có hàng đợi. **Đăng xuất xóa hàng đợi và tệp chờ**, khác với buộc dừng. Đăng nhập B trên cùng máy, kiểm tra không thấy hoặc gửi lại tin của A.

## Tiêu chí phát hành và quay lui

Chỉ mở rộng khi cả hai thiết bị và web đạt các ca tương ứng, không mất tin đã ghi bền, không trùng UUID, không gửi nhầm tài khoản, không còn ảnh cục bộ trong dữ liệu từ xa. Nếu lỗi, dừng phân phối. Với lỗi album đơn lẻ, tắt FEATURE_MEDIA_PIPELINE trước. Với lỗi hàng đợi, tắt cả hai cờ và dựng lại. Trước khi chuyển bản cần xử lý các tin chờ trên bản còn bật cờ vì tắt worker sẽ tạm ngừng xử lý. Không gỡ ứng dụng, xóa SQLite hoặc hạ migration chỉ để tắt cờ.

## Đợt 4 — Private Broadcast cho danh sách phòng

### Triển khai theo thứ tự

1. Xác nhận đúng dự án Supabase thử nghiệm. Kiểm tra Realtime hỗ trợ Private Channels, RLS đã bật trên `realtime.messages`, có `realtime.topic()` và `realtime.send(jsonb,text,text,boolean)`. Rà soát các policy tùy chỉnh để tránh cấp quyền đọc hoặc gửi rộng cho `user:*`. Giữ các kênh công khai hiện dùng cho phòng và bản cũ hoạt động.
2. Giữ cờ tắt. Áp dụng `supabase/migrations/20260812060505_user_broadcast.sql` sau `20260812060504_room_list_access.sql` bằng Supabase CLI hoặc SQL Editor. Migration cũng sửa cách tách UUID trong hai policy cuộc gọi. Kiểm tra bốn trigger đã bật và policy `user_broadcast_read` có hiệu lực. Không gỡ publication cũ.
3. Đăng nhập A và B bằng JWT người dùng. Kiểm tra A đăng ký được kênh riêng `user:<UUID A>`, bị từ chối trên `user:<UUID B>` và không thể tự phát sự kiện lên kênh riêng. Kiểm tra gọi thoại và video giữa A và B, tài khoản C không thể vào kênh gọi của họ.
4. Đặt `EXPO_PUBLIC_FEATURE_USER_BROADCAST=true` trong môi trường build thử nghiệm, khởi động lại Metro hoặc build và phân phối lại bundle. Expo nhúng biến này lúc tạo bundle. Mỗi client chỉ dùng một nguồn cho danh sách phòng. Dùng hai bản bật và tắt cờ trên hai thiết bị cùng tài khoản để đối chiếu trong một phiên bản phát hành.

### Kiểm tra trước khi mở rộng

- Gửi từ B khi A ở danh sách phòng. So sánh tên, nội dung, thời gian và số chưa đọc trên hai máy A. Bản bật cờ không đăng ký `global:messages` và không truy vấn `profiles` theo từng tin. Máy khác của B cập nhật tin vừa gửi và không tăng số chưa đọc.
- Thu hồi tin cuối rồi thử với tin cũ. Kiểm tra xem trước, lịch sử và tìm kiếm cục bộ sau khi mở lại app. Đọc trên một máy A, máy còn lại chỉ xóa số chưa đọc khi mốc đọc bao phủ tin cuối. Thêm hoặc xóa A khỏi nhóm và kiểm tra danh sách tải lại.
- Ngắt mạng, gửi thêm tin, mở mạng và đưa app từ nền lên. Kiểm tra cả danh sách và phòng đang mở. Đổi tài khoản và xác nhận kênh cũ đã rời. Theo dõi lỗi đăng ký, cảnh báo `User broadcast failed`, độ trễ ghi và lượng sự kiện theo số thành viên. Ghi tin thành công chưa chứng minh sự kiện đã được phát.
- Chỉ sau khi đạt các ca trên mới lặp lại thứ tự SQL trước, bundle sau trên production. Để quay lui, bỏ biến hoặc đặt `false`, dựng và phân phối lại bundle. Giữ trigger cho đến khi không còn client cần kênh riêng.
