import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import * as XLSX from 'xlsx';
import {
  AcademicSection,
  AttendanceRecord,
  ClassSession,
  InstitutionalPolicy,
  SubjectItem,
  UserProfile,
} from './types.ts';

export type ExportTargetType = 'section' | 'student';
export type ExportPeriodType = 'session' | 'range' | 'semester' | 'all';
export type ExportFileFormat = 'xlsx' | 'pdf' | 'csv';

export interface AttendanceExportRequest {
  targetType: ExportTargetType;
  sectionId: string;
  studentId?: string;
  subjectId: string; // 'ALL' or subject.id
  periodType: ExportPeriodType;
  sessionId?: string;
  fromDate?: string; // YYYY-MM-DD
  toDate?: string; // YYYY-MM-DD
  academicYear?: string;
  semester?: number;
  format: ExportFileFormat;
}

export interface ExportDataset {
  section?: AcademicSection;
  sectionLabel: string;
  subjectLabel: string;
  periodLabel: string;
  students: UserProfile[];
  sessions: Array<
    ClassSession & {
      resolvedSubjectCode: string;
      resolvedSubjectName: string;
      isFinalized: boolean;
    }
  >;
  // Sheet 1 / Overall Student Summary rows
  studentSummaryRows: Array<{
    studentId: string;
    studentName: string;
    usn: string;
    conducted: number;
    present: number;
    absent: number;
    excused: number;
    pending: number;
    percentage: number;
  }>;
  // Sheet 2 / Detailed rows
  detailedRows: Array<{
    date: string;
    dateFormatted: string;
    subjectCode: string;
    subjectName: string;
    sessionSlot: string;
    usn: string;
    studentName: string;
    statusLabel: string; // 'Present' | 'Absent (Explicit)' | 'Absent (Inferred)' | 'Excused' | 'Pending'
    method: string; // 'QR Facial Verification' | 'Manual' | 'Unrecorded (Inferred)' | 'Pending'
    timestamp: string;
  }>;
  // Sheet 3 / Class Session Summary rows
  sessionSummaryRows: Array<{
    date: string;
    dateFormatted: string;
    subjectLabel: string;
    sessionSlot: string;
    totalEnrolled: number;
    present: number;
    absent: number;
    excused: number;
    pending: number;
    percentage: number;
  }>;
  // Subject-wise summary (especially for individual student report)
  subjectWiseRows: Array<{
    subjectCode: string;
    subjectName: string;
    conducted: number;
    present: number;
    absent: number;
    excused: number;
    percentage: number | null;
  }>;
  overallPercentage: number | null;
  previewSummary: string;
}

