const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { createDatabase } = require('./tgtt');
const { createAppServer } = require('./tgt');

test('CCN Hoà Nhơn Backend + SQLite Database End-to-End', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccn-test-'));
    const dbPath = path.join(tmpDir, 'test.db');
    const db = await createDatabase(dbPath);
    const adminKey = 'test-secret-key';
    const server = createAppServer(db, { adminKey });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    t.after(async () => {
        server.close();
        await db.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    await t.test('Requires a persistent database in production', () => {
        const previousNodeEnv = process.env.NODE_ENV;
        const previousDatabaseUrl = process.env.DATABASE_URL;
        process.env.NODE_ENV = 'production';
        delete process.env.DATABASE_URL;
        try {
            assert.throws(() => createDatabase(':memory:'), /DATABASE_URL is required in production/);
        } finally {
            if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
            else process.env.NODE_ENV = previousNodeEnv;
            if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
            else process.env.DATABASE_URL = previousDatabaseUrl;
        }
    });

    await t.test('Serves landing page / and admin page /admin', async () => {
        const homeRes = await fetch(`${baseUrl}/`);
        assert.equal(homeRes.status, 200);
        const homeHtml = await homeRes.text();
        assert.ok(homeHtml.includes('Cụm Công Nghiệp'));
        assert.ok(homeHtml.includes('initVisitorTracker'));

        const adminRes = await fetch(`${baseUrl}/admin`);
        assert.equal(adminRes.status, 200);
        const adminHtml = await adminRes.text();
        assert.ok(adminHtml.includes('Database & Analytics'));
        assert.ok(adminHtml.includes('Tài Khoản Đăng Nhập'));
    });

    await t.test('Registers, logs in, verifies session, and logs out customers', async () => {
        // Reject short password
        const badReg = await fetch(`${baseUrl}/api/auth/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ full_name: 'Trần Thị B', phone: '0905111222', password: '123' })
        });
        assert.equal(badReg.status, 400);

        // Register valid customer
        const regRes = await fetch(`${baseUrl}/api/auth/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                full_name: 'Trần Thị B',
                phone: '+84 905 111 222',
                company: 'Công ty Hoà Phát',
                password: 'matkhau123'
            })
        });
        assert.equal(regRes.status, 201);
        const regJson = await regRes.json();
        assert.equal(regJson.ok, true);
        assert.equal(regJson.user.phone, '0905111222');
        assert.ok(regJson.token);

        // Duplicate phone returns 409
        const dupRes = await fetch(`${baseUrl}/api/auth/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                full_name: 'Trần Thị B',
                phone: '0905111222',
                password: 'matkhau123'
            })
        });
        assert.equal(dupRes.status, 409);

        // Wrong password returns 401
        const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ phone: '0905111222', password: 'wrongpassword' })
        });
        assert.equal(badLogin.status, 401);

        // Valid login
        const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ phone: '0905111222', password: 'matkhau123' })
        });
        assert.equal(loginRes.status, 200);
        const loginJson = await loginRes.json();
        assert.equal(loginJson.user.login_count, 2);

        // Verify /api/auth/me
        const meRes = await fetch(`${baseUrl}/api/auth/me`, {
            headers: { 'X-Auth-Token': loginJson.token }
        });
        assert.equal(meRes.status, 200);
        const meJson = await meRes.json();
        assert.equal(meJson.user.full_name, 'Trần Thị B');

        // Logout invalidates session token
        const outRes = await fetch(`${baseUrl}/api/auth/logout`, {
            method: 'POST',
            headers: { 'X-Auth-Token': loginJson.token }
        });
        assert.equal(outRes.status, 200);
        const meAfter = await fetch(`${baseUrl}/api/auth/me`, {
            headers: { 'X-Auth-Token': loginJson.token }
        });
        assert.equal(meAfter.status, 401);
    });

    await t.test('Records and updates visitor access in SQLite', async () => {
        const res1 = await fetch(`${baseUrl}/api/visit`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0'
            },
            body: JSON.stringify({
                session_id: 'ses_test_1',
                visitor_id: 'vis_test_1',
                page_url: 'http://localhost:3000/',
                utm_source: 'facebook',
                screen_resolution: '1920x1080',
                max_scroll_pct: 25,
                duration_sec: 10,
                sections_viewed: ['hero', 'project-info']
            })
        });
        assert.equal(res1.status, 201);
        const json1 = await res1.json();
        assert.equal(json1.ok, true);
        assert.equal(json1.data.created, true);

        const res2 = await fetch(`${baseUrl}/api/visit`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                session_id: 'ses_test_1',
                visitor_id: 'vis_test_1',
                max_scroll_pct: 80,
                duration_sec: 45,
                sections_viewed: ['products', 'contact']
            })
        });
        assert.equal(res2.status, 200);
        const json2 = await res2.json();
        assert.equal(json2.data.created, false);
        assert.equal(json2.data.max_scroll_pct, 80);
        assert.equal(json2.data.duration_sec, 45);
    });

    await t.test('Records user interaction events', async () => {
        const evRes = await fetch(`${baseUrl}/api/event`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                session_id: 'ses_test_1',
                visitor_id: 'vis_test_1',
                event_type: 'click_lot',
                event_label: 'CN1-4',
                metadata: { pkh: 'CN1', dt: '396.5' }
            })
        });
        assert.equal(evRes.status, 201);
        const json = await evRes.json();
        assert.equal(json.ok, true);
    });

    let createdLeadId = null;

    await t.test('Validates and saves contact leads into database', async () => {
        const badRes = await fetch(`${baseUrl}/api/leads`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ full_name: 'A', phone: '123' })
        });
        assert.equal(badRes.status, 400);

        const okRes = await fetch(`${baseUrl}/api/leads`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                session_id: 'ses_test_1',
                visitor_id: 'vis_test_1',
                full_name: 'Nguyễn Văn An',
                phone: '0968333888',
                email: 'an@company.vn',
                company: 'Công ty TNHH ABC',
                industry: 'Cơ khí chính xác',
                interested_lot: 'CN1-4 (CN1 - 396.5m²)',
                message: 'Cần tư vấn giá thuê và thủ tục'
            })
        });
        assert.equal(okRes.status, 201);
        const json = await okRes.json();
        assert.equal(json.ok, true);
        assert.equal(json.data.full_name, 'Nguyễn Văn An');
        assert.equal(json.data.status, 'Mới');
        createdLeadId = json.data.id;
    });

    await t.test('Protects admin endpoints and supports overview, CRUD, and CSV export', async () => {
        const unauth = await fetch(`${baseUrl}/api/admin/overview`);
        assert.equal(unauth.status, 401);

        const headers = { 'X-Admin-Key': adminKey };

        const ovRes = await fetch(`${baseUrl}/api/admin/overview`, { headers });
        assert.equal(ovRes.status, 200);
        const ov = (await ovRes.json()).data;
        assert.equal(ov.total_visits, 1);
        assert.equal(ov.total_leads, 1);
        assert.equal(ov.conversion_rate, 100);

        const patchRes = await fetch(`${baseUrl}/api/admin/leads/${createdLeadId}`, {
            method: 'PATCH',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: 'Đã liên hệ', note: 'Đã gọi tư vấn lô CN1-4' })
        });
        assert.equal(patchRes.status, 200);
        const patched = (await patchRes.json()).data;
        assert.equal(patched.status, 'Đã liên hệ');
        assert.equal(patched.note, 'Đã gọi tư vấn lô CN1-4');

        const csvRes = await fetch(`${baseUrl}/api/admin/export.csv?type=leads`, { headers });
        assert.equal(csvRes.status, 200);
        const csvText = await csvRes.text();
        assert.ok(csvText.includes('Nguyễn Văn An'));
        assert.ok(csvText.includes('CN1-4'));

        const usersRes = await fetch(`${baseUrl}/api/admin/users`, { headers });
        assert.equal(usersRes.status, 200);
        const usersJson = await usersRes.json();
        assert.equal(usersJson.total, 1);
        assert.equal(usersJson.rows[0].phone, '0905111222');

        const usersCsv = await (await fetch(`${baseUrl}/api/admin/export.csv?type=users`, { headers })).text();
        assert.ok(usersCsv.includes('Trần Thị B'));

        const delRes = await fetch(`${baseUrl}/api/admin/leads/${createdLeadId}`, {
            method: 'DELETE',
            headers
        });
        assert.equal(delRes.status, 200);
    });

    await t.test('Streams real-time SSE updates & phone feed on customer login', async () => {
        const ac = new AbortController();
        const streamRes = await fetch(`${baseUrl}/api/admin/stream?key=${encodeURIComponent(adminKey)}`, {
            signal: ac.signal
        });
        assert.equal(streamRes.status, 200);
        const reader = streamRes.body.getReader();
        const decoder = new TextDecoder();

        const firstChunk = await reader.read();
        const helloText = decoder.decode(firstChunk.value);
        assert.ok(helloText.includes('event: connected'));

        // Customer logs in while attaching active session_id -> should trigger immediate SSE db_update
        const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                phone: '0905111222',
                password: 'matkhau123',
                session_id: 'ses_test_1'
            })
        });
        assert.equal(loginRes.status, 200);

        let sseBuffer = '';
        for (let i = 0; i < 5; i++) {
            const { value, done } = await reader.read();
            if (done) break;
            sseBuffer += decoder.decode(value, { stream: true });
            if (sseBuffer.includes('user_logged_in')) break;
        }
        ac.abort();

        assert.ok(sseBuffer.includes('event: db_update'));
        assert.ok(sseBuffer.includes('0905111222'));

        // Verify phone-feed endpoint returns the recent login phone number
        const feedRes = await fetch(`${baseUrl}/api/admin/phone-feed`, {
            headers: { 'X-Admin-Key': adminKey }
        });
        assert.equal(feedRes.status, 200);
        const feedJson = await feedRes.json();
        assert.ok(feedJson.rows.some(r => r.phone === '0905111222' && r.kind === 'user'));

        // Verify visit row was updated immediately with user_phone
        const visitsRes = await fetch(`${baseUrl}/api/admin/visits`, {
            headers: { 'X-Admin-Key': adminKey }
        });
        const visitsJson = await visitsRes.json();
        assert.equal(visitsJson.rows[0].user_phone, '0905111222');
    });
});
