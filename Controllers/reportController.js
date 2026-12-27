const jwt = require('jsonwebtoken');
const Credit = require('../Models/Credit');
const User = require('../Models/User');
const { getSettings } = require('../domain/applicationSettings');
const { createExcelReport, createPdfReport, createHtmlReport } = require('../utils/reportUtils');
const { createShortLink } = require('../utils/urlHelper');
const { createExportVerification } = require('../utils/exportVerification');
const { creditImpact } = require('../domain/creditAccounting');

const RANKING_FIELDS = new Set(['total', 'positive', 'negative', 'count']);
const yearKey = (value) =>
  String(value || '')
    .trim()
    .replace(/^(\d{4})-(\d{2})$/, (match, start, end) =>
      String(Number(start) + 1).slice(-2) === end ? `${start}-${Number(start) + 1}` : match,
    );

// academicYear is "all", one year, or a comma-separated list ("2025-26,2026-27").
function selectedYears(value) {
  const years = String(value || '')
    .split(',')
    .map(yearKey)
    .filter((year) => year && year !== 'all');
  return years.length ? [...new Set(years)].sort().reverse() : null;
}

// The app writes years as "2025-26"; filters compare the long form.
const yearLabelOf = (year) => year.replace(/^(\d{4})-\d{2}(\d{2})$/, '$1-$2');

function positiveInt(value, name, max) {
  if (value === undefined || value === '' || value === 'all') return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > max)
    throw Object.assign(new Error(`${name} must be a whole number between 0 and ${max}.`), { status: 400 });
  return number;
}

// Excel sheets and PDF sections an export can include. Summary is always included.
const EXPORT_SECTIONS = ['breakdowns', 'records', 'negatives', 'appeals', 'audit'];
function exportSections(value) {
  if (!value || value === 'all') return new Set(EXPORT_SECTIONS);
  if (value === 'none') return new Set();
  const sections = String(value)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const unknown = sections.filter((item) => !EXPORT_SECTIONS.includes(item));
  if (unknown.length) throw Object.assign(new Error(`Unknown export section: ${unknown.join(', ')}.`), { status: 400 });
  return new Set(sections);
}

function reportDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value)))
    throw Object.assign(new Error('Use a valid report date (YYYY-MM-DD).'), { status: 400 });
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value)
    throw Object.assign(new Error('Use a valid report date (YYYY-MM-DD).'), { status: 400 });
  return date;
}

async function loadReportCredits(query) {
  const filter = {};
  if (query.type && query.type !== 'all') filter.type = query.type;
  if (query.status && query.status !== 'all') filter.status = query.status;
  // Every stored record is reported, including soft-deleted ones (they stay in
  // the database with status "deleted"). Deleted records are listed but never
  // add to points or rankings — see countsTowardTotals.
  let credits = await Credit.find(filter);

  const institutionId = query.institutionId && query.institutionId !== 'all' ? String(query.institutionId) : '';
  const college = query.college && query.college !== 'all' ? String(query.college) : '';
  const department =
    query.department && query.department !== 'all'
      ? String(query.department)
      : query.level === 'department'
        ? String(query.id || '')
        : '';
  const facultyId = query.facultyId ? String(query.facultyId) : query.level === 'faculty' ? String(query.id || '') : '';
  let institutionName = '';
  let institutionColleges = null;
  if (institutionId) {
    const settings = await getSettings();
    const institution = settings.institutions.find((item) => item.id === institutionId);
    if (!institution) throw Object.assign(new Error('Selected institution was not found.'), { status: 400 });
    institutionName = institution.name;
    institutionColleges = new Set(
      settings.colleges.filter((item) => item.institutionId === institutionId).map((item) => item.name),
    );
    credits = credits.filter((credit) => institutionColleges.has(credit.facultySnapshot?.college));
  }
  if (college) credits = credits.filter((credit) => credit.facultySnapshot?.college === college);
  if (department) credits = credits.filter((credit) => credit.facultySnapshot?.department === department);
  if (facultyId) credits = credits.filter((credit) => String(credit.faculty) === facultyId);
  if (query.appealStatus && query.appealStatus !== 'all') {
    const selected = String(query.appealStatus).toLowerCase();
    if (!['any', 'none', 'pending', 'accepted', 'rejected', 'withdrawn'].includes(selected))
      throw Object.assign(new Error('Select a valid appeal status.'), { status: 400 });
    credits = credits.filter((credit) => {
      const hasAppeal = Boolean(credit.appeal || credit.appealHistory?.length);
      if (selected === 'any') return hasAppeal;
      if (selected === 'none') return !hasAppeal;
      return String(credit.appeal?.status || '').toLowerCase() === selected;
    });
  }
  const years = selectedYears(query.academicYear);
  if (years) credits = credits.filter((credit) => years.includes(yearKey(credit.academicYear)));

  const start = query.startDate ? reportDate(query.startDate) : null;
  const end = query.endDate ? reportDate(query.endDate) : null;
  if (start && end && start > end)
    throw Object.assign(new Error('Report start date must be before the end date.'), { status: 400 });
  if (start || end) {
    const endExclusive = end ? new Date(end.getTime() + 86400000) : null;
    credits = credits.filter((credit) => {
      const date = new Date(credit.createdAt);
      return !Number.isNaN(date.getTime()) && (!start || date >= start) && (!endExclusive || date < endExclusive);
    });
  }
  return { credits, institutionName, institutionColleges };
}

