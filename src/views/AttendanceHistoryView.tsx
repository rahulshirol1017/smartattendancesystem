import React, { useEffect, useMemo, useState } from 'react';
import { Download, Search, X } from 'lucide-react';
import { useDebounce } from '../hooks/useDebounce.ts';
import {
  computeConfigurableExportDataset,
  ExportFileFormat,
  ExportPeriodType,
  ExportTargetType,
  runConfigurableAttendanceExport,
} from '../shared/attendanceExport.ts';
import {
  AcademicSection,
  AttendanceRecord,
  ClassSession,
  FacultyAssignment,
  InstitutionalPolicy,
  SubjectItem,
  UserProfile,
} from '../shared/types.ts';

interface AttendanceHistoryViewProps {
  user: UserProfile;
  policy: InstitutionalPolicy;
  sections: AcademicSection[];
  facultyAssignments: FacultyAssignment[];
  subjects: SubjectItem[];
  classes: ClassSession[];
  records: AttendanceRecord[];
  cohortUsers: UserProfile[];
  onStartCorrectionForRecord: (recordId: string) => void;
}

function formatFullDate(dateStr: string): string {
  if (!dateStr) return '';
  const d = new Date(`${dateStr}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
}

function formatShortDate(dateStr: string): string {
  if (!dateStr) return '';
  const d = new Date(`${dateStr}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
}

function formatTimestamp(ts?: string): string {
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

export const AttendanceHistoryView: React.FC<AttendanceHistoryViewProps> = ({
  user,
  policy,
  sections,
  facultyAssignments,
  subjects,
  classes,
  records,
  cohortUsers,
  onStartCorrectionForRecord,
}) => {
  const [studentSearch, setStudentSearch] = useState<string>('');
  const debouncedStudentSearch = useDebounce(studentSearch, 300);

  // Download Modal State
  const [exportModalOpen, setExportModalOpen] = useState<boolean>(false);
  const [exportTargetType, setExportTargetType] = useState<ExportTargetType>('section');
  const [exportStudentId, setExportStudentId] = useState<string>('');
  const [exportSubjectId, setExportSubjectId] = useState<string>('ALL');
  const [exportPeriodType, setExportPeriodType] = useState<ExportPeriodType>('semester');
  const [exportSessionId, setExportSessionId] = useState<string>('');
  const [exportFromDate, setExportFromDate] = useState<string>('');
  const [exportToDate, setExportToDate] = useState<string>('');
  const [exportAcademicYear, setExportAcademicYear] = useState<string>(policy.academicYear);
  const [exportSemester, setExportSemester] = useState<number>(policy.semester);
  const [exportFormat, setExportFormat] = useState<ExportFileFormat>('xlsx');

  const subjectMap = useMemo(() => new Map(subjects.map((s) => [s.id, s])), [subjects]);

  const accessibleSessions = useMemo(() => {
    return classes
      .filter((c) => {
        if (c.status === 'Cancelled' || c.status === 'Rescheduled') return false;
        if (user.role === 'admin') return true;
        return c.facultyId === user.id || c.scheduledFacultyId === user.id;
      })
      .map((c) => ({
        ...c,
        resolvedSubjectName: c.subjectName || subjectMap.get(c.subjectId)?.name || '',
        resolvedSubjectCode: c.subjectCode || subjectMap.get(c.subjectId)?.code || '',
      }))
      .sort((a, b) => `${b.date}T${b.startTime}`.localeCompare(`${a.date}T${a.startTime}`));
  }, [classes, user, subjectMap]);

  const assignedSections = useMemo(() => {
    if (user.role === 'admin') return sections;
    const assignedIds = new Set<string>();
    for (const fa of facultyAssignments) {
      if (fa.facultyId === user.id && fa.status === 'Active') {
        assignedIds.add(fa.sectionId);
      }
    }
    for (const c of accessibleSessions) {
      assignedIds.add(c.sectionId);
    }
    const filtered = sections.filter((s) => assignedIds.has(s.id));
    return filtered.length > 0 ? filtered : sections;
  }, [sections, facultyAssignments, accessibleSessions, user]);

  const [selectedSectionId, setSelectedSectionId] = useState<string>(
    () => assignedSections[0]?.id || ''
  );

  useEffect(() => {
    if (!selectedSectionId && assignedSections.length > 0) {
      setSelectedSectionId(assignedSections[0].id);
    }
  }, [assignedSections, selectedSectionId]);

  const [selectedSubjectId, setSelectedSubjectId] = useState<string>('ALL');

  const availableSubjectsForSection = useMemo(() => {
    if (!selectedSectionId) return subjects;
    const subIds = new Set<string>();
    for (const c of accessibleSessions) {
      if (c.sectionId === selectedSectionId) {
        subIds.add(c.subjectId);
      }
    }
    for (const fa of facultyAssignments) {
      if (fa.sectionId === selectedSectionId && (user.role === 'admin' || fa.facultyId === user.id)) {
        subIds.add(fa.subjectId);
      }
    }
    return subjects.filter((s) => subIds.has(s.id));
  }, [selectedSectionId, accessibleSessions, facultyAssignments, subjects, user]);

  useEffect(() => {
    if (
      selectedSubjectId !== 'ALL' &&
      !availableSubjectsForSection.some((s) => s.id === selectedSubjectId)
    ) {
      setSelectedSubjectId('ALL');
    }
  }, [availableSubjectsForSection, selectedSubjectId]);

  const availableDates = useMemo(() => {
    const dates = new Set<string>();
    for (const c of accessibleSessions) {
      if (selectedSectionId && c.sectionId !== selectedSectionId) continue;
      if (selectedSubjectId !== 'ALL' && c.subjectId !== selectedSubjectId) continue;
      dates.add(c.date);
    }
    return Array.from(dates).sort().reverse();
  }, [accessibleSessions, selectedSectionId, selectedSubjectId]);

  const [selectedDate, setSelectedDate] = useState<string>('');

  useEffect(() => {
    if (availableDates.length === 0) {
      setSelectedDate('');
    } else if (!selectedDate || !availableDates.includes(selectedDate)) {
      setSelectedDate(availableDates[0]);
    }
  }, [availableDates, selectedDate]);

  const dateSessions = useMemo(() => {
    return accessibleSessions.filter((c) => {
      if (selectedSectionId && c.sectionId !== selectedSectionId) return false;
      if (selectedSubjectId !== 'ALL' && c.subjectId !== selectedSubjectId) return false;
      if (selectedDate && c.date !== selectedDate) return false;
      return true;
    });
  }, [accessibleSessions, selectedSectionId, selectedSubjectId, selectedDate]);

  const [selectedSessionId, setSelectedSessionId] = useState<string>('');

  useEffect(() => {
    if (dateSessions.length === 0) {
      setSelectedSessionId('');
    } else if (!dateSessions.some((s) => s.id === selectedSessionId)) {
      setSelectedSessionId(dateSessions[0].id);
    }
  }, [dateSessions, selectedSessionId]);

  const currentSession = useMemo(
    () => dateSessions.find((s) => s.id === selectedSessionId) || dateSessions[0] || null,
    [dateSessions, selectedSessionId]
  );

  const activeSectionObj = useMemo(
    () => sections.find((s) => s.id === (currentSession?.sectionId || selectedSectionId)),
    [sections, currentSession, selectedSectionId]
  );

  const sectionEnrolledStudents = useMemo(() => {
    const secId = currentSession?.sectionId || selectedSectionId;
    if (!secId) return [];
    return cohortUsers
      .filter((u) => u.role === 'student' && u.sectionId === secId && u.accountStatus === 'Active')
      .sort((a, b) => a.identifier.localeCompare(b.identifier));
  }, [cohortUsers, currentSession, selectedSectionId]);

  const isFinalized = Boolean(
    currentSession?.attendanceSubmitted || currentSession?.status === 'Conducted'
  );

  const rosterItems = useMemo(() => {
    if (!currentSession) return [];
    const recordMap = new Map<string, AttendanceRecord>();
    for (const r of records) {
      if (r.classId === currentSession.id) {
        const existing = recordMap.get(r.studentId);
        if (!existing || (r.correctionVersion || 0) >= (existing.correctionVersion || 0)) {
          recordMap.set(r.studentId, r);
        }
      }
    }

    return sectionEnrolledStudents.map((stu) => {
      const rec = recordMap.get(stu.id);
      if (rec) {
        const isQr = rec.recordSource === 'QR Geoverified';
        const resolvedStatus =
          rec.status === 'Corrected'
            ? rec.effectivePresent
              ? 'Present'
              : 'Absent'
            : rec.status;
        return {
          student: stu,
          status: resolvedStatus as 'Present' | 'Absent' | 'Excused',
          method: isQr ? 'QR Facial Verification' : 'Manual',
          timestamp: formatTimestamp(rec.timestamp),
          recordId: rec.id,
          isInferredAbsent: false,
        };
      }

      if (isFinalized) {
        return {
          student: stu,
          status: 'Absent' as const,
          method: 'Unrecorded (Inferred)',
          timestamp: '—',
          recordId: null,
          isInferredAbsent: true,
        };
      }

      return {
        student: stu,
        status: 'Pending' as const,
        method: 'Pending',
        timestamp: '—',
        recordId: null,
        isInferredAbsent: false,
      };
    });
  }, [currentSession, records, sectionEnrolledStudents, isFinalized]);

  const summary = useMemo(() => {
    const totalEnrolled = sectionEnrolledStudents.length;
    let present = 0;
    let absent = 0;
    let excused = 0;
    let pending = 0;

    for (const item of rosterItems) {
      if (item.status === 'Present') present++;
      else if (item.status === 'Absent') absent++;
      else if (item.status === 'Excused') excused++;
      else pending++;
    }

    const percentage = totalEnrolled > 0 ? Math.round((present / totalEnrolled) * 100) : 0;

    return { totalEnrolled, present, absent, excused, pending, percentage };
  }, [sectionEnrolledStudents.length, rosterItems]);

  const visibleRoster = useMemo(() => {
    const q = debouncedStudentSearch.trim().toLowerCase();
    if (!q) return rosterItems;
    return rosterItems.filter(
      (item) =>
        item.student.name.toLowerCase().includes(q) ||
        item.student.identifier.toLowerCase().includes(q)
    );
  }, [rosterItems, debouncedStudentSearch]);

  const openExportModal = (targetType: ExportTargetType, studentId?: string) => {
    setExportTargetType(targetType);
    setExportStudentId(studentId || sectionEnrolledStudents[0]?.id || '');
    setExportSubjectId(selectedSubjectId);
    setExportPeriodType(targetType === 'student' ? 'semester' : currentSession ? 'session' : 'semester');
    setExportSessionId(currentSession?.id || '');
    const oldestDate = availableDates[availableDates.length - 1] || selectedDate || '';
    const newestDate = availableDates[0] || selectedDate || '';
    setExportFromDate(oldestDate);
    setExportToDate(newestDate);
    setExportAcademicYear(activeSectionObj?.academicYear || policy.academicYear);
    setExportSemester(activeSectionObj?.semester || policy.semester);
    setExportModalOpen(true);
  };

  const academicYearsList = useMemo(() => {
    const years = new Set<string>([policy.academicYear]);
    for (const s of sections) if (s.academicYear) years.add(s.academicYear);
    for (const subj of subjects) if (subj.academicYear) years.add(subj.academicYear);
    return Array.from(years);
  }, [policy.academicYear, sections, subjects]);

  const semestersList = useMemo(() => {
    const sems = new Set<number>([1, 2, 3, 4, 5, 6, 7, 8]);
    return Array.from(sems).sort((a, b) => a - b);
  }, []);

  const exportPreview = useMemo(() => {
    if (!exportModalOpen) return null;
    return computeConfigurableExportDataset(
      {
        targetType: exportTargetType,
        sectionId: selectedSectionId,
        studentId: exportTargetType === 'student' ? exportStudentId : undefined,
        subjectId: exportSubjectId,
        periodType: exportPeriodType,
        sessionId: exportPeriodType === 'session' ? exportSessionId : undefined,
        fromDate: exportPeriodType === 'range' ? exportFromDate : undefined,
        toDate: exportPeriodType === 'range' ? exportToDate : undefined,
        academicYear: exportPeriodType === 'semester' ? exportAcademicYear : undefined,
        semester: exportPeriodType === 'semester' ? exportSemester : undefined,
      },
      {
        sections,
        subjects,
        classes: accessibleSessions,
        records,
        cohortUsers,
        policy,
      }
    );
  }, [
    exportModalOpen,
    exportTargetType,
    selectedSectionId,
    exportStudentId,
    exportSubjectId,
    exportPeriodType,
    exportSessionId,
    exportFromDate,
    exportToDate,
    exportAcademicYear,
    exportSemester,
    sections,
    subjects,
    accessibleSessions,
    records,
    cohortUsers,
    policy,
  ]);

  const handleConfirmDownload = () => {
    runConfigurableAttendanceExport(
      {
        targetType: exportTargetType,
        sectionId: selectedSectionId,
        studentId: exportTargetType === 'student' ? exportStudentId : undefined,
        subjectId: exportSubjectId,
        periodType: exportPeriodType,
        sessionId: exportPeriodType === 'session' ? exportSessionId : undefined,
        fromDate: exportPeriodType === 'range' ? exportFromDate : undefined,
        toDate: exportPeriodType === 'range' ? exportToDate : undefined,
        academicYear: exportPeriodType === 'semester' ? exportAcademicYear : undefined,
        semester: exportPeriodType === 'semester' ? exportSemester : undefined,
        format: exportFormat,
      },
      {
        sections,
        subjects,
        classes: accessibleSessions,
        records,
        cohortUsers,
        policy,
      }
    );
    setExportModalOpen(false);
  };

  return (
    <div className="space-y-4">
      {/* Compact Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E3D2B4] pb-3">
        <h1 className="text-2xl font-semibold text-[#165B33]">Attendance History</h1>

        <button
          type="button"
          onClick={() => openExportModal('section')}
          className="inline-flex items-center gap-1.5 rounded bg-[#165B33] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#104526] transition-colors whitespace-nowrap"
        >
          <Download className="w-3.5 h-3.5" />
          <span>Download Attendance</span>
        </button>
      </div>

      {/* Compact Horizontal Filter Toolbar */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 rounded border border-[#E3D2B4] bg-white p-3">
        <div>
          <label className="block text-[11px] font-medium text-[#6B5A4C] mb-1">Section</label>
          <select
            value={selectedSectionId}
            onChange={(e) => setSelectedSectionId(e.target.value)}
            className="w-full rounded border border-[#E3D2B4] bg-white px-2.5 py-1.5 text-xs text-[#241710] focus:border-[#165B33] focus:outline-none"
          >
            {assignedSections.map((sec) => (
              <option key={sec.id} value={sec.id}>
                {sec.displayName}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="block text-[11px] font-medium text-[#6B5A4C] mb-1">Subject</label>
          <select
            value={selectedSubjectId}
            onChange={(e) => setSelectedSubjectId(e.target.value)}
            className="w-full rounded border border-[#E3D2B4] bg-white px-2.5 py-1.5 text-xs text-[#241710] focus:border-[#165B33] focus:outline-none"
          >
            <option value="ALL">All Assigned Subjects</option>
            {availableSubjectsForSection.map((sub) => (
              <option key={sub.id} value={sub.id}>
                {sub.code} – {sub.name}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="block text-[11px] font-medium text-[#6B5A4C] mb-1">Date</label>
          <select
            value={selectedDate}
            onChange={(e) => setSelectedDate(e.target.value)}
            disabled={availableDates.length === 0}
            className="w-full rounded border border-[#E3D2B4] bg-white px-2.5 py-1.5 text-xs text-[#241710] focus:border-[#165B33] focus:outline-none disabled:bg-[#FAF3E3]/50"
          >
            {availableDates.length === 0 ? (
              <option value="">No dates available</option>
            ) : (
              availableDates.map((d) => (
                <option key={d} value={d}>
                  {formatFullDate(d)}
                </option>
              ))
            )}
          </select>
        </div>

        <div>
          <label className="block text-[11px] font-medium text-[#6B5A4C] mb-1">Class Session</label>
          <select
            value={currentSession?.id || ''}
            onChange={(e) => setSelectedSessionId(e.target.value)}
            disabled={dateSessions.length === 0}
            className="w-full rounded border border-[#E3D2B4] bg-white px-2.5 py-1.5 text-xs text-[#241710] focus:border-[#165B33] focus:outline-none disabled:bg-[#FAF3E3]/50"
          >
            {dateSessions.length === 0 ? (
              <option value="">No sessions available</option>
            ) : (
              dateSessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.startTime}–{s.endTime} · {s.resolvedSubjectCode} (
                  {s.attendanceSubmitted || s.status === 'Conducted' ? 'Conducted' : 'Open'})
                </option>
              ))
            )}
          </select>
        </div>
      </div>

      {currentSession ? (
        <>
          {/* One Compact Summary Line + Inline Search */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#6B5A4C]">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 tabular-nums">
              <strong className="font-semibold text-[#165B33]">
                {currentSession.resolvedSubjectCode} · {currentSession.resolvedSubjectName}
              </strong>
              <span>·</span>
              <span>
                {currentSession.sectionDisplayName} · {formatShortDate(currentSession.date)},{' '}
                {currentSession.startTime}–{currentSession.endTime} ({currentSession.classroom})
              </span>
              <span>·</span>
              <span>
                Enrolled: <strong className="text-[#241710]">{summary.totalEnrolled}</strong>
              </span>
              <span>
                Present: <strong className="text-[#165B33]">{summary.present}</strong>
              </span>
              <span>
                Absent: <strong className="text-[#B42318]">{summary.absent}</strong>
              </span>
              <span>
                Excused: <strong className="text-[#DF6A24]">{summary.excused}</strong>
              </span>
              {summary.pending > 0 && (
                <span>
                  Pending: <strong className="text-[#6B5A4C]">{summary.pending}</strong>
                </span>
              )}
              <span>
                <strong className="text-[#165B33]">{summary.percentage}%</strong>
              </span>
            </div>

            <div className="relative w-56">
              <Search className="w-3.5 h-3.5 text-[#6B5A4C] absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={studentSearch}
                onChange={(e) => setStudentSearch(e.target.value)}
                placeholder="Search USN or name"
                className="w-full rounded border border-[#E3D2B4] bg-white pl-8 pr-2.5 py-1 text-xs text-[#241710] focus:border-[#165B33] focus:outline-none"
              />
            </div>
          </div>

          {/* Main Student Roster Table */}
          <div className="overflow-x-auto rounded border border-[#E3D2B4] bg-white">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#E3D2B4] bg-[#FFFDF8] text-xs font-semibold text-[#6B5A4C]">
                  <th className="py-2.5 px-3.5 w-36">USN</th>
                  <th className="py-2.5 px-3.5">Student Name</th>
                  <th className="py-2.5 px-3.5 w-36">Status</th>
                  <th className="py-2.5 px-3.5 w-44">Method</th>
                  <th className="py-2.5 px-3.5 w-28">Timestamp</th>
                  <th className="py-2.5 px-3.5 text-right w-40">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E3D2B4] text-sm">
                {visibleRoster.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-6 px-4 text-center text-xs text-[#6B5A4C]">
                      No students found for this session.
                    </td>
                  </tr>
                ) : (
                  visibleRoster.map((item) => {
                    const stu = item.student;
                    return (
                      <tr key={stu.id} className="hover:bg-[#FAF3E3]/55">
                        <td className="py-2.5 px-3.5 font-mono text-xs text-[#241710] whitespace-nowrap">
                          {stu.identifier}
                        </td>
                        <td className="py-2.5 px-3.5 font-medium text-[#241710] whitespace-nowrap">
                          {stu.name}
                        </td>
                        <td className="py-2.5 px-3.5 whitespace-nowrap">
                          {item.status === 'Present' && (
                            <span className="inline-block rounded px-2 py-0.5 text-[11px] font-semibold bg-[#165B33]/10 text-[#165B33]">
                              Present
                            </span>
                          )}
                          {item.status === 'Absent' && (
                            <span className="inline-block rounded px-2 py-0.5 text-[11px] font-semibold bg-[#B42318]/10 text-[#B42318]">
                              {item.isInferredAbsent ? 'Absent (Inferred)' : 'Absent'}
                            </span>
                          )}
                          {item.status === 'Excused' && (
                            <span className="inline-block rounded px-2 py-0.5 text-[11px] font-semibold bg-[#DF6A24]/10 text-[#DF6A24]">
                              Excused
                            </span>
                          )}
                          {item.status === 'Pending' && (
                            <span className="inline-block rounded px-2 py-0.5 text-[11px] font-semibold bg-[#FAF3E3] text-[#6B5A4C]">
                              Pending
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-3.5 text-xs text-[#6B5A4C] whitespace-nowrap">
                          {item.method}
                        </td>
                        <td className="py-2.5 px-3.5 font-mono text-xs text-[#6B5A4C] whitespace-nowrap">
                          {item.timestamp}
                        </td>
                        <td className="py-2.5 px-3.5 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => openExportModal('student', stu.id)}
                              title={`Download attendance report for ${stu.name}`}
                              className="inline-flex items-center gap-1 rounded border border-[#E3D2B4] bg-[#FFFDF8] px-2 py-0.5 text-[11px] font-medium text-[#241710] hover:bg-[#FAF3E3] transition-colors"
                            >
                              <Download className="w-3 h-3 text-[#DF6A24]" />
                              <span>Export</span>
                            </button>
                            {item.recordId && (
                              <button
                                type="button"
                                onClick={() => onStartCorrectionForRecord(item.recordId!)}
                                className="rounded border border-[#E3D2B4] bg-white px-2 py-0.5 text-[11px] font-medium text-[#165B33] hover:bg-[#FAF3E3] transition-colors"
                              >
                                Correction
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <div className="rounded border border-[#E3D2B4] bg-white p-4 text-xs text-[#6B5A4C]">
          No historical class sessions match the selected filters.
        </div>
      )}

      {/* Configurable Attendance Download Modal */}
      {exportModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="download-modal-title"
        >
          <div className="w-full max-w-lg rounded-md border border-[#E3D2B4] bg-white shadow-lg">
            <div className="flex items-center justify-between border-b border-[#E3D2B4] px-5 py-3.5 bg-[#FFFDF8] rounded-t-md">
              <h2 id="download-modal-title" className="text-base font-semibold text-[#165B33]">
                Download Attendance
              </h2>
              <button
                type="button"
                onClick={() => setExportModalOpen(false)}
                className="rounded p-1 text-[#6B5A4C] hover:bg-[#FAF3E3] hover:text-[#241710]"
                aria-label="Close download modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs">
              {/* WHOSE ATTENDANCE */}
              <div className="space-y-1.5">
                <label className="block font-semibold text-[#6B5A4C] uppercase tracking-wide text-[11px]">
                  Whose Attendance
                </label>
                <div className="inline-flex rounded border border-[#E3D2B4] bg-[#FAF3E3] p-0.5">
                  <button
                    type="button"
                    onClick={() => setExportTargetType('section')}
                    className={`rounded px-3 py-1.5 font-medium transition-colors ${
                      exportTargetType === 'section'
                        ? 'bg-[#165B33] text-white'
                        : 'text-[#6B5A4C] hover:text-[#241710]'
                    }`}
                  >
                    Entire Section
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setExportTargetType('student');
                      if (!exportStudentId && sectionEnrolledStudents[0]) {
                        setExportStudentId(sectionEnrolledStudents[0].id);
                      }
                    }}
                    className={`rounded px-3 py-1.5 font-medium transition-colors ${
                      exportTargetType === 'student'
                        ? 'bg-[#165B33] text-white'
                        : 'text-[#6B5A4C] hover:text-[#241710]'
                    }`}
                  >
                    Individual Student
                  </button>
                </div>

                {exportTargetType === 'student' && (
                  <select
                    value={exportStudentId}
                    onChange={(e) => setExportStudentId(e.target.value)}
                    className="mt-1.5 w-full rounded border border-[#E3D2B4] bg-white px-3 py-2 text-xs text-[#241710] focus:border-[#165B33] focus:outline-none"
                  >
                    {sectionEnrolledStudents.map((stu) => (
                      <option key={stu.id} value={stu.id}>
                        {stu.identifier} — {stu.name}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {/* SUBJECT */}
              <div className="space-y-1.5">
                <label className="block font-semibold text-[#6B5A4C] uppercase tracking-wide text-[11px]">
                  Subject
                </label>
                <select
                  value={exportSubjectId}
                  onChange={(e) => setExportSubjectId(e.target.value)}
                  className="w-full rounded border border-[#E3D2B4] bg-white px-3 py-2 text-xs text-[#241710] focus:border-[#165B33] focus:outline-none"
                >
                  <option value="ALL">All Subjects</option>
                  {availableSubjectsForSection.map((sub) => (
                    <option key={sub.id} value={sub.id}>
                      {sub.code} – {sub.name}
                    </option>
                  ))}
                </select>
              </div>

              {/* ATTENDANCE PERIOD */}
              <div className="space-y-2">
                <label className="block font-semibold text-[#6B5A4C] uppercase tracking-wide text-[11px]">
                  Attendance Period
                </label>
                <div className="grid grid-cols-2 gap-1.5">
                  {(
                    [
                      { id: 'session', label: 'Selected Class Session' },
                      { id: 'range', label: 'Custom Date Range' },
                      { id: 'semester', label: 'Entire Semester' },
                      { id: 'all', label: 'All Available History' },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setExportPeriodType(opt.id)}
                      className={`rounded border px-2.5 py-1.5 text-left font-medium transition-colors ${
                        exportPeriodType === opt.id
                          ? 'border-[#DF6A24] bg-[#DF6A24]/10 text-[#241710]'
                          : 'border-[#E3D2B4] bg-white text-[#6B5A4C] hover:bg-[#FAF3E3]/50'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                {exportPeriodType === 'session' && (
                  <select
                    value={exportSessionId}
                    onChange={(e) => setExportSessionId(e.target.value)}
                    className="w-full rounded border border-[#E3D2B4] bg-white px-3 py-2 text-xs text-[#241710] focus:border-[#165B33] focus:outline-none"
                  >
                    {accessibleSessions
                      .filter((s) => s.sectionId === selectedSectionId)
                      .map((s) => (
                        <option key={s.id} value={s.id}>
                          {formatFullDate(s.date)} · {s.startTime}–{s.endTime} · {s.resolvedSubjectCode}
                        </option>
                      ))}
                  </select>
                )}

                {exportPeriodType === 'range' && (
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="block text-[11px] text-[#6B5A4C] mb-1">From Date</label>
                      <input
                        type="date"
                        value={exportFromDate}
                        onChange={(e) => setExportFromDate(e.target.value)}
                        className="w-full rounded border border-[#E3D2B4] bg-white px-2.5 py-1.5 text-xs text-[#241710]"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-[#6B5A4C] mb-1">To Date</label>
                      <input
                        type="date"
                        value={exportToDate}
                        onChange={(e) => setExportToDate(e.target.value)}
                        className="w-full rounded border border-[#E3D2B4] bg-white px-2.5 py-1.5 text-xs text-[#241710]"
                      />
                    </div>
                  </div>
                )}

                {exportPeriodType === 'semester' && (
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="block text-[11px] text-[#6B5A4C] mb-1">Academic Year</label>
                      <select
                        value={exportAcademicYear}
                        onChange={(e) => setExportAcademicYear(e.target.value)}
                        className="w-full rounded border border-[#E3D2B4] bg-white px-2.5 py-1.5 text-xs text-[#241710]"
                      >
                        {academicYearsList.map((yr) => (
                          <option key={yr} value={yr}>
                            {yr}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] text-[#6B5A4C] mb-1">Semester</label>
                      <select
                        value={exportSemester}
                        onChange={(e) => setExportSemester(Number(e.target.value))}
                        className="w-full rounded border border-[#E3D2B4] bg-white px-2.5 py-1.5 text-xs text-[#241710]"
                      >
                        {semestersList.map((sem) => (
                          <option key={sem} value={sem}>
                            Semester {sem}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}
              </div>

              {/* FORMAT */}
              <div className="space-y-1.5">
                <label className="block font-semibold text-[#6B5A4C] uppercase tracking-wide text-[11px]">
                  Format
                </label>
                <div className="inline-flex rounded border border-[#E3D2B4] bg-[#FAF3E3] p-0.5">
                  {(
                    [
                      { id: 'xlsx', label: 'Excel (.xlsx)' },
                      { id: 'pdf', label: 'PDF (.pdf)' },
                      { id: 'csv', label: 'CSV (.csv)' },
                    ] as const
                  ).map((fmt) => (
                    <button
                      key={fmt.id}
                      type="button"
                      onClick={() => setExportFormat(fmt.id)}
                      className={`rounded px-3 py-1.5 font-medium transition-colors ${
                        exportFormat === fmt.id
                          ? 'bg-[#DF6A24] text-white'
                          : 'text-[#6B5A4C] hover:text-[#241710]'
                      }`}
                    >
                      {fmt.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* DOWNLOAD PREVIEW */}
              {exportPreview && (
                <div className="rounded border border-[#E3D2B4] bg-[#FFFDF8] px-3 py-2 text-xs text-[#241710] font-medium">
                  {exportPreview.previewSummary}
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-[#E3D2B4] px-5 py-3 bg-[#FFFDF8] rounded-b-md">
              <button
                type="button"
                onClick={() => setExportModalOpen(false)}
                className="rounded border border-[#E3D2B4] bg-white px-3.5 py-1.5 text-xs font-medium text-[#6B5A4C] hover:bg-[#FAF3E3]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!exportPreview || exportPreview.students.length === 0 || exportPreview.sessions.length === 0}
                onClick={handleConfirmDownload}
                className="inline-flex items-center gap-1.5 rounded bg-[#165B33] px-4 py-1.5 text-xs font-medium text-white hover:bg-[#104526] disabled:opacity-50"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Download {exportFormat.toUpperCase()}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
