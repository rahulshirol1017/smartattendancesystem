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
  console.log(' VTU SMART ATTENDANCE - SECTION SYNC & AUTO QR CLOSURE TEST ');
  console.log('================================================================\n');

  const repo = new DataRepository(LOCAL_DB_PATH, PRIVATE_UPLOAD_DIR);
  await repo.initialize();

  // STEP 1: Verify CSBS B 4 Enrolled Students
  console.log('[STEP 1] Verifying 4 Enrolled Students in CSBS Section B:');
  const allUsers = await repo.listAllUsers();
  const csbsBStudents = allUsers
    .filter((u) => u.role === 'student' && u.sectionId === 'sec-csbs-b' && u.accountStatus === 'Active')
    .sort((a, b) => a.identifier.localeCompare(b.identifier));

  assert.strictEqual(csbsBStudents.length, 4, 'Expected exactly 4 active students in CSBS Section B');
  for (const s of csbsBStudents) {
    console.log(`  - ${s.identifier}: ${s.name} (ID: ${s.id})`);
  }
  console.log('✅ PASS: Exactly 4 authentic students confirmed in CSBS B.\n');

  // STEP 2: Faculty opens Dynamic QR for CSBS B
  console.log('[STEP 2] Faculty Opens Dynamic QR Session for CSBS Section B:');
  const faculty = (await repo.listAllUsers()).find(
    (u) => u.role === 'faculty' && u.accountStatus === 'Active'
  )!;
  assert(faculty, 'Faculty user found');

  const testSubject = (await repo.getSubjects()).find((s) => s.code === 'BCS502') || (await repo.getSubjects())[0];
  const now = Date.now();

  const qrSession = await repo.createQrSession({
    sectionId: 'sec-csbs-b',
    subjectId: testSubject.id,
    durationMinutes: 5,
    classroom: 'VB G17',
    faculty,
  });

  assert.strictEqual(qrSession.sectionId, 'sec-csbs-b', 'QR Session must belong to CSBS Section B');
  assert.strictEqual(qrSession.status, 'ACTIVE', 'QR Session must be ACTIVE initially');
  assert(qrSession.classId, 'QR Session must bind a common classId');
  console.log(`  - Created QR Session ID: ${qrSession.id}`);
  console.log(`  - Bound Common Class ID: ${qrSession.classId}`);
  console.log(`  - Section: ${qrSession.sectionDisplayName} (${qrSession.sectionId})`);
  console.log(`  - Total Enrolled: ${qrSession.totalEnrolled}`);
  assert.strictEqual(qrSession.totalEnrolled, 4, 'Enrolled cohort count must be 4');
  console.log('✅ PASS: QR Session initialized with CSBS B section binding.\n');

  // STEP 3: Automatic Section Matching Test
  console.log('[STEP 3] Testing Automatic Section Matching:');
  // Verify that looking up sessions by sectionId or classId finds CSBS B and NEVER defaults to Section A
  const targetClass = await repo.getClassById(qrSession.classId);
  assert(targetClass, 'Target ClassSession must exist');
  assert.strictEqual(targetClass.sectionId, 'sec-csbs-b', 'Target ClassSession must belong to CSBS B');
  assert.notStrictEqual(targetClass.sectionId, 'sec-csbs-a', 'Must NEVER resolve to CSBS Section A');
  console.log(`  - Derived Class Section: ${targetClass.sectionDisplayName} (${targetClass.sectionId})`);
  console.log(`  - Course: ${targetClass.subjectCode} — ${targetClass.subjectName}`);
  console.log('✅ PASS: Automatic Section Matching correctly matches CSBS B, not CSBS A.\n');

  // STEP 4: Student 1 scans QR and successfully verifies
  console.log('[STEP 4] Student 1 (Rahul Shirol - 2VX24CB069) Scans Dynamic QR:');
  const student1 = csbsBStudents.find((s) => s.identifier === '2VX24CB069')!;
  const scanResult1 = await repo.submitQrAttendanceAttempt({
    sessionId: qrSession.id,
    qrToken: qrSession.currentQrToken,
    student: student1,
    latitude: 15.85,
    longitude: 74.5,
    accuracy: 10,
    deviceFingerprint: 'stu1-mobile-iphone',
    devicePlatform: 'iPhone / Safari Mobile',
    browserName: 'Mobile Safari',
  });

  assert.strictEqual(scanResult1.classification, 'VERIFIED');
  assert.strictEqual(scanResult1.success, true);
  console.log(`  - Classification: ${scanResult1.classification}`);
  console.log(`  - Message: ${scanResult1.message}`);

  // Check official record in attendancerecords
  const recsAfter1 = await repo.getRecordsForClass(qrSession.classId);
  const recStu1 = recsAfter1.find((r) => r.studentId === student1.id);
  assert(recStu1, 'Official record for Student 1 must exist');
  assert.strictEqual(recStu1.status, 'Present');
  assert.strictEqual(recStu1.recordSource, 'QR Geoverified');
  console.log(`  - Saved in attendancerecords: Status = ${recStu1.status}, Source = ${recStu1.recordSource}`);

  // Safety Condition Check: 3 students still pending, QR session must stay ACTIVE!
  const qrCheck1 = await repo.getQrSessionById(qrSession.id);
  assert.strictEqual(qrCheck1?.status, 'ACTIVE', 'QR session must NOT close when 3 students are still pending');
  console.log('✅ PASS: Student 1 marked PRESENT via QR. Session remains ACTIVE (3 students pending).\n');

  // STEP 5: Teacher manually marks Student 2 as PRESENT
  console.log('[STEP 5] Teacher Manually Marks Student 2 (PUTTRAJ GALAGI - 2VX24CB067) as PRESENT:');
  const student2 = csbsBStudents.find((s) => s.identifier === '2VX24CB067')!;
  const manualResult2 = await repo.createOrUpdateAttendanceRecord({
    classId: qrSession.classId,
    studentId: student2.id,
    status: 'Present',
    recordSource: 'Faculty Register',
    actor: { id: faculty.id, name: faculty.name, role: faculty.role },
    reason: 'Manual attendance register marking',
  });

  assert.strictEqual(manualResult2.record.status, 'Present');
  assert.strictEqual(manualResult2.record.recordSource, 'Faculty Register');

  // Verify manual attendance is NOT fabricated into QR scan attempts, AND IS reflected accurately in the unified roster
  const qrAttemptsAfter2 = await repo.listAttendanceAttempts(qrSession.id);
  const fabricatedStu2Attempt = qrAttemptsAfter2.find((a) => a.studentId === student2.id);
  assert.strictEqual(fabricatedStu2Attempt, undefined, 'Manual marking must NEVER be fabricated as a QR scan attempt');

  const unifiedAfter2 = await repo.getClassAttendanceRoster(qrSession.classId!);
  const stu1Roster = unifiedAfter2.roster.find((r) => r.studentId === student1.id)!;
  const stu2Roster = unifiedAfter2.roster.find((r) => r.studentId === student2.id)!;
  assert.strictEqual(stu1Roster.status, 'Present');
  assert.strictEqual(stu1Roster.verificationMethod, 'QR');
  assert.strictEqual(stu2Roster.status, 'Present');
  assert.strictEqual(stu2Roster.verificationMethod, 'Manual');
  assert.strictEqual(stu2Roster.recordSource, 'Faculty Register');
  console.log(`  - Student 1 in unified roster: ${stu1Roster.status} (Method: ${stu1Roster.verificationMethod})`);
  console.log(`  - Student 2 in unified roster: ${stu2Roster.status} (Method: ${stu2Roster.verificationMethod}, Source: ${stu2Roster.recordSource})`);

  // Safety Condition Check: 2 students still pending, QR session must stay ACTIVE!
  const qrCheck2 = await repo.getQrSessionById(qrSession.id);
  assert.strictEqual(qrCheck2?.status, 'ACTIVE', 'QR session must NOT close when 2 students are still pending');
  console.log('✅ PASS: Student 2 marked PRESENT manually, synced to QR roster as Manual (no fake QR attempt). Session remains ACTIVE.\n');

  // STEP 6: Teacher marks Student 3 and Student 4 as ABSENT
  console.log('[STEP 6] Teacher Manually Marks Student 3 & 4 as ABSENT:');
  const student3 = csbsBStudents.find((s) => s.identifier === '2VX24CB070')!;
  const student4 = csbsBStudents.find((s) => s.identifier === '2VX24CB072')!;

  console.log('  - Marking Student 3 (RAKESH NAIK - 2VX24CB070) ABSENT...');
  await repo.createOrUpdateAttendanceRecord({
    classId: qrSession.classId,
    studentId: student3.id,
    status: 'Absent',
    recordSource: 'Faculty Register',
    actor: { id: faculty.id, name: faculty.name, role: faculty.role },
  });

  // Verify that with 1 student still pending, QR session is STILL active
  const qrCheck3 = await repo.getQrSessionById(qrSession.id);
  assert.strictEqual(qrCheck3?.status, 'ACTIVE', 'QR session must NOT close while 1 student is still pending');
  console.log('    ✓ 1 student still pending: QR session verified ACTIVE.');

  console.log('  - Marking Student 4 (RAMAPPA NAIK - 2VX24CB072) ABSENT...');
  await repo.createOrUpdateAttendanceRecord({
    classId: qrSession.classId,
    studentId: student4.id,
    status: 'Absent',
    recordSource: 'Faculty Register',
    actor: { id: faculty.id, name: faculty.name, role: faculty.role },
  });

  console.log('✅ PASS: Students 3 & 4 marked ABSENT in official records.\n');

  // STEP 7: Verify Automatic Dynamic QR Closure
  console.log('[STEP 7] Verifying Automatic Dynamic QR Session Closure:');
  const qrFinal = await repo.getQrSessionById(qrSession.id);
  assert(qrFinal, 'QR session must exist');
  assert.strictEqual(qrFinal.status, 'CLOSED', 'QR session MUST automatically close once all 4 students are finalized');
  assert(qrFinal.closedAt, 'QR session closedAt timestamp must be recorded');
  console.log(`  - QR Session Status: ${qrFinal.status}`);
  console.log(`  - Closed At: ${qrFinal.closedAt}`);

  // Verify token refresh is rejected
  let tokenRefreshRejected = false;
  try {
    await repo.refreshQrToken(qrSession.id, faculty.id, faculty.role);
  } catch (err: any) {
    tokenRefreshRejected = true;
    console.log(`  - Token rotation after closure: REJECTED (${err.message})`);
  }
  assert.strictEqual(tokenRefreshRejected, true, 'Token refresh must be rejected after auto-closure');

  // Verify new scan attempts against closed session are rejected
  const lateScanAttempt = await repo.submitQrAttendanceAttempt({
    sessionId: qrSession.id,
    qrToken: qrSession.currentQrToken,
    student: student3,
    latitude: 15.85,
    longitude: 74.5,
    accuracy: 10,
    deviceFingerprint: 'late-scan-device',
    devicePlatform: 'Android',
    browserName: 'Chrome Mobile',
  });
  assert.strictEqual(lateScanAttempt.classification, 'REJECTED');
  console.log(`  - Post-closure scan claim: REJECTED (${lateScanAttempt.attempt.rejectionOrReviewReason})`);
  console.log('✅ PASS: Automatic QR Closure verified: status CLOSED, rotation stopped, new claims rejected.\n');

  // STEP 8: Verify Class Session and Final Roster Consistency
  console.log('[STEP 8] Final Attendance Consistency Verification:');
  const finalClassSession = await repo.getClassById(qrSession.classId);
  assert(finalClassSession, 'Class session must exist');
  assert.strictEqual(finalClassSession.status, 'Conducted');
  assert.strictEqual(finalClassSession.attendanceSubmitted, true);
  console.log(`  - ClassSession Status: ${finalClassSession.status}, AttendanceSubmitted: ${finalClassSession.attendanceSubmitted}`);

  const finalRecords = await repo.getRecordsForClass(qrSession.classId);
  assert.strictEqual(finalRecords.length, 4, 'Exactly 4 records must exist in attendancerecords');

  console.log('\nFinal Official Academic Attendance Roster:');
  console.log('---------------------------------------------------------------------------------------------------');
  console.log('| USN        | Name            | Status  | Record Source    | Verification Method | ID');
  console.log('---------------------------------------------------------------------------------------------------');
  for (const stu of csbsBStudents) {
    const rec = finalRecords.find((r) => r.studentId === stu.id)!;
    assert(rec, `Record for ${stu.name} must exist`);
    const method = rec.recordSource === 'QR Geoverified' ? 'QR Geoverified' : 'Faculty Manual';
    console.log(`| ${stu.identifier.padEnd(10)} | ${stu.name.padEnd(15)} | ${rec.status.padEnd(7)} | ${rec.recordSource.padEnd(16)} | ${method.padEnd(19)} | ${rec.id}`);
  }
  console.log('---------------------------------------------------------------------------------------------------\n');

  const presentRecs = finalRecords.filter((r) => r.status === 'Present');
  const absentRecs = finalRecords.filter((r) => r.status === 'Absent');
  assert.strictEqual(presentRecs.length, 2, '2 students should be Present');
  assert.strictEqual(absentRecs.length, 2, '2 students should be Absent');

  console.log('================================================================');
  console.log(' 🎉 ALL SECTION SYNC AND AUTOMATIC QR CLOSURE TESTS PASSED! ');
  console.log('================================================================\n');
}

runTest().catch((err) => {
  console.error('\n❌ TEST FAILED:', err);
  process.exit(1);
});
