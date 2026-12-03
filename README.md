# C-M-C-NG-NGHIP-HO-NH-N

## Deploy miễn phí

1. Tạo PostgreSQL project miễn phí trên Neon, rồi sao chép connection string (DATABASE_URL).
2. Deploy repo này trên Render bằng Blueprint. Nhập `DATABASE_URL` từ Neon và tự tạo `ADMIN_KEY` mạnh trong Render; không commit hoặc chia sẻ các giá trị này.
3. Trang GitHub Pages mặc định dùng `https://ccn-hoa-nhon-backend.onrender.com`; trang quản trị realtime được phục vụ tại `/admin`.

Render Free có thể ngủ sau 15 phút không có yêu cầu và cần khoảng một phút để thức dậy. Neon Free giữ dữ liệu trong PostgreSQL, nhưng giới hạn dung lượng/tài nguyên theo gói miễn phí; theo dõi quota trong dashboard Neon. Dịch vụ Render không lưu dữ liệu SQLite cục bộ.

Database mới bắt đầu trống; dữ liệu SQLite cũ không tự được chuyển. Số điện thoại được lưu khi người dùng tự đăng ký, đăng nhập hoặc gửi biểu mẫu tư vấn.