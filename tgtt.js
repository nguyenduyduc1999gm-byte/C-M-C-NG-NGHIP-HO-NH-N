const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

function createDatabase(dbFilePath = process.env.DB_PATH || path.join(__dirname, 'data', 'ccn_hoanhon.db')) {
    if (process.env.NODE_ENV === 'production' && !process.env.DATABASE_URL) {
        throw new Error('DATABASE_URL is required in production');
    }

    if (process.env.DATABASE_URL) {
        return require('./postgres-db').createDatabase(process.env.DATABASE_URL);
    }

    if (dbFilePath !== ':memory:') {
        fs.mkdirSync(path.dirname(dbFilePath), { recursive: true });
    }

    const db = new DatabaseSync(dbFilePath);

    db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;

        CREATE TABLE IF NOT EXISTS visits (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL UNIQUE,
            visitor_id TEXT NOT NULL,
            page_url TEXT DEFAULT '',
            page_path TEXT DEFAULT '/',
            referrer TEXT DEFAULT '',
            utm_source TEXT DEFAULT '',
            utm_medium TEXT DEFAULT '',
            utm_campaign TEXT DEFAULT '',
            device_type TEXT DEFAULT 'Desktop',
            browser TEXT DEFAULT 'Unknown',
            os TEXT DEFAULT 'Unknown',
            screen_resolution TEXT DEFAULT '',
            language TEXT DEFAULT '',
            ip_address TEXT DEFAULT '',
            user_agent TEXT DEFAULT '',
            max_scroll_pct INTEGER DEFAULT 0,
            duration_sec INTEGER DEFAULT 0,
            sections_viewed TEXT DEFAULT '[]',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_visits_created_at ON visits(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_visits_visitor_id ON visits(visitor_id);

        CREATE TABLE IF NOT EXISTS events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL,
            visitor_id TEXT NOT NULL,
            event_type TEXT NOT NULL,
            event_label TEXT DEFAULT '',
            metadata_json TEXT DEFAULT '{}',
            created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_events_created_at ON events(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_events_type ON events(event_type);

        CREATE TABLE IF NOT EXISTS leads (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT DEFAULT '',
            visitor_id TEXT DEFAULT '',
            full_name TEXT NOT NULL,
            phone TEXT NOT NULL,
            email TEXT DEFAULT '',
            company TEXT DEFAULT '',
            industry TEXT DEFAULT '',
            interested_lot TEXT DEFAULT '',
            message TEXT DEFAULT '',
            source_url TEXT DEFAULT '',
            ip_address TEXT DEFAULT '',
            status TEXT NOT NULL DEFAULT 'Mới',
            note TEXT DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_leads_created_at ON leads(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_leads_status ON leads(status);

        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            full_name TEXT NOT NULL,
            phone TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            company TEXT DEFAULT '',
            role TEXT NOT NULL DEFAULT 'customer',
            login_count INTEGER NOT NULL DEFAULT 0,
            last_login_at TEXT DEFAULT '',
            ip_address TEXT DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_users_phone ON users(phone);
        CREATE INDEX IF NOT EXISTS idx_users_created_at ON users(created_at DESC);

        CREATE TABLE IF NOT EXISTS auth_sessions (
            token TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL,
            expires_at TEXT NOT NULL,
            created_at TEXT NOT NULL,
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_auth_sessions_user_id ON auth_sessions(user_id);
    `);

    // Di chuyển nhẹ nếu DB đã tạo từ trước chưa có cột user_phone / user_name trên visits
    const visitCols = db.prepare('PRAGMA table_info(visits)').all().map(c => c.name);
    if (!visitCols.includes('user_phone')) {
        db.exec("ALTER TABLE visits ADD COLUMN user_phone TEXT DEFAULT ''");
    }
    if (!visitCols.includes('user_name')) {
        db.exec("ALTER TABLE visits ADD COLUMN user_name TEXT DEFAULT ''");
    }

    const stmtFindVisitBySession = db.prepare('SELECT id, max_scroll_pct, duration_sec, sections_viewed, user_phone, user_name FROM visits WHERE session_id = ?');
    const stmtInsertVisit = db.prepare(`
        INSERT INTO visits (
            session_id, visitor_id, page_url, page_path, referrer,
            utm_source, utm_medium, utm_campaign, device_type, browser, os,
            screen_resolution, language, ip_address, user_agent,
            max_scroll_pct, duration_sec, sections_viewed, user_phone, user_name, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const stmtUpdateVisit = db.prepare(`
        UPDATE visits
        SET max_scroll_pct = ?, duration_sec = ?, sections_viewed = ?, user_phone = ?, user_name = ?, updated_at = ?
        WHERE session_id = ?
    `);

    const stmtInsertEvent = db.prepare(`
        INSERT INTO events (session_id, visitor_id, event_type, event_label, metadata_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
    `);

    const stmtInsertLead = db.prepare(`
        INSERT INTO leads (
            session_id, visitor_id, full_name, phone, email, company,
            industry, interested_lot, message, source_url, ip_address,
            status, note, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Mới', '', ?, ?)
    `);

    const stmtFindLeadById = db.prepare('SELECT * FROM leads WHERE id = ?');
    const stmtUpdateLead = db.prepare('UPDATE leads SET status = ?, note = ?, updated_at = ? WHERE id = ?');
    const stmtDeleteLead = db.prepare('DELETE FROM leads WHERE id = ?');

    function safeJsonArray(input) {
        try {
            const arr = typeof input === 'string' ? JSON.parse(input) : input;
            return Array.isArray(arr) ? arr.map(v => String(v).slice(0, 60)).slice(0, 30) : [];
        } catch {
            return [];
        }
    }

    function upsertVisit(payload) {
        const now = new Date().toISOString();
        const sessionId = String(payload.session_id || '').trim().slice(0, 100);
        const visitorId = String(payload.visitor_id || '').trim().slice(0, 100);
        if (!sessionId || !visitorId) {
            throw new Error('session_id và visitor_id là bắt buộc');
        }

        const incomingScroll = Math.max(0, Math.min(100, Math.round(Number(payload.max_scroll_pct) || 0)));
        const incomingDuration = Math.max(0, Math.min(86400, Math.round(Number(payload.duration_sec) || 0)));
        const incomingSections = safeJsonArray(payload.sections_viewed);
        const incomingUserPhone = String(payload.user_phone || '').trim().slice(0, 40);
        const incomingUserName = String(payload.user_name || '').trim().slice(0, 120);

        const existing = stmtFindVisitBySession.get(sessionId);
        if (existing) {
            const mergedScroll = Math.max(existing.max_scroll_pct || 0, incomingScroll);
            const mergedDuration = Math.max(existing.duration_sec || 0, incomingDuration);
            const existingSections = safeJsonArray(existing.sections_viewed);
            const mergedSections = Array.from(new Set([...existingSections, ...incomingSections])).slice(0, 30);
            const mergedPhone = incomingUserPhone || existing.user_phone || '';
            const mergedName = incomingUserName || existing.user_name || '';

            stmtUpdateVisit.run(
                mergedScroll,
                mergedDuration,
                JSON.stringify(mergedSections),
                mergedPhone,
                mergedName,
                now,
                sessionId
            );
            return {
                id: existing.id,
                session_id: sessionId,
                created: false,
                max_scroll_pct: mergedScroll,
                duration_sec: mergedDuration
            };
        }

        const result = stmtInsertVisit.run(
            sessionId,
            visitorId,
            String(payload.page_url || '').slice(0, 500),
            String(payload.page_path || '/').slice(0, 200),
            String(payload.referrer || '').slice(0, 500),
            String(payload.utm_source || '').slice(0, 120),
            String(payload.utm_medium || '').slice(0, 120),
            String(payload.utm_campaign || '').slice(0, 120),
            String(payload.device_type || 'Desktop').slice(0, 40),
            String(payload.browser || 'Unknown').slice(0, 60),
            String(payload.os || 'Unknown').slice(0, 60),
            String(payload.screen_resolution || '').slice(0, 40),
            String(payload.language || '').slice(0, 30),
            String(payload.ip_address || '').slice(0, 64),
            String(payload.user_agent || '').slice(0, 400),
            incomingScroll,
            incomingDuration,
            JSON.stringify(incomingSections),
            incomingUserPhone,
            incomingUserName,
            now,
            now
        );

        return {
            id: Number(result.lastInsertRowid),
            session_id: sessionId,
            created: true,
            max_scroll_pct: incomingScroll,
            duration_sec: incomingDuration
        };
    }

    function recordEvent(payload) {
        const now = new Date().toISOString();
        const sessionId = String(payload.session_id || '').trim().slice(0, 100);
        const visitorId = String(payload.visitor_id || '').trim().slice(0, 100);
        const eventType = String(payload.event_type || '').trim().slice(0, 80);
        if (!sessionId || !visitorId || !eventType) {
            throw new Error('session_id, visitor_id và event_type là bắt buộc');
        }

        let metaJson = '{}';
        try {
            metaJson = JSON.stringify(payload.metadata && typeof payload.metadata === 'object' ? payload.metadata : {}).slice(0, 1000);
        } catch {
            metaJson = '{}';
        }

        const result = stmtInsertEvent.run(
            sessionId,
            visitorId,
            eventType,
            String(payload.event_label || '').slice(0, 200),
            metaJson,
            now
        );

        return { id: Number(result.lastInsertRowid), created_at: now };
    }

    function createLead(payload) {
        const now = new Date().toISOString();
        const fullName = String(payload.full_name || '').trim().slice(0, 150);
        const phone = String(payload.phone || '').trim().slice(0, 40);

        if (!fullName || fullName.length < 2) {
            throw new Error('Vui lòng nhập họ và tên hợp lệ');
        }
        if (!phone || phone.replace(/\D/g, '').length < 8) {
            throw new Error('Vui lòng nhập số điện thoại hợp lệ');
        }

        const result = stmtInsertLead.run(
            String(payload.session_id || '').slice(0, 100),
            String(payload.visitor_id || '').slice(0, 100),
            fullName,
            phone,
            String(payload.email || '').trim().slice(0, 150),
            String(payload.company || '').trim().slice(0, 200),
            String(payload.industry || '').trim().slice(0, 120),
            String(payload.interested_lot || '').trim().slice(0, 60),
            String(payload.message || '').trim().slice(0, 2000),
            String(payload.source_url || '').trim().slice(0, 500),
            String(payload.ip_address || '').slice(0, 64),
            now,
            now
        );

        return stmtFindLeadById.get(Number(result.lastInsertRowid));
    }

    const ALLOWED_LEAD_STATUSES = ['Mới', 'Đã liên hệ', 'Đang tư vấn', 'Đã chốt', 'Lưu trữ'];

    function updateLead(id, payload) {
        const existing = stmtFindLeadById.get(id);
        if (!existing) return null;

        const nextStatus = payload.status !== undefined ? String(payload.status).trim() : existing.status;
        if (!ALLOWED_LEAD_STATUSES.includes(nextStatus)) {
            throw new Error('Trạng thái không hợp lệ');
        }
        const nextNote = payload.note !== undefined ? String(payload.note).slice(0, 1000) : existing.note;
        const now = new Date().toISOString();

        stmtUpdateLead.run(nextStatus, nextNote, now, id);
        return stmtFindLeadById.get(id);
    }

    function deleteLead(id) {
        const res = stmtDeleteLead.run(id);
        return res.changes > 0;
    }

    function listLeads({ search = '', status = '', limit = 50, offset = 0 } = {}) {
        const where = [];
        const params = [];

        if (status && status !== 'all') {
            where.push('status = ?');
            params.push(status);
        }
        if (search) {
            where.push('(full_name LIKE ? OR phone LIKE ? OR email LIKE ? OR company LIKE ? OR interested_lot LIKE ? OR message LIKE ?)');
            const pattern = `%${search}%`;
            params.push(pattern, pattern, pattern, pattern, pattern, pattern);
        }

        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const totalRow = db.prepare(`SELECT COUNT(*) AS cnt FROM leads ${whereSql}`).get(...params);
        const rows = db.prepare(`SELECT * FROM leads ${whereSql} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);

        return { total: totalRow.cnt, rows };
    }

    function listVisits({ search = '', device = '', limit = 50, offset = 0 } = {}) {
        const where = [];
        const params = [];

        if (device && device !== 'all') {
            where.push('device_type = ?');
            params.push(device);
        }
        if (search) {
            where.push('(visitor_id LIKE ? OR ip_address LIKE ? OR referrer LIKE ? OR utm_source LIKE ? OR browser LIKE ?)');
            const pattern = `%${search}%`;
            params.push(pattern, pattern, pattern, pattern, pattern);
        }

        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const totalRow = db.prepare(`SELECT COUNT(*) AS cnt FROM visits ${whereSql}`).get(...params);
        const rows = db.prepare(`SELECT * FROM visits ${whereSql} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);

        return { total: totalRow.cnt, rows };
    }

    function listEvents({ eventType = '', limit = 80, offset = 0 } = {}) {
        const where = [];
        const params = [];
        if (eventType && eventType !== 'all') {
            where.push('event_type = ?');
            params.push(eventType);
        }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const totalRow = db.prepare(`SELECT COUNT(*) AS cnt FROM events ${whereSql}`).get(...params);
        const rows = db.prepare(`SELECT * FROM events ${whereSql} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
        return { total: totalRow.cnt, rows };
    }

    function getOverview() {
        const todayPrefix = new Date().toISOString().slice(0, 10);

        const visitStats = db.prepare(`
            SELECT
                COUNT(*) AS total_visits,
                COUNT(DISTINCT visitor_id) AS unique_visitors,
                COALESCE(ROUND(AVG(duration_sec), 1), 0) AS avg_duration_sec,
                COALESCE(ROUND(AVG(max_scroll_pct), 1), 0) AS avg_scroll_pct
            FROM visits
        `).get();

        const todayVisits = db.prepare(`
            SELECT COUNT(*) AS cnt FROM visits WHERE substr(created_at, 1, 10) = ?
        `).get(todayPrefix).cnt;

        const leadStats = db.prepare(`
            SELECT
                COUNT(*) AS total_leads,
                SUM(CASE WHEN status = 'Mới' THEN 1 ELSE 0 END) AS new_leads
            FROM leads
        `).get();

        const todayLeads = db.prepare(`
            SELECT COUNT(*) AS cnt FROM leads WHERE substr(created_at, 1, 10) = ?
        `).get(todayPrefix).cnt;

        const devices = db.prepare(`
            SELECT device_type AS label, COUNT(*) AS count
            FROM visits
            GROUP BY device_type
            ORDER BY count DESC
        `).all();

        const topEvents = db.prepare(`
            SELECT event_type, event_label, COUNT(*) AS count
            FROM events
            GROUP BY event_type, event_label
            ORDER BY count DESC
            LIMIT 12
        `).all();

        const dailyVisits = db.prepare(`
            SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS visits
            FROM visits
            GROUP BY day
            ORDER BY day DESC
            LIMIT 14
        `).all().reverse();

        const dailyLeads = db.prepare(`
            SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS leads
            FROM leads
            GROUP BY day
            ORDER BY day DESC
            LIMIT 14
        `).all();

        const leadsMap = new Map(dailyLeads.map(r => [r.day, r.leads]));
        const dailyTraffic = dailyVisits.map(v => ({
            day: v.day,
            visits: v.visits,
            leads: leadsMap.get(v.day) || 0
        }));

        const conversionRate = visitStats.total_visits > 0
            ? Number(((leadStats.total_leads / visitStats.total_visits) * 100).toFixed(2))
            : 0;

        const totalUsers = db.prepare('SELECT COUNT(*) AS cnt FROM users').get().cnt;

        return {
            total_visits: visitStats.total_visits || 0,
            unique_visitors: visitStats.unique_visitors || 0,
            today_visits: todayVisits || 0,
            avg_duration_sec: visitStats.avg_duration_sec || 0,
            avg_scroll_pct: visitStats.avg_scroll_pct || 0,
            total_leads: leadStats.total_leads || 0,
            new_leads: leadStats.new_leads || 0,
            today_leads: todayLeads || 0,
            total_users: totalUsers || 0,
            conversion_rate: conversionRate,
            devices,
            top_events: topEvents,
            daily_traffic: dailyTraffic
        };
    }

    function normalizePhone(rawPhone) {
        let digits = String(rawPhone || '').replace(/[^\d+]/g, '');
        if (digits.startsWith('+84')) digits = '0' + digits.slice(3);
        else if (digits.startsWith('84') && digits.length >= 11) digits = '0' + digits.slice(2);
        digits = digits.replace(/\D/g, '');
        return digits;
    }

    function hashPassword(password) {
        const salt = crypto.randomBytes(16).toString('hex');
        const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
        return `${salt}:${derived}`;
    }

    function verifyPassword(password, storedHash) {
        const parts = String(storedHash || '').split(':');
        if (parts.length !== 2) return false;
        const [salt, keyHex] = parts;
        const keyBuf = Buffer.from(keyHex, 'hex');
        const derived = crypto.scryptSync(String(password), salt, 64);
        if (keyBuf.length !== derived.length) return false;
        return crypto.timingSafeEqual(keyBuf, derived);
    }

    function sanitizeUser(row) {
        if (!row) return null;
        return {
            id: row.id,
            full_name: row.full_name,
            phone: row.phone,
            company: row.company || '',
            role: row.role || 'customer',
            login_count: row.login_count || 0,
            last_login_at: row.last_login_at || '',
            ip_address: row.ip_address || '',
            created_at: row.created_at
        };
    }

    const stmtFindUserByPhone = db.prepare('SELECT * FROM users WHERE phone = ?');
    const stmtFindUserById = db.prepare('SELECT * FROM users WHERE id = ?');
    const stmtInsertUser = db.prepare(`
        INSERT INTO users (full_name, phone, password_hash, company, role, login_count, last_login_at, ip_address, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'customer', 1, ?, ?, ?, ?)
    `);
    const stmtUpdateUserLogin = db.prepare(`
        UPDATE users SET login_count = login_count + 1, last_login_at = ?, ip_address = ?, updated_at = ? WHERE id = ?
    `);
    const stmtInsertSession = db.prepare(`
        INSERT INTO auth_sessions (token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)
    `);
    const stmtFindSession = db.prepare(`
        SELECT s.token, s.expires_at, u.*
        FROM auth_sessions s
        JOIN users u ON u.id = s.user_id
        WHERE s.token = ?
    `);
    const stmtDeleteSession = db.prepare('DELETE FROM auth_sessions WHERE token = ?');
    const stmtDeleteUser = db.prepare('DELETE FROM users WHERE id = ?');

    function createAuthTokenForUser(userId) {
        const token = crypto.randomBytes(32).toString('hex');
        const now = new Date();
        const expires = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
        stmtInsertSession.run(token, userId, expires.toISOString(), now.toISOString());
        return token;
    }

    function registerUser(payload) {
        const now = new Date().toISOString();
        const fullName = String(payload.full_name || '').trim().slice(0, 150);
        const phone = normalizePhone(payload.phone);
        const password = String(payload.password || '');
        const company = String(payload.company || '').trim().slice(0, 200);
        const ip = String(payload.ip_address || '').slice(0, 64);

        if (!fullName || fullName.length < 2) {
            const err = new Error('Vui lòng nhập họ và tên (tối thiểu 2 ký tự)');
            err.statusCode = 400;
            throw err;
        }
        if (phone.length < 9 || phone.length > 12) {
            const err = new Error('Số điện thoại không hợp lệ (cần 9–12 chữ số)');
            err.statusCode = 400;
            throw err;
        }
        if (password.length < 6) {
            const err = new Error('Mật khẩu phải có tối thiểu 6 ký tự');
            err.statusCode = 400;
            throw err;
        }

        const existing = stmtFindUserByPhone.get(phone);
        if (existing) {
            const err = new Error('Số điện thoại này đã được đăng ký, vui lòng đăng nhập');
            err.statusCode = 409;
            throw err;
        }

        const passHash = hashPassword(password);
        const res = stmtInsertUser.run(fullName, phone, passHash, company, now, ip, now, now);
        const userId = Number(res.lastInsertRowid);
        const token = createAuthTokenForUser(userId);
        return {
            token,
            user: sanitizeUser(stmtFindUserById.get(userId))
        };
    }

    function loginUser(payload) {
        const now = new Date().toISOString();
        const phone = normalizePhone(payload.phone);
        const password = String(payload.password || '');
        const ip = String(payload.ip_address || '').slice(0, 64);

        if (!phone || !password) {
            const err = new Error('Vui lòng nhập đầy đủ số điện thoại và mật khẩu');
            err.statusCode = 400;
            throw err;
        }

        const userRow = stmtFindUserByPhone.get(phone);
        if (!userRow || !verifyPassword(password, userRow.password_hash)) {
            const err = new Error('Số điện thoại hoặc mật khẩu không đúng');
            err.statusCode = 401;
            throw err;
        }

        stmtUpdateUserLogin.run(now, ip, now, userRow.id);
        const token = createAuthTokenForUser(userRow.id);
        return {
            token,
            user: sanitizeUser(stmtFindUserById.get(userRow.id))
        };
    }

    function getUserByToken(token) {
        if (!token) return null;
        const row = stmtFindSession.get(String(token).trim());
        if (!row) return null;
        if (new Date(row.expires_at).getTime() < Date.now()) {
            stmtDeleteSession.run(row.token);
            return null;
        }
        return sanitizeUser(row);
    }

    function logoutSession(token) {
        if (!token) return false;
        const res = stmtDeleteSession.run(String(token).trim());
        return res.changes > 0;
    }

    function listUsers({ search = '', limit = 50, offset = 0 } = {}) {
        const where = [];
        const params = [];
        if (search) {
            where.push('(full_name LIKE ? OR phone LIKE ? OR company LIKE ?)');
            const p = `%${search}%`;
            params.push(p, p, p);
        }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const totalRow = db.prepare(`SELECT COUNT(*) AS cnt FROM users ${whereSql}`).get(...params);
        const rows = db.prepare(`SELECT id, full_name, phone, company, role, login_count, last_login_at, ip_address, created_at FROM users ${whereSql} ORDER BY COALESCE(NULLIF(last_login_at, ''), created_at) DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
        return { total: totalRow.cnt, rows };
    }

    function attachUserToSession(sessionId, user) {
        if (!sessionId || !user || !user.phone) return false;
        const now = new Date().toISOString();
        const res = db.prepare(`
            UPDATE visits SET user_phone = ?, user_name = ?, updated_at = ?
            WHERE session_id = ?
        `).run(String(user.phone).slice(0, 40), String(user.full_name || '').slice(0, 120), now, String(sessionId).slice(0, 100));
        return res.changes > 0;
    }

    function listRecentPhoneActivity(limit = 12) {
        const rows = db.prepare(`
            SELECT 'user' AS kind, id, full_name, phone, company, login_count, COALESCE(NULLIF(last_login_at, ''), created_at) AS activity_at, created_at
            FROM users
            UNION ALL
            SELECT 'lead' AS kind, id, full_name, phone, company, 1 AS login_count, created_at AS activity_at, created_at
            FROM leads
            ORDER BY activity_at DESC
            LIMIT ?
        `).all(limit);
        return rows;
    }

    function deleteUser(id) {
        const res = stmtDeleteUser.run(id);
        return res.changes > 0;
    }

    function exportCsv(type) {
        const escapeCell = (val) => {
            const s = String(val ?? '').replace(/\r?\n/g, ' ');
            if (s.includes(',') || s.includes('"')) {
                return `"${s.replace(/"/g, '""')}"`;
            }
            return s;
        };

        if (type === 'users') {
            const rows = db.prepare('SELECT id, full_name, phone, company, login_count, last_login_at, ip_address, created_at FROM users ORDER BY created_at DESC LIMIT 5000').all();
            const headers = ['ID', 'Họ và tên', 'Số điện thoại', 'Doanh nghiệp', 'Số lần đăng nhập', 'Đăng nhập gần nhất', 'IP', 'Ngày đăng ký'];
            const lines = [headers.join(',')];
            for (const r of rows) {
                lines.push([r.id, r.full_name, r.phone, r.company, r.login_count, r.last_login_at, r.ip_address, r.created_at].map(escapeCell).join(','));
            }
            return '\uFEFF' + lines.join('\r\n');
        }

        if (type === 'visits') {
            const rows = db.prepare('SELECT * FROM visits ORDER BY created_at DESC LIMIT 5000').all();
            const headers = ['ID', 'Visitor ID', 'Session ID', 'SĐT khách', 'Tên khách', 'Thiết bị', 'Trình duyệt', 'Hệ điều hành', 'Màn hình', 'IP', 'Referrer', 'UTM Source', 'UTM Campaign', 'Cuộn (%)', 'Thời gian (s)', 'Mục đã xem', 'Thời điểm truy cập'];
            const lines = [headers.join(',')];
            for (const r of rows) {
                lines.push([
                    r.id, r.visitor_id, r.session_id, r.user_phone, r.user_name, r.device_type, r.browser, r.os,
                    r.screen_resolution, r.ip_address, r.referrer, r.utm_source, r.utm_campaign,
                    r.max_scroll_pct, r.duration_sec, r.sections_viewed, r.created_at
                ].map(escapeCell).join(','));
            }
            return '\uFEFF' + lines.join('\r\n');
        }

        const rows = db.prepare('SELECT * FROM leads ORDER BY created_at DESC LIMIT 5000').all();
        const headers = ['ID', 'Họ và tên', 'Số điện thoại', 'Email', 'Doanh nghiệp', 'Ngành nghề', 'Lô quan tâm', 'Nội dung', 'Trạng thái', 'Ghi chú', 'IP', 'Thời điểm đăng ký'];
        const lines = [headers.join(',')];
        for (const r of rows) {
            lines.push([
                r.id, r.full_name, r.phone, r.email, r.company, r.industry,
                r.interested_lot, r.message, r.status, r.note, r.ip_address, r.created_at
            ].map(escapeCell).join(','));
        }
        return '\uFEFF' + lines.join('\r\n');
    }

    return {
        db,
        upsertVisit,
        recordEvent,
        createLead,
        updateLead,
        deleteLead,
        listLeads,
        listVisits,
        listEvents,
        getOverview,
        registerUser,
        loginUser,
        getUserByToken,
        logoutSession,
        listUsers,
        deleteUser,
        attachUserToSession,
        listRecentPhoneActivity,
        exportCsv,
        ALLOWED_LEAD_STATUSES,
        close: () => db.close()
    };
}

module.exports = { createDatabase };