const countsTowardTotals = (credit) => credit.status !== 'deleted';
function impactOf(credit) {
  try {
    return creditImpact(credit);
  } catch {
    return { points: 0, reason: 'invalid_points' };
  }
}

function addToBreakdown(row, credit) {
  row.count += 1;
  if (!countsTowardTotals(credit)) {
    row.deleted += 1;
    return;
  }
  const points = impactOf(credit).points;
  row.net += points;
  if (credit.type === 'positive') row.positive += Math.abs(points);
  if (credit.type === 'negative') row.negative += Math.abs(points);
}

function emptyRankingRow(key, person) {
  return {
    faculty: key,
    facultyID: person.facultyID || 'N/A',
    name: person.name || 'Unknown',
    department: person.department || 'N/A',
    college: person.college || 'N/A',
    positive: 0, // approved positive points
    negative: 0, // effective deductions (accepted appeals and revoked credits count zero)
    total: 0, // net = positive - negative
    count: 0, // credits that changed the score
    records: 0, // every non-deleted credit in the filter, scoring or not
    pendingPositive: 0, // positive points still waiting for approval (not in the score)
    pendingAppeals: 0, // deductions under appeal (still in the score until decided)
    acceptedAppeals: 0,
  };
}

/**
 * Faculty ranking.
 * Score = approved positive points − effective deductions (see creditImpact).
 * Ties share a rank (1, 2, 2, 4) on the selected field. Within a tie the order is
 * higher net, then fewer deductions, then name, so the list is stable.
 * `roster` (optional) adds faculty with no credits in the filter, ranked at zero.
 */
function rankCredits(
  credits,
  { sortBy = 'total', order = 'desc', roster = null, minActivities = null, top = null } = {},
) {
  const facultyMap = new Map();
  for (const person of roster || []) {
    const key = String(person._id);
    facultyMap.set(key, emptyRankingRow(key, person));
  }
  for (const credit of credits.filter(countsTowardTotals)) {
    const key = String(credit.faculty || credit.facultySnapshot?.facultyID || 'unknown');
    if (!facultyMap.has(key)) facultyMap.set(key, emptyRankingRow(key, credit.facultySnapshot || {}));
    const row = facultyMap.get(key);
    const { points } = impactOf(credit);
    const type = String(credit.type || '').toLowerCase();
    if (type === 'positive') row.positive += Math.max(points, 0);
    if (type === 'negative') row.negative += Math.abs(Math.min(points, 0));
    if (type === 'positive' && credit.status === 'pending') row.pendingPositive += Math.abs(Number(credit.points) || 0);
    if (type === 'negative' && credit.appeal?.status === 'pending') row.pendingAppeals += 1;
    if (credit.appeal?.status === 'accepted') row.acceptedAppeals += 1;
    row.total += points;
    row.records += 1;
    if (points !== 0) row.count += 1;
  }

  const field = RANKING_FIELDS.has(sortBy) ? sortBy : 'total';
  const direction = order === 'asc' ? 1 : -1;
  let rows = [...facultyMap.values()];
  if (minActivities) rows = rows.filter((row) => row.count >= minActivities);
  rows.sort(
    (a, b) =>
      direction * (a[field] - b[field]) || b.total - a.total || a.negative - b.negative || a.name.localeCompare(b.name),
  );
  rows.forEach((row, index) => {
    row.rank = index > 0 && rows[index - 1][field] === row[field] ? rows[index - 1].rank : index + 1;
  });
  return top ? rows.filter((row) => row.rank <= top) : rows;
}

