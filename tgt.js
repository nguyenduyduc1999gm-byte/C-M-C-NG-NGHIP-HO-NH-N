const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const { createDatabase } = require('./tgtt');

const DEFAULT_PORT = Number(process.env.PORT || 3000);
const ADMIN_KEY = process.env.ADMIN_KEY;

function getClientIp(req) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
        return xff.split(',')[0].trim().slice(0, 64);
    }
    return String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '').slice(0, 64);
}

function parseUserAgent(ua = '') {
    const s = String(ua);
    let device_type = 'Desktop';
    if (/iPad|Tablet|PlayBook|Silk/i.test(s)) {
        device_type = 'Tablet';
    } else if (/Mobile|iPhone|Android.*Mobile|Windows Phone/i.test(s)) {
        device_type = 'Mobile';
    }

    let browser = 'Other';
    if (/Edg\//i.test(s)) browser = 'Edge';
    else if (/OPR\//i.test(s)) browser = 'Opera';
    else if (/Chrome\//i.test(s) && !/Chromium/i.test(s)) browser = 'Chrome';
    else if (/Firefox\//i.test(s)) browser = 'Firefox';
    else if (/Safari\//i.test(s) && !/Chrome/i.test(s)) browser = 'Safari';

    let os = 'Other';
    if (/Windows/i.test(s)) os = 'Windows';
    else if (/Android/i.test(s)) os = 'Android';
    else if (/iPhone|iPad|iOS/i.test(s)) os = 'iOS';
    else if (/Mac OS X|Macintosh/i.test(s)) os = 'macOS';
    else if (/Linux/i.test(s)) os = 'Linux';

    return { device_type, browser, os };
}

function safeEqual(a, b) {
    const bufA = Buffer.from(String(a));
    const bufB = Buffer.from(String(b));
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function sendJson(res, status, data) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
    });
    res.end(body);
}

function readJsonBody(req, maxBytes = 100 * 1024) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > maxBytes) {
                const err = new Error('Payload quá lớn');
                err.statusCode = 413;
                reject(err);
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (chunks.length === 0) {
                resolve({});
                return;
            }
            const raw = Buffer.concat(chunks).toString('utf8');
            try {
                resolve(JSON.parse(raw));
            } catch {
                const err = new Error('JSON không hợp lệ');
                err.statusCode = 400;
                reject(err);
            }
        });
        req.on('error', reject);
    });
}

