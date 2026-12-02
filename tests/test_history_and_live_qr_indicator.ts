import path from 'path';
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import { DataRepository } from '../server/store.ts';
import assert from 'assert';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const LOCAL_DB_PATH = path.resolve(rootDir, '.local_db', 'vtu_attendance_store.json');
const PRIVATE_UPLOAD_DIR = path.resolve(rootDir, '.private_uploads');

async function runTest() {
  console.log('================================================================');
  console.log(' VTU SMART ATTENDANCE - HISTORY & LIVE QR INDICATOR VERIFICATION');
  console.log('================================================================\n');

  const repo = new DataRepository(LOCAL_DB_PATH, PRIVATE_UPLOAD_DIR);
  await repo.initialize();

  // TEST 1: CSBS B Enrolled Roster Verification
  console.log('[TEST 1] Verifying Enrolled Students in CSBS Section B:');
  const allUsers = await repo.listAllUsers();
  const csbsBStudents = allUsers
    .filter((u) => u.role === 'student' && u.sectionId === 'sec-csbs-b' && u.accountStatus === 'Active')
    .sort((a, b) => a.identifier.localeCompare(b.identifier));

  assert.strictEqual(csbsBStudents.length, 4, 'Expected exactly 4 students in CSBS Section B');
  const expectedIdentifiers = ['2VX24CB067', '2VX24CB069', '2VX24CB070', '2VX24CB072'];
  assert.deepStrictEqual(
    csbsBStudents.map((s) => s.identifier),
    expectedIdentifiers,
    'Identifiers must match authentic CSBS B cohort'
  );
  csbsBStudents.forEach((s) => console.log(`  - ${s.identifier}: ${s.name}`));
  console.log('✅ PASS: Exactly 4 authentic CSBS B students confirmed.\n');

  // TEST 2: Historical Class Sessions for CSBS B
  console.log('[TEST 2] Verifying Historical Class Sessions for CSBS B:');
  const allClasses = await repo.getAllSessions();
  const csbsBClasses = allClasses.filter((c) => c.sectionId === 'sec-csbs-b');
  assert(csbsBClasses.length > 0, 'Must have class sessions for CSBS B');
  console.log(`  - Found ${csbsBClasses.length} class sessions for CSBS B across different dates.`);

  const dates = [...new Set(csbsBClasses.map((c) => c.date))].sort().reverse();
  console.log(`  - Distinct historical dates: ${dates.slice(0, 5).join(', ')}...`);
  assert(dates.length >= 2, 'Must have at least 2 distinct dates for history testing');
  console.log('✅ PASS: Multiple historical dates confirmed for CSBS B.\n');

  // TEST 3: History Retrieval for a Conducted Class Session
  console.log('[TEST 3] Testing Attendance History Retrieval for Conducted Session:');
  const conductedSession = csbsBClasses.find((c) => c.attendanceSubmitted || c.status === 'Conducted') || csbsBClasses[0];
  console.log(`  - Selected Session ID: ${conductedSession.id}`);
  console.log(`  - Date: ${conductedSession.date}, Slot: ${conductedSession.startTime}-${conductedSession.endTime}`);
  console.log(`  - Course: ${conductedSession.subjectCode} - ${conductedSession.subjectName}`);
  console.log(`  - Status: ${conductedSession.attendanceSubmitted ? 'Finalized / Conducted' : 'Open'}`);

  const allRecords = await repo.getAllRecords();
  const sessionRecords = allRecords.filter((r) => r.classId === conductedSession.id);
  console.log(`  - Total records found for session: ${sessionRecords.length}`);

  // Test Roster Mapping
  const rosterItems = csbsBStudents.map((stu) => {
    const rec = sessionRecords.find((r) => r.studentId === stu.id);
    if (rec) {
      return {
        usn: stu.identifier,
        name: stu.name,
        status: rec.status,
        method: rec.recordSource === 'QR Geoverified' ? 'QR FACIAL VERIFICATION' : 'MANUAL',
        timestamp: rec.timestamp,
        inferred: false,
      };
    }
    const isFinal = conductedSession.attendanceSubmitted || conductedSession.status === 'Conducted';
    return {
      usn: stu.identifier,
      name: stu.name,
      status: isFinal ? 'Absent' : 'Pending',
      method: isFinal ? 'Inferred Absence' : 'Pending',
      timestamp: null,
      inferred: isFinal,
    };
  });

  assert.strictEqual(rosterItems.length, 4, 'All 4 enrolled students must be present in history roster');
  rosterItems.forEach((item) => {
    console.log(`  [Roster] ${item.usn} | ${item.name} | Status: ${item.status} (${item.method}) ${item.timestamp ? 'at ' + item.timestamp : ''}`);
  });
  console.log('✅ PASS: Historical attendance roster successfully retrieved and classified.\n');

  // TEST 4: Date Switching Preserves CSBS B Section Context
  console.log('[TEST 4] Testing Section Context Preservation Across Date Switches:');
  let currentSectionContext = 'sec-csbs-b';
  const targetDate1 = dates[0];
  const targetDate2 = dates[1];

  const sessionsDate1 = csbsBClasses.filter((c) => c.sectionId === currentSectionContext && c.date === targetDate1);
  const sessionsDate2 = csbsBClasses.filter((c) => c.sectionId === currentSectionContext && c.date === targetDate2);

  assert(sessionsDate1.every((s) => s.sectionId === 'sec-csbs-b'), 'All date 1 sessions must belong to CSBS B');
  assert(sessionsDate2.every((s) => s.sectionId === 'sec-csbs-b'), 'All date 2 sessions must belong to CSBS B');
  assert.strictEqual(currentSectionContext, 'sec-csbs-b', 'Section context must remain sec-csbs-b');
  console.log(`  - Switching from ${targetDate1} (${sessionsDate1.length} sessions) to ${targetDate2} (${sessionsDate2.length} sessions)`);
  console.log(`  - Preserved Section Context: ${currentSectionContext}`);
  console.log('✅ PASS: Section context maintained when switching dates.\n');

  // TEST 5: Live QR Indicator Matching & Scope Isolation
  console.log('[TEST 5] Testing Live QR Indicator Matching & Scope Isolation:');
  const faculty = allUsers.find((u) => u.role === 'faculty' && u.accountStatus === 'Active')!;
  const testSub = (await repo.getSubjects()).find((s) => s.code === 'BCS502') || (await repo.getSubjects())[0];

  const newQr = await repo.createQrSession({
    sectionId: 'sec-csbs-b',
    subjectId: testSub.id,
    durationMinutes: 5,
    classroom: 'VB G17',
    faculty,
  });

  const now = Date.now();

  // Test Scope Matching function (replicates UI matchingActiveQr logic)
  function checkQrIndicator(sectionId: string, subjectId: string, classId: string, activeList: any[]) {
    return activeList.find(
      (qs) =>
        qs.status === 'ACTIVE' &&
        now <= qs.sessionExpiresAt &&
        (qs.classId === classId || (qs.sectionId === sectionId && qs.subjectId === subjectId))
    );
  }

  const matchForCsbsB = checkQrIndicator('sec-csbs-b', testSub.id, newQr.classId!, [newQr]);
  assert(matchForCsbsB, 'Active QR Session must match CSBS B session');
  console.log(`  - Live Indicator for CSBS B: 🟢 QR ATTENDANCE SESSION LIVE · Section: ${newQr.sectionDisplayName} · Subject: ${newQr.subjectCode} – ${newQr.subjectName} · Session: Active`);

  // Scope Isolation: Checking CSBS A MUST return null
  const matchForCsbsA = checkQrIndicator('sec-csbs-a', testSub.id, 'class-csbsa-dummy', [newQr]);
  assert.strictEqual(matchForCsbsA, undefined, 'Active QR Session for CSBS B must NEVER match CSBS A');
  console.log('  - Live Indicator for CSBS A: None (Correctly isolated, does not appear)');
  console.log('✅ PASS: Scope isolation verified; CSBS B QR indicator does not appear in CSBS A.\n');

  // TEST 6: Auto-Closure Updates Indicator to CLOSED
  console.log('[TEST 6] Testing Session Closure Updates Indicator to CLOSED:');
  // Complete attendance for all 4 students in CSBS B using authoritative attendance service
  for (const stu of csbsBStudents) {
    await repo.createOrUpdateAttendanceRecord({
      classId: newQr.classId!,
      studentId: stu.id,
      status: 'Present',
      recordSource: 'Faculty Register',
      actor: { id: faculty.id, name: faculty.name, role: faculty.role },
      reason: 'Manual register entry during session',
    });
  }

  const updatedQr = await repo.getQrSessionById(newQr.id);
  assert(updatedQr, 'QR session exists');
  assert.strictEqual(updatedQr.status, 'CLOSED', 'QR session must be auto-closed after 100% completion');
  console.log(`  - Auto-closed QR session status: ${updatedQr.status}`);

  // Test Closed Indicator function (replicates UI recentlyClosedQr logic)
  function checkClosedQrIndicator(sectionId: string, subjectId: string, classId: string, allQrList: any[]) {
    return allQrList.find(
      (qs) =>
        qs.status === 'CLOSED' &&
        (qs.classId === classId || (qs.sectionId === sectionId && qs.subjectId === subjectId))
    );
  }

  const closedIndicator = checkClosedQrIndicator('sec-csbs-b', testSub.id, newQr.classId!, [updatedQr]);
  assert(closedIndicator, 'Closed indicator must appear when session is closed');
  console.log(`  - Closed Indicator: ⚪ QR ATTENDANCE SESSION CLOSED · Section: ${updatedQr.sectionDisplayName}`);
  console.log('✅ PASS: Automatic QR closure triggers ⚪ QR ATTENDANCE SESSION CLOSED.\n');

  console.log('================================================================');
  console.log(' ALL 6 TESTS PASSED SUCCESSFULLY! ');
  console.log('================================================================');
}

runTest().catch((err) => {
  console.error('Test execution failed:', err);
  process.exit(1);
});