// Active faculty in the report scope, so faculty with no credits can be ranked at zero.
async function loadFacultyRoster(query, institutionColleges) {
  const users = await User.find({ role: 'faculty' });
  const college = query.college && query.college !== 'all' ? String(query.college) : '';
  const department = query.department && query.department !== 'all' ? String(query.department) : '';
  const facultyId = query.facultyId ? String(query.facultyId) : '';
  return users.filter(
    (user) =>
      user.isActive !== false &&
      (!institutionColleges || institutionColleges.has(user.college)) &&
      (!college || user.college === college) &&
      (!department || user.department === department) &&
      (!facultyId || String(user._id) === facultyId),
  );
}

async function buildRanking(query, credits, institutionColleges) {
  const roster = query.includeZero === 'true' ? await loadFacultyRoster(query, institutionColleges) : null;
  return rankCredits(credits, {
    sortBy: query.sortBy,
    order: query.order,
    roster,
    minActivities: positiveInt(query.minActivities, 'Minimum activities', 10000),
    top: positiveInt(query.top, 'Top', 10000),
  });
}

function rankingSummary(rows) {
  const scored = rows.filter((row) => row.count > 0);
  return {
    faculty: rows.length,
    withScore: scored.length,
    withoutCredits: rows.length - scored.length,
    positive: rows.reduce((sum, row) => sum + row.positive, 0),
    negative: rows.reduce((sum, row) => sum + row.negative, 0),
    net: rows.reduce((sum, row) => sum + row.total, 0),
    average: rows.length ? Number((rows.reduce((sum, row) => sum + row.total, 0) / rows.length).toFixed(2)) : 0,
    highest: rows.length ? Math.max(...rows.map((row) => row.total)) : 0,
    lowest: rows.length ? Math.min(...rows.map((row) => row.total)) : 0,
    pendingPositive: rows.reduce((sum, row) => sum + row.pendingPositive, 0),
    pendingAppeals: rows.reduce((sum, row) => sum + row.pendingAppeals, 0),
  };
}

function summarizeByAcademicYear(credits) {
  const years = new Map();
  for (const credit of credits) {
    const academicYear = credit.academicYear ? yearKey(credit.academicYear) : 'Unspecified';
    if (!years.has(academicYear))
      years.set(academicYear, { academicYear, count: 0, positive: 0, negative: 0, net: 0, deleted: 0 });
    addToBreakdown(years.get(academicYear), credit);
  }
  return [...years.values()].sort((a, b) => b.academicYear.localeCompare(a.academicYear));
}

function summarizeByCollege(credits) {
  const colleges = new Map();
  for (const credit of credits) {
    const college = credit.facultySnapshot?.college || 'Unspecified';
    if (!colleges.has(college))
      colleges.set(college, { college, count: 0, positive: 0, negative: 0, net: 0, deleted: 0 });
    addToBreakdown(colleges.get(college), credit);
  }
  return [...colleges.values()].sort((a, b) => b.count - a.count || a.college.localeCompare(b.college));
}

function summarizeByDepartment(credits) {
  const departments = new Map();
  for (const credit of credits) {
    const college = credit.facultySnapshot?.college || 'Unspecified';
    const department = credit.facultySnapshot?.department || 'Unspecified';
    const key = `${college}\u0000${department}`;
    if (!departments.has(key))
      departments.set(key, { college, department, count: 0, positive: 0, negative: 0, net: 0, deleted: 0 });
    addToBreakdown(departments.get(key), credit);
  }
  return [...departments.values()].sort(
    (a, b) => b.count - a.count || a.college.localeCompare(b.college) || a.department.localeCompare(b.department),
  );
}