function createAppServer(db, options = {}) {
    const adminKey = options.adminKey || ADMIN_KEY;
    if (!adminKey) throw new Error('ADMIN_KEY environment variable is required');
    const rateMap = new Map();
    const sseClients = new Set();

    function broadcastAdminUpdate(action, detail = {}) {
        if (sseClients.size === 0) return;
        const msg = `event: db_update\ndata: ${JSON.stringify({
            action,
            detail,
            timestamp: new Date().toISOString()
        })}\n\n`;
        for (const client of sseClients) {
            try {
                client.write(msg);
            } catch {
                sseClients.delete(client);
            }
        }
    }

    const ssePingTimer = setInterval(() => {
        for (const client of sseClients) {
            try {
                client.write(': ping\n\n');
            } catch {
                sseClients.delete(client);
            }
        }
    }, 25_000);
    if (typeof ssePingTimer.unref === 'function') ssePingTimer.unref();

    function checkRateLimit(ip, bucket = 'default', maxPerMinute = 180) {
        const key = `${ip}:${bucket}`;
        const now = Date.now();
        let entry = rateMap.get(key);
        if (!entry || now - entry.start > 60_000) {
            entry = { start: now, count: 0 };
        }
        entry.count += 1;
        rateMap.set(key, entry);
        return entry.count <= maxPerMinute;
    }

    function isAuthorized(req, parsedUrl) {
        const headerKey = req.headers['x-admin-key'];
        if (headerKey && safeEqual(headerKey, adminKey)) return true;
        const auth = req.headers['authorization'];
        if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
            const token = auth.slice(7).trim();
            return safeEqual(token, adminKey);
        }
        if (parsedUrl) {
            const qKey = parsedUrl.searchParams.get('key');
            if (qKey && safeEqual(qKey, adminKey)) return true;
        }
        return false;
    }

    function resolveFirstExistingFile(candidates) {
        for (const name of candidates) {
            const fp = path.join(__dirname, name);
            if (fs.existsSync(fp)) return fp;
        }
        return path.join(__dirname, candidates[0]);
    }

    function serveHtml(res, filePath) {
        if (!fs.existsSync(filePath)) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Không tìm thấy trang');
            return;
        }
        res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-cache'
        });
        fs.createReadStream(filePath).pipe(res);
    }

    const server = http.createServer(async (req, res) => {
        // CORS & Private Network Access headers (hỗ trợ gọi từ máy khác, GitHub Pages, localhost)
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Admin-Key, X-Auth-Token, Authorization');
        res.setHeader('Access-Control-Allow-Private-Network', 'true');

        if (req.method === 'OPTIONS') {
            res.writeHead(204);
            res.end();
            return;
        }

        const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
        const pathname = parsedUrl.pathname;
        const ip = getClientIp(req);

        try {
            // Static pages (tự động nhận tên file dù chạy trên máy khác / GitHub repo)
            const cleanPath = decodeURIComponent(pathname);
            if (req.method === 'GET' && (cleanPath === '/' || cleanPath === '/index.html' || cleanPath === '/CCN.html' || cleanPath === '/111.html' || cleanPath === '/đăng nhập.html')) {
                return serveHtml(res, resolveFirstExistingFile(['index.html', 'đăng nhập.html', 'CCN.html', '111.html']));
            }
            if (req.method === 'GET' && (cleanPath === '/admin' || cleanPath === '/admin.html' || cleanPath === '/ad.html')) {
                return serveHtml(res, resolveFirstExistingFile(['tgttttt.html', 'admin.html', 'ad.html']));
            }

            // Health check
            if (req.method === 'GET' && pathname === '/api/health') {
                return sendJson(res, 200, {
                    ok: true,
                    service: 'CCN Hoa Nhon API & SQLite DB',
                    timestamp: new Date().toISOString()
                });
            }

            // Customer Auth: Register / Login / Me / Logout
            if (req.method === 'POST' && pathname === '/api/auth/register') {
                if (!checkRateLimit(ip, 'auth_reg', 30)) {
                    return sendJson(res, 429, { ok: false, error: 'Quá nhiều lượt đăng ký, vui lòng thử lại sau' });
                }
                const body = await readJsonBody(req);
                const result = await db.registerUser({ ...body, ip_address: ip });
                if (body.session_id) await db.attachUserToSession(body.session_id, result.user);
                broadcastAdminUpdate('user_registered', {
                    id: result.user.id,
                    full_name: result.user.full_name,
                    phone: result.user.phone,
                    company: result.user.company
                });
                return sendJson(res, 201, { ok: true, message: 'Đăng ký tài khoản thành công', ...result });
            }

            if (req.method === 'POST' && pathname === '/api/auth/login') {
                if (!checkRateLimit(ip, 'auth_login', 60)) {
                    return sendJson(res, 429, { ok: false, error: 'Quá nhiều lượt thử đăng nhập, vui lòng đợi 1 phút' });
                }
                const body = await readJsonBody(req);
                const result = await db.loginUser({ ...body, ip_address: ip });
                if (body.session_id) await db.attachUserToSession(body.session_id, result.user);
                broadcastAdminUpdate('user_logged_in', {
                    id: result.user.id,
                    full_name: result.user.full_name,
                    phone: result.user.phone,
                    company: result.user.company,
                    login_count: result.user.login_count
                });
                return sendJson(res, 200, { ok: true, message: 'Đăng nhập thành công', ...result });
            }

            if (req.method === 'GET' && pathname === '/api/auth/me') {
                const auth = req.headers['authorization'];
                const token = req.headers['x-auth-token'] || (typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7).trim() : '');
                const user = await db.getUserByToken(token);
                if (!user) return sendJson(res, 401, { ok: false, error: 'Chưa đăng nhập hoặc phiên hết hạn' });
                return sendJson(res, 200, { ok: true, user });
            }

            if (req.method === 'POST' && pathname === '/api/auth/logout') {
                const auth = req.headers['authorization'];
                const token = req.headers['x-auth-token'] || (typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7).trim() : '');
                await db.logoutSession(token);
                return sendJson(res, 200, { ok: true });
            }

            // Public tracking: Visit
            if (req.method === 'POST' && pathname === '/api/visit') {
                if (!checkRateLimit(ip, 'visit', 240)) {
                    return sendJson(res, 429, { ok: false, error: 'Quá nhiều yêu cầu' });
                }
                const body = await readJsonBody(req);
                const ua = req.headers['user-agent'] || body.user_agent || '';
                const parsedUa = parseUserAgent(ua);
                const saved = await db.upsertVisit({
                    ...body,
                    device_type: body.device_type || parsedUa.device_type,
                    browser: body.browser || parsedUa.browser,
                    os: body.os || parsedUa.os,
                    ip_address: ip,
                    user_agent: ua
                });
                broadcastAdminUpdate('visit_updated', {
                    session_id: saved.session_id,
                    created: saved.created,
                    user_phone: body.user_phone || ''
                });
                return sendJson(res, saved.created ? 201 : 200, { ok: true, data: saved });
            }

            // Public tracking: Event
            if (req.method === 'POST' && pathname === '/api/event') {
                if (!checkRateLimit(ip, 'event', 360)) {
                    return sendJson(res, 429, { ok: false, error: 'Quá nhiều yêu cầu' });
                }
                const body = await readJsonBody(req);
                const saved = await db.recordEvent(body);
                broadcastAdminUpdate('event_recorded', {
                    event_type: body.event_type,
                    event_label: body.event_label || ''
                });
                return sendJson(res, 201, { ok: true, data: saved });
            }

            // Public lead submission
            if (req.method === 'POST' && pathname === '/api/leads') {
                if (!checkRateLimit(ip, 'lead', 30)) {
                    return sendJson(res, 429, { ok: false, error: 'Vui lòng thử lại sau ít phút' });
                }
                const body = await readJsonBody(req);
                const lead = await db.createLead({
                    ...body,
                    ip_address: ip
                });
                broadcastAdminUpdate('lead_created', {
                    id: lead.id,
                    full_name: lead.full_name,
                    phone: lead.phone,
                    interested_lot: lead.interested_lot || ''
                });
                return sendJson(res, 201, {
                    ok: true,
                    message: 'Đã lưu thông tin tư vấn thành công',
                    data: lead
                });
            }

            // Protected Admin Routes
            if (pathname.startsWith('/api/admin/')) {
                if (!isAuthorized(req, parsedUrl)) {
                    return sendJson(res, 401, { ok: false, error: 'Sai mã truy cập quản trị (Admin Key)' });
                }

                // Real-time SSE Stream
                if (req.method === 'GET' && pathname === '/api/admin/stream') {
                    res.writeHead(200, {
                        'Content-Type': 'text/event-stream; charset=utf-8',
                        'Cache-Control': 'no-cache, no-transform',
                        'Connection': 'keep-alive',
                        'Access-Control-Allow-Origin': '*'
                    });
                    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, timestamp: new Date().toISOString() })}\n\n`);
                    sseClients.add(res);
                    req.on('close', () => sseClients.delete(res));
                    return;
                }

                if (req.method === 'GET' && pathname === '/api/admin/phone-feed') {
                    return sendJson(res, 200, { ok: true, rows: await db.listRecentPhoneActivity(15) });
                }

                if (req.method === 'GET' && pathname === '/api/admin/overview') {
                    return sendJson(res, 200, { ok: true, data: await db.getOverview() });
                }

                if (req.method === 'GET' && pathname === '/api/admin/leads') {
                    const search = parsedUrl.searchParams.get('search') || '';
                    const status = parsedUrl.searchParams.get('status') || '';
                    const limit = Math.min(200, Math.max(1, Number(parsedUrl.searchParams.get('limit') || 50)));
                    const offset = Math.max(0, Number(parsedUrl.searchParams.get('offset') || 0));
                    return sendJson(res, 200, { ok: true, ...await db.listLeads({ search, status, limit, offset }) });
                }

                if (req.method === 'GET' && pathname === '/api/admin/visits') {
                    const search = parsedUrl.searchParams.get('search') || '';
                    const device = parsedUrl.searchParams.get('device') || '';
                    const limit = Math.min(200, Math.max(1, Number(parsedUrl.searchParams.get('limit') || 50)));
                    const offset = Math.max(0, Number(parsedUrl.searchParams.get('offset') || 0));
                    return sendJson(res, 200, { ok: true, ...await db.listVisits({ search, device, limit, offset }) });
                }

                if (req.method === 'GET' && pathname === '/api/admin/events') {
                    const eventType = parsedUrl.searchParams.get('type') || '';
                    const limit = Math.min(200, Math.max(1, Number(parsedUrl.searchParams.get('limit') || 80)));
                    const offset = Math.max(0, Number(parsedUrl.searchParams.get('offset') || 0));
                    return sendJson(res, 200, { ok: true, ...await db.listEvents({ eventType, limit, offset }) });
                }

                if (req.method === 'GET' && pathname === '/api/admin/users') {
                    const search = parsedUrl.searchParams.get('search') || '';
                    const limit = Math.min(200, Math.max(1, Number(parsedUrl.searchParams.get('limit') || 50)));
                    const offset = Math.max(0, Number(parsedUrl.searchParams.get('offset') || 0));
                    return sendJson(res, 200, { ok: true, ...await db.listUsers({ search, limit, offset }) });
                }

                const userMatch = pathname.match(/^\/api\/admin\/users\/(\d+)$/);
                if (userMatch && req.method === 'DELETE') {
                    const deleted = await db.deleteUser(Number(userMatch[1]));
                    if (!deleted) return sendJson(res, 404, { ok: false, error: 'Không tìm thấy tài khoản' });
                    return sendJson(res, 200, { ok: true });
                }

                if (req.method === 'GET' && pathname === '/api/admin/export.csv') {
                    const rawType = parsedUrl.searchParams.get('type');
                    const type = rawType === 'visits' ? 'visits' : (rawType === 'users' ? 'users' : 'leads');
                    const csv = await db.exportCsv(type);
                    res.writeHead(200, {
                        'Content-Type': 'text/csv; charset=utf-8',
                        'Content-Disposition': `attachment; filename="ccn-hoanhon-${type}-${new Date().toISOString().slice(0, 10)}.csv"`
                    });
                    res.end(csv);
                    return;
                }

                const leadMatch = pathname.match(/^\/api\/admin\/leads\/(\d+)$/);
                if (leadMatch) {
                    const id = Number(leadMatch[1]);
                    if (req.method === 'PATCH') {
                        const body = await readJsonBody(req);
                        const updated = await db.updateLead(id, body);
                        if (!updated) return sendJson(res, 404, { ok: false, error: 'Không tìm thấy khách hàng' });
                        return sendJson(res, 200, { ok: true, data: updated });
                    }
                    if (req.method === 'DELETE') {
                        const deleted = await db.deleteLead(id);
                        if (!deleted) return sendJson(res, 404, { ok: false, error: 'Không tìm thấy khách hàng' });
                        return sendJson(res, 200, { ok: true });
                    }
                }
            }

            sendJson(res, 404, { ok: false, error: 'Endpoint không tồn tại' });
        } catch (err) {
            const status = err.statusCode || (err.message && err.message.includes('hợp lệ') || err.message.includes('bắt buộc') ? 400 : 500);
            sendJson(res, status, { ok: false, error: err.message || 'Lỗi máy chủ' });
        }
    });

    server.on('close', () => {
        clearInterval(ssePingTimer);
        for (const client of sseClients) {
            try { client.end(); } catch {}
        }
        sseClients.clear();
    });

    return server;
}

if (require.main === module) {
    (async () => {
        const db = await createDatabase();
        const server = createAppServer(db);
        const HOST = process.env.HOST || '0.0.0.0';
        server.listen(DEFAULT_PORT, HOST, () => {
            const lanIps = Object.values(os.networkInterfaces())
                .flat()
                .filter(i => i && i.family === 'IPv4' && !i.internal)
                .map(i => i.address);

            console.log(`\n✅ CCN Hoà Nhơn Backend & ${process.env.DATABASE_URL ? 'PostgreSQL' : 'SQLite'} đang chạy tại:`);
            console.log(`   - Trên máy này:   http://localhost:${DEFAULT_PORT}/  (Admin: /admin)`);
            for (const lanIp of lanIps) {
                console.log(`   - Máy khác (LAN): http://${lanIp}:${DEFAULT_PORT}/  (Admin: /admin)`);
            }
            console.log(`   - API Health:     http://localhost:${DEFAULT_PORT}/api/health`);
            console.log(`   - Admin Key:      configured via ADMIN_KEY\n`);
        });

        process.on('SIGINT', () => {
            server.close(async () => {
                await db.close();
                process.exit(0);
            });
        });
    })().catch(err => {
        console.error('Không thể khởi động backend:', err);
        process.exitCode = 1;
    });
}

module.exports = { createAppServer };
