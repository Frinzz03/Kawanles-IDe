import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function loadEnv() {
  for (const filename of ['.env.local', '.env']) {
    const filePath = path.join(rootDir, filename);
    if (!fs.existsSync(filePath)) continue;
    for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
}
loadEnv();

const API_URL = process.env.VITE_API_URL;
const AUTH_URL = process.env.VITE_NEON_AUTH_URL;
const DATABASE_URL = process.env.DATABASE_URL;

async function createAuthUser(email, password, name) {
  const signUpRes = await fetch(`${AUTH_URL}/sign-up/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
    body: JSON.stringify({ email, password, name }),
  });
  const signUpData = await signUpRes.json();
  if (!signUpRes.ok) throw new Error(`Sign-up failed: ${JSON.stringify(signUpData)}`);

  const setCookies = signUpRes.headers.getSetCookie
    ? signUpRes.headers.getSetCookie()
    : [signUpRes.headers.get('set-cookie')].filter(Boolean);
  const cookieHeader = setCookies.map((c) => c.split(';')[0]).join('; ');

  const tokenRes = await fetch(`${AUTH_URL}/token`, {
    headers: { Cookie: cookieHeader, Origin: 'http://localhost:5173' },
  });
  const tokenData = await tokenRes.json();
  if (!tokenRes.ok || !tokenData.token) {
    throw new Error(`JWT token fetch failed: ${JSON.stringify(tokenData)}`);
  }
  return { userId: signUpData.user?.id, jwt: tokenData.token };
}

async function api(pathUrl, jwt, opts = {}) {
  const res = await fetch(`${API_URL}${pathUrl}`, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}),
      ...(opts.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

async function main() {
  console.log('=== E2E VERIFIKASI FITUR UJIAN (CBT RINGAN) ===');
  const stamp = Date.now();
  const createdAuthIds = [];
  let createdExamId = null;

  try {
    // 1. Create temporary teacher & student
    const teacher = await createAuthUser(`e2e.exam.guru.${stamp}@kawanles.test`, 'ExamPass123!', 'Guru E2E Ujian');
    createdAuthIds.push(teacher.userId);
    const student = await createAuthUser(`e2e.exam.siswa.${stamp}@kawanles.test`, 'ExamPass123!', 'Siswa E2E Ujian');
    createdAuthIds.push(student.userId);

    const tOnb = await api('/me/onboarding', teacher.jwt, {
      method: 'POST',
      body: JSON.stringify({ full_name: 'Guru E2E Ujian', role: 'teacher' }),
    });
    if (!tOnb.ok) throw new Error(`Teacher onboarding failed: ${JSON.stringify(tOnb.data)}`);

    const sOnb = await api('/me/onboarding', student.jwt, {
      method: 'POST',
      body: JSON.stringify({ full_name: 'Siswa E2E Ujian', role: 'student', grade_number: 4, school_name: 'SDN Gresik E2E' }),
    });
    if (!sOnb.ok) throw new Error(`Student onboarding failed: ${JSON.stringify(sOnb.data)}`);
    const studentProfileId = sOnb.data.studentProfile.id;
    console.log('[1] Temporary Teacher & Student created.');

    // 2. Pick Matematika Kelas 4 + 2 chapters
    const ov = await api('/curriculum/overview', teacher.jwt);
    const mat4 = ov.data.mappings.find((m) => m.subject_code === 'MAT' && Number(m.grade_number) === 4);
    const topRes = await api(`/curriculum/mappings/${mat4.id}/topics`, teacher.jwt);
    const topicIds = topRes.data.topics.slice(0, 2).map((t) => t.id);

    // 3. Teacher creates PTS exam with auto-pick 6 questions + PIN + locked discussion
    const createRes = await api('/teacher/exams', teacher.jwt, {
      method: 'POST',
      body: JSON.stringify({
        subject_grade_mapping_id: mat4.id,
        activity_type: 'exam_midterm',
        title: `PTS E2E Matematika Kelas 4 (${stamp})`,
        topic_ids: topicIds,
        time_limit_minutes: 30,
        passing_score: 75,
        max_attempts: 1,
        access_pin: 'UJI99X',
        show_discussion: false,
        status: 'published',
        auto_pick_count: 6,
      }),
    });
    if (!createRes.ok || createRes.data.questions_attached !== 6) {
      throw new Error(`Create exam failed: ${JSON.stringify(createRes.data)}`);
    }
    createdExamId = createRes.data.exam.id;
    console.log(`[2] Exam created (${createdExamId}) with ${createRes.data.questions_attached} auto-picked questions.`);

    // 4. Student sees exam in /student/exams & dashboard active_exams
    const listRes = await api('/student/exams', student.jwt);
    const listedExam = listRes.data.exams?.find((e) => e.id === createdExamId);
    if (!listedExam || !listedExam.requires_pin) {
      throw new Error(`Exam not visible or requires_pin missing: ${JSON.stringify(listedExam)}`);
    }
    console.log('[3] Student sees exam in /student/exams with requires_pin=true.');

    // 5. Wrong PIN rejected, right PIN (lowercase) accepted
    const wrongPinRes = await api(`/student/exams/${createdExamId}/start`, student.jwt, {
      method: 'POST',
      body: JSON.stringify({ pin: 'SALAH' }),
    });
    if (wrongPinRes.status !== 403) {
      throw new Error(`Expected 403 on wrong PIN, got ${wrongPinRes.status}`);
    }

    const startRes = await api(`/student/exams/${createdExamId}/start`, student.jwt, {
      method: 'POST',
      body: JSON.stringify({ pin: 'uji99x' }),
    });
    if (!startRes.ok || !startRes.data.attempt_id) {
      throw new Error(`Start exam failed: ${JSON.stringify(startRes.data)}`);
    }
    const attemptId = startRes.data.attempt_id;
    console.log('[4] PIN validation passed (403 on wrong PIN, 201 on valid PIN).');

    // 6. Session fetch + Security check (no is_correct, no explanation)
    const sessRes = await api(`/student/exams/${createdExamId}/session`, student.jwt);
    if (!sessRes.ok || sessRes.data.questions?.length !== 6) {
      throw new Error(`Session failed: ${JSON.stringify(sessRes.data)}`);
    }
    const leaked = sessRes.data.questions.some(
      (q) => q.explanation !== undefined || q.options.some((o) => o.is_correct !== undefined)
    );
    if (leaked) throw new Error('SECURITY VIOLATION: is_correct or explanation leaked in /session!');
    console.log('[5] Session loaded with 6 shuffled questions & ZERO answer key leaks.');

    // 7. Auto-save answers + ragu-ragu flag & verify persistence on reload
    const q0 = sessRes.data.questions[0];
    const q1 = sessRes.data.questions[1];
    await api(`/student/exams/${createdExamId}/answer`, student.jwt, {
      method: 'POST',
      body: JSON.stringify({
        attempt_id: attemptId,
        question_id: q0.id,
        selected_option_id: q0.options[0].id,
        is_flagged: true,
      }),
    });
    await api(`/student/exams/${createdExamId}/answer`, student.jwt, {
      method: 'POST',
      body: JSON.stringify({
        attempt_id: attemptId,
        question_id: q1.id,
        selected_option_id: q1.options[1].id,
        is_flagged: false,
      }),
    });

    const sessReload = await api(`/student/exams/${createdExamId}/session`, student.jwt);
    if (
      sessReload.data.saved_answers?.[q0.id]?.selected_option_id !== q0.options[0].id ||
      sessReload.data.saved_answers?.[q0.id]?.is_flagged !== true
    ) {
      throw new Error(`Auto-save / ragu-ragu persistence failed: ${JSON.stringify(sessReload.data.saved_answers)}`);
    }
    console.log('[6] Auto-save answer & Ragu-ragu flag persisted across reload.');

    // 8. Submit & verify locked discussion (review === null, chapter_breakdown present)
    const subRes = await api(`/student/exams/${createdExamId}/submit`, student.jwt, {
      method: 'POST',
      body: JSON.stringify({ attempt_id: attemptId }),
    });
    if (!subRes.ok) throw new Error(`Submit failed: ${JSON.stringify(subRes.data)}`);

    const resLocked = await api(`/student/exams/${createdExamId}/results/${attemptId}`, student.jwt);
    if (!resLocked.ok || resLocked.data.review !== null || !resLocked.data.chapter_breakdown?.length) {
      throw new Error(`Locked result check failed: ${JSON.stringify(resLocked.data)}`);
    }
    console.log(
      `[7] Submitted! Score=${resLocked.data.percentage}, chapters=${resLocked.data.chapter_breakdown.length}, review=null (locked).`
    );

    // 9. Teacher results, open discussion, grant remedial, save parent note
    const tResults = await api(`/teacher/exams/${createdExamId}/results`, teacher.jwt);
    if (!tResults.ok || tResults.data.summary.participant_count !== 1) {
      throw new Error(`Teacher results failed: ${JSON.stringify(tResults.data)}`);
    }

    await api(`/teacher/exams/${createdExamId}`, teacher.jwt, {
      method: 'PATCH',
      body: JSON.stringify({ show_discussion: true }),
    });
    await api(`/teacher/exams/${createdExamId}/students/${studentProfileId}/action`, teacher.jwt, {
      method: 'POST',
      body: JSON.stringify({ action: 'grant_remedial' }),
    });
    await api(`/teacher/exams/${createdExamId}/students/${studentProfileId}/action`, teacher.jwt, {
      method: 'POST',
      body: JSON.stringify({ action: 'save_note', teacher_note: 'Pertahankan semangat belajar!' }),
    });

    const resUnlocked = await api(`/student/exams/${createdExamId}/results/${attemptId}`, student.jwt);
    if (!Array.isArray(resUnlocked.data.review) || resUnlocked.data.review.length !== 6) {
      throw new Error('Unlocked discussion did not return 6 review items!');
    }
    if (resUnlocked.data.teacher_note !== 'Pertahankan semangat belajar!') {
      throw new Error('Teacher note did not appear on student report!');
    }

    const lobbyAfter = await api(`/student/exams/${createdExamId}/lobby`, student.jwt);
    if (lobbyAfter.data.exam.allowed_attempts !== 2) {
      throw new Error(`Expected allowed_attempts=2 after remedial, got ${lobbyAfter.data.exam.allowed_attempts}`);
    }
    console.log('[8] Teacher unlocked discussion (6 review items visible), saved parent note, & granted +1 remedial!');
    console.log('=== SEMUA 8 UJI E2E FITUR UJIAN LULUS 100% ===');
  } finally {
    // Cleanup temporary E2E data from Neon Postgres so production stays spotless
    if (DATABASE_URL) {
      const client = new pg.Client({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } });
      await client.connect();
      try {
        if (createdExamId) {
          await client.query(`DELETE FROM attempts WHERE activity_id = $1`, [createdExamId]);
          await client.query(`DELETE FROM activities WHERE id = $1`, [createdExamId]);
        }
        if (createdAuthIds.length > 0) {
          await client.query(
            `DELETE FROM student_enrollments WHERE student_profile_id IN (SELECT sp.id FROM student_profiles sp JOIN profiles p ON p.id = sp.profile_id WHERE p.auth_user_id = ANY($1::text[]))`,
            [createdAuthIds]
          );
          await client.query(
            `DELETE FROM student_profiles WHERE profile_id IN (SELECT id FROM profiles WHERE auth_user_id = ANY($1::text[]))`,
            [createdAuthIds]
          );
          await client.query(`DELETE FROM profiles WHERE auth_user_id = ANY($1::text[])`, [createdAuthIds]);
          await client.query(`DELETE FROM neon_auth."user" WHERE id = ANY($1::uuid[])`, [createdAuthIds]).catch(() => {});
        }
        console.log('[CLEANUP] Data uji E2E berhasil dibersihkan dari database.');
      } finally {
        await client.end();
      }
    }
  }
}

main().catch((err) => {
  console.error('E2E EXAM VERIFICATION FAILED:', err.message);
  process.exit(1);
});