function negativeAndAppealDetails(credits) {
  const negativeCredits = credits
    .filter((credit) => credit.type === 'negative')
    .map((credit) => {
      const impact = impactOf(credit);
      return {
        ...credit,
        originalDeduction: Math.abs(Number(credit.points) || 0),
        effectiveDeduction: Math.abs(Math.min(impact.points, 0)),
        effectivePoints: impact.points,
        impactReason: impact.reason,
      };
    })
    .sort(
      (a, b) =>
        b.originalDeduction - a.originalDeduction || String(b.createdAt || '').localeCompare(String(a.createdAt || '')),
    );

  const appealHistory = negativeCredits
    .flatMap((credit) => {
      const previous = Array.isArray(credit.appealHistory) ? credit.appealHistory : [];
      const entries = [
        ...previous.map((appeal, index) => ({ appeal, source: 'Previous', sequence: index + 1 })),
        ...(credit.appeal ? [{ appeal: credit.appeal, source: 'Current', sequence: previous.length + 1 }] : []),
      ];
      return entries.map(({ appeal, source, sequence }) => ({
        creditId: credit._id,
        facultyId: credit.facultySnapshot?.facultyID || credit.faculty || '',
        facultyName: credit.facultySnapshot?.name || '',
        college: credit.facultySnapshot?.college || '',
        department: credit.facultySnapshot?.department || '',
        academicYear: credit.academicYear || '',
        creditTitle: credit.title || '',
        originalDeduction: credit.originalDeduction,
        effectiveDeduction: credit.effectiveDeduction,
        creditStatus: credit.status || '',
        source,
        sequence,
        status: appeal.status || 'unknown',
        reason: appeal.reason || '',
        decisionNotes: appeal.notes || '',
        filedAt: appeal.createdAt || '',
        decidedAt: appeal.updatedAt || appeal.decidedAt || '',
        reviewedBy: appeal.reviewedBy || '',
        withdrawnAt: appeal.withdrawnAt || '',
        supersededAt: appeal.supersededAt || '',
        action: appeal.action || '',
        proofUrl: appeal.proofUrl || '',
      }));
    })
    .sort((a, b) => String(b.filedAt).localeCompare(String(a.filedAt)) || b.sequence - a.sequence);

  const appealSummary = {
    negativeRecords: negativeCredits.length,
    recordedDeduction: negativeCredits.reduce((sum, credit) => sum + credit.originalDeduction, 0),
    effectiveDeduction: negativeCredits.reduce((sum, credit) => sum + credit.effectiveDeduction, 0),
    appealedCredits: negativeCredits.filter((credit) => credit.appeal || credit.appealHistory?.length).length,
    events: appealHistory.length,
    accepted: appealHistory.filter((event) => event.status === 'accepted').length,
    rejected: appealHistory.filter((event) => event.status === 'rejected').length,
    pending: appealHistory.filter((event) => event.source === 'Current' && event.status === 'pending').length,
    withdrawn: appealHistory.filter((event) => event.status === 'withdrawn').length,
  };
  return { negativeCredits, appealHistory, appealSummary };
}

/**
 * Get Report Data (JSON)
 * Used to populate frontend tables with filters
 */
async function getReportData(req, res, next) {
  try {
    const { credits, institutionColleges } = await loadReportCredits(req.query);
    const yearBreakdown = summarizeByAcademicYear(credits);
    const collegeBreakdown = summarizeByCollege(credits);
    const departmentBreakdown = summarizeByDepartment(credits);
    const details = negativeAndAppealDetails(credits);
    const academicYears = selectedYears(req.query.academicYear);
    if (req.query.view === 'ranking') {
      const ranking = await buildRanking(req.query, credits, institutionColleges);
      return res.json({
        success: true,
        count: ranking.length,
        view: 'ranking',
        academicYear: academicYears ? academicYears.join(',') : 'all',
        academicYears: academicYears || [],
        rankingSummary: rankingSummary(ranking),
        yearBreakdown,
        collegeBreakdown,
        departmentBreakdown,
        ...details,
        data: ranking,
      });
    }

    // Default: Transactions view
    res.json({
      success: true,
      count: credits.length,
      view: 'transactions',
      academicYear: academicYears ? academicYears.join(',') : 'all',
      academicYears: academicYears || [],
      yearBreakdown,
      collegeBreakdown,
      departmentBreakdown,
      ...details,
      data: credits.map((credit) => ({
        ...credit,
        effectivePoints: impactOf(credit).points,
        impactReason: impactOf(credit).reason,
      })),
    });
  } catch (err) {
    next(err);
  }
}

// ---------------------------------------------------------------------------
// Report share passes (SEC-04).
// A share link used to contain the admin's own login token. It now carries a
// separate signed pass that only opens the one report (with the filters that
// were chosen), is read-only, expires, and is signed with EXPORT_SIGNING_SECRET
// (never the login secret), so it can never be used to log in.
// ---------------------------------------------------------------------------
const SHARE_PURPOSE = 'report-share';
const REPORT_QUERY_KEYS = [
  'level',
  'id',
  'institutionId',
  'college',
  'department',
  'facultyId',
  'academicYear',
  'startDate',
  'endDate',
  'type',
  'status',
  'appealStatus',
  'view',
  'sortBy',
  'order',
  'includeZero',
  'minActivities',
  'top',
  'sections',
];

