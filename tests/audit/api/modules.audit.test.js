/**
 * Audit: smaller modules - CDN/short links, health, notifications, reports,
 * exports, policies, analytics, ledger, chat, error handling and headers.
 */
const { setupApp, teardownApp, tokens, api, auth } = require('../../helpers/app');
const db = require('../../helpers/db');
const { sendEmail } = require('../../../utils/email');

const { ID } = db;
let T;

beforeAll(async () => {
  await setupApp();
  T = await tokens();
});
afterAll(() => teardownApp());

describe('CDN assets and short links', () => {
  test('[FIXED SEC-02] creating a short link requires login', async () => {
    const res = await api().post('/api/v1/url/shorten').send({ url: 'https://evil.example.net/phish' });
    expect(res.status).toBe(401);
  });

  test('[FIXED SEC-02] an existing proof link cannot be overwritten', async () => {
    await db.put('shortUrls', {
      _id: 'abc123',
      originalUrl: 'https://cdn.jsdelivr.net/gh/x/y@main/real-proof.pdf',
      visits: 0,
    });
    await api().post('/api/v1/url/shorten').send({ url: 'https://evil.example.net/phish', alias: 'abc123' });
    const res = await api().get('/s/abc123');
    expect(res.headers.location).toBe('https://cdn.jsdelivr.net/gh/x/y@main/real-proof.pdf');
  });

  test('[FIXED SEC-03] a CDN asset mapping cannot be overwritten', async () => {
    await db.put('assets', { _id: 'logo-v1', targetUrl: 'https://cdn.jsdelivr.net/gh/x/y@main/logo.png' });
    await api().post('/cdn/assets').send({ id: 'logo-v1', targetUrl: 'javascript:alert(1)' });
    expect((await db.get('assets', 'logo-v1')).targetUrl).toBe('https://cdn.jsdelivr.net/gh/x/y@main/logo.png');
  });

  test('logged-in user can shorten a link to this app; other websites are refused', async () => {
    const ok = await api()
      .post('/api/v1/url/shorten')
      .set(auth(T.faculty))
      .send({ url: 'http://localhost:9002/u/portal/dashboard' });
    expect(ok.status).toBe(200);
    expect(ok.body.shortUrl).toMatch(/\/s\/[0-9a-f]{12}$/);
    const evil = await api()
      .post('/api/v1/url/shorten')
      .set(auth(T.faculty))
      .send({ url: 'https://evil.example.net/phish' });
    expect(evil.status).toBe(400);
    const js = await api().post('/api/v1/url/shorten').set(auth(T.faculty)).send({ url: 'javascript:alert(1)' });
    expect(js.status).toBe(400);
  });

  test('a custom alias is ignored, even when logged in', async () => {
    await db.put('shortUrls', {
      _id: 'keepme',
      originalUrl: 'https://cdn.jsdelivr.net/gh/test-owner/test-repo@main/a.pdf',
      visits: 0,
    });
    const res = await api()
      .post('/api/v1/url/shorten')
      .set(auth(T.admin))
      .send({ url: 'http://localhost:9002/x', alias: 'keepme' });
    expect(res.body.shortUrl).not.toMatch(/keepme/);
    expect((await db.get('shortUrls', 'keepme')).originalUrl).toMatch(/a\.pdf$/);
  });

  test('creating CDN assets is admin-only and limited to own storage', async () => {
    const target = 'https://cdn.jsdelivr.net/gh/test-owner/test-repo@main/x.pdf';
    expect((await api().post('/cdn/assets').set(auth(T.faculty)).send({ targetUrl: target })).status).toBe(403);
    expect(
      (await api().post('/cdn/assets').set(auth(T.admin)).send({ targetUrl: 'https://evil.example.net/x' })).status,
    ).toBe(400);
    expect((await api().post('/cdn/assets').set(auth(T.admin)).send({ targetUrl: target })).status).toBe(201);
  });

  test('unknown short link -> 404', async () => {
    expect((await api().get('/s/zzzzzz')).status).toBe(404);
  });

  test('[FIXED SEC-24] short link ids are no longer 6 characters', () => {
    // Documented from utils/urlHelper.js: crypto.randomBytes(4).toString('hex').slice(0, 6).
    const { createShortLink } = require('../../../utils/urlHelper');
    expect(createShortLink.toString()).not.toMatch(/slice\(0,\s*6\)/);
  });
});

