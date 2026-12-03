# C-M-C-NG-NGHIP-HO-NH-N

## Deploy trang dữ liệu

- Deploy repository trên Render bằng Blueprint; dịch vụ chạy `tgt.js` với ổ đĩa bền vững 1 GB (gói trả phí). Tạo `ADMIN_KEY` riêng trực tiếp trong Render, không đưa khóa vào mã nguồn.
- Trang GitHub Pages dùng mặc định `https://ccn-hoa-nhon-backend.onrender.com`. Nếu Render cấp URL khác, nhập URL HTTPS đó vào ô địa chỉ backend.
- Trang quản trị realtime cũng được phục vụ tại `/admin`. Nếu backend mất kết nối, đăng nhập không báo thành công để tránh bỏ sót dữ liệu.
- SQLite trên máy cũ không tự được chuyển lên Render. Không tìm thấy file database cũ trong dự án/thư mục đã kiểm tra, nên database mới sẽ bắt đầu trống.