function shareSecret() {
  const secret = process.env.EXPORT_SIGNING_SECRET;
  if (!secret || Buffer.byteLength(secret) < 32) {
    const error = new Error('Report sharing is not configured (EXPORT_SIGNING_SECRET must contain at least 32 bytes).');
    error.status = 503;
    throw error;
  }
  return secret;
}

function pickReportQuery(query) {
  return Object.fromEntries(
    REPORT_QUERY_KEYS.filter((k) => query[k] !== undefined && query[k] !== '').map((k) => [k, String(query[k])]),
  );
}

function createSharePass(query, user, hours) {
  return jwt.sign({ purpose: SHARE_PURPOSE, q: pickReportQuery(query), by: String(user?._id || '') }, shareSecret(), {
    expiresIn: `${hours}h`,
    algorithm: 'HS256',
  });
}

function readSharePass(pass) {
  const payload = jwt.verify(String(pass || ''), shareSecret(), { algorithms: ['HS256'] });
  if (payload.purpose !== SHARE_PURPOSE || !payload.q) throw new Error('Not a report share pass');
  return payload;
}

function sharedReportUrl(req, pass, format) {
  return `${req.protocol}://${req.get('host')}/api/v1/reports/shared/${encodeURIComponent(pass)}?format=${format}`;
}

/**
 * Download Report (PDF/Excel/HTML) for a logged-in user with report.export.
 * With share=true it returns a short link to a read-only shared copy instead.
 */
async function downloadReport(req, res, next) {
  try {
    const { format, share } = req.query;
    if (!['pdf', 'excel', 'html'].includes(format)) {
      return res.status(400).json({ success: false, message: 'Invalid format. Use pdf, excel or html.' });
    }
    if (share === 'true') {
      const hours = Math.min(720, Math.max(1, Number(process.env.REPORT_SHARE_TTL_HOURS) || 168));
      const pass = createSharePass(req.query, req.user, hours);
      const shortUrl = await createShortLink(sharedReportUrl(req, pass, 'html'));
      return res.json({ success: true, shareLink: shortUrl, expiresInHours: hours });
    }
    // HTML view buttons (PDF/Excel) use a short-lived pass instead of the login token.
    const buttonPass = format === 'html' ? createSharePass(req.query, req.user, 1) : null;
    return await sendReport(req, res, { ...pickReportQuery(req.query), format }, req.user?.name, buttonPass);
  } catch (err) {
    next(err);
  }
}

/**
 * Public, read-only view of a shared report: GET /api/v1/reports/shared/:pass?format=html|pdf|excel
 */
async function downloadSharedReport(req, res, next) {
  try {
    const format = req.query.format || 'html';
    if (!['pdf', 'excel', 'html'].includes(format)) {
      return res.status(400).json({ success: false, message: 'Invalid format. Use pdf, excel or html.' });
    }
    let payload;
    try {
      payload = readSharePass(req.params.pass);
    } catch (error) {
      if (error.status === 503) throw error;
      return res.status(401).json({ success: false, message: 'This report link is invalid or has expired.' });
    }
    return await sendReport(req, res, { ...payload.q, format }, 'Shared report link', req.params.pass);
  } catch (err) {
    next(err);
  }
}