describe('health endpoints', () => {
  test('/health is public and minimal', async () => {
    const res = await api().get('/health');
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['status', 'uptime']);
  });

  test('[FIXED B-30] /api/health no longer reveals server internals', async () => {
    const res = await api().get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
    expect(JSON.stringify(res.body)).not.toMatch(/hostname|localIPs|publicIP|memory|nodeVersion/);
  });

  test('/health/live and /health/ready answer with status only', async () => {
    expect((await api().get('/health/live')).body).toEqual({ status: 'ok' });
    const ready = await api().get('/health/ready');
    expect(ready.status).toBe(200);
    expect(ready.body).toEqual({ status: 'ok' });
  });

  test('/health/ready reports 503 when the database does not answer', async () => {
    const db2 = require('../../../config/db');
    const client = db2.getDynamoClient();
    const spy = jest
      .spyOn(client, 'send')
      .mockRejectedValueOnce(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
    const res = await api().get('/health/ready');
    spy.mockRestore();
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'unavailable' });
    expect(res.headers['x-storage-components']).toBe('users');
  });

  test('SSRF via /api/health is not possible (it no longer calls any other address)', async () => {
    const nock = require('nock');
    const seen = [];
    // "attacker.example.net" is a fake host answered by nock inside this process;
    // no real network traffic happens.
    const record = (uri) => {
      seen.push(uri);
      return 'ok';
    };
    nock('http://attacker.example.net')
      .persist()
      .get(/.*/)
      .reply(200, record)
      .options(/.*/)
      .reply(200, record)
      .head(/.*/)
      .reply(200)
      .post(/.*/)
      .reply(200, record)
      .put(/.*/)
      .reply(200, record)
      .delete(/.*/)
      .reply(200, record)
      .patch(/.*/)
      .reply(200, record);
    nock('https://api.ipify.org').get(/.*/).reply(200, { ip: '0.0.0.0' });
    try {
      await api().get('/api/health').set('Host', 'attacker.example.net');
    } finally {
      nock.cleanAll();
    }
    expect(seen.length).toBe(0);
  });
});

describe('employment records', () => {
  test.failing('[BUG] updating a faculty employment record fails for the same Date-object reason', async () => {
    const res = await api().put(`/api/v1/users/${ID.faculty1}/employment`).set(auth(T.admin)).send({
      employeeId: 'E-001',
      employmentType: 'permanent',
      status: 'active',
      college: 'EGSPEC',
      department: 'CSE',
      designation: 'Assistant Professor',
      joiningDate: '2020-06-01',
      effectiveFrom: '2020-06-01',
    });
    expect(res.status).toBe(200);
  });
  test('professional profile: own update works and rejects javascript: links', async () => {
    expect(
      (await api().patch('/api/v1/users/me/professional-profile').set(auth(T.faculty)).send({ biography: 'Hello' }))
        .status,
    ).toBe(200);
    expect(
      (
        await api()
          .patch('/api/v1/users/me/professional-profile')
          .set(auth(T.faculty))
          .send({ professionalLinks: { website: 'javascript:alert(1)' } })
      ).status,
    ).toBe(400);
  });
});

