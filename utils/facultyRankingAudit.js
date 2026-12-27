const { creditImpact } = require('../domain/creditAccounting');

const text = (value) => String(value ?? '');
const dateValue = (value) => text(value);

function buildFacultyRankingAudit(credits, facultyById = new Map()) {
  const details = [];
  const appeals = [];
  const byFaculty = new Map();

  for (const credit of credits) {
    const facultyKey = text(credit.faculty || credit.facultySnapshot?.facultyID || 'unknown');
    const faculty = facultyById.get(facultyKey) || {};
    const snapshot = credit.facultySnapshot || {};
    const recordedPoints = Number(credit.points) || 0;
    const impact = creditImpact(credit);
    const recordedDeduction = credit.type === 'negative' ? Math.abs(recordedPoints) : 0;
    const effectiveDeduction = Math.max(0, -impact.points);
    const previous = Array.isArray(credit.appealHistory) ? credit.appealHistory : [];
    const events = [
      ...previous.map((appeal, index) => ({ appeal, entry: 'Previous', sequence: index + 1 })),
      ...(credit.appeal ? [{ appeal: credit.appeal, entry: 'Current', sequence: previous.length + 1 }] : []),
    ];
    const name = [faculty.prefix || '', faculty.name || snapshot.name || ''].filter(Boolean).join(' ').trim();
    const identity = {
      facultyKey,
      facultyId: faculty.facultyID || snapshot.facultyID || '',
      facultyName: name,
      college: faculty.college || snapshot.college || '',
      department: faculty.department || snapshot.department || '',
    };
    details.push({
      ...identity,
      creditId: text(credit._id),
      academicYear: text(credit.academicYear),
      type: text(credit.type).toLowerCase(),
      status: text(credit.status),
      recordedPoints,
      effectivePoints: impact.points,
      recordedDeduction,
      effectiveDeduction,
      deductionAdjustment: recordedDeduction - effectiveDeduction,
      impactReason: impact.reason,
      appealStatus: text(credit.appeal?.status),
      appealFiledAt: dateValue(credit.appeal?.createdAt),
      appealDecidedAt: dateValue(credit.appeal?.decidedAt || credit.appeal?.updatedAt),
      createdAt: dateValue(credit.createdAt),
      updatedAt: dateValue(credit.updatedAt),
      title: text(credit.title),
      appealReason: text(credit.appeal?.reason),
      decisionNotes: text(credit.appeal?.notes),
    });

    if (!byFaculty.has(facultyKey))
      byFaculty.set(facultyKey, {
        recordedDeduction: 0,
        effectiveDeduction: 0,
        acceptedAppeals: 0,
        appealEvents: 0,
        lastDecisionAt: '',
      });
    const summary = byFaculty.get(facultyKey);
    summary.recordedDeduction += recordedDeduction;
    summary.effectiveDeduction += effectiveDeduction;
    if (credit.appeal?.status === 'accepted') summary.acceptedAppeals += 1;
    summary.appealEvents += events.length;
    for (const { appeal, entry, sequence } of events) {
      const decidedAt = dateValue(appeal.decidedAt || appeal.updatedAt);
      if (decidedAt > summary.lastDecisionAt) summary.lastDecisionAt = decidedAt;
      appeals.push({
        ...identity,
        creditId: text(credit._id),
        academicYear: text(credit.academicYear),
        creditTitle: text(credit.title),
        recordedDeduction,
        currentEffectiveDeduction: effectiveDeduction,
        entry,
        sequence,
        status: text(appeal.status),
        reason: text(appeal.reason),
        decisionNotes: text(appeal.notes),
        filedAt: dateValue(appeal.createdAt),
        decidedAt,
        reviewedBy: text(appeal.reviewedBy),
        proofUrl: text(appeal.proofUrl),
      });
    }
  }

  details.sort((a, b) => a.facultyName.localeCompare(b.facultyName) || a.createdAt.localeCompare(b.createdAt));
  appeals.sort((a, b) => a.facultyName.localeCompare(b.facultyName) || b.filedAt.localeCompare(a.filedAt));
  return { details, appeals, byFaculty };
}