function escapeCsvCell(val: string | number | undefined | null): string {
  const str = String(val ?? '');
  if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

function formatReadableDate(dateStr: string): string {
  if (!dateStr) return '';
  const d = new Date(`${dateStr}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
}

function formatTimeOnly(ts?: string): string {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return ts;
  return d.toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  });
}

function calcAttendancePercentage(
  present: number,
  absent: number,
  excused: number,
  excusedPolicy: InstitutionalPolicy['excusedAbsencePolicy']
): { conducted: number; percentage: number | null } {
  let effectivePresent = present;
  let effectiveConducted = present + absent;

  if (excused > 0) {
    if (excusedPolicy === 'count_as_attended') {
      effectivePresent += excused;
      effectiveConducted += excused;
    } else if (excusedPolicy === 'count_as_missed') {
      effectiveConducted += excused;
    }
    // exclude_from_denominator: neither added to effectivePresent nor effectiveConducted
  }

  if (effectiveConducted === 0) {
    return { conducted: 0, percentage: null };
  }
  const pct = Math.round((effectivePresent / effectiveConducted) * 1000) / 10;
  return { conducted: effectiveConducted, percentage: pct };
}

export function computeConfigurableExportDataset(
  req: Omit<AttendanceExportRequest, 'format'>,
  data: {
    sections: AcademicSection[];
    subjects: SubjectItem[];
    classes: ClassSession[];
    records: AttendanceRecord[];
    cohortUsers: UserProfile[];
    policy: InstitutionalPolicy;
  }
): ExportDataset {
  const { sections, subjects, classes, records, cohortUsers, policy } = data;
  const section = sections.find((s) => s.id === req.sectionId);
  const subjectMap = new Map(subjects.map((s) => [s.id, s]));

  // Deduplicate records by `${classId}::${studentId}`, keeping latest timestamp / highest version
  const recordByClassStudent = new Map<string, AttendanceRecord>();
  const classesWithRecords = new Set<string>();
  for (const r of records) {
    classesWithRecords.add(r.classId);
    const key = `${r.classId}::${r.studentId}`;
    const existing = recordByClassStudent.get(key);
    if (!existing) {
      recordByClassStudent.set(key, r);
    } else {
      const exVer = existing.correctionVersion || 0;
      const curVer = r.correctionVersion || 0;
      if (curVer > exVer || (curVer === exVer && (r.timestamp || '') > (existing.timestamp || ''))) {
        recordByClassStudent.set(key, r);
      }
    }
  }

  // Resolve target students (complete enrolled roster for section, or specific student)
  const sectionRoster = cohortUsers
    .filter(
      (u) =>
        u.role === 'student' &&
        u.sectionId === req.sectionId &&
        u.accountStatus === 'Active'
    )
    .sort((a, b) => a.identifier.localeCompare(b.identifier));

  const students =
    req.targetType === 'student' && req.studentId
      ? sectionRoster.filter((s) => s.id === req.studentId)
      : sectionRoster;

  // Resolve matching sessions
  const matchingSessions = classes
    .filter((c) => {
      if (c.status === 'Cancelled' || c.status === 'Rescheduled') return false;
      if (c.sectionId !== req.sectionId) return false;
      if (req.subjectId !== 'ALL' && c.subjectId !== req.subjectId) return false;

      if (req.periodType === 'session') {
        return c.id === req.sessionId;
      }

      // Multi-session exports use conducted sessions (or sessions that already have official records)
      const isConducted = Boolean(c.attendanceSubmitted || c.status === 'Conducted');
      if (!isConducted && !classesWithRecords.has(c.id)) {
        return false;
      }

      if (req.periodType === 'range') {
        if (req.fromDate && c.date < req.fromDate) return false;
        if (req.toDate && c.date > req.toDate) return false;
        return true;
      }

      if (req.periodType === 'semester') {
        const subj = subjectMap.get(c.subjectId);
        if (req.semester && subj && subj.semester !== req.semester) return false;
        if (req.academicYear && subj && subj.academicYear !== req.academicYear) return false;
        return true;
      }

      // 'all': All Available History
      return true;
    })
    .map((c) => ({
      ...c,
      resolvedSubjectCode: c.subjectCode || subjectMap.get(c.subjectId)?.code || '',
      resolvedSubjectName: c.subjectName || subjectMap.get(c.subjectId)?.name || '',
      isFinalized: Boolean(c.attendanceSubmitted || c.status === 'Conducted'),
    }))
    .sort((a, b) => `${a.date}T${a.startTime}`.localeCompare(`${b.date}T${b.startTime}`));

  // Build Detailed Rows, Student Counters, Session Summaries, and Subject-wise Counters
  const studentCounters = new Map<
    string,
    { present: number; absent: number; excused: number; pending: number }
  >();
  for (const stu of students) {
    studentCounters.set(stu.id, { present: 0, absent: 0, excused: 0, pending: 0 });
  }

  const subjectCounters = new Map<
    string,
    { code: string; name: string; present: number; absent: number; excused: number }
  >();

  const detailedRows: ExportDataset['detailedRows'] = [];
  const sessionSummaryRows: ExportDataset['sessionSummaryRows'] = [];

  for (const sess of matchingSessions) {
    let sessPresent = 0;
    let sessAbsent = 0;
    let sessExcused = 0;
    let sessPending = 0;

    if (!subjectCounters.has(sess.subjectId)) {
      subjectCounters.set(sess.subjectId, {
        code: sess.resolvedSubjectCode,
        name: sess.resolvedSubjectName,
        present: 0,
        absent: 0,
        excused: 0,
      });
    }
    const subCnt = subjectCounters.get(sess.subjectId)!;

    for (const stu of students) {
      const rec = recordByClassStudent.get(`${sess.id}::${stu.id}`);
      const stuCnt = studentCounters.get(stu.id)!;

      let statusLabel = 'Pending';
      let method = 'Pending';
      let timestamp = '—';

      if (rec) {
        const isQr = rec.recordSource === 'QR Geoverified';
        method = isQr ? 'QR Facial Verification' : 'Manual';
        timestamp = formatTimeOnly(rec.timestamp);

        const resolvedStatus =
          rec.status === 'Corrected'
            ? rec.effectivePresent
              ? 'Present'
              : 'Absent'
            : rec.status;

        if (resolvedStatus === 'Present') {
          statusLabel = 'Present';
          sessPresent++;
          stuCnt.present++;
          subCnt.present++;
        } else if (resolvedStatus === 'Excused') {
          statusLabel = 'Excused';
          sessExcused++;
          stuCnt.excused++;
          subCnt.excused++;
        } else {
          statusLabel = 'Absent (Explicit)';
          sessAbsent++;
          stuCnt.absent++;
          subCnt.absent++;
        }
      } else if (sess.isFinalized) {
        statusLabel = 'Absent (Inferred)';
        method = 'Unrecorded (Inferred)';
        sessAbsent++;
        stuCnt.absent++;
        subCnt.absent++;
      } else {
        // Do not treat an unfinished class as a finalized absence
        statusLabel = 'Pending';
        method = 'Pending';
        sessPending++;
        stuCnt.pending++;
      }

      detailedRows.push({
        date: sess.date,
        dateFormatted: formatReadableDate(sess.date),
        subjectCode: sess.resolvedSubjectCode,
        subjectName: sess.resolvedSubjectName,
        sessionSlot: `${sess.startTime}–${sess.endTime} (${sess.classroom})`,
        usn: stu.identifier,
        studentName: stu.name,
        statusLabel,
        method,
        timestamp,
      });
    }

    const sessCalc = calcAttendancePercentage(
      sessPresent,
      sessAbsent,
      sessExcused,
      policy.excusedAbsencePolicy
    );

    sessionSummaryRows.push({
      date: sess.date,
      dateFormatted: formatReadableDate(sess.date),
      subjectLabel: `${sess.resolvedSubjectCode} – ${sess.resolvedSubjectName}`,
      sessionSlot: `${sess.startTime}–${sess.endTime} (${sess.classroom})`,
      totalEnrolled: students.length,
      present: sessPresent,
      absent: sessAbsent,
      excused: sessExcused,
      pending: sessPending,
      percentage: sessCalc.percentage ?? 0,
    });
  }

  const studentSummaryRows = students.map((stu) => {
    const cnt = studentCounters.get(stu.id)!;
    const calc = calcAttendancePercentage(
      cnt.present,
      cnt.absent,
      cnt.excused,
      policy.excusedAbsencePolicy
    );
    return {
      studentId: stu.id,
      studentName: stu.name,
      usn: stu.identifier,
      conducted: calc.conducted,
      present: cnt.present,
      absent: cnt.absent,
      excused: cnt.excused,
      pending: cnt.pending,
      percentage: calc.percentage ?? 0,
    };
  });

  const subjectWiseRows = Array.from(subjectCounters.values())
    .map((sc) => {
      const calc = calcAttendancePercentage(
        sc.present,
        sc.absent,
        sc.excused,
        policy.excusedAbsencePolicy
      );
      return {
        subjectCode: sc.code,
        subjectName: sc.name,
        conducted: calc.conducted,
        present: sc.present,
        absent: sc.absent,
        excused: sc.excused,
        percentage: calc.percentage,
      };
    })
    .sort((a, b) => a.subjectCode.localeCompare(b.subjectCode));

  const totalPresent = studentSummaryRows.reduce((acc, r) => acc + r.present, 0);
  const totalAbsent = studentSummaryRows.reduce((acc, r) => acc + r.absent, 0);
  const totalExcused = studentSummaryRows.reduce((acc, r) => acc + r.excused, 0);
  const overallCalc = calcAttendancePercentage(
    totalPresent,
    totalAbsent,
    totalExcused,
    policy.excusedAbsencePolicy
  );

  const sectionLabel = section?.displayName || 'Selected Section';
  const targetSubj = req.subjectId === 'ALL' ? null : subjectMap.get(req.subjectId);
  const subjectLabel = targetSubj ? `${targetSubj.code} – ${targetSubj.name}` : 'All Subjects';

  let periodLabel = 'All Available History';
  if (req.periodType === 'session' && matchingSessions[0]) {
    const s = matchingSessions[0];
    periodLabel = `${formatReadableDate(s.date)} (${s.startTime}–${s.endTime})`;
  } else if (req.periodType === 'range') {
    const f = req.fromDate ? formatReadableDate(req.fromDate) : 'Start';
    const t = req.toDate ? formatReadableDate(req.toDate) : 'Latest';
    periodLabel = `${f} – ${t}`;
  } else if (req.periodType === 'semester') {
    periodLabel = `Semester ${req.semester || section?.semester || ''} (${req.academicYear || section?.academicYear || ''})`;
  }

  const targetSummaryPart =
    req.targetType === 'student' && students[0]
      ? `${sectionLabel} · ${students[0].name} (${students[0].identifier})`
      : sectionLabel;

  const previewSummary = `${targetSummaryPart} | ${subjectLabel} | ${periodLabel} | ${students.length} ${
    students.length === 1 ? 'Student' : 'Students'
  } | ${matchingSessions.length} ${
    matchingSessions.length === 1 ? 'Class Session' : 'Class Sessions'
  }`;

  return {
    section,
    sectionLabel,
    subjectLabel,
    periodLabel,
    students,
    sessions: matchingSessions,
    studentSummaryRows,
    detailedRows,
    sessionSummaryRows,
    subjectWiseRows,
    overallPercentage: overallCalc.percentage,
    previewSummary,
  };
}

// ============================================================================
// EXCEL (.xlsx) GENERATION
// ============================================================================

function exportDatasetXlsx(req: AttendanceExportRequest, ds: ExportDataset): void {
  const wb = XLSX.utils.book_new();

  if (req.targetType === 'section') {
    // Sheet 1: Attendance Summary
    const sheet1Data = ds.studentSummaryRows.map((r) => ({
      'Student Name': r.studentName,
      USN: r.usn,
      'Total Classes Conducted': r.conducted,
      'Present Count': r.present,
      'Absent Count': r.absent,
      'Excused Count': r.excused,
      'Attendance Percentage': `${r.percentage}%`,
    }));
    const ws1 = XLSX.utils.json_to_sheet(
      sheet1Data.length > 0
        ? sheet1Data
        : [{ Message: 'No student records found for selected filters.' }]
    );
    ws1['!cols'] = [
      { wch: 24 },
      { wch: 15 },
      { wch: 22 },
      { wch: 14 },
      { wch: 14 },
      { wch: 14 },
      { wch: 22 },
    ];
    XLSX.utils.book_append_sheet(wb, ws1, 'Attendance Summary');

    // Sheet 2: Detailed Attendance
    const sheet2Data = ds.detailedRows.map((r) => ({
      'Class Date': r.dateFormatted,
      'Subject Code': r.subjectCode,
      Subject: r.subjectName,
      'Class / Session': r.sessionSlot,
      USN: r.usn,
      'Student Name': r.studentName,
      'Attendance Status': r.statusLabel,
      'Recording Method': r.method,
      'Attendance Timestamp': r.timestamp,
    }));
    const ws2 = XLSX.utils.json_to_sheet(
      sheet2Data.length > 0
        ? sheet2Data
        : [{ Message: 'No detailed records found for selected filters.' }]
    );
    ws2['!cols'] = [
      { wch: 14 },
      { wch: 14 },
      { wch: 26 },
      { wch: 22 },
      { wch: 15 },
      { wch: 24 },
      { wch: 18 },
      { wch: 24 },
      { wch: 16 },
    ];
    XLSX.utils.book_append_sheet(wb, ws2, 'Detailed Attendance');

    // Sheet 3: Class Session Summary
    const sheet3Data = ds.sessionSummaryRows.map((r) => ({
      Date: r.dateFormatted,
      Subject: r.subjectLabel,
      Session: r.sessionSlot,
      'Total Enrolled': r.totalEnrolled,
      Present: r.present,
      Absent: r.absent,
      Excused: r.excused,
      'Attendance Percentage': `${r.percentage}%`,
    }));
    const ws3 = XLSX.utils.json_to_sheet(
      sheet3Data.length > 0
        ? sheet3Data
        : [{ Message: 'No class sessions found for selected filters.' }]
    );
    ws3['!cols'] = [
      { wch: 14 },
      { wch: 32 },
      { wch: 22 },
      { wch: 14 },
      { wch: 10 },
      { wch: 10 },
      { wch: 10 },
      { wch: 22 },
    ];
    XLSX.utils.book_append_sheet(wb, ws3, 'Class Session Summary');
  } else {
    // Individual Student Excel Export
    const stu = ds.students[0];
    const stuRow = ds.studentSummaryRows[0];

    const summaryHeader: Array<Record<string, string | number>> = [
      { Field: 'Student Name', Value: stu?.name || '' },
      { Field: 'USN', Value: stu?.identifier || '' },
      { Field: 'Section', Value: ds.sectionLabel },
      { Field: 'Semester', Value: ds.section?.semester || stu?.semester || '' },
      { Field: 'Period', Value: ds.periodLabel },
      { Field: 'Classes Conducted', Value: stuRow?.conducted ?? 0 },
      { Field: 'Present', Value: stuRow?.present ?? 0 },
      { Field: 'Absent', Value: stuRow?.absent ?? 0 },
      { Field: 'Excused', Value: stuRow?.excused ?? 0 },
      {
        Field: 'Overall Attendance %',
        Value: ds.overallPercentage !== null ? `${ds.overallPercentage}%` : '—',
      },
    ];
    const wsProfile = XLSX.utils.json_to_sheet(summaryHeader);
    wsProfile['!cols'] = [{ wch: 24 }, { wch: 36 }];
    XLSX.utils.book_append_sheet(wb, wsProfile, 'Student Overview');

    const subjectSheetData = ds.subjectWiseRows.map((s) => ({
      'Subject Code': s.subjectCode,
      'Subject Name': s.subjectName,
      Conducted: s.conducted,
      Present: s.present,
      Absent: s.absent,
      Excused: s.excused,
      'Attendance Percentage': s.percentage !== null ? `${s.percentage}%` : '—',
    }));
    const wsSub = XLSX.utils.json_to_sheet(
      subjectSheetData.length > 0
        ? subjectSheetData
        : [{ Message: 'No subject records for selected period.' }]
    );
    wsSub['!cols'] = [
      { wch: 14 },
      { wch: 28 },
      { wch: 12 },
      { wch: 10 },
      { wch: 10 },
      { wch: 10 },
      { wch: 22 },
    ];
    XLSX.utils.book_append_sheet(wb, wsSub, 'Subject Summary');

    const historySheetData = ds.detailedRows.map((r) => ({
      'Class Date': r.dateFormatted,
      'Subject Code': r.subjectCode,
      'Subject Name': r.subjectName,
      'Class / Session': r.sessionSlot,
      'Attendance Status': r.statusLabel,
      'Recording Method': r.method,
      'Attendance Timestamp': r.timestamp,
    }));
    const wsHist = XLSX.utils.json_to_sheet(
      historySheetData.length > 0
        ? historySheetData
        : [{ Message: 'No attendance history for selected period.' }]
    );
    wsHist['!cols'] = [
      { wch: 14 },
      { wch: 14 },
      { wch: 28 },
      { wch: 22 },
      { wch: 18 },
      { wch: 24 },
      { wch: 16 },
    ];
    XLSX.utils.book_append_sheet(wb, wsHist, 'Date-Wise History');
  }

  const safeTarget =
    req.targetType === 'student' && ds.students[0]
      ? ds.students[0].identifier
      : ds.sectionLabel.replace(/\s+/g, '-');
  XLSX.writeFile(wb, `attendance-${safeTarget}-${req.periodType}.xlsx`);
}

// ============================================================================
// CSV GENERATION
// ============================================================================

function exportDatasetCsv(req: AttendanceExportRequest, ds: ExportDataset): void {
  const lines: string[] = [];

  if (req.targetType === 'section') {
    lines.push(
      ['Section', 'Subject', 'Period', 'Students', 'Class Sessions', 'Overall Attendance %']
        .map(escapeCsvCell)
        .join(',')
    );
    lines.push(
      [
        ds.sectionLabel,
        ds.subjectLabel,
        ds.periodLabel,
        ds.students.length,
        ds.sessions.length,
        ds.overallPercentage !== null ? `${ds.overallPercentage}%` : '—',
      ]
        .map(escapeCsvCell)
        .join(',')
    );
    lines.push('');

    lines.push('--- ATTENDANCE SUMMARY ---');
    lines.push(
      ['Student Name', 'USN', 'Conducted', 'Present', 'Absent', 'Excused', 'Attendance %']
        .map(escapeCsvCell)
        .join(',')
    );
    for (const r of ds.studentSummaryRows) {
      lines.push(
        [r.studentName, r.usn, r.conducted, r.present, r.absent, r.excused, `${r.percentage}%`]
          .map(escapeCsvCell)
          .join(',')
      );
    }

    lines.push('');
    lines.push('--- DETAILED ATTENDANCE ---');
    lines.push(
      [
        'Class Date',
        'Subject Code',
        'Subject Name',
        'Session',
        'USN',
        'Student Name',
        'Status',
        'Recording Method',
        'Timestamp',
      ]
        .map(escapeCsvCell)
        .join(',')
    );
    for (const r of ds.detailedRows) {
      lines.push(
        [
          r.dateFormatted,
          r.subjectCode,
          r.subjectName,
          r.sessionSlot,
          r.usn,
          r.studentName,
          r.statusLabel,
          r.method,
          r.timestamp,
        ]
          .map(escapeCsvCell)
          .join(',')
      );
    }

    lines.push('');
    lines.push('--- CLASS SESSION SUMMARY ---');
    lines.push(
      ['Date', 'Subject', 'Session', 'Total Enrolled', 'Present', 'Absent', 'Excused', 'Attendance %']
        .map(escapeCsvCell)
        .join(',')
    );
    for (const r of ds.sessionSummaryRows) {
      lines.push(
        [
          r.dateFormatted,
          r.subjectLabel,
          r.sessionSlot,
          r.totalEnrolled,
          r.present,
          r.absent,
          r.excused,
          `${r.percentage}%`,
        ]
          .map(escapeCsvCell)
          .join(',')
      );
    }
  } else {
    const stu = ds.students[0];
    const stuRow = ds.studentSummaryRows[0];
    lines.push(
      ['Student Name', 'USN', 'Section', 'Semester', 'Period', 'Present', 'Absent', 'Excused', 'Conducted', 'Overall %']
        .map(escapeCsvCell)
        .join(',')
    );
    lines.push(
      [
        stu?.name || '',
        stu?.identifier || '',
        ds.sectionLabel,
        ds.section?.semester || stu?.semester || '',
        ds.periodLabel,
        stuRow?.present ?? 0,
        stuRow?.absent ?? 0,
        stuRow?.excused ?? 0,
        stuRow?.conducted ?? 0,
        ds.overallPercentage !== null ? `${ds.overallPercentage}%` : '—',
      ]
        .map(escapeCsvCell)
        .join(',')
    );

    lines.push('');
    lines.push('--- SUBJECT-WISE ATTENDANCE ---');
    lines.push(
      ['Subject Code', 'Subject Name', 'Conducted', 'Present', 'Absent', 'Excused', 'Attendance %']
        .map(escapeCsvCell)
        .join(',')
    );
    for (const s of ds.subjectWiseRows) {
      lines.push(
        [
          s.subjectCode,
          s.subjectName,
          s.conducted,
          s.present,
          s.absent,
          s.excused,
          s.percentage !== null ? `${s.percentage}%` : '—',
        ]
          .map(escapeCsvCell)
          .join(',')
      );
    }

    lines.push('');
    lines.push('--- DATE-WISE CLASS ATTENDANCE HISTORY ---');
    lines.push(
      ['Date', 'Subject Code', 'Subject Name', 'Session', 'Status', 'Recording Method', 'Timestamp']
        .map(escapeCsvCell)
        .join(',')
    );
    for (const r of ds.detailedRows) {
      lines.push(
        [
          r.dateFormatted,
          r.subjectCode,
          r.subjectName,
          r.sessionSlot,
          r.statusLabel,
          r.method,
          r.timestamp,
        ]
          .map(escapeCsvCell)
          .join(',')
      );
    }
  }

  const safeTarget =
    req.targetType === 'student' && ds.students[0]
      ? ds.students[0].identifier
      : ds.sectionLabel.replace(/\s+/g, '-');
  const csvContent = `\uFEFF${lines.join('\r\n')}`;
  triggerDownload(
    new Blob([csvContent], { type: 'text/csv;charset=utf-8;' }),
    `attendance-${safeTarget}-${req.periodType}.csv`
  );
}

// ============================================================================
// PDF GENERATION
// ============================================================================

function exportDatasetPdf(
  req: AttendanceExportRequest,
  ds: ExportDataset,
  policy: InstitutionalPolicy
): void {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14);
  doc.setTextColor(22, 91, 51);
  doc.text(
    req.targetType === 'student'
      ? 'VTU Smart Attendance — Student Attendance Report'
      : 'VTU Smart Attendance — Section Attendance Report',
    14,
    16
  );

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(107, 90, 76);
  doc.text(`${policy.institutionName} · ${policy.academicYear}`, 14, 22);

  doc.setDrawColor(227, 210, 180);
  doc.line(14, 25, 196, 25);

  doc.setFontSize(9.5);
  doc.setTextColor(36, 23, 16);

  if (req.targetType === 'student' && ds.students[0]) {
    const stu = ds.students[0];
    const stuRow = ds.studentSummaryRows[0];
    doc.text(`Student: ${stu.name} (${stu.identifier})`, 14, 32);
    doc.text(
      `Section: ${ds.sectionLabel} · Semester: ${ds.section?.semester || stu.semester}   |   Subject: ${ds.subjectLabel}`,
      14,
      38
    );
    doc.text(`Period: ${ds.periodLabel}`, 14, 44);
    doc.setFont('helvetica', 'bold');
    doc.text(
      `Conducted: ${stuRow?.conducted ?? 0}   |   Present: ${stuRow?.present ?? 0}   |   Absent: ${
        stuRow?.absent ?? 0
      }   |   Excused: ${stuRow?.excused ?? 0}   |   Overall: ${
        ds.overallPercentage !== null ? `${ds.overallPercentage}%` : '—'
      }`,
      14,
      51
    );

    doc.setFontSize(10);
    doc.setTextColor(22, 91, 51);
    doc.text('Subject-Wise Attendance Summary', 14, 59);

    autoTable(doc, {
      startY: 62,
      head: [['Code', 'Subject Name', 'Conducted', 'Present', 'Absent', 'Excused', 'Attendance %']],
      body: ds.subjectWiseRows.map((s) => [
        s.subjectCode,
        s.subjectName,
        s.conducted,
        s.present,
        s.absent,
        s.excused,
        s.percentage !== null ? `${s.percentage}%` : '—',
      ]),
      styles: { fontSize: 8.5, cellPadding: 2.5, textColor: [36, 23, 16] },
      headStyles: { fillColor: [22, 91, 51], textColor: [255, 255, 255], fontStyle: 'bold' },
      alternateRowStyles: { fillColor: [250, 243, 227] },
      margin: { left: 14, right: 14 },
    });

    const y1 = (doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? 100;
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(22, 91, 51);
    doc.text('Date-Wise Class Attendance History', 14, y1 + 9);

    autoTable(doc, {
      startY: y1 + 12,
      head: [['Date', 'Subject', 'Session', 'Status', 'Method', 'Timestamp']],
      body: ds.detailedRows.map((r) => [
        r.dateFormatted,
        `${r.subjectCode} · ${r.subjectName}`,
        r.sessionSlot,
        r.statusLabel,
        r.method,
        r.timestamp,
      ]),
      styles: { fontSize: 8, cellPadding: 2.2, textColor: [36, 23, 16] },
      headStyles: { fillColor: [223, 106, 36], textColor: [255, 255, 255], fontStyle: 'bold' },
      alternateRowStyles: { fillColor: [250, 243, 227] },
      margin: { left: 14, right: 14 },
    });
  } else {
    doc.text(`Department & Section: ${ds.sectionLabel}   |   Subject: ${ds.subjectLabel}`, 14, 32);
    doc.text(`Period: ${ds.periodLabel}`, 14, 38);
    doc.setFont('helvetica', 'bold');
    doc.text(
      `Enrolled Students: ${ds.students.length}   |   Class Sessions: ${ds.sessions.length}   |   Overall Attendance: ${
        ds.overallPercentage !== null ? `${ds.overallPercentage}%` : '—'
      }`,
      14,
      45
    );

    doc.setFontSize(10);
    doc.setTextColor(22, 91, 51);
    doc.text('1. Student Attendance Summary', 14, 53);

    autoTable(doc, {
      startY: 56,
      head: [['USN', 'Student Name', 'Conducted', 'Present', 'Absent', 'Excused', 'Attendance %']],
      body: ds.studentSummaryRows.map((r) => [
        r.usn,
        r.studentName,
        r.conducted,
        r.present,
        r.absent,
        r.excused,
        `${r.percentage}%`,
      ]),
      styles: { fontSize: 8.5, cellPadding: 2.5, textColor: [36, 23, 16] },
      headStyles: { fillColor: [22, 91, 51], textColor: [255, 255, 255], fontStyle: 'bold' },
      alternateRowStyles: { fillColor: [250, 243, 227] },
      margin: { left: 14, right: 14 },
    });

    const y1 = (doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? 100;
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(22, 91, 51);
    doc.text('2. Class Session Summary', 14, y1 + 9);

    autoTable(doc, {
      startY: y1 + 12,
      head: [['Date', 'Subject', 'Session', 'Enrolled', 'Present', 'Absent', 'Excused', '%']],
      body: ds.sessionSummaryRows.map((r) => [
        r.dateFormatted,
        r.subjectLabel,
        r.sessionSlot,
        r.totalEnrolled,
        r.present,
        r.absent,
        r.excused,
        `${r.percentage}%`,
      ]),
      styles: { fontSize: 8, cellPadding: 2.2, textColor: [36, 23, 16] },
      headStyles: { fillColor: [223, 106, 36], textColor: [255, 255, 255], fontStyle: 'bold' },
      alternateRowStyles: { fillColor: [250, 243, 227] },
      margin: { left: 14, right: 14 },
    });

    const y2 = (doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? 140;
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(22, 91, 51);
    doc.text('3. Detailed Attendance Records', 14, y2 + 9);

    autoTable(doc, {
      startY: y2 + 12,
      head: [['Date', 'Subject', 'USN', 'Student Name', 'Status', 'Method', 'Time']],
      body: ds.detailedRows.map((r) => [
        r.dateFormatted,
        r.subjectCode,
        r.usn,
        r.studentName,
        r.statusLabel,
        r.method,
        r.timestamp,
      ]),
      styles: { fontSize: 7.5, cellPadding: 2, textColor: [36, 23, 16] },
      headStyles: { fillColor: [22, 91, 51], textColor: [255, 255, 255], fontStyle: 'bold' },
      alternateRowStyles: { fillColor: [250, 243, 227] },
      margin: { left: 14, right: 14 },
    });
  }

  const pageCount = doc.getNumberOfPages();
  for (let i = 1; i <= pageCount; i++) {
    doc.setPage(i);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(107, 90, 76);
    doc.text(
      `Generated on ${new Date().toLocaleString('en-IN')} · Page ${i} of ${pageCount}`,
      14,
      288
    );
  }

  const safeTarget =
    req.targetType === 'student' && ds.students[0]
      ? ds.students[0].identifier
      : ds.sectionLabel.replace(/\s+/g, '-');
  doc.save(`attendance-${safeTarget}-${req.periodType}.pdf`);
}

export function runConfigurableAttendanceExport(
  req: AttendanceExportRequest,
  data: {
    sections: AcademicSection[];
    subjects: SubjectItem[];
    classes: ClassSession[];
    records: AttendanceRecord[];
    cohortUsers: UserProfile[];
    policy: InstitutionalPolicy;
  }
): ExportDataset {
  const ds = computeConfigurableExportDataset(req, data);
  if (req.format === 'xlsx') {
    exportDatasetXlsx(req, ds);
  } else if (req.format === 'pdf') {
    exportDatasetPdf(req, ds, data.policy);
  } else {
    exportDatasetCsv(req, ds);
  }
  return ds;
}