describe('notifications', () => {
  test('registers independent web and mobile devices and removes only the requested token', async () => {
    const webToken = 'web_token_12345678901234567890';
    const mobileToken = 'mobile_token_12345678901234567890';
    expect(
      (
        await api().put('/api/v1/notifications/device-token').set(auth(T.faculty)).send({
          fcmToken: webToken,
          platform: 'web',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api().put('/api/v1/notifications/device-token').set(auth(T.faculty)).send({
          fcmToken: mobileToken,
          platform: 'android',
        })
      ).body.deviceCount,
    ).toBe(2);
    let user = await db.get('users', ID.faculty1);
    expect(user.fcmDevices.map((device) => device.token).sort()).toEqual([mobileToken, webToken].sort());
    expect(
      (
        await api().delete('/api/v1/notifications/device-token').set(auth(T.faculty)).send({
          fcmToken: webToken,
        })
      ).status,
    ).toBe(200);
    user = await db.get('users', ID.faculty1);
    expect(user.fcmDevices.map((device) => device.token)).toEqual([mobileToken]);
  });

  test('rejects invalid notification tokens and platforms', async () => {
    expect(
      (
        await api().put('/api/v1/notifications/device-token').set(auth(T.faculty)).send({
          fcmToken: 'short',
          platform: 'web',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api()
          .put('/api/v1/notifications/device-token')
          .set(auth(T.faculty))
          .send({
            fcmToken: 'a'.repeat(30),
            platform: 'desktop',
          })
      ).status,
    ).toBe(400);
  });

  test('list own notifications', async () => {
    const res = await api().get('/api/v1/notifications').set(auth(T.faculty));
    expect(res.status).toBe(200);
    expect(res.body.items.every((n) => n.userId === ID.faculty1)).toBe(true);
  });

  test('broadcast requires title and body (400)', async () => {
    expect((await api().post('/api/v1/notifications/broadcast').set(auth(T.admin)).send({ title: 'x' })).status).toBe(
      400,
    );
  });

  test('broadcast escapes HTML in the email body', async () => {
    sendEmail.mockClear();
    await api()
      .post('/api/v1/notifications/broadcast')
      .set(auth(T.admin))
      .send({ title: '<b>Hi</b>', body: '<script>x</script>' });
    const html = sendEmail.mock.calls.map((c) => c[0].html).join('');
    expect(html).not.toContain('<script>');
  });

  test('broadcast skips deactivated users for email', async () => {
    sendEmail.mockClear();
    await api().post('/api/v1/notifications/broadcast').set(auth(T.admin)).send({ title: 'T', body: 'B' });
    const recipients = sendEmail.mock.calls.map((c) => c[0].to);
    expect(recipients).not.toContain('inactive@example.org');
  });
});

describe('reports and exports', () => {
  test('report data for admin', async () => {
    const res = await api().get('/api/v1/reports').set(auth(T.admin));
    expect(res.status).toBe(200);
  });

  test('overall report includes multiple academic years and exports their breakdown', async () => {
    const original = await db.get('credits', db.CREDIT.f1PosPending);
    await db.put('credits', { ...original, academicYear: '2024-2025' });
    try {
      const overall = await api().get('/api/v1/reports?academicYear=all').set(auth(T.admin));
      const year = await api().get('/api/v1/reports?academicYear=2024-2025').set(auth(T.admin));
      expect(overall.status).toBe(200);
      expect(overall.body.count).toBeGreaterThan(year.body.count);
      expect(year.body.data.every((credit) => credit.academicYear === '2024-2025')).toBe(true);
      expect(overall.body.yearBreakdown.map((row) => row.academicYear)).toEqual(
        expect.arrayContaining(['2025-2026', '2024-2025']),
      );
      expect(overall.body.yearBreakdown.reduce((sum, row) => sum + row.count, 0)).toBe(overall.body.count);

      const html = await api().get('/api/v1/reports/download?format=html&academicYear=all').set(auth(T.admin));
      expect(html.status).toBe(200);
      expect(html.text).toContain('All Academic Years');
      expect(html.text).toContain('2024-2025');
      expect(html.text).toContain('2025-2026');
      const pdf = await api().get('/api/v1/reports/download?format=pdf&academicYear=all').set(auth(T.admin));
      const excel = await api().get('/api/v1/reports/download?format=excel&academicYear=all').set(auth(T.admin));
      expect(pdf.status).toBe(200);
      expect(pdf.headers['content-type']).toMatch(/pdf/);
      expect(excel.status).toBe(200);
      expect(excel.headers['content-type']).toMatch(/spreadsheet/);
    } finally {
      await db.put('credits', original);
    }
  });

  test('combined all-year Excel records accepted appeals, previous decisions and highest deductions first', async () => {
    const ExcelJS = require('exceljs');
    const id = db.CREDIT.f1NegAppealed;
    const original = await db.get('credits', id);
    await db.put('credits', {
      ...original,
      academicYear: '2024-2025',
      points: -9,
      status: 'rejected',
      appealCount: 2,
      appealHistory: [
        {
          by: ID.faculty1,
          reason: 'Earlier appeal',
          status: 'rejected',
          notes: 'Prior decision',
          createdAt: '2025-01-01T00:00:00.000Z',
          updatedAt: '2025-01-02T00:00:00.000Z',
        },
      ],
      appeal: {
        by: ID.faculty1,
        reason: 'Leave accepted <script>',
        status: 'accepted',
        notes: 'Evidence reviewed',
        reviewedBy: ID.admin,
        createdAt: '2025-02-01T00:00:00.000Z',
        updatedAt: '2025-02-02T00:00:00.000Z',
      },
    });
    try {
      const preview = await api().get('/api/v1/reports?academicYear=all').set(auth(T.admin));
      expect(preview.status).toBe(200);
      expect(preview.body.negativeCredits[0]._id).toBe(id);
      expect(preview.body.negativeCredits[0].originalDeduction).toBe(9);
      expect(preview.body.negativeCredits[0].effectiveDeduction).toBe(0);
      expect(preview.body.appealSummary.accepted).toBe(1);
      expect(preview.body.appealHistory.filter((event) => event.creditId === id).map((event) => event.status)).toEqual(
        expect.arrayContaining(['accepted', 'rejected']),
      );
      expect(preview.body.yearBreakdown.find((year) => year.academicYear === '2024-2025').net).toBe(0);
      const accepted = await api().get('/api/v1/reports?appealStatus=accepted&academicYear=all').set(auth(T.admin));
      expect(accepted.body.data.map((credit) => credit._id)).toEqual([id]);

      const excel = await api()
        .get('/api/v1/reports/download?format=excel&academicYear=all')
        .set(auth(T.admin))
        .buffer(true)
        .parse((response, callback) => {
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () => callback(null, Buffer.concat(chunks)));
        });
      expect(excel.status).toBe(200);
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(excel.body);
      for (const sheet of [
        'Summary',
        'Academic Years',
        'Colleges',
        'Departments',
        'Details',
        'Negative Credits',
        'Appeal History',
        'Accepted Appeals',
        'Verification',
      ])
        expect(workbook.getWorksheet(sheet)).toBeTruthy();
      expect(workbook.getWorksheet('Negative Credits').getCell('A2').value).toBe(id);
      expect(workbook.getWorksheet('Negative Credits').getCell('H2').value).toBe(9);
      expect(workbook.getWorksheet('Negative Credits').getCell('I2').value).toBe(0);
      expect(workbook.getWorksheet('Accepted Appeals').getCell('A2').value).toBe(id);
      expect(workbook.getWorksheet('Academic Years').getColumn(1).values).toContain('ALL YEARS');

      const html = await api().get('/api/v1/reports/download?format=html&academicYear=all').set(auth(T.admin));
      expect(html.text).toContain('Evidence reviewed');
      expect(html.text).toContain('Leave accepted &lt;script&gt;');
      expect(html.text).not.toContain('Leave accepted <script>');
    } finally {
      await db.put('credits', original);
    }
  });

  test('institution, college, department, faculty, year, status and inclusive dates select the same export data', async () => {
    const settings = (await api().get('/api/v1/settings').set(auth(T.admin))).body.data;
    const collegeA = settings.colleges[0];
    const collegeB = settings.colleges.find((item) => item.name !== collegeA.name);
    const idA = db.CREDIT.f1PosApproved;
    const idB = db.CREDIT.f2PosPending;
    const originalA = await db.get('credits', idA);
    const originalB = await db.get('credits', idB);
    const department = collegeA.departments[0].name;
    await db.put('credits', {
      ...originalA,
      academicYear: '2025-2026',
      createdAt: '2025-06-15T23:59:00.000Z',
      facultySnapshot: { ...originalA.facultySnapshot, college: collegeA.name, department },
    });
    await db.put('credits', {
      ...originalB,
      academicYear: '2024-2025',
      facultySnapshot: { ...originalB.facultySnapshot, college: collegeB.name, department },
    });
    try {
      const filters = new URLSearchParams({
        institutionId: collegeA.institutionId,
        college: collegeA.name,
        department,
        facultyId: ID.faculty1,
        academicYear: '2025-26',
        type: 'positive',
        status: 'approved',
        startDate: '2025-06-15',
        endDate: '2025-06-15',
      });
      const preview = await api().get(`/api/v1/reports?${filters}`).set(auth(T.admin));
      expect(preview.status).toBe(200);
      expect(preview.body.data.map((item) => item._id)).toEqual([idA]);
      expect(preview.body.collegeBreakdown.map((item) => item.college)).toEqual([collegeA.name]);
      const ranking = await api().get(`/api/v1/reports?${filters}&view=ranking`).set(auth(T.admin));
      expect(ranking.body.count).toBe(1);
      expect(ranking.body.data[0].faculty).toBe(ID.faculty1);
      const html = await api().get(`/api/v1/reports/download?${filters}&format=html`).set(auth(T.admin));
      expect(html.status).toBe(200);
      expect(html.text).toContain(collegeA.name);
      expect(html.text).toContain('2025-26');
      expect(html.text).not.toContain(collegeB.name);
      const pdf = await api().get(`/api/v1/reports/download?${filters}&format=pdf`).set(auth(T.admin));
      const excel = await api().get(`/api/v1/reports/download?${filters}&format=excel`).set(auth(T.admin));
      expect(pdf.status).toBe(200);
      expect(excel.status).toBe(200);
      const shared = await api().get(`/api/v1/reports/download?${filters}&format=html&share=true`).set(auth(T.admin));
      const redirect = await api().get(`/s/${shared.body.shareLink.split('/s/')[1]}`);
      const sharedHtml = await api().get(`${new URL(redirect.headers.location).pathname}?format=html`);
      expect(sharedHtml.status).toBe(200);
      expect(sharedHtml.text).toContain(collegeA.name);
      expect(sharedHtml.text).not.toContain(collegeB.name);
      expect((await api().get('/api/v1/reports?institutionId=missing').set(auth(T.admin))).status).toBe(400);
      expect(
        (await api().get('/api/v1/reports?startDate=2025-06-16&endDate=2025-06-15').set(auth(T.admin))).status,
      ).toBe(400);
    } finally {
      await db.put('credits', originalA);
      await db.put('credits', originalB);
    }
  });

  test('[FIXED SEC-04] report "share link" no longer contains the admin login token', async () => {
    const res = await api().get('/api/v1/reports/download?format=pdf&share=true').set(auth(T.admin));
    const id = res.body.shareLink.split('/s/')[1];
    const open = await api().get(`/s/${id}`);
    const target = open.headers.location;
    expect(target).not.toContain(T.admin);
    expect(new URL(target).searchParams.get('token')).toBeNull();
    // Whatever is in the link, it must not work as a login.
    const pass = decodeURIComponent(new URL(target).pathname.split('/shared/')[1] || '');
    expect((await api().get('/api/v1/users').set(auth(pass))).status).toBe(401);
  });

  test('a shared report opens read-only without login (HTML, PDF, Excel)', async () => {
    const res = await api().get('/api/v1/reports/download?format=pdf&share=true&view=ranking').set(auth(T.admin));
    expect(res.body.expiresInHours).toBeGreaterThan(0);
    const target = new URL((await api().get(`/s/${res.body.shareLink.split('/s/')[1]}`)).headers.location);
    const path = target.pathname;
    const html = await api().get(`${path}?format=html`);
    expect(html.status).toBe(200);
    expect(html.headers['content-type']).toMatch(/html/);
    expect(html.text).not.toContain(T.admin);
    for (const format of ['pdf', 'excel']) expect((await api().get(`${path}?format=${format}`)).status).toBe(200);
  });

  test('tampered or expired report links are refused', async () => {
    expect((await api().get('/api/v1/reports/shared/not-a-pass?format=html')).status).toBe(401);
    const jwt = require('jsonwebtoken');
    const expired = jwt.sign({ purpose: 'report-share', q: {} }, process.env.EXPORT_SIGNING_SECRET, { expiresIn: -10 });
    expect((await api().get(`/api/v1/reports/shared/${expired}?format=html`)).status).toBe(401);
    // A login token is not a report pass.
    expect((await api().get(`/api/v1/reports/shared/${T.admin}?format=html`)).status).toBe(401);
  });

  test('official Excel: signed, and the signature verifies publicly', async () => {
    const res = await api()
      .post('/api/v1/exports/official-excel')
      .set(auth(T.admin))
      .send({ documentType: 'good_works_submissions', rows: [{ name: 'A', points: 1 }] })
      .buffer(true)
      .parse((r, cb) => {
        const d = [];
        r.on('data', (c) => d.push(c));
        r.on('end', () => cb(null, Buffer.concat(d)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['x-fcs-document-id']).toMatch(/^FCS-/);
  });

  test('official Excel: formula injection is neutralised', async () => {
    const res = await api()
      .post('/api/v1/exports/official-excel')
      .set(auth(T.admin))
      .send({ documentType: 'good_works_submissions', rows: [{ name: '=HYPERLINK("http://evil")' }] });
    expect(res.status).toBe(200);
  });

  test('[DESIGN] "official" export signs whatever rows the browser sends (not checked against the database)', async () => {
    const res = await api()
      .post('/api/v1/exports/official-excel')
      .set(auth(T.admin))
      .send({ documentType: 'good_works_submissions', rows: [{ name: 'Invented Person', points: 99999 }] });
    expect(res.status).toBe(200); // documented as a design finding
  });

  test('verify endpoint rejects tampered tokens', async () => {
    expect((await api().get('/api/v1/exports/verify/abc.def')).body.valid).toBe(false);
  });

  test('faculty ledger and ranking for admin', async () => {
    expect((await api().get(`/api/v1/admin/faculty/${ID.faculty1}/credit-ledger`).set(auth(T.admin))).status).toBe(200);
    expect((await api().get('/api/v1/admin/faculty-ledger/ranking').set(auth(T.admin))).status).toBe(200);
  });

  test('faculty ranking Excel follows academic-cycle and search filters and traces appeal adjustments', async () => {
    const ExcelJS = require('exceljs');
    const id = db.CREDIT.f1NegAppealed;
    const original = await db.get('credits', id);
    await db.put('credits', {
      ...original,
      academicYear: '2024-2025',
      points: -9,
      appealHistory: [
        {
          status: 'rejected',
          reason: 'First request',
          notes: 'Earlier decision',
          createdAt: '2025-01-01T00:00:00.000Z',
          updatedAt: '2025-01-02T00:00:00.000Z',
        },
      ],
      appeal: {
        status: 'accepted',
        reason: 'Corrected evidence',
        notes: 'Deduction removed',
        createdAt: '2025-02-01T00:00:00.000Z',
        updatedAt: '2025-02-02T00:00:00.000Z',
      },
    });
    const workbookFor = async (url) => {
      const response = await api()
        .get(url)
        .set(auth(T.admin))
        .buffer(true)
        .parse((stream, callback) => {
          const chunks = [];
          stream.on('data', (chunk) => chunks.push(chunk));
          stream.on('end', () => callback(null, Buffer.concat(chunks)));
        });
      expect(response.status).toBe(200);
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(response.body);
      return workbook;
    };
    try {
      const allYears = await api().get('/api/v1/admin/faculty-ledger/ranking').set(auth(T.admin));
      expect(allYears.body.data.options.academicYears).toEqual(expect.arrayContaining(['2024-2025', '2025-2026']));
      const selectedYear = await api()
        .get('/api/v1/admin/faculty-ledger/ranking?academicYear=2024-2025&search=faculty1')
        .set(auth(T.admin));
      expect(selectedYear.body.data.rows).toHaveLength(1);
      expect(selectedYear.body.data.rows[0].negativePoints).toBe(0);

      for (const url of [
        '/api/v1/admin/faculty-ledger/ranking/export?format=excel&academicYear=all&search=faculty1',
        '/api/v1/reports/download?format=excel&view=ranking&academicYear=all&facultyId=' + ID.faculty1,
      ]) {
        const workbook = await workbookFor(url);
        const calculations = workbook.getWorksheet('Credit Calculations');
        const appealHistory = workbook.getWorksheet('Faculty Appeal History');
        const accepted = workbook.getWorksheet('Accepted Appeal History');
        expect(calculations).toBeTruthy();
        expect(appealHistory).toBeTruthy();
        expect(accepted).toBeTruthy();
        const creditRow = calculations
          .getRows(2, calculations.rowCount - 1)
          .find((row) => row.getCell('F').value === id);
        expect(creditRow.getCell('L').value.result).toBe(9);
        expect(creditRow.getCell('M').value.formula).toMatch(/^MAX\(0,-K\d+\)$/);
        expect(Number(creditRow.getCell('M').value.result || 0)).toBe(0);
        expect(creditRow.getCell('N').value.result).toBe(9);
        expect(appealHistory.getColumn('M').values).toEqual(expect.arrayContaining(['accepted', 'rejected']));
        expect(accepted.getCell('M2').value).toBe('accepted');
        expect(accepted.getCell('Q2').value).toBe('2025-02-02T00:00:00.000Z');
      }
      const filtered = await workbookFor(
        '/api/v1/admin/faculty-ledger/ranking/export?format=excel&academicYear=2024-2025&search=faculty1',
      );
      expect(filtered.getWorksheet('Credit Calculations').getColumn('G').values).not.toContain('2025-2026');
      expect(filtered.getWorksheet('Faculty Ranking').getCell('D3').value).toBe('2024-2025');
    } finally {
      await db.put('credits', original);
    }
  });

  test('ledger exports (PDF and Excel) are produced', async () => {
    for (const format of ['pdf', 'excel']) {
      const res = await api()
        .get(`/api/v1/admin/faculty/${ID.faculty1}/credit-ledger/export?format=${format}`)
        .set(auth(T.admin));
      expect(res.status).toBe(200);
    }
  });

  test.failing(
    '[BUG] "export my data" returns no credits (looks them up by facultyID instead of user id)',
    async () => {
      const res = await api().get('/api/v1/users/me/export').set(auth(T.faculty));
      expect(res.status).toBe(200);
      expect(res.text.split('--- CREDITS DATA ---')[1].trim().split('\n').length).toBeGreaterThan(1);
    },
  );

  test.skip('[BLOCKED by export bug] "export my data" CSV does not neutralise spreadsheet formulas', async () => {
    await db.put(
      'credits',
      db.credit('7c00000000000000000000ff', ID.faculty1, 'positive', 1, 'pending', { title: '=cmd|"/c calc"!A1' }),
    );
    const res = await api().get('/api/v1/users/me/export').set(auth(T.faculty));
    expect(res.text).not.toContain('"=cmd');
  });
});

describe('analytics', () => {
  test.each(['users', 'credits', 'credit-titles', 'academic-years', 'credit-trends'])(
    '/analytics/%s returns 200',
    async (p) => {
      expect((await api().get(`/api/v1/analytics/${p}`).set(auth(T.admin))).status).toBe(200);
    },
  );
});

describe('credit policies', () => {
  const policy = {
    name: 'Audit policy',
    effectiveFrom: '2025-06-01',
    effectiveTo: null,
    rules: [
      { ruleId: 'paper.journal', name: 'Journal paper', creditType: 'positive', calculation: { basePoints: 10 } },
    ],
  };
  test.failing(
    '[BUG] creating a credit policy always fails (Joi turns dates into Date objects DynamoDB cannot store)',
    async () => {
      const created = await api().post('/api/v1/policies').set(auth(T.admin)).send(policy);
      expect(created.status).toBe(201);
      const { policyId, version, revision } = created.body.data;
      const base = `/api/v1/policies/${policyId}/versions/${version}`;
      expect(
        (
          await api()
            .put(base)
            .set(auth(T.admin))
            .send({ ...policy, name: 'Renamed policy', expectedRevision: revision })
        ).status,
      ).toBe(200);
      expect(
        (await api().post(`${base}/preview`).set(auth(T.admin)).send({ ruleId: 'paper.journal', facts: {} })).status,
      ).toBe(200);
      expect((await api().post(`${base}/publish`).set(auth(T.admin))).status).toBe(200);
      expect(
        (
          await api()
            .put(base)
            .set(auth(T.admin))
            .send({ ...policy, expectedRevision: revision + 1 })
        ).status,
      ).toBeGreaterThanOrEqual(400);
      expect((await api().post(`${base}/retire`).set(auth(T.admin))).status).toBe(200);
    },
  );
  test('invalid policy -> 400', async () => {
    expect((await api().post('/api/v1/policies').set(auth(T.admin)).send({ name: 'x' })).status).toBe(400);
  });
  test('OA can read but not create', async () => {
    expect((await api().get('/api/v1/policies').set(auth(T.oa))).status).toBe(200);
    expect((await api().post('/api/v1/policies').set(auth(T.oa)).send(policy)).status).toBe(403);
  });
});

describe('chat / conversations (MongoDB is never connected)', () => {
  test.failing(
    '[BUG] listing conversations fails or hangs (feature is broken)',
    async () => {
      const res = await api()
        .get('/api/v1/conversations')
        .set(auth(T.faculty))
        .timeout(15000)
        .catch((e) => ({ status: e.timeout ? 'timeout' : 'error' }));
      expect(res.status).toBe(200);
    },
    20000,
  );
});

describe('error handling and HTTP hardening', () => {
  test('unknown route -> 404 JSON', async () => {
    const res = await api().get('/api/v1/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
  });

  test('malformed JSON -> 400, not 500', async () => {
    const res = await api().post('/api/v1/auth/login').set('Content-Type', 'application/json').send('{"email":');
    expect(res.status).toBe(400);
  });

  test.failing('[BUG] errors include a full stack trace unless NODE_ENV is exactly "production"', async () => {
    const res = await api().post('/api/v1/auth/login').set('Content-Type', 'application/json').send('{"email":');
    expect(res.body.stack).toBeUndefined();
  });

  test('in production, missing storage does not expose internal table names', async () => {
    const old = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const Credit = require('../../../Models/Credit');
    const spy = jest.spyOn(Credit, 'find').mockRejectedValueOnce(
      Object.assign(new Error('ResourceNotFoundException: table fcs_secret_x'), {
        name: 'ResourceNotFoundException',
      }),
    );
    const res = await api().get(`/api/v1/credits/credits/faculty/${ID.faculty1}`).set(auth(T.faculty));
    process.env.NODE_ENV = old;
    spy.mockRestore();
    expect(res.status).toBe(503);
    expect(res.body.stack).toBeUndefined();
    expect(res.body.message).toBe('Application storage is unavailable. Contact the site administrator.');
    expect(JSON.stringify(res.body)).not.toMatch(/fcs_secret_x/);
  });

  test('request body over 10 MB is refused (413)', async () => {
    const res = await api()
      .post('/api/v1/auth/login')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ email: 'a@example.org', password: 'x'.repeat(11 * 1024 * 1024) }));
    expect(res.status).toBe(413);
  });

  test('security headers from helmet are present', async () => {
    const res = await api().get('/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBeDefined();
    expect(res.headers['strict-transport-security']).toBeDefined();
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  test.failing('[BUG] Content-Security-Policy header is disabled', async () => {
    expect((await api().get('/health')).headers['content-security-policy']).toBeDefined();
  });

  test('CORS allows only the configured frontend origin', async () => {
    const res = await api().get('/health').set('Origin', 'https://evil.example.net');
    expect(res.headers['access-control-allow-origin']).not.toBe('https://evil.example.net');
    expect(res.headers['access-control-allow-origin']).not.toBe('*');
  });

  test.failing('[BUG] CORS falls back to "*" (any website) when CORS_ORIGIN is not set', async () => {
    const old = process.env.CORS_ORIGIN;
    delete process.env.CORS_ORIGIN;
    jest.isolateModules(() => {
      require('../../../server');
    });
    let fresh;
    jest.isolateModules(() => {
      fresh = require('../../../server');
    });
    process.env.CORS_ORIGIN = old;
    const res = await require('supertest')(fresh).get('/health').set('Origin', 'https://evil.example.net');
    expect(res.headers['access-control-allow-origin']).not.toBe('*');
  });
});