function header(sheet, columns) {
  sheet.columns = columns.map(([label, key, width]) => ({ header: label, key, width }));
  sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF001B70' } };
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  sheet.autoFilter = { from: 'A1', to: sheet.getRow(1).getCell(columns.length).address };
}

function addFacultyRankingAuditSheets(workbook, audit) {
  workbook.calcProperties.fullCalcOnLoad = true;
  const sheet = workbook.addWorksheet('Credit Calculations');
  header(sheet, [
    ['Faculty Key', 'facultyKey', 28],
    ['Faculty ID', 'facultyId', 22],
    ['Faculty Name', 'facultyName', 30],
    ['College', 'college', 40],
    ['Department', 'department', 30],
    ['Credit ID', 'creditId', 28],
    ['Academic Year', 'academicYear', 18],
    ['Type', 'type', 14],
    ['Credit Status', 'status', 17],
    ['Recorded Points', 'recordedPoints', 18],
    ['Effective Points', 'effectivePoints', 18],
    ['Recorded Deduction', 'recordedDeduction', 21],
    ['Effective Deduction', 'effectiveDeduction', 21],
    ['Deduction Adjustment', 'deductionAdjustment', 22],
    ['Impact Reason', 'impactReason', 25],
    ['Appeal Status', 'appealStatus', 17],
    ['Appeal Filed At', 'appealFiledAt', 26],
    ['Appeal Decided At', 'appealDecidedAt', 26],
    ['Credit Created At', 'createdAt', 26],
    ['Credit Updated At', 'updatedAt', 26],
    ['Credit Title', 'title', 42],
    ['Appeal Reason', 'appealReason', 50],
    ['Decision Notes', 'decisionNotes', 50],
  ]);
  for (const detail of audit.details) {
    const row = sheet.addRow(detail);
    const number = row.number;
    row.getCell('L').value = {
      formula: `IF(H${number}="negative",ABS(J${number}),0)`,
      result: detail.recordedDeduction,
    };
    row.getCell('M').value = { formula: `MAX(0,-K${number})`, result: detail.effectiveDeduction };
    row.getCell('N').value = { formula: `L${number}-M${number}`, result: detail.deductionAdjustment };
  }
  sheet.getColumn('A').hidden = true;

  const appealColumns = [
    ['Faculty Key', 'facultyKey', 28],
    ['Faculty ID', 'facultyId', 22],
    ['Faculty Name', 'facultyName', 30],
    ['College', 'college', 40],
    ['Department', 'department', 30],
    ['Credit ID', 'creditId', 28],
    ['Academic Year', 'academicYear', 18],
    ['Credit Title', 'creditTitle', 42],
    ['Recorded Deduction', 'recordedDeduction', 21],
    ['Current Effective Deduction', 'currentEffectiveDeduction', 27],
    ['History Entry', 'entry', 18],
    ['Sequence', 'sequence', 12],
    ['Decision', 'status', 17],
    ['Appeal Reason', 'reason', 50],
    ['Decision Notes', 'decisionNotes', 50],
    ['Filed At', 'filedAt', 26],
    ['Decided At', 'decidedAt', 26],
    ['Reviewed By', 'reviewedBy', 28],
    ['Proof URL', 'proofUrl', 50],
  ];
  for (const [name, events] of [
    ['Faculty Appeal History', audit.appeals],
    ['Accepted Appeal History', audit.appeals.filter((appeal) => appeal.status === 'accepted')],
  ]) {
    const appealSheet = workbook.addWorksheet(name);
    header(appealSheet, appealColumns);
    events.forEach((event) => appealSheet.addRow(event));
    appealSheet.getColumn('A').hidden = true;
  }
  return Math.max(2, sheet.rowCount);
}

function rankingFormula(facultyCell, resultColumn, lastDetailRow) {
  return `SUMIF('Credit Calculations'!$A$2:$A$${lastDetailRow},${facultyCell},'Credit Calculations'!$${resultColumn}$2:$${resultColumn}$${lastDetailRow})`;
}

module.exports = { buildFacultyRankingAudit, addFacultyRankingAuditSheets, rankingFormula };
