const crypto = require('node:crypto');
const { Pool } = require('pg');

async function createDatabase(connectionString) {
    const pool = new Pool({ connectionString, max: 3, connectionTimeoutMillis: 15000 });
    pool.on('error', err => console.error('Lỗi kết nối PostgreSQL:', err));

    await pool.query(`
        CREATE TABLE IF NOT EXISTS visits (
            id SERIAL PRIMARY KEY,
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
            user_phone TEXT DEFAULT '',
            user_name TEXT DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_visits_created_at ON visits(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_visits_visitor_id ON visits(visitor_id);

        CREATE TABLE IF NOT EXISTS events (
            id SERIAL PRIMARY KEY,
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
            id SERIAL PRIMARY KEY,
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
            id SERIAL PRIMARY KEY,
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
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            expires_at TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_auth_sessions_user_id ON auth_sessions(user_id);
    `);

    const safeJsonArray = input => {
        try {
            const arr = typeof input === 'string' ? JSON.parse(input) : input;
            return Array.isArray(arr) ? arr.map(v => String(v).slice(0, 60)).slice(0, 30) : [];
        } catch {
            return [];
        }
    };

    const normalizePhone = rawPhone => {
        let digits = String(rawPhone || '').replace(/[^\d+]/g, '');
        if (digits.startsWith('+84')) digits = '0' + digits.slice(3);
        else if (digits.startsWith('84') && digits.length >= 11) digits = '0' + digits.slice(2);
        return digits.replace(/\D/g, '');
    };

    const hashPassword = password => {
        const salt = crypto.randomBytes(16).toString('hex');
        return `${salt}:${crypto.scryptSync(String(password), salt, 64).toString('hex')}`;
    };

    const verifyPassword = (password, storedHash) => {
        const [salt, keyHex] = String(storedHash || '').split(':');
        if (!salt || !keyHex) return false;
        const key = Buffer.from(keyHex, 'hex');
        const derived = crypto.scryptSync(String(password), salt, 64);
        return key.length === derived.length && crypto.timingSafeEqual(key, derived);
    };

    const sanitizeUser = row => row && ({
        id: row.id,
        full_name: row.full_name,
        phone: row.phone,
        company: row.company || '',
        role: row.role || 'customer',
        login_count: row.login_count || 0,
        last_login_at: row.last_login_at || '',
        ip_address: row.ip_address || '',
        created_at: row.created_at
    });

    const createAuthTokenForUser = async (client, userId, now) => {
        const token = crypto.randomBytes(32).toString('hex');
        const expires = new Date(Date.parse(now) + 30 * 24 * 60 * 60 * 1000).toISOString();
        await client.query(
            'INSERT INTO auth_sessions (token, user_id, expires_at, created_at) VALUES ($1, $2, $3, $4)',
            [token, userId, expires, now]
        );
        return token;
    };

    async function upsertVisit(payload) {
        const now = new Date().toISOString();
        const sessionId = String(payload.session_id || '').trim().slice(0, 100);
        const visitorId = String(payload.visitor_id || '').trim().slice(0, 100);
        if (!sessionId || !visitorId) throw new Error('session_id và visitor_id là bắt buộc');

        const scroll = Math.max(0, Math.min(100, Math.round(Number(payload.max_scroll_pct) || 0)));
        const duration = Math.max(0, Math.min(86400, Math.round(Number(payload.duration_sec) || 0)));
        const sections = safeJsonArray(payload.sections_viewed);
        const phone = String(payload.user_phone || '').trim().slice(0, 40);
        const name = String(payload.user_name || '').trim().slice(0, 120);
        const existing = (await pool.query(
            'SELECT id, max_scroll_pct, duration_sec, sections_viewed, user_phone, user_name FROM visits WHERE session_id = $1',
            [sessionId]
        )).rows[0];

        if (existing) {
            const mergedScroll = Math.max(existing.max_scroll_pct || 0, scroll);
            const mergedDuration = Math.max(existing.duration_sec || 0, duration);
            const mergedSections = Array.from(new Set([...safeJsonArray(existing.sections_viewed), ...sections])).slice(0, 30);
            await pool.query(`
                UPDATE visits SET max_scroll_pct = $1, duration_sec = $2, sections_viewed = $3,
                    user_phone = $4, user_name = $5, updated_at = $6 WHERE session_id = $7
            `, [mergedScroll, mergedDuration, JSON.stringify(mergedSections), phone || existing.user_phone || '', name || existing.user_name || '', now, sessionId]);
            return { id: existing.id, session_id: sessionId, created: false, max_scroll_pct: mergedScroll, duration_sec: mergedDuration };
        }

        const result = await pool.query(`
            INSERT INTO visits (
                session_id, visitor_id, page_url, page_path, referrer, utm_source, utm_medium,
                utm_campaign, device_type, browser, os, screen_resolution, language, ip_address,
                user_agent, max_scroll_pct, duration_sec, sections_viewed, user_phone, user_name, created_at, updated_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)
            ON CONFLICT (session_id) DO NOTHING RETURNING id
        `, [
            sessionId, visitorId, String(payload.page_url || '').slice(0, 500), String(payload.page_path || '/').slice(0, 200),
            String(payload.referrer || '').slice(0, 500), String(payload.utm_source || '').slice(0, 120),
            String(payload.utm_medium || '').slice(0, 120), String(payload.utm_campaign || '').slice(0, 120),
            String(payload.device_type || 'Desktop').slice(0, 40), String(payload.browser || 'Unknown').slice(0, 60),
            String(payload.os || 'Unknown').slice(0, 60), String(payload.screen_resolution || '').slice(0, 40),
            String(payload.language || '').slice(0, 30), String(payload.ip_address || '').slice(0, 64),
            String(payload.user_agent || '').slice(0, 400), scroll, duration, JSON.stringify(sections), phone, name, now, now
        ]);
        if (!result.rows[0]) {
            return upsertVisit({ ...payload, max_scroll_pct: scroll, duration_sec: duration, sections_viewed: sections });
        }
        return { id: result.rows[0].id, session_id: sessionId, created: true, max_scroll_pct: scroll, duration_sec: duration };
    }

    async function recordEvent(payload) {
        const now = new Date().toISOString();
        const sessionId = String(payload.session_id || '').trim().slice(0, 100);
        const visitorId = String(payload.visitor_id || '').trim().slice(0, 100);
        const eventType = String(payload.event_type || '').trim().slice(0, 80);
        if (!sessionId || !visitorId || !eventType) throw new Error('session_id, visitor_id và event_type là bắt buộc');
        let metadata = '{}';
        try {
            metadata = JSON.stringify(payload.metadata && typeof payload.metadata === 'object' ? payload.metadata : {}).slice(0, 1000);
        } catch {}
        const result = await pool.query(`
            INSERT INTO events (session_id, visitor_id, event_type, event_label, metadata_json, created_at)
            VALUES ($1, $2, $3, $4, $5, $6) RETURNING id
        `, [sessionId, visitorId, eventType, String(payload.event_label || '').slice(0, 200), metadata, now]);
        return { id: result.rows[0].id, created_at: now };
    }

    async function createLead(payload) {
        const now = new Date().toISOString();
        const fullName = String(payload.full_name || '').trim().slice(0, 150);
        const phone = String(payload.phone || '').trim().slice(0, 40);
        if (!fullName || fullName.length < 2) throw new Error('Vui lòng nhập họ và tên hợp lệ');
        if (!phone || phone.replace(/\D/g, '').length < 8) throw new Error('Vui lòng nhập số điện thoại hợp lệ');
        const result = await pool.query(`
            INSERT INTO leads (session_id, visitor_id, full_name, phone, email, company, industry, interested_lot,
                message, source_url, ip_address, status, note, created_at, updated_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'Mới', '', $12, $12) RETURNING *
        `, [
            String(payload.session_id || '').slice(0, 100), String(payload.visitor_id || '').slice(0, 100), fullName, phone,
            String(payload.email || '').trim().slice(0, 150), String(payload.company || '').trim().slice(0, 200),
            String(payload.industry || '').trim().slice(0, 120), String(payload.interested_lot || '').trim().slice(0, 60),
            String(payload.message || '').trim().slice(0, 2000), String(payload.source_url || '').trim().slice(0, 500),
            String(payload.ip_address || '').slice(0, 64), now
        ]);
        return result.rows[0];
    }

    const ALLOWED_LEAD_STATUSES = ['Mới', 'Đã liên hệ', 'Đang tư vấn', 'Đã chốt', 'Lưu trữ'];

    async function updateLead(id, payload) {
        const existing = (await pool.query('SELECT * FROM leads WHERE id = $1', [id])).rows[0];
        if (!existing) return null;
        const status = payload.status !== undefined ? String(payload.status).trim() : existing.status;
        if (!ALLOWED_LEAD_STATUSES.includes(status)) throw new Error('Trạng thái không hợp lệ');
        const note = payload.note !== undefined ? String(payload.note).slice(0, 1000) : existing.note;
        const result = await pool.query('UPDATE leads SET status = $1, note = $2, updated_at = $3 WHERE id = $4 RETURNING *', [status, note, new Date().toISOString(), id]);
        return result.rows[0];
    }

    async function deleteLead(id) {
        return (await pool.query('DELETE FROM leads WHERE id = $1', [id])).rowCount > 0;
    }

    function addSearch(where, params, search, columns) {
        if (!search) return;
        const pattern = `%${search}%`;
        const idx = params.length + 1;
        where.push(`(${columns.map(column => `${column} ILIKE $${idx}`).join(' OR ')})`);
        params.push(pattern);
    }

    async function listLeads({ search = '', status = '', limit = 50, offset = 0 } = {}) {
        const where = [];
        const params = [];
        if (status && status !== 'all') {
            params.push(status);
            where.push(`status = $${params.length}`);
        }
        addSearch(where, params, search, ['full_name', 'phone', 'email', 'company', 'interested_lot', 'message']);
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const total = (await pool.query(`SELECT COUNT(*) AS cnt FROM leads ${whereSql}`, params)).rows[0].cnt;
        const rows = (await pool.query(`SELECT * FROM leads ${whereSql} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset])).rows;
        return { total: Number(total), rows };
    }

    async function listVisits({ search = '', device = '', limit = 50, offset = 0 } = {}) {
        const where = [];
        const params = [];
        if (device && device !== 'all') {
            params.push(device);
            where.push(`device_type = $${params.length}`);
        }
        addSearch(where, params, search, ['visitor_id', 'ip_address', 'referrer', 'utm_source', 'browser']);
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const total = (await pool.query(`SELECT COUNT(*) AS cnt FROM visits ${whereSql}`, params)).rows[0].cnt;
        const rows = (await pool.query(`SELECT * FROM visits ${whereSql} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset])).rows;
        return { total: Number(total), rows };
    }

    async function listEvents({ eventType = '', limit = 80, offset = 0 } = {}) {
        const where = [];
        const params = [];
        if (eventType && eventType !== 'all') {
            params.push(eventType);
            where.push(`event_type = $${params.length}`);
        }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const total = (await pool.query(`SELECT COUNT(*) AS cnt FROM events ${whereSql}`, params)).rows[0].cnt;
        const rows = (await pool.query(`SELECT * FROM events ${whereSql} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset])).rows;
        return { total: Number(total), rows };
    }

    async function getOverview() {
        const today = `${new Date().toISOString().slice(0, 10)}%`;
        const visitStats = (await pool.query(`
            SELECT COUNT(*)::int AS total_visits, COUNT(DISTINCT visitor_id)::int AS unique_visitors,
                COALESCE(ROUND(AVG(duration_sec)::numeric, 1), 0)::float AS avg_duration_sec,
                COALESCE(ROUND(AVG(max_scroll_pct)::numeric, 1), 0)::float AS avg_scroll_pct FROM visits
        `)).rows[0];
        const todayVisits = Number((await pool.query('SELECT COUNT(*)::int AS cnt FROM visits WHERE created_at LIKE $1', [today])).rows[0].cnt);
        const leadStats = (await pool.query(`
            SELECT COUNT(*)::int AS total_leads,
                COALESCE(SUM(CASE WHEN status = 'Mới' THEN 1 ELSE 0 END), 0)::int AS new_leads FROM leads
        `)).rows[0];
        const todayLeads = Number((await pool.query('SELECT COUNT(*)::int AS cnt FROM leads WHERE created_at LIKE $1', [today])).rows[0].cnt);
        const devices = (await pool.query('SELECT device_type AS label, COUNT(*)::int AS count FROM visits GROUP BY device_type ORDER BY count DESC')).rows;
        const topEvents = (await pool.query('SELECT event_type, event_label, COUNT(*)::int AS count FROM events GROUP BY event_type, event_label ORDER BY count DESC LIMIT 12')).rows;
        const dailyVisits = (await pool.query('SELECT SUBSTRING(created_at, 1, 10) AS day, COUNT(*)::int AS visits FROM visits GROUP BY day ORDER BY day DESC LIMIT 14')).rows.reverse();
        const dailyLeads = (await pool.query('SELECT SUBSTRING(created_at, 1, 10) AS day, COUNT(*)::int AS leads FROM leads GROUP BY day ORDER BY day DESC LIMIT 14')).rows;
        const totalUsers = Number((await pool.query('SELECT COUNT(*)::int AS cnt FROM users')).rows[0].cnt);
        const leadsMap = new Map(dailyLeads.map(row => [row.day, row.leads]));
        return {
            total_visits: visitStats.total_visits || 0,
            unique_visitors: visitStats.unique_visitors || 0,
            today_visits: todayVisits,
            avg_duration_sec: visitStats.avg_duration_sec || 0,
            avg_scroll_pct: visitStats.avg_scroll_pct || 0,
            total_leads: leadStats.total_leads || 0,
            new_leads: leadStats.new_leads || 0,
            today_leads: todayLeads,
            total_users: totalUsers,
            conversion_rate: visitStats.total_visits ? Number(((leadStats.total_leads / visitStats.total_visits) * 100).toFixed(2)) : 0,
            devices,
            top_events: topEvents,
            daily_traffic: dailyVisits.map(row => ({ ...row, leads: leadsMap.get(row.day) || 0 }))
        };
    }

    async function registerUser(payload) {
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

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            if ((await client.query('SELECT id FROM users WHERE phone = $1', [phone])).rowCount) {
                const err = new Error('Số điện thoại này đã được đăng ký, vui lòng đăng nhập');
                err.statusCode = 409;
                throw err;
            }
            const inserted = await client.query(`
                INSERT INTO users (full_name, phone, password_hash, company, login_count, last_login_at, ip_address, created_at, updated_at)
                VALUES ($1, $2, $3, $4, 1, $5, $6, $5, $5) RETURNING *
            `, [fullName, phone, hashPassword(password), company, now, ip]);
            const user = inserted.rows[0];
            const token = await createAuthTokenForUser(client, user.id, now);
            await client.query('COMMIT');
            return { token, user: sanitizeUser(user) };
        } catch (err) {
            await client.query('ROLLBACK');
            if (err.code === '23505') {
                const conflict = new Error('Số điện thoại này đã được đăng ký, vui lòng đăng nhập');
                conflict.statusCode = 409;
                throw conflict;
            }
            throw err;
        } finally {
            client.release();
        }
    }

    async function loginUser(payload) {
        const now = new Date().toISOString();
        const phone = normalizePhone(payload.phone);
        const password = String(payload.password || '');
        const ip = String(payload.ip_address || '').slice(0, 64);
        if (!phone || !password) {
            const err = new Error('Vui lòng nhập đầy đủ số điện thoại và mật khẩu');
            err.statusCode = 400;
            throw err;
        }
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const user = (await client.query('SELECT * FROM users WHERE phone = $1 FOR UPDATE', [phone])).rows[0];
            if (!user || !verifyPassword(password, user.password_hash)) {
                const err = new Error('Số điện thoại hoặc mật khẩu không đúng');
                err.statusCode = 401;
                throw err;
            }
            await client.query('UPDATE users SET login_count = login_count + 1, last_login_at = $1, ip_address = $2, updated_at = $1 WHERE id = $3', [now, ip, user.id]);
            const token = await createAuthTokenForUser(client, user.id, now);
            const updated = (await client.query('SELECT * FROM users WHERE id = $1', [user.id])).rows[0];
            await client.query('COMMIT');
            return { token, user: sanitizeUser(updated) };
        } catch (err) {
            await client.query('ROLLBACK');
            throw err;
        } finally {
            client.release();
        }
    }

    async function getUserByToken(token) {
        if (!token) return null;
        const row = (await pool.query(`
            SELECT s.token, s.expires_at, u.* FROM auth_sessions s JOIN users u ON u.id = s.user_id WHERE s.token = $1
        `, [String(token).trim()])).rows[0];
        if (!row) return null;
        if (Date.parse(row.expires_at) < Date.now()) {
            await pool.query('DELETE FROM auth_sessions WHERE token = $1', [row.token]);
            return null;
        }
        return sanitizeUser(row);
    }

    async function logoutSession(token) {
        if (!token) return false;
        return (await pool.query('DELETE FROM auth_sessions WHERE token = $1', [String(token).trim()])).rowCount > 0;
    }

    async function listUsers({ search = '', limit = 50, offset = 0 } = {}) {
        const where = [];
        const params = [];
        addSearch(where, params, search, ['full_name', 'phone', 'company']);
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const total = (await pool.query(`SELECT COUNT(*) AS cnt FROM users ${whereSql}`, params)).rows[0].cnt;
        const rows = (await pool.query(`
            SELECT id, full_name, phone, company, role, login_count, last_login_at, ip_address, created_at
            FROM users ${whereSql} ORDER BY COALESCE(NULLIF(last_login_at, ''), created_at) DESC
            LIMIT $${params.length + 1} OFFSET $${params.length + 2}
        `, [...params, limit, offset])).rows;
        return { total: Number(total), rows };
    }

    async function attachUserToSession(sessionId, user) {
        if (!sessionId || !user || !user.phone) return false;
        const result = await pool.query(`
            UPDATE visits SET user_phone = $1, user_name = $2, updated_at = $3 WHERE session_id = $4
        `, [String(user.phone).slice(0, 40), String(user.full_name || '').slice(0, 120), new Date().toISOString(), String(sessionId).slice(0, 100)]);
        return result.rowCount > 0;
    }

    async function listRecentPhoneActivity(limit = 12) {
        const result = await pool.query(`
            SELECT * FROM (
                SELECT 'user' AS kind, id, full_name, phone, company, login_count,
                    COALESCE(NULLIF(last_login_at, ''), created_at) AS activity_at, created_at FROM users
                UNION ALL
                SELECT 'lead' AS kind, id, full_name, phone, company, 1 AS login_count,
                    created_at AS activity_at, created_at FROM leads
            ) activity ORDER BY activity_at DESC LIMIT $1
        `, [limit]);
        return result.rows;
    }

    async function deleteUser(id) {
        return (await pool.query('DELETE FROM users WHERE id = $1', [id])).rowCount > 0;
    }

    function escapeCell(value) {
        const text = String(value ?? '').replace(/\r?\n/g, ' ');
        return text.includes(',') || text.includes('"') ? `"${text.replace(/"/g, '""')}"` : text;
    }

    async function exportCsv(type) {
        let headers;
        let rows;
        if (type === 'users') {
            headers = ['ID', 'Họ và tên', 'Số điện thoại', 'Doanh nghiệp', 'Số lần đăng nhập', 'Đăng nhập gần nhất', 'IP', 'Ngày đăng ký'];
            rows = (await pool.query('SELECT id, full_name, phone, company, login_count, last_login_at, ip_address, created_at FROM users ORDER BY created_at DESC LIMIT 5000')).rows;
            rows = rows.map(r => [r.id, r.full_name, r.phone, r.company, r.login_count, r.last_login_at, r.ip_address, r.created_at]);
        } else if (type === 'visits') {
            headers = ['ID', 'Visitor ID', 'Session ID', 'SĐT khách', 'Tên khách', 'Thiết bị', 'Trình duyệt', 'Hệ điều hành', 'Màn hình', 'IP', 'Referrer', 'UTM Source', 'UTM Campaign', 'Cuộn (%)', 'Thời gian (s)', 'Mục đã xem', 'Thời điểm truy cập'];
            rows = (await pool.query('SELECT * FROM visits ORDER BY created_at DESC LIMIT 5000')).rows;
            rows = rows.map(r => [r.id, r.visitor_id, r.session_id, r.user_phone, r.user_name, r.device_type, r.browser, r.os, r.screen_resolution, r.ip_address, r.referrer, r.utm_source, r.utm_campaign, r.max_scroll_pct, r.duration_sec, r.sections_viewed, r.created_at]);
        } else {
            headers = ['ID', 'Họ và tên', 'Số điện thoại', 'Email', 'Doanh nghiệp', 'Ngành nghề', 'Lô quan tâm', 'Nội dung', 'Trạng thái', 'Ghi chú', 'IP', 'Thời điểm đăng ký'];
            rows = (await pool.query('SELECT * FROM leads ORDER BY created_at DESC LIMIT 5000')).rows;
            rows = rows.map(r => [r.id, r.full_name, r.phone, r.email, r.company, r.industry, r.interested_lot, r.message, r.status, r.note, r.ip_address, r.created_at]);
        }
        return '\uFEFF' + [headers.join(','), ...rows.map(row => row.map(escapeCell).join(','))].join('\r\n');
    }

    return {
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
        close: () => pool.end()
    };
}

module.exports = { createDatabase };