async function sendReport(req, res, query, generatedBy, buttonPass) {
  {
    const {
      level,
      id,
      format,
      academicYear,
      startDate,
      endDate,
      type,
      status,
      appealStatus,
      view = 'transactions',
    } = query;
    const sections = exportSections(query.sections);
    const { credits, institutionName, institutionColleges } = await loadReportCredits(query);
    const years = selectedYears(academicYear);
    const yearLabel = years ? years.map(yearLabelOf).join(', ') : 'All Academic Years';
    const yearBreakdown = summarizeByAcademicYear(credits);
    const collegeBreakdown = summarizeByCollege(credits);
    const departmentBreakdown = summarizeByDepartment(credits);
    const details = negativeAndAppealDetails(credits);
    const data =
      view === 'ranking'
        ? await buildRanking(query, credits, institutionColleges)
        : credits.map((credit) => ({
            ...credit,
            effectivePoints: impactOf(credit).points,
            impactReason: impactOf(credit).reason,
          }));

    if (data.length === 0) {
      return res.status(404).json({ success: false, message: 'No data to report' });
    }

    const scope =
      [
        institutionName,
        query.college,
        query.department,
        query.facultyId ? credits[0]?.facultySnapshot?.name || query.facultyId : '',
      ]
        .filter((item) => item && item !== 'all')
        .join(' / ') ||
      id ||
      'All institutions';
    const filterDescription =
      [
        type && type !== 'all' ? `Type: ${type}` : '',
        status && status !== 'all' ? `Status: ${status}` : '',
        appealStatus && appealStatus !== 'all' ? `Appeal: ${appealStatus}` : '',
        startDate || endDate ? `Dates: ${startDate || 'earliest'} to ${endDate || 'latest'}` : '',
        view === 'ranking' && query.top ? `Top ${query.top} ranks` : '',
        view === 'ranking' && query.minActivities ? `At least ${query.minActivities} scoring activities` : '',
        view === 'ranking' && query.includeZero === 'true' ? 'Includes faculty with no credits' : '',
      ]
        .filter(Boolean)
        .join(' | ') ||
      'All credit types and statuses; effective points reflect appeal decisions and exclude deleted records';
    const metadata = {
      level: level || 'overall',
      title: `${(level || 'Overall').toUpperCase()} ${view === 'ranking' ? 'Faculty Ranking' : 'Credit Report'} - ${yearLabel}`,
      scope,
      filterDescription,
      sections,
      academicYear: yearLabel,
      ...(view === 'ranking' ? { rankingSummary: rankingSummary(data) } : {}),
      yearBreakdown,
      collegeBreakdown,
      departmentBreakdown,
      ...details,
      ...(view === 'ranking'
        ? {
            rankingCredits: (() => {
              const ranked = new Set(data.map((row) => String(row.faculty)));
              return credits.filter((credit) =>
                ranked.has(String(credit.faculty || credit.facultySnapshot?.facultyID || 'unknown')),
              );
            })(),
          }
        : {}),
      date: new Date().toLocaleString(),
      generatedBy: generatedBy || 'Administrative System',
    };

    const verificationTotals =
      view === 'ranking'
        ? {
            faculty: data.length,
            positive: data.reduce((sum, item) => sum + (Number(item.positive) || 0), 0),
            negative: data.reduce((sum, item) => sum + (Number(item.negative) || 0), 0),
            net: data.reduce((sum, item) => sum + (Number(item.total) || 0), 0),
          }
        : {
            records: data.length,
            deletedRecords: data.filter((item) => !countsTowardTotals(item)).length,
            positive: data
              .filter((item) => countsTowardTotals(item) && item.type === 'positive')
              .reduce((sum, item) => sum + Math.max(Number(item.effectivePoints) || 0, 0), 0),
            negative: data
              .filter((item) => countsTowardTotals(item) && item.type === 'negative')
              .reduce((sum, item) => sum + Math.abs(Math.min(Number(item.effectivePoints) || 0, 0)), 0),
          };

    let buffer;
    let contentType;
    let ext = format === 'excel' ? 'xlsx' : format === 'html' ? 'html' : 'pdf';

    const verification =
      format === 'html'
        ? null
        : await createExportVerification({
            documentType: view === 'ranking' ? 'faculty_credit_ranking_report' : 'faculty_credit_transaction_report',
            subject: { scope: metadata.level, scopeId: id || null },
            totals: verificationTotals,
            content: { data, metadata, view },
          });

    if (format === 'excel') {
      buffer = await createExcelReport(data, metadata, view, verification);
      contentType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    } else if (format === 'html') {
      // Download buttons use the report pass (never the login token).
      const pdfUrl = buttonPass ? sharedReportUrl(req, buttonPass, 'pdf') : '#';
      const excelUrl = buttonPass ? sharedReportUrl(req, buttonPass, 'excel') : '#';

      const html = createHtmlReport(data, metadata, { pdf: pdfUrl, excel: excelUrl }, view);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      );
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Cache-Control', 'no-store');
      return res.send(html);
    } else {
      buffer = await createPdfReport(data, metadata, view, verification);
      contentType = 'application/pdf';
    }

    res.setHeader('Content-Type', contentType);
    const fileYears = years ? years.map(yearLabelOf).join('_') : 'All_Years';
    const fileKind = view === 'ranking' ? 'Ranking' : 'Report';
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="FCS_${fileKind}_${level || 'overall'}_${fileYears}_${Date.now()}.${ext}"`,
    );
    if (verification) {
      res.setHeader('X-FCS-Document-ID', verification.documentId);
      res.setHeader('X-FCS-Content-SHA256', verification.contentHash);
    }
    return res.send(buffer);
  }
}

module.exports = { getReportData, downloadReport, downloadSharedReport };
