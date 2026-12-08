import { Hono } from "hono";
import { cors } from "hono/cors";
import { Pool } from "pg";
import { attachDatabasePool } from "@neon/functions";
import { S3Client, PutObjectCommand, GetObjectCommand, HeadBucketCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createRemoteJWKSet, jwtVerify } from "jose";

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 5,
});
attachDatabasePool(pool);

const BUCKET = "assets";
const s3 = new S3Client({
  forcePathStyle: true,
});

let jwksCache: ReturnType<typeof createRemoteJWKSet> | null = null;
function getJwks() {
  if (!jwksCache) {
    const jwksUrl = process.env.NEON_AUTH_JWKS_URL;
    if (!jwksUrl) throw new Error("NEON_AUTH_JWKS_URL is not configured");
    jwksCache = createRemoteJWKSet(new URL(jwksUrl));
  }
  return jwksCache;
}

type AuthUser = {
  authUserId: string;
  email: string | null;
  name: string | null;
  profile: {
    id: string;
    auth_user_id: string;
    email: string | null;
    full_name: string;
    role: "teacher" | "student";
    is_active: boolean;
  } | null;
  studentProfile: {
    id: string;
    profile_id: string;
    student_code: string | null;
    school_name: string | null;
    notes: string | null;
  } | null;
};

async function authenticate(req: Request): Promise<AuthUser | null> {
  const authHeader = req.headers.get("authorization") || req.headers.get("Authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;

  try {
    const { payload } = await jwtVerify(token, getJwks());
    const authUserId = String(payload.sub || "");
    if (!authUserId) return null;

    let email = typeof payload.email === "string" ? payload.email : null;
    let name = typeof payload.name === "string" ? payload.name : null;

    if (!email || !name) {
      const authUserRes = await pool
        .query(`SELECT email, name FROM neon_auth."user" WHERE id::text = $1 LIMIT 1`, [authUserId])
        .catch(() => ({ rows: [] as any[] }));
      if (authUserRes.rows[0]) {
        email = email || authUserRes.rows[0].email || null;
        name = name || authUserRes.rows[0].name || null;
      }
    }

    const profRes = await pool.query(
      `SELECT id, auth_user_id, email, full_name, role, is_active FROM profiles WHERE auth_user_id = $1`,
      [authUserId]
    );
    const profile = profRes.rows[0] || null;

    // Backfill email in profiles if missing
    if (profile && !profile.email && email) {
      await pool
        .query(`UPDATE profiles SET email = $1 WHERE id = $2`, [email, profile.id])
        .catch(() => {});
      profile.email = email;
    }

    let studentProfile = null;
    if (profile && profile.role === "student") {
      const spRes = await pool.query(
        `SELECT id, profile_id, student_code, school_name, notes FROM student_profiles WHERE profile_id = $1`,
        [profile.id]
      );
      studentProfile = spRes.rows[0] || null;
    }

    return {
      authUserId,
      email,
      name,
      profile,
      studentProfile,
    };
  } catch {
    return null;
  }
}

async function signAssetUrl(storageKey: string): Promise<string> {
  return getSignedUrl(
    s3,
    new GetObjectCommand({ Bucket: BUCKET, Key: storageKey }),
    { expiresIn: 3600 }
  );
}

const app = new Hono();

app.use(
  "*",
  cors({
    origin: (origin) => origin || "*",
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
    credentials: true,
  })
);

// ============================================================================
// 1. HEALTH CHECK (Postgres + Object Storage + Auth JWKS)
// ============================================================================
app.get("/", (c) =>
  c.json({
    service: "Web Modul Ajar Guru Les API",
    status: "ok",
    branch: process.env.NEON_BRANCH || "unknown",
  })
);

app.get("/health", async (c) => {
  try {
    const [tablesRes, subjectsRes, topicsRes] = await Promise.all([
      pool.query(
        `SELECT COUNT(*)::int AS count FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`
      ),
      pool.query(`SELECT COUNT(*)::int AS count FROM subjects`),
      pool.query(`SELECT COUNT(*)::int AS count FROM topics`),
    ]);

    let storageOk = false;
    try {
      await s3.send(new HeadBucketCommand({ Bucket: BUCKET }));
      storageOk = true;
    } catch {
      storageOk = false;
    }

    return c.json({
      ok: true,
      branch: process.env.NEON_BRANCH || null,
      services: {
        postgres: true,
        auth: Boolean(process.env.NEON_AUTH_BASE_URL && process.env.NEON_AUTH_JWKS_URL),
        objectStorage: storageOk,
        functions: true,
      },
      stats: {
        tables: tablesRes.rows[0].count,
        subjects: subjectsRes.rows[0].count,
        topics: topicsRes.rows[0].count,
      },
    });
  } catch (err: any) {
    return c.json({ ok: false, error: err.message }, 500);
  }
});

// ============================================================================
// 2. AUTH & ONBOARDING (/me)
// ============================================================================
app.get("/me", async (c) => {
  const user = await authenticate(c.req.raw);
  if (!user) return c.json({ error: "Unauthorized" }, 401);

  let enrollments: any[] = [];
  if (user.studentProfile) {
    const enrRes = await pool.query(
      `SELECT se.id, se.status, se.subject_grade_mapping_id,
              s.code AS subject_code, s.name AS subject_name,
              g.grade_number, g.name AS grade_name, el.code AS level_code,
              p.code AS phase_code, sgm.learning_status
       FROM student_enrollments se
       JOIN subject_grade_mappings sgm ON sgm.id = se.subject_grade_mapping_id
       JOIN subjects s ON s.id = sgm.subject_id
       JOIN grades g ON g.id = sgm.grade_id
       JOIN education_levels el ON el.id = g.education_level_id
       LEFT JOIN phases p ON p.id = sgm.phase_id
       WHERE se.student_profile_id = $1 AND se.status = 'active'
       ORDER BY g.grade_number, s.name`,
      [user.studentProfile.id]
    );
    enrollments = enrRes.rows;
  }

  return c.json({
    authUserId: user.authUserId,
    email: user.email,
    name: user.name,
    needsOnboarding: !user.profile,
    profile: user.profile,
    studentProfile: user.studentProfile,
    enrollments,
  });
});

app.post("/me/onboarding", async (c) => {
  const user = await authenticate(c.req.raw);
  if (!user) return c.json({ error: "Unauthorized" }, 401);

  const body = await c.req.json();
  const fullName = String(body.full_name || user.name || user.email || "Pengguna").trim();
  const role = body.role === "teacher" ? "teacher" : "student";
  const gradeNumber = Number(body.grade_number || 4);
  const schoolName = body.school_name ? String(body.school_name).trim() : null;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const profRes = await client.query(
      `INSERT INTO profiles (auth_user_id, email, full_name, role)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (auth_user_id) DO UPDATE
       SET email = COALESCE(EXCLUDED.email, profiles.email),
           full_name = EXCLUDED.full_name,
           role = EXCLUDED.role,
           updated_at = NOW()
       RETURNING id, auth_user_id, email, full_name, role, is_active`,
      [user.authUserId, user.email, fullName, role]
    );
    const profile = profRes.rows[0];
    let studentProfile = null;

    if (role === "student") {
      const code = `SIS-${gradeNumber}-${profile.id.slice(0, 6).toUpperCase()}`;
      const spRes = await client.query(
        `INSERT INTO student_profiles (profile_id, student_code, school_name)
         VALUES ($1, $2, $3)
         ON CONFLICT (profile_id) DO UPDATE
         SET school_name = COALESCE(EXCLUDED.school_name, student_profiles.school_name),
             updated_at = NOW()
         RETURNING id, profile_id, student_code, school_name, notes`,
        [profile.id, code, schoolName]
      );
      studentProfile = spRes.rows[0];

      // Auto-enroll student into all active subjects available for their grade
      if (gradeNumber >= 1 && gradeNumber <= 9) {
        await client.query(
          `INSERT INTO student_enrollments (student_profile_id, subject_grade_mapping_id, status)
           SELECT $1, sgm.id, 'active'
           FROM subject_grade_mappings sgm
           JOIN grades g ON g.id = sgm.grade_id
           WHERE g.grade_number = $2 AND sgm.is_active = TRUE
           ON CONFLICT (student_profile_id, subject_grade_mapping_id) DO NOTHING`,
          [studentProfile.id, gradeNumber]
        );
      }
    }

    await client.query("COMMIT");
    return c.json({ ok: true, profile, studentProfile });
  } catch (err: any) {
    await client.query("ROLLBACK");
    return c.json({ error: err.message }, 500);
  } finally {
    client.release();
  }
});

// ============================================================================
// 3. CURRICULUM OVERVIEW & TOPICS
// ============================================================================
app.get("/curriculum/overview", async (c) => {
  const [levels, grades, phases, subjects, mappings, cpElements] = await Promise.all([
    pool.query(`SELECT id, code, name FROM education_levels ORDER BY code`),
    pool.query(`
      SELECT g.id, g.grade_number, g.name, el.code AS level_code
      FROM grades g
      JOIN education_levels el ON el.id = g.education_level_id
      ORDER BY g.grade_number
    `),
    pool.query(`SELECT id, code, name, description FROM phases ORDER BY code`),
    pool.query(`SELECT id, code, name, description, is_active FROM subjects WHERE is_active = TRUE ORDER BY name`),
    pool.query(`
      SELECT sgm.id, sgm.subject_id, sgm.grade_id, sgm.phase_id,
             sgm.learning_status, sgm.curriculum_note,
             s.code AS subject_code, s.name AS subject_name,
             g.grade_number, g.name AS grade_name, el.code AS level_code,
             p.code AS phase_code,
             (SELECT COUNT(*)::int FROM topics t WHERE t.subject_grade_mapping_id = sgm.id AND t.status != 'archived') AS topic_count,
             (SELECT COUNT(*)::int FROM topics t WHERE t.subject_grade_mapping_id = sgm.id AND t.status = 'published') AS published_topic_count
      FROM subject_grade_mappings sgm
      JOIN subjects s ON s.id = sgm.subject_id
      JOIN grades g ON g.id = sgm.grade_id
      JOIN education_levels el ON el.id = g.education_level_id
      LEFT JOIN phases p ON p.id = sgm.phase_id
      WHERE sgm.is_active = TRUE
      ORDER BY g.grade_number, s.name
    `),
    pool.query(`
      SELECT ce.id, ce.subject_id, ce.phase_id, ce.code, ce.name, ce.description, s.code AS subject_code
      FROM cp_elements ce
      JOIN subjects s ON s.id = ce.subject_id
      ORDER BY s.code, ce.code
    `),
  ]);

  return c.json({
    education_levels: levels.rows,
    grades: grades.rows,
    phases: phases.rows,
    subjects: subjects.rows,
    mappings: mappings.rows,
    cp_elements: cpElements.rows,
  });
});

app.get("/curriculum/mappings/:mappingId/topics", async (c) => {
  const user = await authenticate(c.req.raw);
  const isTeacher = user?.profile?.role === "teacher";
  const mappingId = c.req.param("mappingId");

  const mappingRes = await pool.query(
    `SELECT sgm.id, sgm.learning_status, sgm.curriculum_note,
            s.code AS subject_code, s.name AS subject_name,
            g.grade_number, g.name AS grade_name, el.code AS level_code,
            p.code AS phase_code
     FROM subject_grade_mappings sgm
     JOIN subjects s ON s.id = sgm.subject_id
     JOIN grades g ON g.id = sgm.grade_id
     JOIN education_levels el ON el.id = g.education_level_id
     LEFT JOIN phases p ON p.id = sgm.phase_id
     WHERE sgm.id = $1`,
    [mappingId]
  );
  if (!mappingRes.rows[0]) return c.json({ error: "Pemetaan mapel tidak ditemukan" }, 404);

  const statusClause = isTeacher ? `t.status != 'archived'` : `t.status = 'published'`;
  const topicsRes = await pool.query(
    `SELECT t.id, t.code, t.title, t.description, t.sequence_number,
            t.curriculum_note, t.local_context, t.status, t.updated_at
     FROM topics t
     WHERE t.subject_grade_mapping_id = $1 AND ${statusClause}
     ORDER BY t.sequence_number`,
    [mappingId]
  );

  const topicIds = topicsRes.rows.map((t) => t.id);
  let subtopicsByTopic: Record<string, any[]> = {};

  if (topicIds.length > 0) {
    const subStatusClause = isTeacher ? `st.status != 'archived'` : `st.status = 'published'`;
    const subRes = await pool.query(
      `SELECT st.id, st.topic_id, st.code, st.title, st.description,
              st.sequence_number, st.status,
              (SELECT COUNT(*)::int FROM materials m WHERE m.subtopic_id = st.id AND m.status != 'archived') AS material_count,
              (SELECT COUNT(*)::int FROM activities a WHERE a.subtopic_id = st.id AND a.status != 'archived') AS activity_count,
              (SELECT vr.status FROM validation_records vr WHERE vr.subtopic_id = st.id ORDER BY vr.created_at DESC LIMIT 1) AS validation_status
       FROM subtopics st
       WHERE st.topic_id = ANY($1::uuid[]) AND ${subStatusClause}
       ORDER BY st.sequence_number`,
      [topicIds]
    );

    let progressMap: Record<string, string> = {};
    if (user?.studentProfile) {
      const progRes = await pool.query(
        `SELECT subtopic_id, progress_status FROM student_progress WHERE student_profile_id = $1`,
        [user.studentProfile.id]
      );
      for (const row of progRes.rows) {
        progressMap[row.subtopic_id] = row.progress_status;
      }
    }

    for (const st of subRes.rows) {
      if (!subtopicsByTopic[st.topic_id]) subtopicsByTopic[st.topic_id] = [];
      subtopicsByTopic[st.topic_id].push({
        ...st,
        progress_status: progressMap[st.id] || "not_started",
      });
    }
  }

  const topics = topicsRes.rows.map((t) => ({
    ...t,
    subtopics: subtopicsByTopic[t.id] || [],
  }));

  return c.json({ mapping: mappingRes.rows[0], topics });
});

// ============================================================================
// 4. SUBTOPIC DETAIL, MATERIALS & MEDIA PRESIGNED URLS
// ============================================================================
app.get("/subtopics/:subtopicId/detail", async (c) => {
  const user = await authenticate(c.req.raw);
  const isTeacher = user?.profile?.role === "teacher";
  const subtopicId = c.req.param("subtopicId");

  const stRes = await pool.query(
    `SELECT st.id, st.code, st.title, st.description, st.sequence_number,
            st.curriculum_note, st.local_context, st.status,
            t.id AS topic_id, t.code AS topic_code, t.title AS topic_title,
            sgm.id AS mapping_id, s.code AS subject_code, s.name AS subject_name,
            g.grade_number, g.name AS grade_name, p.code AS phase_code
     FROM subtopics st
     JOIN topics t ON t.id = st.topic_id
     JOIN subject_grade_mappings sgm ON sgm.id = t.subject_grade_mapping_id
     JOIN subjects s ON s.id = sgm.subject_id
     JOIN grades g ON g.id = sgm.grade_id
     LEFT JOIN phases p ON p.id = sgm.phase_id
     WHERE st.id = $1`,
    [subtopicId]
  );
  if (!stRes.rows[0]) return c.json({ error: "Submateri tidak ditemukan" }, 404);

  const matClause = isTeacher ? `status != 'archived'` : `status = 'published'`;
  const actClause = isTeacher ? `a.status != 'archived'` : `a.status = 'published'`;

  const [objRes, matRes, actRes, valRes] = await Promise.all([
    pool.query(
      `SELECT id, objective_code, description, sequence_number
       FROM learning_objectives WHERE subtopic_id = $1 ORDER BY sequence_number`,
      [subtopicId]
    ),
    pool.query(
      `SELECT id, title, content, sequence_number, status, updated_at
       FROM materials WHERE subtopic_id = $1 AND ${matClause} ORDER BY sequence_number`,
      [subtopicId]
    ),
    pool.query(
      `SELECT a.id, a.title, a.description, a.activity_type, a.instructions,
              a.time_limit_minutes, a.passing_score, a.max_attempts, a.status,
              (SELECT COUNT(*)::int FROM activity_questions aq WHERE aq.activity_id = a.id) AS question_count
       FROM activities a
       WHERE a.subtopic_id = $1 AND ${actClause}
       ORDER BY a.created_at`,
      [subtopicId]
    ),
    pool.query(
      `SELECT id, reviewer_name, status, review_notes, reviewed_at, created_at
       FROM validation_records WHERE subtopic_id = $1 ORDER BY created_at DESC LIMIT 5`,
      [subtopicId]
    ),
  ]);

  // Attach presigned URLs for media assets belonging to materials
  const matIds = matRes.rows.map((m) => m.id);
  let mediaByMaterial: Record<string, any[]> = {};
  if (matIds.length > 0) {
    const mediaRes = await pool.query(
      `SELECT id, material_id, storage_key, file_name, media_type, mime_type, file_size, alt_text, sequence_number
       FROM media_assets WHERE material_id = ANY($1::uuid[]) ORDER BY sequence_number`,
      [matIds]
    );
    for (const asset of mediaRes.rows) {
      const signedUrl = await signAssetUrl(asset.storage_key).catch(() => null);
      if (!mediaByMaterial[asset.material_id]) mediaByMaterial[asset.material_id] = [];
      mediaByMaterial[asset.material_id].push({ ...asset, url: signedUrl });
    }
  }

  let progress = null;
  let attempts: any[] = [];
  if (user?.studentProfile) {
    const progRes = await pool.query(
      `SELECT progress_status, last_accessed_at, completed_at
       FROM student_progress WHERE student_profile_id = $1 AND subtopic_id = $2`,
      [user.studentProfile.id, subtopicId]
    );
    progress = progRes.rows[0] || { progress_status: "not_started" };

    if (actRes.rows.length > 0) {
      const attRes = await pool.query(
        `SELECT id, activity_id, attempt_number, score, max_score, status, submitted_at
         FROM attempts
         WHERE student_profile_id = $1 AND activity_id = ANY($2::uuid[])
         ORDER BY started_at DESC`,
        [user.studentProfile.id, actRes.rows.map((a) => a.id)]
      );
      attempts = attRes.rows;
    }
  }

  return c.json({
    subtopic: stRes.rows[0],
    learning_objectives: objRes.rows,
    materials: matRes.rows.map((m) => ({
      ...m,
      media: mediaByMaterial[m.id] || [],
    })),
    activities: actRes.rows,
    validation_records: valRes.rows,
    progress,
    attempts,
  });
});

// ============================================================================
// 5. ACTIVITIES & STUDENT PRACTICE / AUTO-GRADING
// ============================================================================
app.get("/activities/:activityId", async (c) => {
  const user = await authenticate(c.req.raw);
  if (!user || !user.profile) return c.json({ error: "Unauthorized" }, 401);
  const isTeacher = user.profile.role === "teacher";
  const activityId = c.req.param("activityId");

  const actRes = await pool.query(
    `SELECT a.*, st.title AS subtopic_title, t.title AS topic_title
     FROM activities a
     LEFT JOIN subtopics st ON st.id = a.subtopic_id
     LEFT JOIN topics t ON t.id = COALESCE(a.topic_id, st.topic_id)
     WHERE a.id = $1`,
    [activityId]
  );
  if (!actRes.rows[0]) return c.json({ error: "Aktivitas tidak ditemukan" }, 404);

  const qRes = await pool.query(
    `SELECT q.id, q.question_code, q.question_type, q.question_text,
            q.question_content, q.difficulty, q.explanation,
            aq.sequence_number, aq.score_weight
     FROM activity_questions aq
     JOIN questions q ON q.id = aq.question_id
     WHERE aq.activity_id = $1
     ORDER BY aq.sequence_number`,
    [activityId]
  );

  const qIds = qRes.rows.map((q) => q.id);
  let optionsByQ: Record<string, any[]> = {};
  if (qIds.length > 0) {
    const optRes = await pool.query(
      `SELECT id, question_id, option_label, option_text, is_correct, sequence_number
       FROM question_options
       WHERE question_id = ANY($1::uuid[])
       ORDER BY sequence_number`,
      [qIds]
    );
    for (const opt of optRes.rows) {
      if (!optionsByQ[opt.question_id]) optionsByQ[opt.question_id] = [];
      optionsByQ[opt.question_id].push(
        isTeacher
          ? opt
          : {
              id: opt.id,
              option_label: opt.option_label,
              option_text: opt.option_text,
              sequence_number: opt.sequence_number,
            }
      );
    }
  }

  return c.json({
    activity: actRes.rows[0],
    questions: qRes.rows.map((q) => ({
      id: q.id,
      question_code: q.question_code,
      question_type: q.question_type,
      question_text: q.question_text,
      question_content: q.question_content,
      difficulty: q.difficulty,
      sequence_number: q.sequence_number,
      score_weight: Number(q.score_weight),
      explanation: isTeacher ? q.explanation : undefined,
      options: optionsByQ[q.id] || [],
    })),
  });
});

app.post("/student/progress", async (c) => {
  const user = await authenticate(c.req.raw);
  if (!user?.studentProfile) return c.json({ error: "Hanya untuk siswa" }, 403);

  const body = await c.req.json();
  const subtopicId = body.subtopic_id;
  const status = ["not_started", "in_progress", "completed"].includes(body.progress_status)
    ? body.progress_status
    : "in_progress";

  const res = await pool.query(
    `INSERT INTO student_progress (student_profile_id, subtopic_id, progress_status, last_accessed_at, completed_at)
     VALUES ($1, $2, $3, NOW(), CASE WHEN $3 = 'completed' THEN NOW() ELSE NULL END)
     ON CONFLICT (student_profile_id, subtopic_id) DO UPDATE
     SET progress_status = CASE
           WHEN student_progress.progress_status = 'completed' THEN 'completed'
           ELSE EXCLUDED.progress_status
         END,
         last_accessed_at = NOW(),
         completed_at = COALESCE(student_progress.completed_at, EXCLUDED.completed_at),
         updated_at = NOW()
     RETURNING *`,
    [user.studentProfile.id, subtopicId, status]
  );

  return c.json({ ok: true, progress: res.rows[0] });
});

app.post("/student/activities/:activityId/submit", async (c) => {
  const user = await authenticate(c.req.raw);
  if (!user?.studentProfile) return c.json({ error: "Hanya untuk siswa" }, 403);

  const activityId = c.req.param("activityId");
  const body = await c.req.json();
  const submittedAnswers: Array<{
    question_id: string;
    selected_option_id?: string | null;
    answer_text?: string | null;
  }> = Array.isArray(body.answers) ? body.answers : [];

  const actRes = await pool.query(`SELECT * FROM activities WHERE id = $1`, [activityId]);
  const activity = actRes.rows[0];
  if (!activity) return c.json({ error: "Aktivitas tidak ditemukan" }, 404);

  // Check attempt number & max_attempts
  const prevRes = await pool.query(
    `SELECT COALESCE(MAX(attempt_number), 0)::int AS last_attempt
     FROM attempts WHERE activity_id = $1 AND student_profile_id = $2`,
    [activityId, user.studentProfile.id]
  );
  const nextAttempt = prevRes.rows[0].last_attempt + 1;
  if (activity.max_attempts && nextAttempt > activity.max_attempts) {
    return c.json({ error: `Batas maksimal percobaan (${activity.max_attempts}x) sudah tercapai.` }, 400);
  }

  const qRes = await pool.query(
    `SELECT q.id, q.question_type, q.question_text, q.explanation, aq.score_weight
     FROM activity_questions aq
     JOIN questions q ON q.id = aq.question_id
     WHERE aq.activity_id = $1
     ORDER BY aq.sequence_number`,
    [activityId]
  );
  const optRes = await pool.query(
    `SELECT id, question_id, option_label, option_text, is_correct
     FROM question_options
     WHERE question_id = ANY($1::uuid[])
     ORDER BY sequence_number`,
    [qRes.rows.map((q) => q.id)]
  );

  const optionsByQ: Record<string, any[]> = {};
  for (const o of optRes.rows) {
    if (!optionsByQ[o.question_id]) optionsByQ[o.question_id] = [];
    optionsByQ[o.question_id].push(o);
  }

  const ansMap = new Map(submittedAnswers.map((a) => [a.question_id, a]));
  let totalScore = 0;
  let maxScore = 0;
  let hasManualQuestion = false;
  const review: any[] = [];

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const attRes = await client.query(
      `INSERT INTO attempts (activity_id, student_profile_id, attempt_number, status, started_at, submitted_at)
       VALUES ($1, $2, $3, 'submitted', NOW(), NOW())
       RETURNING id`,
      [activityId, user.studentProfile.id, nextAttempt]
    );
    const attemptId = attRes.rows[0].id;

    for (const q of qRes.rows) {
      const weight = Number(q.score_weight);
      maxScore += weight;
      const ans = ansMap.get(q.id);
      const qOptions = optionsByQ[q.id] || [];
      const correctOpt = qOptions.find((o) => o.is_correct);

      let isCorrect: boolean | null = null;
      let earned = 0;

      if (q.question_type === "multiple_choice") {
        isCorrect = Boolean(ans?.selected_option_id && correctOpt && ans.selected_option_id === correctOpt.id);
        earned = isCorrect ? weight : 0;
        totalScore += earned;
      } else {
        hasManualQuestion = true;
      }

      const snapshot = {
        question_text: q.question_text,
        question_type: q.question_type,
        options: qOptions.map((o) => ({
          id: o.id,
          label: o.option_label,
          text: o.option_text,
        })),
      };

      await client.query(
        `INSERT INTO attempt_answers (
           attempt_id, question_id, selected_option_id, answer_text,
           question_snapshot, is_correct, score, answered_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())`,
        [
          attemptId,
          q.id,
          ans?.selected_option_id || null,
          ans?.answer_text || null,
          JSON.stringify(snapshot),
          isCorrect,
          isCorrect === null ? null : earned,
        ]
      );

      review.push({
        question_id: q.id,
        question_text: q.question_text,
        selected_option_id: ans?.selected_option_id || null,
        correct_option_id: correctOpt?.id || null,
        correct_option_label: correctOpt?.option_label || null,
        correct_option_text: correctOpt?.option_text || null,
        is_correct: isCorrect,
        earned_score: earned,
        max_score: weight,
        explanation: q.explanation,
      });
    }

    const finalStatus = hasManualQuestion ? "submitted" : "graded";
    const percentage = maxScore > 0 ? Math.round((totalScore / maxScore) * 10000) / 100 : 0;

    await client.query(
      `UPDATE attempts
       SET score = $1, max_score = $2, status = $3,
           graded_at = CASE WHEN $3 = 'graded' THEN NOW() ELSE NULL END
       WHERE id = $4`,
      [totalScore, maxScore, finalStatus, attemptId]
    );

    if (activity.subtopic_id) {
      const passed = !activity.passing_score || percentage >= Number(activity.passing_score);
      await client.query(
        `INSERT INTO student_progress (student_profile_id, subtopic_id, progress_status, last_accessed_at, completed_at)
         VALUES ($1, $2, $3, NOW(), CASE WHEN $3 = 'completed' THEN NOW() ELSE NULL END)
         ON CONFLICT (student_profile_id, subtopic_id) DO UPDATE
         SET progress_status = CASE
               WHEN student_progress.progress_status = 'completed' THEN 'completed'
               ELSE EXCLUDED.progress_status
             END,
             last_accessed_at = NOW(),
             completed_at = COALESCE(student_progress.completed_at, EXCLUDED.completed_at),
             updated_at = NOW()`,
        [user.studentProfile.id, activity.subtopic_id, passed ? "completed" : "in_progress"]
      );
    }

    await client.query("COMMIT");

    return c.json({
      ok: true,
      attempt_id: attemptId,
      attempt_number: nextAttempt,
      score: totalScore,
      max_score: maxScore,
      percentage,
      passing_score: activity.passing_score ? Number(activity.passing_score) : null,
      passed: !activity.passing_score || percentage >= Number(activity.passing_score),
      status: finalStatus,
      review,
    });
  } catch (err: any) {
    await client.query("ROLLBACK");
    return c.json({ error: err.message }, 500);
  } finally {
    client.release();
  }
});

// ============================================================================
// 6. STUDENT DASHBOARD
// ============================================================================
app.get("/student/dashboard", async (c) => {
  const user = await authenticate(c.req.raw);
  if (!user?.studentProfile) return c.json({ error: "Hanya untuk siswa" }, 403);

  const [enrollmentsRes, lastSubRes, attemptsRes, activeExamsRes] = await Promise.all([
    pool.query(
      `SELECT se.subject_grade_mapping_id AS mapping_id,
              s.code AS subject_code, s.name AS subject_name,
              g.grade_number, g.name AS grade_name, el.code AS level_code,
              p.code AS phase_code, sgm.learning_status,
              (SELECT COUNT(*)::int
               FROM subtopics st JOIN topics t ON t.id = st.topic_id
               WHERE t.subject_grade_mapping_id = sgm.id AND t.status = 'published' AND st.status = 'published') AS total_subtopics,
              (SELECT COUNT(*)::int
               FROM student_progress sp
               JOIN subtopics st ON st.id = sp.subtopic_id
               JOIN topics t ON t.id = st.topic_id
               WHERE sp.student_profile_id = $1 AND t.subject_grade_mapping_id = sgm.id AND sp.progress_status = 'completed') AS completed_subtopics
       FROM student_enrollments se
       JOIN subject_grade_mappings sgm ON sgm.id = se.subject_grade_mapping_id
       JOIN subjects s ON s.id = sgm.subject_id
       JOIN grades g ON g.id = sgm.grade_id
       JOIN education_levels el ON el.id = g.education_level_id
       LEFT JOIN phases p ON p.id = sgm.phase_id
       WHERE se.student_profile_id = $1 AND se.status = 'active'
       ORDER BY s.name`,
      [user.studentProfile.id]
    ),
    pool.query(
      `SELECT sp.subtopic_id, sp.progress_status, sp.last_accessed_at,
              st.title AS subtopic_title, t.title AS topic_title,
              s.name AS subject_name, s.code AS subject_code, g.name AS grade_name
       FROM student_progress sp
       JOIN subtopics st ON st.id = sp.subtopic_id
       JOIN topics t ON t.id = st.topic_id
       JOIN subject_grade_mappings sgm ON sgm.id = t.subject_grade_mapping_id
       JOIN subjects s ON s.id = sgm.subject_id
       JOIN grades g ON g.id = sgm.grade_id
       WHERE sp.student_profile_id = $1
       ORDER BY sp.last_accessed_at DESC NULLS LAST
       LIMIT 1`,
      [user.studentProfile.id]
    ),
    pool.query(
      `SELECT att.id, att.attempt_number, att.score, att.max_score, att.status, att.submitted_at,
              a.id AS activity_id, a.title AS activity_title, a.activity_type, a.is_exam, a.passing_score,
              st.title AS subtopic_title, s.name AS subject_name
       FROM attempts att
       JOIN activities a ON a.id = att.activity_id
       LEFT JOIN subtopics st ON st.id = a.subtopic_id
       LEFT JOIN topics t ON t.id = COALESCE(a.topic_id, st.topic_id)
       LEFT JOIN subject_grade_mappings sgm ON sgm.id = COALESCE(a.subject_grade_mapping_id, t.subject_grade_mapping_id)
       LEFT JOIN subjects s ON s.id = sgm.subject_id
       WHERE att.student_profile_id = $1 AND att.status IN ('submitted', 'graded')
       ORDER BY att.submitted_at DESC NULLS LAST
       LIMIT 10`,
      [user.studentProfile.id]
    ),
    pool.query(
      `SELECT a.id, a.title, a.activity_type, a.time_limit_minutes, a.passing_score,
              a.available_from, a.available_until, (a.access_pin IS NOT NULL AND a.access_pin != '') AS requires_pin,
              s.name AS subject_name, s.code AS subject_code, g.name AS grade_name,
              (SELECT COUNT(*)::int FROM activity_questions aq WHERE aq.activity_id = a.id) AS question_count,
              (SELECT COUNT(*)::int FROM attempts att WHERE att.activity_id = a.id AND att.student_profile_id = $1 AND att.status IN ('submitted', 'graded')) AS used_attempts,
              (COALESCE(a.max_attempts, 1) + COALESCE(est.extra_attempts, 0))::int AS allowed_attempts,
              EXISTS (
                SELECT 1 FROM attempts att
                WHERE att.activity_id = a.id AND att.student_profile_id = $1 AND att.status = 'in_progress'
                  AND (a.time_limit_minutes IS NULL OR NOW() <= att.started_at + (a.time_limit_minutes * INTERVAL '1 minute') + INTERVAL '5 seconds')
              ) AS has_active_attempt
       FROM activities a
       JOIN student_enrollments se ON se.subject_grade_mapping_id = a.subject_grade_mapping_id
         AND se.student_profile_id = $1 AND se.status = 'active'
       JOIN subject_grade_mappings sgm ON sgm.id = a.subject_grade_mapping_id
       JOIN subjects s ON s.id = sgm.subject_id
       JOIN grades g ON g.id = sgm.grade_id
       LEFT JOIN exam_student_targets est ON est.activity_id = a.id AND est.student_profile_id = $1
       WHERE a.is_exam = TRUE
         AND a.status = 'published'
         AND (a.target_mode = 'all' OR COALESCE(est.is_assigned, FALSE) = TRUE)
         AND (a.available_from IS NULL OR a.available_from <= NOW())
         AND (a.available_until IS NULL OR a.available_until >= NOW())
       ORDER BY a.created_at DESC
       LIMIT 6`,
      [user.studentProfile.id]
    ),
  ]);

  const activeExams = activeExamsRes.rows.filter(
    (ex: any) => ex.question_count > 0 && (ex.has_active_attempt || ex.used_attempts < ex.allowed_attempts)
  );

  return c.json({
    student: {
      full_name: user.profile?.full_name,
      ...user.studentProfile,
    },
    enrollments: enrollmentsRes.rows,
    last_accessed: lastSubRes.rows[0] || null,
    recent_attempts: attemptsRes.rows,
    active_exams: activeExams.slice(0, 4),
  });
});

// ============================================================================
// 7. TEACHER MANAGEMENT ROUTES (Role-protected: teacher only)
// ============================================================================
async function requireTeacher(c: any): Promise<AuthUser | Response> {
  const user = await authenticate(c.req.raw);
  if (!user || !user.profile) return c.json({ error: "Unauthorized" }, 401);
  if (user.profile.role !== "teacher") return c.json({ error: "Akses khusus guru" }, 403);
  return user;
}

app.get("/teacher/stats", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;

  const [topics, subtopics, materials, questions, students, attempts] = await Promise.all([
    pool.query(`SELECT COUNT(*)::int AS count FROM topics WHERE status != 'archived'`),
    pool.query(`SELECT COUNT(*)::int AS count FROM subtopics WHERE status != 'archived'`),
    pool.query(`SELECT COUNT(*)::int AS count FROM materials WHERE status != 'archived'`),
    pool.query(`SELECT COUNT(*)::int AS count FROM questions`),
    pool.query(`SELECT COUNT(*)::int AS count FROM student_profiles`),
    pool.query(`SELECT COUNT(*)::int AS count FROM attempts`),
  ]);

  return c.json({
    topics: topics.rows[0].count,
    subtopics: subtopics.rows[0].count,
    materials: materials.rows[0].count,
    questions: questions.rows[0].count,
    students: students.rows[0].count,
    attempts: attempts.rows[0].count,
  });
});

app.post("/teacher/topics", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;

  const body = await c.req.json();
  const { subject_grade_mapping_id, title, description, curriculum_note, local_context, status } = body;
  if (!subject_grade_mapping_id || !title) {
    return c.json({ error: "subject_grade_mapping_id dan title wajib diisi" }, 400);
  }

  const seqRes = await pool.query(
    `SELECT COALESCE(MAX(sequence_number), 0)::int + 1 AS next_seq
     FROM topics WHERE subject_grade_mapping_id = $1`,
    [subject_grade_mapping_id]
  );
  const nextSeq = Number(body.sequence_number || seqRes.rows[0].next_seq);

  const res = await pool.query(
    `INSERT INTO topics (subject_grade_mapping_id, code, title, description, sequence_number, curriculum_note, local_context, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING *`,
    [
      subject_grade_mapping_id,
      body.code || null,
      String(title).trim(),
      description || null,
      nextSeq,
      curriculum_note || null,
      local_context || null,
      status || "published",
    ]
  );
  return c.json({ ok: true, topic: res.rows[0] }, 201);
});

app.patch("/teacher/topics/:id", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;
  const id = c.req.param("id");
  const body = await c.req.json();

  const res = await pool.query(
    `UPDATE topics
     SET title = COALESCE($1, title),
         description = COALESCE($2, description),
         status = COALESCE($3, status),
         local_context = COALESCE($4, local_context),
         curriculum_note = COALESCE($5, curriculum_note)
     WHERE id = $6
     RETURNING *`,
    [body.title ?? null, body.description ?? null, body.status ?? null, body.local_context ?? null, body.curriculum_note ?? null, id]
  );
  if (!res.rows[0]) return c.json({ error: "Bab tidak ditemukan" }, 404);
  return c.json({ ok: true, topic: res.rows[0] });
});

app.post("/teacher/subtopics", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;

  const body = await c.req.json();
  const { topic_id, title, description, status, learning_objectives } = body;
  if (!topic_id || !title) return c.json({ error: "topic_id dan title wajib diisi" }, 400);

  const seqRes = await pool.query(
    `SELECT COALESCE(MAX(sequence_number), 0)::int + 1 AS next_seq FROM subtopics WHERE topic_id = $1`,
    [topic_id]
  );
  const nextSeq = Number(body.sequence_number || seqRes.rows[0].next_seq);

  const res = await pool.query(
    `INSERT INTO subtopics (topic_id, code, title, description, sequence_number, status)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [topic_id, body.code || null, String(title).trim(), description || null, nextSeq, status || "published"]
  );
  const subtopic = res.rows[0];

  if (Array.isArray(learning_objectives)) {
    for (let i = 0; i < learning_objectives.length; i++) {
      const desc = String(learning_objectives[i] || "").trim();
      if (!desc) continue;
      await pool.query(
        `INSERT INTO learning_objectives (subtopic_id, description, sequence_number)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [subtopic.id, desc, i + 1]
      );
    }
  }

  return c.json({ ok: true, subtopic }, 201);
});

app.post("/teacher/materials", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;

  const body = await c.req.json();
  const { subtopic_id, title, content, status } = body;
  if (!subtopic_id || !title) return c.json({ error: "subtopic_id dan title wajib diisi" }, 400);

  const seqRes = await pool.query(
    `SELECT COALESCE(MAX(sequence_number), 0)::int + 1 AS next_seq FROM materials WHERE subtopic_id = $1`,
    [subtopic_id]
  );

  const res = await pool.query(
    `INSERT INTO materials (subtopic_id, title, content, sequence_number, status, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [
      subtopic_id,
      String(title).trim(),
      JSON.stringify(Array.isArray(content) ? content : []),
      seqRes.rows[0].next_seq,
      status || "published",
      auth.profile!.id,
    ]
  );
  return c.json({ ok: true, material: res.rows[0] }, 201);
});

app.patch("/teacher/materials/:id", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;

  const id = c.req.param("id");
  const body = await c.req.json();
  const res = await pool.query(
    `UPDATE materials
     SET title = COALESCE($1, title),
         content = COALESCE($2::jsonb, content),
         status = COALESCE($3, status)
     WHERE id = $4
     RETURNING *`,
    [
      body.title ?? null,
      body.content !== undefined ? JSON.stringify(body.content) : null,
      body.status ?? null,
      id,
    ]
  );
  if (!res.rows[0]) return c.json({ error: "Materi tidak ditemukan" }, 404);
  return c.json({ ok: true, material: res.rows[0] });
});

app.delete("/teacher/materials/:id", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;
  const id = c.req.param("id");
  await pool.query(`UPDATE materials SET status = 'archived' WHERE id = $1`, [id]);
  return c.json({ ok: true });
});

// 1-Click Generator: Draf Materi + 4 Soal Pilihan Ganda (AI Gemini gratis atau Template Instan)
app.post("/teacher/subtopics/:subtopicId/generate-draft", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;

  const subtopicId = c.req.param("subtopicId");
  const body = await c.req.json().catch(() => ({}));
  const apiKey = String(body.gemini_api_key || process.env.GEMINI_API_KEY || "").trim();

  const stRes = await pool.query(
    `SELECT st.id, st.code, st.title, st.description,
            t.id AS topic_id, t.title AS topic_title, t.description AS topic_desc, t.local_context,
            sgm.id AS sgm_id, sgm.learning_status,
            s.code AS subject_code, s.name AS subject_name,
            g.grade_number, g.name AS grade_name, p.code AS phase_code
     FROM subtopics st
     JOIN topics t ON t.id = st.topic_id
     JOIN subject_grade_mappings sgm ON sgm.id = t.subject_grade_mapping_id
     JOIN subjects s ON s.id = sgm.subject_id
     JOIN grades g ON g.id = sgm.grade_id
     LEFT JOIN phases p ON p.id = sgm.phase_id
     WHERE st.id = $1`,
    [subtopicId]
  );
  const info = stRes.rows[0];
  if (!info) return c.json({ error: "Submateri tidak ditemukan" }, 404);

  let generated: {
    materialTitle: string;
    objectives: string[];
    blocks: any[];
    activityTitle: string;
    questions: Array<{ text: string; opts: string[]; ans: number; exp: string }>;
  } | null = null;
  let mode: "gemini_ai" | "template" = "template";
  let usedModel = "";

  if (apiKey) {
    try {
      const prompt = `Kamu adalah penulis modul ajar profesional & guru les senior SD-SMP di Gresik, Jawa Timur (Kurikulum Merdeka).
Buatkan MODUL AJAR LENGKAP, MENDALAM, DAN SIAP PAKAI MENGAJAR (bukan ringkasan pendek!) untuk:
- Mata Pelajaran: ${info.subject_name} (${info.subject_code})
- Kelas: ${info.grade_name} ${info.phase_code ? `(Fase ${info.phase_code})` : "(Pengayaan)"}
- Bab: ${info.topic_title}
- Submateri: ${info.title}
${info.local_context ? `- Konteks lokal: ${info.local_context}` : "- Konteks lokal: Gresik daratan bila relevan (tanpa mengarang fakta sejarah)"}

Syarat kualitas wajib:
1. Penjelasan materi harus MENDALAM, runtut, jelas, dan cocok untuk guru mengajar langsung maupun siswa belajar mandiri (minimal 2-3 bagian pembahasan).
2. Sertakan tabel rangkuman/perbandingan jika relevan, kotak kaidah/rumus penting, minimal 2 contoh soal bertingkat (dasar & cerita/penerapan) dengan langkah penyelesaian langkah-demi-langkah, kesalahan umum siswa (miskonsepsi), dan catatan panduan mengajar untuk guru les.
3. Buat 6 soal latihan pilihan ganda bertingkat (2 basic, 2 intermediate, 2 advanced) lengkap dengan pembahasan yang benar-benar menjelaskan alasannya.

Kembalikan HANYA JSON valid (tanpa markdown code fence) dengan struktur persis ini:
{
  "materialTitle": "Judul modul ajar yang jelas dan menarik",
  "objectives": ["Tujuan pembelajaran 1", "Tujuan pembelajaran 2", "Tujuan pembelajaran 3"],
  "blocks": [
    {"type": "heading", "text": "1. Konsep Dasar ..."},
    {"type": "paragraph", "text": "Penjelasan konsep yang kaya, runtut, dan mudah dicerna siswa ${info.grade_name} (3-5 kalimat)."},
    {"type": "formula", "title": "Rumus / Kaidah Utama", "text": "Rumus atau kaidah inti yang wajib dikuasai siswa."},
    {"type": "heading", "text": "2. Pendalaman Materi & Perbandingan"},
    {"type": "paragraph", "text": "Uraian lanjutan yang memperdalam pemahaman siswa (3-5 kalimat)."},
    {"type": "table", "title": "Tabel Ringkasan", "headers": ["Kolom 1", "Kolom 2", "Contoh"], "rows": [["Isi 1", "Isi 2", "Contoh 1"], ["Isi 3", "Isi 4", "Contoh 2"]]},
    {"type": "list", "title": "Langkah / Poin Penting", "items": ["Langkah 1 ...", "Langkah 2 ...", "Langkah 3 ..."]},
    {"type": "worked_example", "level": "Dasar", "question": "Soal contoh 1 ...", "steps": ["Langkah 1: ...", "Langkah 2: ..."], "answer": "Jawaban akhir contoh 1"},
    {"type": "worked_example", "level": "Penerapan / Cerita", "question": "Soal cerita/penerapan (konteks sehari-hari/Gresik bila cocok) ...", "steps": ["Langkah 1: ...", "Langkah 2: ..."], "answer": "Jawaban akhir contoh 2"},
    {"type": "misconception", "title": "Kesalahan yang Sering Terjadi", "text": "Jelaskan miskonsepsi yang sering dialami siswa dan cara meluruskannya."},
    {"type": "tip", "text": "Tips cepat atau cara mudah mengingat materi ini."},
    {"type": "teacher_note", "text": "Panduan singkat untuk guru les: cara membuka materi, benda peraga/pertanyaan pancingan, dan cara mengecek pemahaman siswa."}
  ],
  "activityTitle": "Latihan Pemahaman: ${info.title}",
  "questions": [
    {"text": "Soal 1 (dasar)...", "difficulty": "basic", "opts": ["A...", "B...", "C...", "D..."], "ans": 0, "exp": "Pembahasan rinci soal 1."},
    {"text": "Soal 2 (dasar)...", "difficulty": "basic", "opts": ["A...", "B...", "C...", "D..."], "ans": 1, "exp": "Pembahasan rinci soal 2."},
    {"text": "Soal 3 (menengah)...", "difficulty": "intermediate", "opts": ["A...", "B...", "C...", "D..."], "ans": 2, "exp": "Pembahasan rinci soal 3."},
    {"text": "Soal 4 (menengah)...", "difficulty": "intermediate", "opts": ["A...", "B...", "C...", "D..."], "ans": 3, "exp": "Pembahasan rinci soal 4."},
    {"text": "Soal 5 (lanjutan/cerita)...", "difficulty": "advanced", "opts": ["A...", "B...", "C...", "D..."], "ans": 0, "exp": "Pembahasan rinci soal 5."},
    {"text": "Soal 6 (lanjutan/analisis)...", "difficulty": "advanced", "opts": ["A...", "B...", "C...", "D..."], "ans": 1, "exp": "Pembahasan rinci soal 6."}
  ]
}`;

      // Pilih model Gemini yang aktif: coba daftar prioritas lalu auto-discover dari /v1beta/models
      const candidateModels = [
        "gemini-3.8-flash",
        "gemini-3.0-flash",
        "gemini-2.5-flash-lite",
        "gemini-2.0-flash",
      ];

      // Auto-discover available flash models for this API key
      try {
        const listRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`
        );
        if (listRes.ok) {
          const listJson: any = await listRes.json();
          const discovered = (listJson.models || [])
            .filter(
              (m: any) =>
                Array.isArray(m.supportedGenerationMethods) &&
                m.supportedGenerationMethods.includes("generateContent") &&
                /gemini/i.test(m.name) &&
                !/embedding|imagen|veo|tts|audio|live/i.test(m.name)
            )
            .map((m: any) => String(m.name).replace(/^models\//, ""))
            .sort((a: string, b: string) => {
              const aFlash = /flash/i.test(a) ? 0 : 1;
              const bFlash = /flash/i.test(b) ? 0 : 1;
              if (aFlash !== bFlash) return aFlash - bFlash;
              return b.localeCompare(a); // versi terbaru lebih dulu
            });
          for (const m of discovered) {
            if (!candidateModels.includes(m)) candidateModels.push(m);
          }
          // Prioritaskan model flash terbaru yang benar-benar ada di daftar
          if (discovered.length > 0) {
            candidateModels.unshift(...discovered.slice(0, 3));
          }
        }
      } catch {
        // lanjut pakai daftar prioritas bawaan
      }

      const uniqueModels = [...new Set(candidateModels)];
      let gemJson: any = null;
      let lastErr = "";

      for (const modelName of uniqueModels) {
        let gemRes: Response | null = null;
        let errTxt = "";

        // Coba hingga 2x jika kena 503 sementara
        for (let attempt = 0; attempt < 2; attempt++) {
          gemRes = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(apiKey)}`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                contents: [{ parts: [{ text: prompt }] }],
                generationConfig: { responseMimeType: "application/json", temperature: 0.45 },
              }),
            }
          );

          if (gemRes.ok) {
            gemJson = await gemRes.json();
            usedModel = modelName;
            break;
          }
          errTxt = await gemRes.text();
          lastErr = `(${modelName} -> ${gemRes.status}): ${errTxt.slice(0, 220)}`;

          if (gemRes.status === 503 && attempt === 0) {
            await new Promise((r) => setTimeout(r, 1500));
            continue;
          }
          break;
        }

        if (gemJson) break;

        // Jika API key salah / invalid (400/401/403), langsung hentikan
        if (gemRes && ![404, 429, 500, 502, 503, 504].includes(gemRes.status)) {
          return c.json({ error: `Gemini API menolak permintaan ${lastErr}` }, 400);
        }
      }

      if (!gemJson) {
        return c.json({ error: `Semua model Gemini sedang sibuk/tidak tersedia. Error terakhir ${lastErr}` }, 400);
      }

      const rawText = gemJson?.candidates?.[0]?.content?.parts?.[0]?.text || "";
      const cleaned = rawText.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
      generated = JSON.parse(cleaned);
      mode = "gemini_ai";
    } catch (err: any) {
      return c.json({ error: `Gagal memproses output AI: ${err.message}` }, 400);
    }
  }

  // Fallback Mode Template Terstruktur (100% gratis tanpa API key)
  if (!generated) {
    generated = {
      materialTitle: `${info.title} (${info.grade_name})`,
      objectives: [
        `Siswa ${info.grade_name} mampu memahami konsep dasar ${info.title} pada bab ${info.topic_title}.`,
        `Siswa mampu menerapkan pemahaman ${info.title} untuk menyelesaikan soal latihan sederhana.`,
      ],
      blocks: [
        { type: "heading", text: `Pengantar: ${info.title}` },
        {
          type: "paragraph",
          text: `Submateri "${info.title}" merupakan bagian dari Bab ${info.topic_title} pada mata pelajaran ${info.subject_name} ${info.grade_name}. ${info.topic_desc ? `Cakupan bab ini meliputi: ${info.topic_desc}.` : ""} Silakan klik tombol Edit Materi untuk melengkapi uraian sesuai buku siswa yang digunakan.`,
        },
        {
          type: "example",
          title: "Contoh Penerapan / Latihan Terbimbing",
          text: `Guru dapat menuliskan 1–2 contoh soal atau studi kasus ${info.title} di sini${info.local_context ? ` (Konteks Gresik: ${info.local_context})` : ""}.`,
        },
        {
          type: "tip",
          text: "Tips untuk Guru: Pasang Gemini API Key gratis dari aistudio.google.com agar tombol 1-klik ini otomatis menulis penjelasan lengkap beserta 4 soal & pembahasan!",
        },
      ],
      activityTitle: `Latihan: ${info.title}`,
      questions: [],
    };
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // 1. Insert learning objectives if none exist
    const objExist = await client.query(`SELECT COUNT(*)::int AS c FROM learning_objectives WHERE subtopic_id = $1`, [subtopicId]);
    if (objExist.rows[0].c === 0 && Array.isArray(generated.objectives)) {
      for (let i = 0; i < generated.objectives.length; i++) {
        await client.query(
          `INSERT INTO learning_objectives (subtopic_id, description, sequence_number)
           VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
          [subtopicId, String(generated.objectives[i]).trim(), i + 1]
        );
      }
    }

    // 2. Insert material
    const seqMat = await client.query(
      `SELECT COALESCE(MAX(sequence_number), 0)::int + 1 AS next_seq FROM materials WHERE subtopic_id = $1`,
      [subtopicId]
    );
    const matRes = await client.query(
      `INSERT INTO materials (subtopic_id, title, content, sequence_number, status, created_by)
       VALUES ($1, $2, $3::jsonb, $4, 'published', $5)
       RETURNING *`,
      [subtopicId, generated.materialTitle.slice(0, 195), JSON.stringify(generated.blocks || []), seqMat.rows[0].next_seq, auth.profile!.id]
    );

    // 3. Insert practice activity + questions (if generated)
    let createdActivity = null;
    let questionsCount = 0;
    if (Array.isArray(generated.questions) && generated.questions.length > 0) {
      const actRes = await client.query(
        `INSERT INTO activities (
           subject_grade_mapping_id, topic_id, subtopic_id,
           title, description, activity_type, instructions,
           time_limit_minutes, passing_score, max_attempts, status, created_by
         )
         VALUES ($1, $2, $3, $4, $5, 'practice', 'Pilih jawaban yang paling tepat, lalu pelajari pembahasannya.', 15, 75, 5, 'published', $6)
         RETURNING *`,
        [info.sgm_id, info.topic_id, subtopicId, (generated.activityTitle || `Latihan: ${info.title}`).slice(0, 195), `Draf latihan otomatis (${mode})`, auth.profile!.id]
      );
      createdActivity = actRes.rows[0];

      const labels = ["A", "B", "C", "D"];
      const weight = Math.round((100 / generated.questions.length) * 100) / 100;

      for (let qi = 0; qi < generated.questions.length; qi++) {
        const q = generated.questions[qi];
        if (!q?.text || !Array.isArray(q.opts)) continue;
        const difficulty = ["basic", "intermediate", "advanced"].includes(q.difficulty)
          ? q.difficulty
          : "basic";
        const qRes = await client.query(
          `INSERT INTO questions (question_type, question_text, explanation, difficulty, default_score, created_by)
           VALUES ('multiple_choice', $1, $2, $3, $4, $5)
           RETURNING id`,
          [String(q.text).trim(), String(q.exp || "").trim(), difficulty, weight, auth.profile!.id]
        );
        const qId = qRes.rows[0].id;
        questionsCount++;

        for (let oi = 0; oi < Math.min(q.opts.length, 4); oi++) {
          await client.query(
            `INSERT INTO question_options (question_id, option_label, option_text, is_correct, sequence_number)
             VALUES ($1, $2, $3, $4, $5)`,
            [qId, labels[oi], String(q.opts[oi]).trim(), Number(q.ans) === oi, oi + 1]
          );
        }

        await client.query(
          `INSERT INTO activity_questions (activity_id, question_id, sequence_number, score_weight)
           VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
          [createdActivity.id, qId, qi + 1, weight]
        );
      }
    }

    await client.query("COMMIT");
    return c.json({
      ok: true,
      mode,
      model: usedModel || null,
      material: matRes.rows[0],
      activity: createdActivity,
      questions_created: questionsCount,
    }, 201);
  } catch (err: any) {
    await client.query("ROLLBACK");
    return c.json({ error: err.message }, 500);
  } finally {
    client.release();
  }
});

// Upload gambar/PDF/audio ke Neon Object Storage (bucket: assets)
app.post("/teacher/media/upload", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;

  const formData = await c.req.formData();
  const file = formData.get("file");
  const materialId = String(formData.get("material_id") || "");
  const altText = String(formData.get("alt_text") || "");

  if (!(file instanceof File)) return c.json({ error: "File tidak ditemukan" }, 400);
  if (!materialId) return c.json({ error: "material_id wajib diisi" }, 400);
  if (file.size > 15 * 1024 * 1024) return c.json({ error: "Ukuran file maksimal 15 MB" }, 400);

  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
  const storageKey = `materials/${materialId}/${Date.now()}-${safeName}`;
  const buffer = new Uint8Array(await file.arrayBuffer());
  const mime = file.type || "application/octet-stream";

  let mediaType: "image" | "audio" | "video" | "document" = "document";
  if (mime.startsWith("image/")) mediaType = "image";
  else if (mime.startsWith("audio/")) mediaType = "audio";
  else if (mime.startsWith("video/")) mediaType = "video";

  await s3.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: storageKey,
      Body: buffer,
      ContentType: mime,
    })
  );

  const seqRes = await pool.query(
    `SELECT COALESCE(MAX(sequence_number), 0)::int + 1 AS next_seq FROM media_assets WHERE material_id = $1`,
    [materialId]
  );

  const insertRes = await pool.query(
    `INSERT INTO media_assets (material_id, storage_key, file_name, media_type, mime_type, file_size, alt_text, sequence_number)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING *`,
    [materialId, storageKey, file.name, mediaType, mime, file.size, altText || file.name, seqRes.rows[0].next_seq]
  );

  const signedUrl = await signAssetUrl(storageKey);
  return c.json({ ok: true, media: { ...insertRes.rows[0], url: signedUrl } }, 201);
});

app.post("/teacher/activities", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;

  const body = await c.req.json();
  if (!body.title) return c.json({ error: "Judul latihan/evaluasi wajib diisi" }, 400);

  const res = await pool.query(
    `INSERT INTO activities (
       subject_grade_mapping_id, topic_id, subtopic_id,
       title, description, activity_type, instructions,
       time_limit_minutes, passing_score, max_attempts, status, created_by
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     RETURNING *`,
    [
      body.subject_grade_mapping_id || null,
      body.topic_id || null,
      body.subtopic_id || null,
      String(body.title).trim(),
      body.description || null,
      body.activity_type || "practice",
      body.instructions || "Pilih jawaban yang paling tepat.",
      body.time_limit_minutes ? Number(body.time_limit_minutes) : 15,
      body.passing_score ? Number(body.passing_score) : 75,
      body.max_attempts ? Number(body.max_attempts) : 3,
      body.status || "published",
      auth.profile!.id,
    ]
  );
  return c.json({ ok: true, activity: res.rows[0] }, 201);
});

app.get("/teacher/questions", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;

  const qRes = await pool.query(
    `SELECT id, question_code, question_type, question_text, explanation, difficulty, default_score, created_at
     FROM questions ORDER BY created_at DESC LIMIT 100`
  );
  const qIds = qRes.rows.map((q) => q.id);
  let optMap: Record<string, any[]> = {};
  if (qIds.length > 0) {
    const oRes = await pool.query(
      `SELECT id, question_id, option_label, option_text, is_correct, sequence_number
       FROM question_options WHERE question_id = ANY($1::uuid[]) ORDER BY sequence_number`,
      [qIds]
    );
    for (const o of oRes.rows) {
      if (!optMap[o.question_id]) optMap[o.question_id] = [];
      optMap[o.question_id].push(o);
    }
  }
  return c.json({
    questions: qRes.rows.map((q) => ({ ...q, options: optMap[q.id] || [] })),
  });
});

app.post("/teacher/questions", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;

  const body = await c.req.json();
  const { question_text, question_type, explanation, difficulty, default_score, options, activity_id } = body;
  if (!question_text) return c.json({ error: "Teks soal wajib diisi" }, 400);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const qRes = await client.query(
      `INSERT INTO questions (question_type, question_text, explanation, difficulty, default_score, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [
        question_type || "multiple_choice",
        String(question_text).trim(),
        explanation || null,
        difficulty || "basic",
        Number(default_score || 10),
        auth.profile!.id,
      ]
    );
    const question = qRes.rows[0];

    const insertedOptions = [];
    if (Array.isArray(options)) {
      const labels = ["A", "B", "C", "D", "E"];
      for (let i = 0; i < options.length; i++) {
        const opt = options[i];
        if (!opt?.option_text) continue;
        const oRes = await client.query(
          `INSERT INTO question_options (question_id, option_label, option_text, is_correct, sequence_number)
           VALUES ($1, $2, $3, $4, $5) RETURNING *`,
          [question.id, opt.option_label || labels[i] || String(i + 1), String(opt.option_text).trim(), Boolean(opt.is_correct), i + 1]
        );
        insertedOptions.push(oRes.rows[0]);
      }
    }

    if (activity_id) {
      const seqRes = await client.query(
        `SELECT COALESCE(MAX(sequence_number), 0)::int + 1 AS next_seq FROM activity_questions WHERE activity_id = $1`,
        [activity_id]
      );
      await client.query(
        `INSERT INTO activity_questions (activity_id, question_id, sequence_number, score_weight)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [activity_id, question.id, seqRes.rows[0].next_seq, Number(default_score || 10)]
      );
    }

    await client.query("COMMIT");
    return c.json({ ok: true, question: { ...question, options: insertedOptions } }, 201);
  } catch (err: any) {
    await client.query("ROLLBACK");
    return c.json({ error: err.message }, 500);
  } finally {
    client.release();
  }
});

app.get("/teacher/students", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;

  const res = await pool.query(`
    SELECT sp.id, sp.student_code, sp.school_name, sp.notes,
           p.full_name, p.email, p.is_active, p.created_at,
           (SELECT COUNT(*)::int FROM student_enrollments se WHERE se.student_profile_id = sp.id AND se.status = 'active') AS enrolled_count,
           (SELECT COUNT(*)::int FROM student_progress prog WHERE prog.student_profile_id = sp.id AND prog.progress_status = 'completed') AS completed_subtopics,
           (SELECT ROUND(AVG(CASE WHEN att.max_score > 0 THEN (att.score / att.max_score) * 100 ELSE 0 END), 1)
            FROM attempts att WHERE att.student_profile_id = sp.id AND att.status = 'graded') AS avg_score
    FROM student_profiles sp
    JOIN profiles p ON p.id = sp.profile_id
    ORDER BY p.created_at DESC
  `);

  return c.json({ students: res.rows });
});

app.get("/teacher/results", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;

  const res = await pool.query(`
    SELECT att.id, att.attempt_number, att.score, att.max_score, att.status, att.submitted_at,
           p.full_name AS student_name, sp.student_code,
           a.id AS activity_id, a.title AS activity_title, a.activity_type, a.is_exam, a.passing_score,
           s.name AS subject_name, g.name AS grade_name
    FROM attempts att
    JOIN student_profiles sp ON sp.id = att.student_profile_id
    JOIN profiles p ON p.id = sp.profile_id
    JOIN activities a ON a.id = att.activity_id
    LEFT JOIN subtopics st ON st.id = a.subtopic_id
    LEFT JOIN topics t ON t.id = COALESCE(a.topic_id, st.topic_id)
    LEFT JOIN subject_grade_mappings sgm ON sgm.id = COALESCE(a.subject_grade_mapping_id, t.subject_grade_mapping_id)
    LEFT JOIN subjects s ON s.id = sgm.subject_id
    LEFT JOIN grades g ON g.id = sgm.grade_id
    WHERE att.status IN ('submitted', 'graded')
    ORDER BY att.submitted_at DESC NULLS LAST
    LIMIT 50
  `);

  return c.json({ results: res.rows });
});

// ============================================================================
// 8. EXAM (UJIAN CBT RINGAN) HELPERS & ROUTES
// ============================================================================
function hashSeed(seedStr: string): number {
  let h = 2166136261;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function seededShuffle<T>(items: T[], seedStr: string): T[] {
  const arr = [...items];
  let a = hashSeed(seedStr) || 1;
  const rand = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

async function finalizeExamAttempt(attemptId: string) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const attRes = await client.query(
      `SELECT att.*, a.time_limit_minutes, a.passing_score
       FROM attempts att
       JOIN activities a ON a.id = att.activity_id
       WHERE att.id = $1
       FOR UPDATE`,
      [attemptId]
    );
    const attempt = attRes.rows[0];
    if (!attempt) {
      await client.query("ROLLBACK");
      return null;
    }
    if (attempt.status !== "in_progress") {
      await client.query("COMMIT");
      return attempt;
    }

    const qRes = await client.query(
      `SELECT q.id, q.question_type, q.question_text, q.explanation, q.topic_id,
              aq.score_weight, aq.sequence_number
       FROM activity_questions aq
       JOIN questions q ON q.id = aq.question_id
       WHERE aq.activity_id = $1
       ORDER BY aq.sequence_number`,
      [attempt.activity_id]
    );

    const qIds = qRes.rows.map((q) => q.id);
    const [optRes, savedAnsRes] = await Promise.all([
      qIds.length > 0
        ? client.query(
            `SELECT id, question_id, option_label, option_text, is_correct
             FROM question_options
             WHERE question_id = ANY($1::uuid[])
             ORDER BY sequence_number`,
            [qIds]
          )
        : Promise.resolve({ rows: [] as any[] }),
      client.query(
        `SELECT question_id, selected_option_id, answer_text, is_flagged
         FROM attempt_answers
         WHERE attempt_id = $1`,
        [attemptId]
      ),
    ]);

    const optionsByQ: Record<string, any[]> = {};
    for (const o of optRes.rows) {
      if (!optionsByQ[o.question_id]) optionsByQ[o.question_id] = [];
      optionsByQ[o.question_id].push(o);
    }

    const ansByQ = new Map(savedAnsRes.rows.map((a: any) => [a.question_id, a]));
    let totalScore = 0;
    let maxScore = 0;

    for (const q of qRes.rows) {
      const weight = Number(q.score_weight || 10);
      maxScore += weight;
      const saved = ansByQ.get(q.id);
      const qOptions = optionsByQ[q.id] || [];
      const correctOpt = qOptions.find((o) => o.is_correct);
      const isCorrect = Boolean(
        saved?.selected_option_id && correctOpt && saved.selected_option_id === correctOpt.id
      );
      const earned = isCorrect ? weight : 0;
      totalScore += earned;

      const snapshot = {
        question_text: q.question_text,
        question_type: q.question_type,
        topic_id: q.topic_id || null,
        options: qOptions.map((o) => ({
          id: o.id,
          label: o.option_label,
          text: o.option_text,
        })),
      };

      await client.query(
        `INSERT INTO attempt_answers (
           attempt_id, question_id, selected_option_id, answer_text,
           question_snapshot, is_correct, score, is_flagged, answered_at
         )
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, NOW())
         ON CONFLICT (attempt_id, question_id) DO UPDATE
         SET question_snapshot = EXCLUDED.question_snapshot,
             is_correct = EXCLUDED.is_correct,
             score = EXCLUDED.score`,
        [
          attemptId,
          q.id,
          saved?.selected_option_id || null,
          saved?.answer_text || null,
          JSON.stringify(snapshot),
          isCorrect,
          earned,
          Boolean(saved?.is_flagged),
        ]
      );
    }

    const updRes = await client.query(
      `UPDATE attempts
       SET score = $1,
           max_score = $2,
           status = 'graded',
           submitted_at = CASE
             WHEN $4::int IS NOT NULL AND NOW() > started_at + ($4::int * INTERVAL '1 minute')
               THEN started_at + ($4::int * INTERVAL '1 minute')
             ELSE NOW()
           END,
           graded_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [totalScore, maxScore, attemptId, attempt.time_limit_minutes || null]
    );

    await client.query("COMMIT");
    return updRes.rows[0];
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function autoFinalizeExpiredAttempts(studentProfileId?: string, activityId?: string) {
  const conds: string[] = [
    `a.is_exam = TRUE`,
    `att.status = 'in_progress'`,
    `a.time_limit_minutes IS NOT NULL`,
    `NOW() > att.started_at + (a.time_limit_minutes * INTERVAL '1 minute') + INTERVAL '5 seconds'`,
  ];
  const params: any[] = [];
  if (studentProfileId) {
    params.push(studentProfileId);
    conds.push(`att.student_profile_id = $${params.length}`);
  }
  if (activityId) {
    params.push(activityId);
    conds.push(`att.activity_id = $${params.length}`);
  }
  const expRes = await pool.query(
    `SELECT att.id
     FROM attempts att
     JOIN activities a ON a.id = att.activity_id
     WHERE ${conds.join(" AND ")}`,
    params
  );
  for (const row of expRes.rows) {
    await finalizeExamAttempt(row.id).catch(() => {});
  }
}

async function pickBalancedBankQuestions(
  client: any,
  topicIds: string[],
  count: number,
  difficulty?: string,
  excludeActivityId?: string
): Promise<string[]> {
  if (!topicIds.length || count <= 0) return [];
  const params: any[] = [topicIds];
  const conds: string[] = [`q.question_type = 'multiple_choice'`, `q.topic_id = ANY($1::uuid[])`];
  if (difficulty && ["basic", "intermediate", "advanced"].includes(difficulty)) {
    params.push(difficulty);
    conds.push(`q.difficulty = $${params.length}`);
  }
  if (excludeActivityId) {
    params.push(excludeActivityId);
    conds.push(
      `NOT EXISTS (SELECT 1 FROM activity_questions aq WHERE aq.activity_id = $${params.length} AND aq.question_id = q.id)`
    );
  }

  const res = await client.query(
    `SELECT q.id, q.topic_id
     FROM questions q
     WHERE ${conds.join(" AND ")}
     ORDER BY RANDOM()`,
    params
  );

  const byTopic = new Map<string, string[]>();
  for (const r of res.rows) {
    if (!byTopic.has(r.topic_id)) byTopic.set(r.topic_id, []);
    byTopic.get(r.topic_id)!.push(r.id);
  }

  const picked: string[] = [];
  const topicKeys = Array.from(byTopic.keys());
  let idx = 0;
  while (picked.length < count && topicKeys.length > 0) {
    const key = topicKeys[idx % topicKeys.length];
    const bucket = byTopic.get(key)!;
    if (bucket.length > 0) {
      picked.push(bucket.shift()!);
      idx++;
    } else {
      topicKeys.splice(idx % topicKeys.length, 1);
    }
  }
  return picked;
}

async function buildExamAttemptReport(attemptId: string, includeReview: boolean) {
  const attRes = await pool.query(
    `SELECT att.id, att.activity_id, att.student_profile_id, att.attempt_number,
            att.score, att.max_score, att.status, att.started_at, att.submitted_at, att.graded_at,
            EXTRACT(EPOCH FROM (COALESCE(att.submitted_at, NOW()) - att.started_at))::int AS duration_seconds,
            p.full_name AS student_name, p.email AS student_email,
            sp.student_code, sp.school_name,
            a.title AS exam_title, a.description AS exam_description, a.activity_type,
            a.time_limit_minutes, a.passing_score, a.show_discussion,
            s.name AS subject_name, s.code AS subject_code, g.name AS grade_name, g.grade_number,
            est.teacher_note, COALESCE(est.extra_attempts, 0)::int AS extra_attempts
     FROM attempts att
     JOIN student_profiles sp ON sp.id = att.student_profile_id
     JOIN profiles p ON p.id = sp.profile_id
     JOIN activities a ON a.id = att.activity_id
     LEFT JOIN subject_grade_mappings sgm ON sgm.id = a.subject_grade_mapping_id
     LEFT JOIN subjects s ON s.id = sgm.subject_id
     LEFT JOIN grades g ON g.id = sgm.grade_id
     LEFT JOIN exam_student_targets est ON est.activity_id = a.id AND est.student_profile_id = sp.id
     WHERE att.id = $1`,
    [attemptId]
  );
  const row = attRes.rows[0];
  if (!row) return null;

  const [topicsRes, ansRes] = await Promise.all([
    pool.query(
      `SELECT t.id, t.sequence_number, t.title
       FROM exam_topics et
       JOIN topics t ON t.id = et.topic_id
       WHERE et.activity_id = $1
       ORDER BY t.sequence_number`,
      [row.activity_id]
    ),
    pool.query(
      `SELECT aq.sequence_number, aq.score_weight,
              q.id AS question_id, q.question_text, q.explanation, q.difficulty, q.topic_id,
              t.sequence_number AS topic_sequence, t.title AS topic_title,
              aa.selected_option_id, aa.is_correct, aa.score AS earned_score, aa.is_flagged
       FROM activity_questions aq
       JOIN questions q ON q.id = aq.question_id
       LEFT JOIN topics t ON t.id = q.topic_id
       LEFT JOIN attempt_answers aa ON aa.attempt_id = $1 AND aa.question_id = q.id
       WHERE aq.activity_id = $2
       ORDER BY aq.sequence_number`,
      [attemptId, row.activity_id]
    ),
  ]);

  const qIds = ansRes.rows.map((r: any) => r.question_id);
  let optionsByQ: Record<string, any[]> = {};
  if (includeReview && qIds.length > 0) {
    const optRes = await pool.query(
      `SELECT id, question_id, option_label, option_text, is_correct, sequence_number
       FROM question_options
       WHERE question_id = ANY($1::uuid[])
       ORDER BY sequence_number`,
      [qIds]
    );
    for (const o of optRes.rows) {
      if (!optionsByQ[o.question_id]) optionsByQ[o.question_id] = [];
      optionsByQ[o.question_id].push(o);
    }
  }

  let correctCount = 0;
  let wrongCount = 0;
  let unansweredCount = 0;

  const chapterMap = new Map<
    string,
    { topic_id: string; sequence_number: number; topic_title: string; correct: number; total: number }
  >();

  for (const a of ansRes.rows) {
    if (!a.selected_option_id) unansweredCount++;
    else if (a.is_correct) correctCount++;
    else wrongCount++;

    const tKey = a.topic_id || "general";
    if (!chapterMap.has(tKey)) {
      chapterMap.set(tKey, {
        topic_id: a.topic_id || "general",
        sequence_number: a.topic_sequence || 999,
        topic_title: a.topic_title || "Materi Umum",
        correct: 0,
        total: 0,
      });
    }
    const bucket = chapterMap.get(tKey)!;
    bucket.total += 1;
    if (a.is_correct) bucket.correct += 1;
  }

  const chapterBreakdown = Array.from(chapterMap.values())
    .sort((a, b) => a.sequence_number - b.sequence_number)
    .map((ch) => ({
      ...ch,
      percentage: ch.total > 0 ? Math.round((ch.correct / ch.total) * 100) : 0,
    }));

  const maxScore = Number(row.max_score || 0);
  const score = Number(row.score || 0);
  const percentage = maxScore > 0 ? Math.round((score / maxScore) * 100) : 0;
  const passingScore = row.passing_score ? Number(row.passing_score) : 75;

  const review = includeReview
    ? ansRes.rows.map((a: any) => {
        const opts = optionsByQ[a.question_id] || [];
        const correctOpt = opts.find((o) => o.is_correct);
        const selectedOpt = opts.find((o) => o.id === a.selected_option_id);
        return {
          question_id: a.question_id,
          sequence_number: a.sequence_number,
          question_text: a.question_text,
          difficulty: a.difficulty,
          topic_sequence: a.topic_sequence,
          topic_title: a.topic_title,
          selected_option_id: a.selected_option_id || null,
          selected_option_label: selectedOpt?.option_label || null,
          selected_option_text: selectedOpt?.option_text || null,
          correct_option_id: correctOpt?.id || null,
          correct_option_label: correctOpt?.option_label || null,
          correct_option_text: correctOpt?.option_text || null,
          is_correct: Boolean(a.is_correct),
          is_flagged: Boolean(a.is_flagged),
          explanation: a.explanation || null,
          options: opts.map((o) => ({
            id: o.id,
            option_label: o.option_label,
            option_text: o.option_text,
            is_correct: Boolean(o.is_correct),
          })),
        };
      })
    : null;

  return {
    attempt_id: row.id,
    exam_id: row.activity_id,
    attempt_number: row.attempt_number,
    status: row.status,
    started_at: row.started_at,
    submitted_at: row.submitted_at,
    duration_seconds: Math.max(0, Number(row.duration_seconds || 0)),
    score,
    max_score: maxScore,
    percentage,
    passing_score: passingScore,
    passed: percentage >= passingScore,
    correct_count: correctCount,
    wrong_count: wrongCount,
    unanswered_count: unansweredCount,
    total_questions: ansRes.rows.length,
    show_discussion: Boolean(row.show_discussion),
    teacher_note: row.teacher_note || "",
    student: {
      id: row.student_profile_id,
      full_name: row.student_name,
      email: row.student_email,
      student_code: row.student_code,
      school_name: row.school_name,
    },
    exam: {
      id: row.activity_id,
      title: row.exam_title,
      description: row.exam_description,
      activity_type: row.activity_type,
      time_limit_minutes: row.time_limit_minutes,
      subject_name: row.subject_name,
      subject_code: row.subject_code,
      grade_name: row.grade_name,
      grade_number: row.grade_number,
      topics: topicsRes.rows,
    },
    chapter_breakdown: chapterBreakdown,
    review,
  };
}

// ---------- TEACHER EXAM ROUTES ----------

app.get("/teacher/exams", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;

  const mappingId = c.req.query("mapping_id");
  const grade = c.req.query("grade");

  const conds = [`a.is_exam = TRUE`, `a.status != 'archived'`];
  const params: any[] = [];
  if (mappingId) {
    params.push(mappingId);
    conds.push(`a.subject_grade_mapping_id = $${params.length}`);
  }
  if (grade) {
    params.push(Number(grade));
    conds.push(`g.grade_number = $${params.length}`);
  }

  const res = await pool.query(
    `SELECT a.id, a.subject_grade_mapping_id, a.title, a.description, a.activity_type,
            a.instructions, a.time_limit_minutes, a.passing_score, a.max_attempts,
            a.shuffle_questions, a.shuffle_options, a.access_pin,
            a.available_from, a.available_until, a.target_mode, a.show_discussion,
            a.status, a.created_at, a.updated_at,
            s.code AS subject_code, s.name AS subject_name,
            g.grade_number, g.name AS grade_name,
            (SELECT COUNT(*)::int FROM activity_questions aq WHERE aq.activity_id = a.id) AS question_count,
            (SELECT COUNT(DISTINCT att.student_profile_id)::int FROM attempts att WHERE att.activity_id = a.id AND att.status IN ('submitted', 'graded')) AS participant_count,
            (SELECT COUNT(*)::int FROM attempts att WHERE att.activity_id = a.id AND att.status = 'in_progress') AS in_progress_count,
            (SELECT ROUND(AVG(CASE WHEN att.max_score > 0 THEN (att.score / att.max_score) * 100 ELSE 0 END), 1)
             FROM attempts att WHERE att.activity_id = a.id AND att.status IN ('submitted', 'graded')) AS avg_percentage,
            (SELECT COUNT(*)::int FROM exam_student_targets est WHERE est.activity_id = a.id AND est.is_assigned = TRUE) AS assigned_count
     FROM activities a
     LEFT JOIN subject_grade_mappings sgm ON sgm.id = a.subject_grade_mapping_id
     LEFT JOIN subjects s ON s.id = sgm.subject_id
     LEFT JOIN grades g ON g.id = sgm.grade_id
     WHERE ${conds.join(" AND ")}
     ORDER BY a.created_at DESC`,
    params
  );

  const examIds = res.rows.map((r: any) => r.id);
  const topicsByExam: Record<string, any[]> = {};
  if (examIds.length > 0) {
    const tRes = await pool.query(
      `SELECT et.activity_id, t.id, t.sequence_number, t.title
       FROM exam_topics et
       JOIN topics t ON t.id = et.topic_id
       WHERE et.activity_id = ANY($1::uuid[])
       ORDER BY t.sequence_number`,
      [examIds]
    );
    for (const row of tRes.rows) {
      if (!topicsByExam[row.activity_id]) topicsByExam[row.activity_id] = [];
      topicsByExam[row.activity_id].push({
        id: row.id,
        sequence_number: row.sequence_number,
        title: row.title,
      });
    }
  }

  return c.json({
    exams: res.rows.map((ex: any) => ({
      ...ex,
      topics: topicsByExam[ex.id] || [],
    })),
  });
});

app.get("/teacher/exams/question-bank", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;

  const topicIdsRaw = c.req.query("topic_ids") || "";
  const topicIds = topicIdsRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (topicIds.length === 0) return c.json({ questions: [] });

  const difficulty = c.req.query("difficulty") || "";
  const search = (c.req.query("q") || "").trim();
  const excludeActivityId = c.req.query("exclude_activity_id") || "";
  const limit = Math.min(Math.max(Number(c.req.query("limit") || 100), 1), 150);

  const params: any[] = [topicIds];
  const conds: string[] = [`q.question_type = 'multiple_choice'`, `q.topic_id = ANY($1::uuid[])`];

  if (difficulty && ["basic", "intermediate", "advanced"].includes(difficulty)) {
    params.push(difficulty);
    conds.push(`q.difficulty = $${params.length}`);
  }
  if (search) {
    params.push(`%${search}%`);
    conds.push(`q.question_text ILIKE $${params.length}`);
  }
  if (excludeActivityId) {
    params.push(excludeActivityId);
    conds.push(
      `NOT EXISTS (SELECT 1 FROM activity_questions aq WHERE aq.activity_id = $${params.length} AND aq.question_id = q.id)`
    );
  }
  params.push(limit);

  const qRes = await pool.query(
    `SELECT q.id, q.question_text, q.explanation, q.difficulty, q.topic_id,
            t.sequence_number AS topic_sequence, t.title AS topic_title
     FROM questions q
     JOIN topics t ON t.id = q.topic_id
     WHERE ${conds.join(" AND ")}
     ORDER BY t.sequence_number, q.created_at DESC
     LIMIT $${params.length}`,
    params
  );

  const qIds = qRes.rows.map((r: any) => r.id);
  const optMap: Record<string, any[]> = {};
  if (qIds.length > 0) {
    const oRes = await pool.query(
      `SELECT id, question_id, option_label, option_text, is_correct
       FROM question_options
       WHERE question_id = ANY($1::uuid[])
       ORDER BY sequence_number`,
      [qIds]
    );
    for (const o of oRes.rows) {
      if (!optMap[o.question_id]) optMap[o.question_id] = [];
      optMap[o.question_id].push(o);
    }
  }

  return c.json({
    questions: qRes.rows.map((q: any) => ({ ...q, options: optMap[q.id] || [] })),
  });
});

app.post("/teacher/exams", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;

  const body = await c.req.json();
  if (!body.subject_grade_mapping_id || !body.title) {
    return c.json({ error: "Mapel/kelas dan judul ujian wajib diisi." }, 400);
  }

  const activityType = ["exam_chapter", "exam_midterm", "exam_final"].includes(body.activity_type)
    ? body.activity_type
    : "exam_chapter";
  const topicIds: string[] = Array.isArray(body.topic_ids) ? body.topic_ids.filter(Boolean) : [];
  if (topicIds.length === 0) {
    return c.json({ error: "Pilih minimal 1 bab sebagai cakupan ujian." }, 400);
  }

  const targetMode = body.target_mode === "selected" ? "selected" : "all";
  const studentIds: string[] = Array.isArray(body.student_profile_ids)
    ? body.student_profile_ids.filter(Boolean)
    : [];
  const pin = body.access_pin ? String(body.access_pin).trim().toUpperCase().slice(0, 20) : null;
  const autoPickCount = Math.min(Math.max(Number(body.auto_pick_count || 0), 0), 100);
  const autoPickDifficulty = body.auto_pick_difficulty || "";

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const actRes = await client.query(
      `INSERT INTO activities (
         subject_grade_mapping_id, topic_id, subtopic_id,
         title, description, activity_type, is_exam, instructions,
         time_limit_minutes, passing_score, max_attempts,
         shuffle_questions, shuffle_options, access_pin,
         available_from, available_until, target_mode, show_discussion,
         status, created_by
       )
       VALUES ($1, $2, NULL, $3, $4, $5, TRUE, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
       RETURNING *`,
      [
        body.subject_grade_mapping_id,
        topicIds.length === 1 ? topicIds[0] : null,
        String(body.title).trim().slice(0, 195),
        body.description ? String(body.description).trim() : null,
        activityType,
        body.instructions
          ? String(body.instructions).trim()
          : "Kerjakan setiap soal dengan teliti sebelum waktu ujian berakhir.",
        Math.max(5, Number(body.time_limit_minutes || 60)),
        Math.min(100, Math.max(0, Number(body.passing_score ?? 75))),
        Math.max(1, Number(body.max_attempts || 1)),
        body.shuffle_questions !== false,
        body.shuffle_options !== false,
        pin || null,
        body.available_from || null,
        body.available_until || null,
        targetMode,
        Boolean(body.show_discussion),
        body.status === "draft" ? "draft" : "published",
        auth.profile!.id,
      ]
    );
    const exam = actRes.rows[0];

    for (const tid of topicIds) {
      await client.query(
        `INSERT INTO exam_topics (activity_id, topic_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [exam.id, tid]
      );
    }

    if (targetMode === "selected") {
      for (const sid of studentIds) {
        await client.query(
          `INSERT INTO exam_student_targets (activity_id, student_profile_id, is_assigned)
           VALUES ($1, $2, TRUE) ON CONFLICT DO NOTHING`,
          [exam.id, sid]
        );
      }
    }

    let attachedCount = 0;
    const manualIds: string[] = Array.isArray(body.question_ids) ? body.question_ids.filter(Boolean) : [];
    const chosenIds =
      manualIds.length > 0
        ? manualIds
        : autoPickCount > 0
        ? await pickBalancedBankQuestions(client, topicIds, autoPickCount, autoPickDifficulty)
        : [];

    for (let i = 0; i < chosenIds.length; i++) {
      await client.query(
        `INSERT INTO activity_questions (activity_id, question_id, sequence_number, score_weight)
         VALUES ($1, $2, $3, 10) ON CONFLICT DO NOTHING`,
        [exam.id, chosenIds[i], i + 1]
      );
      attachedCount++;
    }

    await client.query("COMMIT");
    return c.json({ ok: true, exam, questions_attached: attachedCount }, 201);
  } catch (err: any) {
    await client.query("ROLLBACK");
    return c.json({ error: err.message }, 500);
  } finally {
    client.release();
  }
});

app.get("/teacher/exams/:examId", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;
  const examId = c.req.param("examId");

  const exRes = await pool.query(
    `SELECT a.*, s.code AS subject_code, s.name AS subject_name,
            g.grade_number, g.name AS grade_name
     FROM activities a
     LEFT JOIN subject_grade_mappings sgm ON sgm.id = a.subject_grade_mapping_id
     LEFT JOIN subjects s ON s.id = sgm.subject_id
     LEFT JOIN grades g ON g.id = sgm.grade_id
     WHERE a.id = $1 AND a.is_exam = TRUE`,
    [examId]
  );
  const exam = exRes.rows[0];
  if (!exam) return c.json({ error: "Ujian tidak ditemukan." }, 404);

  const [topicsRes, qRes, targetsRes, enrolledRes] = await Promise.all([
    pool.query(
      `SELECT t.id, t.sequence_number, t.title
       FROM exam_topics et
       JOIN topics t ON t.id = et.topic_id
       WHERE et.activity_id = $1
       ORDER BY t.sequence_number`,
      [examId]
    ),
    pool.query(
      `SELECT q.id, q.question_text, q.explanation, q.difficulty, q.topic_id,
              t.sequence_number AS topic_sequence, t.title AS topic_title,
              aq.sequence_number, aq.score_weight
       FROM activity_questions aq
       JOIN questions q ON q.id = aq.question_id
       LEFT JOIN topics t ON t.id = q.topic_id
       WHERE aq.activity_id = $1
       ORDER BY aq.sequence_number`,
      [examId]
    ),
    pool.query(
      `SELECT student_profile_id, is_assigned, extra_attempts, teacher_note
       FROM exam_student_targets
       WHERE activity_id = $1`,
      [examId]
    ),
    exam.subject_grade_mapping_id
      ? pool.query(
          `SELECT sp.id, sp.student_code, sp.school_name, p.full_name, p.email
           FROM student_enrollments se
           JOIN student_profiles sp ON sp.id = se.student_profile_id
           JOIN profiles p ON p.id = sp.profile_id
           WHERE se.subject_grade_mapping_id = $1 AND se.status = 'active'
           ORDER BY p.full_name`,
          [exam.subject_grade_mapping_id]
        )
      : Promise.resolve({ rows: [] as any[] }),
  ]);

  const qIds = qRes.rows.map((q: any) => q.id);
  const optMap: Record<string, any[]> = {};
  if (qIds.length > 0) {
    const oRes = await pool.query(
      `SELECT id, question_id, option_label, option_text, is_correct, sequence_number
       FROM question_options
       WHERE question_id = ANY($1::uuid[])
       ORDER BY sequence_number`,
      [qIds]
    );
    for (const o of oRes.rows) {
      if (!optMap[o.question_id]) optMap[o.question_id] = [];
      optMap[o.question_id].push(o);
    }
  }

  return c.json({
    exam,
    topics: topicsRes.rows,
    questions: qRes.rows.map((q: any) => ({ ...q, options: optMap[q.id] || [] })),
    targets: targetsRes.rows,
    enrolled_students: enrolledRes.rows,
  });
});

app.patch("/teacher/exams/:examId", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;
  const examId = c.req.param("examId");
  const body = await c.req.json();

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const curRes = await client.query(`SELECT * FROM activities WHERE id = $1 AND is_exam = TRUE`, [examId]);
    if (!curRes.rows[0]) {
      await client.query("ROLLBACK");
      return c.json({ error: "Ujian tidak ditemukan." }, 404);
    }
    const cur = curRes.rows[0];

    const nextPin =
      body.access_pin === undefined
        ? cur.access_pin
        : body.access_pin
        ? String(body.access_pin).trim().toUpperCase().slice(0, 20)
        : null;

    const updRes = await client.query(
      `UPDATE activities
       SET title = $1,
           description = $2,
           instructions = $3,
           activity_type = $4,
           time_limit_minutes = $5,
           passing_score = $6,
           max_attempts = $7,
           shuffle_questions = $8,
           shuffle_options = $9,
           access_pin = $10,
           available_from = $11,
           available_until = $12,
           target_mode = $13,
           show_discussion = $14,
           status = $15
       WHERE id = $16
       RETURNING *`,
      [
        body.title !== undefined ? String(body.title).trim().slice(0, 195) : cur.title,
        body.description !== undefined ? body.description : cur.description,
        body.instructions !== undefined ? body.instructions : cur.instructions,
        body.activity_type && ["exam_chapter", "exam_midterm", "exam_final"].includes(body.activity_type)
          ? body.activity_type
          : cur.activity_type,
        body.time_limit_minutes !== undefined ? Math.max(5, Number(body.time_limit_minutes)) : cur.time_limit_minutes,
        body.passing_score !== undefined ? Math.min(100, Math.max(0, Number(body.passing_score))) : cur.passing_score,
        body.max_attempts !== undefined ? Math.max(1, Number(body.max_attempts)) : cur.max_attempts,
        body.shuffle_questions !== undefined ? Boolean(body.shuffle_questions) : cur.shuffle_questions,
        body.shuffle_options !== undefined ? Boolean(body.shuffle_options) : cur.shuffle_options,
        nextPin,
        body.available_from !== undefined ? body.available_from || null : cur.available_from,
        body.available_until !== undefined ? body.available_until || null : cur.available_until,
        body.target_mode && ["all", "selected"].includes(body.target_mode) ? body.target_mode : cur.target_mode,
        body.show_discussion !== undefined ? Boolean(body.show_discussion) : cur.show_discussion,
        body.status && ["draft", "published", "archived"].includes(body.status) ? body.status : cur.status,
        examId,
      ]
    );

    if (Array.isArray(body.topic_ids)) {
      const cleanTopics = body.topic_ids.filter(Boolean);
      await client.query(`DELETE FROM exam_topics WHERE activity_id = $1`, [examId]);
      for (const tid of cleanTopics) {
        await client.query(
          `INSERT INTO exam_topics (activity_id, topic_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [examId, tid]
        );
      }
      await client.query(`UPDATE activities SET topic_id = $1 WHERE id = $2`, [
        cleanTopics.length === 1 ? cleanTopics[0] : null,
        examId,
      ]);
    }

    if (Array.isArray(body.student_profile_ids)) {
      const selectedSet = new Set(body.student_profile_ids.filter(Boolean));
      await client.query(
        `UPDATE exam_student_targets SET is_assigned = FALSE, updated_at = NOW() WHERE activity_id = $1`,
        [examId]
      );
      for (const sid of selectedSet) {
        await client.query(
          `INSERT INTO exam_student_targets (activity_id, student_profile_id, is_assigned, updated_at)
           VALUES ($1, $2, TRUE, NOW())
           ON CONFLICT (activity_id, student_profile_id)
           DO UPDATE SET is_assigned = TRUE, updated_at = NOW()`,
          [examId, sid]
        );
      }
    }

    await client.query("COMMIT");
    return c.json({ ok: true, exam: updRes.rows[0] });
  } catch (err: any) {
    await client.query("ROLLBACK");
    return c.json({ error: err.message }, 500);
  } finally {
    client.release();
  }
});

app.post("/teacher/exams/:examId/questions/attach", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;
  const examId = c.req.param("examId");
  const body = await c.req.json();

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const seqRes = await client.query(
      `SELECT COALESCE(MAX(sequence_number), 0)::int AS max_seq FROM activity_questions WHERE activity_id = $1`,
      [examId]
    );
    let nextSeq = seqRes.rows[0].max_seq + 1;

    let qIds: string[] = [];
    if (Array.isArray(body.question_ids) && body.question_ids.length > 0) {
      qIds = body.question_ids.filter(Boolean);
    } else if (Number(body.auto_pick_count || 0) > 0) {
      const tRes = await client.query(`SELECT topic_id FROM exam_topics WHERE activity_id = $1`, [examId]);
      const topicIds = tRes.rows.map((r: any) => r.topic_id);
      qIds = await pickBalancedBankQuestions(
        client,
        topicIds,
        Math.min(100, Number(body.auto_pick_count)),
        body.difficulty || "",
        examId
      );
    }

    let added = 0;
    for (const qId of qIds) {
      const ins = await client.query(
        `INSERT INTO activity_questions (activity_id, question_id, sequence_number, score_weight)
         VALUES ($1, $2, $3, 10)
         ON CONFLICT (activity_id, question_id) DO NOTHING
         RETURNING question_id`,
        [examId, qId, nextSeq]
      );
      if (ins.rows.length > 0) {
        nextSeq++;
        added++;
      }
    }

    await client.query("COMMIT");
    return c.json({ ok: true, added });
  } catch (err: any) {
    await client.query("ROLLBACK");
    return c.json({ error: err.message }, 500);
  } finally {
    client.release();
  }
});

app.post("/teacher/exams/:examId/questions/create", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;
  const examId = c.req.param("examId");
  const body = await c.req.json();

  if (!body.question_text || !Array.isArray(body.options) || body.options.length < 2) {
    return c.json({ error: "Pertanyaan dan minimal 2 pilihan jawaban wajib diisi." }, 400);
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    let topicId = body.topic_id || null;
    if (!topicId) {
      const tRes = await client.query(`SELECT topic_id FROM exam_topics WHERE activity_id = $1 LIMIT 1`, [examId]);
      topicId = tRes.rows[0]?.topic_id || null;
    }

    const qRes = await client.query(
      `INSERT INTO questions (question_type, question_text, explanation, difficulty, default_score, topic_id, created_by)
       VALUES ('multiple_choice', $1, $2, $3, 10, $4, $5)
       RETURNING *`,
      [
        String(body.question_text).trim(),
        body.explanation ? String(body.explanation).trim() : null,
        ["basic", "intermediate", "advanced"].includes(body.difficulty) ? body.difficulty : "intermediate",
        topicId,
        auth.profile!.id,
      ]
    );
    const question = qRes.rows[0];

    const labels = ["A", "B", "C", "D"];
    for (let i = 0; i < Math.min(body.options.length, 4); i++) {
      const opt = body.options[i];
      await client.query(
        `INSERT INTO question_options (question_id, option_label, option_text, is_correct, sequence_number)
         VALUES ($1, $2, $3, $4, $5)`,
        [question.id, opt.option_label || labels[i], String(opt.option_text || "").trim(), Boolean(opt.is_correct), i + 1]
      );
    }

    const seqRes = await client.query(
      `SELECT COALESCE(MAX(sequence_number), 0)::int + 1 AS next_seq FROM activity_questions WHERE activity_id = $1`,
      [examId]
    );
    await client.query(
      `INSERT INTO activity_questions (activity_id, question_id, sequence_number, score_weight)
       VALUES ($1, $2, $3, 10)`,
      [examId, question.id, seqRes.rows[0].next_seq]
    );

    await client.query("COMMIT");
    return c.json({ ok: true, question }, 201);
  } catch (err: any) {
    await client.query("ROLLBACK");
    return c.json({ error: err.message }, 500);
  } finally {
    client.release();
  }
});

app.post("/teacher/exams/:examId/questions/generate-ai", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;
  const examId = c.req.param("examId");
  const body = await c.req.json().catch(() => ({}));
  const apiKey = String(body.gemini_api_key || process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey) {
    return c.json({ error: "Pasang Gemini API Key gratis terlebih dahulu untuk membuat soal ujian AI." }, 400);
  }

  const count = Math.min(Math.max(Number(body.count || 5), 1), 12);

  const [exRes, topicsRes] = await Promise.all([
    pool.query(
      `SELECT a.id, a.title, a.activity_type, s.name AS subject_name, g.name AS grade_name
       FROM activities a
       LEFT JOIN subject_grade_mappings sgm ON sgm.id = a.subject_grade_mapping_id
       LEFT JOIN subjects s ON s.id = sgm.subject_id
       LEFT JOIN grades g ON g.id = sgm.grade_id
       WHERE a.id = $1 AND a.is_exam = TRUE`,
      [examId]
    ),
    pool.query(
      `SELECT t.id, t.sequence_number, t.title
       FROM exam_topics et
       JOIN topics t ON t.id = et.topic_id
       WHERE et.activity_id = $1
       ORDER BY t.sequence_number`,
      [examId]
    ),
  ]);
  const exam = exRes.rows[0];
  if (!exam) return c.json({ error: "Ujian tidak ditemukan." }, 404);
  if (topicsRes.rows.length === 0) return c.json({ error: "Ujian belum memiliki cakupan bab." }, 400);

  const topicListStr = topicsRes.rows
    .map((t: any, idx: number) => `${idx}: Bab ${t.sequence_number} - ${t.title}`)
    .join("\n");

  const prompt = `Kamu adalah pembuat soal ujian profesional Kurikulum Merdeka SD-SMP di Gresik, Jawa Timur.
Buatkan ${count} soal UJIAN PILIHAN GANDA BARU (4 opsi A-D, 1 jawaban benar, berkualitas ujian sekolah) untuk:
- Judul Ujian: ${exam.title}
- Mata Pelajaran: ${exam.subject_name} (${exam.grade_name})
- Daftar Bab Cakupan (gunakan topic_index sesuai daftar ini):
${topicListStr}

Sebarkan soal secara merata pada bab-bab di atas. Kembalikan HANYA JSON valid:
{
  "questions": [
    {
      "topic_index": 0,
      "difficulty": "basic | intermediate | advanced",
      "text": "Pertanyaan ujian...",
      "opts": ["Opsi A", "Opsi B", "Opsi C", "Opsi D"],
      "ans": 0,
      "exp": "Pembahasan jelas dan ringkas."
    }
  ]
}`;

  const candidateModels = ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash"];
  try {
    const listRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`
    );
    if (listRes.ok) {
      const listJson: any = await listRes.json();
      const discovered = (listJson.models || [])
        .filter(
          (m: any) =>
            Array.isArray(m.supportedGenerationMethods) &&
            m.supportedGenerationMethods.includes("generateContent") &&
            /gemini/i.test(m.name) &&
            !/embedding|imagen|veo|tts|audio|live/i.test(m.name)
        )
        .map((m: any) => String(m.name).replace(/^models\//, ""))
        .sort((a: string, b: string) => (/flash/i.test(a) ? 0 : 1) - (/flash/i.test(b) ? 0 : 1) || b.localeCompare(a));
      if (discovered.length > 0) candidateModels.unshift(...discovered.slice(0, 3));
    }
  } catch {}

  const uniqueModels = [...new Set(candidateModels)];
  let gemJson: any = null;
  let usedModel = "";
  let lastErr = "";

  for (const modelName of uniqueModels) {
    const gemRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: "application/json", temperature: 0.5 },
        }),
      }
    );
    if (gemRes.ok) {
      gemJson = await gemRes.json();
      usedModel = modelName;
      break;
    }
    const errTxt = await gemRes.text();
    lastErr = `(${modelName} -> ${gemRes.status}): ${errTxt.slice(0, 180)}`;
    if (![404, 429, 500, 502, 503, 504].includes(gemRes.status)) {
      return c.json({ error: `Gemini API menolak permintaan ${lastErr}` }, 400);
    }
  }
  if (!gemJson) {
    return c.json({ error: `Semua model Gemini sedang tidak tersedia ${lastErr}` }, 400);
  }

  let parsed: any;
  try {
    const rawText = gemJson?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const cleaned = rawText.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
    parsed = JSON.parse(cleaned);
  } catch (err: any) {
    return c.json({ error: `Gagal memproses output AI: ${err.message}` }, 400);
  }

  const genQuestions = Array.isArray(parsed?.questions) ? parsed.questions : [];
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const seqRes = await client.query(
      `SELECT COALESCE(MAX(sequence_number), 0)::int AS max_seq FROM activity_questions WHERE activity_id = $1`,
      [examId]
    );
    let nextSeq = seqRes.rows[0].max_seq + 1;
    let created = 0;
    const labels = ["A", "B", "C", "D"];

    for (let i = 0; i < genQuestions.length; i++) {
      const q = genQuestions[i];
      if (!q?.text || !Array.isArray(q.opts) || q.opts.length < 2) continue;
      const tIdx = Math.min(Math.max(Number(q.topic_index ?? i % topicsRes.rows.length), 0), topicsRes.rows.length - 1);
      const topicId = topicsRes.rows[tIdx].id;
      const difficulty = ["basic", "intermediate", "advanced"].includes(q.difficulty) ? q.difficulty : "intermediate";

      const qRes = await client.query(
        `INSERT INTO questions (question_type, question_text, explanation, difficulty, default_score, topic_id, created_by)
         VALUES ('multiple_choice', $1, $2, $3, 10, $4, $5)
         RETURNING id`,
        [String(q.text).trim(), String(q.exp || "").trim(), difficulty, topicId, auth.profile!.id]
      );
      const qId = qRes.rows[0].id;
      for (let oi = 0; oi < Math.min(q.opts.length, 4); oi++) {
        await client.query(
          `INSERT INTO question_options (question_id, option_label, option_text, is_correct, sequence_number)
           VALUES ($1, $2, $3, $4, $5)`,
          [qId, labels[oi], String(q.opts[oi]).trim(), Number(q.ans) === oi, oi + 1]
        );
      }
      await client.query(
        `INSERT INTO activity_questions (activity_id, question_id, sequence_number, score_weight)
         VALUES ($1, $2, $3, 10)`,
        [examId, qId, nextSeq++]
      );
      created++;
    }

    await client.query("COMMIT");
    return c.json({ ok: true, created, model: usedModel }, 201);
  } catch (err: any) {
    await client.query("ROLLBACK");
    return c.json({ error: err.message }, 500);
  } finally {
    client.release();
  }
});

app.delete("/teacher/exams/:examId/questions/:questionId", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;
  const examId = c.req.param("examId");
  const questionId = c.req.param("questionId");

  await pool.query(
    `DELETE FROM activity_questions WHERE activity_id = $1 AND question_id = $2`,
    [examId, questionId]
  );
  return c.json({ ok: true });
});

app.get("/teacher/exams/:examId/results", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;
  const examId = c.req.param("examId");

  await autoFinalizeExpiredAttempts(undefined, examId);

  const [exRes, attRes, chRes] = await Promise.all([
    pool.query(
      `SELECT a.id, a.title, a.activity_type, a.passing_score, a.max_attempts, a.show_discussion,
              a.time_limit_minutes, s.name AS subject_name, g.name AS grade_name
       FROM activities a
       LEFT JOIN subject_grade_mappings sgm ON sgm.id = a.subject_grade_mapping_id
       LEFT JOIN subjects s ON s.id = sgm.subject_id
       LEFT JOIN grades g ON g.id = sgm.grade_id
       WHERE a.id = $1 AND a.is_exam = TRUE`,
      [examId]
    ),
    pool.query(
      `SELECT att.id, att.student_profile_id, att.attempt_number, att.score, att.max_score,
              att.status, att.started_at, att.submitted_at,
              EXTRACT(EPOCH FROM (COALESCE(att.submitted_at, NOW()) - att.started_at))::int AS duration_seconds,
              p.full_name AS student_name, p.email AS student_email,
              sp.student_code, sp.school_name,
              COALESCE(est.extra_attempts, 0)::int AS extra_attempts,
              est.teacher_note
       FROM attempts att
       JOIN student_profiles sp ON sp.id = att.student_profile_id
       JOIN profiles p ON p.id = sp.profile_id
       LEFT JOIN exam_student_targets est ON est.activity_id = att.activity_id AND est.student_profile_id = sp.id
       WHERE att.activity_id = $1 AND att.status IN ('submitted', 'graded')
       ORDER BY att.submitted_at DESC NULLS LAST`,
      [examId]
    ),
    pool.query(
      `SELECT aa.attempt_id, q.topic_id, t.sequence_number AS topic_sequence, t.title AS topic_title,
              COUNT(*)::int AS total,
              SUM(CASE WHEN aa.is_correct THEN 1 ELSE 0 END)::int AS correct
       FROM attempt_answers aa
       JOIN attempts att ON att.id = aa.attempt_id
       JOIN questions q ON q.id = aa.question_id
       LEFT JOIN topics t ON t.id = q.topic_id
       WHERE att.activity_id = $1 AND att.status IN ('submitted', 'graded')
       GROUP BY aa.attempt_id, q.topic_id, t.sequence_number, t.title
       ORDER BY t.sequence_number`,
      [examId]
    ),
  ]);

  const exam = exRes.rows[0];
  if (!exam) return c.json({ error: "Ujian tidak ditemukan." }, 404);
  const passingScore = Number(exam.passing_score || 75);

  const breakdownByAttempt: Record<string, any[]> = {};
  const classChapterMap = new Map<
    string,
    { topic_id: string; sequence_number: number; topic_title: string; correct: number; total: number }
  >();

  for (const row of chRes.rows) {
    const pct = row.total > 0 ? Math.round((row.correct / row.total) * 100) : 0;
    if (!breakdownByAttempt[row.attempt_id]) breakdownByAttempt[row.attempt_id] = [];
    breakdownByAttempt[row.attempt_id].push({
      topic_id: row.topic_id || "general",
      sequence_number: row.topic_sequence || 999,
      topic_title: row.topic_title || "Materi Umum",
      correct: row.correct,
      total: row.total,
      percentage: pct,
    });

    const key = row.topic_id || "general";
    if (!classChapterMap.has(key)) {
      classChapterMap.set(key, {
        topic_id: key,
        sequence_number: row.topic_sequence || 999,
        topic_title: row.topic_title || "Materi Umum",
        correct: 0,
        total: 0,
      });
    }
    const cBucket = classChapterMap.get(key)!;
    cBucket.correct += Number(row.correct);
    cBucket.total += Number(row.total);
  }

  const attempts = attRes.rows.map((r: any) => {
    const pct = Number(r.max_score) > 0 ? Math.round((Number(r.score) / Number(r.max_score)) * 100) : 0;
    const chList = breakdownByAttempt[r.id] || [];
    const weakest = chList.length > 0 ? [...chList].sort((a, b) => a.percentage - b.percentage)[0] : null;
    return {
      ...r,
      duration_seconds: Math.max(0, Number(r.duration_seconds || 0)),
      percentage: pct,
      passed: pct >= passingScore,
      chapter_breakdown: chList,
      weakest_chapter: weakest,
    };
  });

  const percentages = attempts.map((a: any) => a.percentage);
  const summary = {
    total_attempts: attempts.length,
    participant_count: new Set(attempts.map((a: any) => a.student_profile_id)).size,
    avg_percentage:
      percentages.length > 0
        ? Math.round((percentages.reduce((s: number, n: number) => s + n, 0) / percentages.length) * 10) / 10
        : 0,
    highest_percentage: percentages.length > 0 ? Math.max(...percentages) : 0,
    lowest_percentage: percentages.length > 0 ? Math.min(...percentages) : 0,
    pass_count: attempts.filter((a: any) => a.passed).length,
    chapter_summary: Array.from(classChapterMap.values())
      .sort((a, b) => a.sequence_number - b.sequence_number)
      .map((ch) => ({
        ...ch,
        percentage: ch.total > 0 ? Math.round((ch.correct / ch.total) * 100) : 0,
      })),
  };

  return c.json({ exam, summary, attempts });
});

app.get("/teacher/exams/:examId/attempts/:attemptId", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;
  const attemptId = c.req.param("attemptId");

  const report = await buildExamAttemptReport(attemptId, true);
  if (!report) return c.json({ error: "Hasil ujian tidak ditemukan." }, 404);
  return c.json(report);
});

app.post("/teacher/exams/:examId/students/:studentProfileId/action", async (c) => {
  const auth = await requireTeacher(c);
  if (auth instanceof Response) return auth;
  const examId = c.req.param("examId");
  const studentProfileId = c.req.param("studentProfileId");
  const body = await c.req.json();

  if (body.action === "grant_remedial") {
    const res = await pool.query(
      `INSERT INTO exam_student_targets (activity_id, student_profile_id, is_assigned, extra_attempts, updated_at)
       VALUES ($1, $2, TRUE, 1, NOW())
       ON CONFLICT (activity_id, student_profile_id)
       DO UPDATE SET extra_attempts = exam_student_targets.extra_attempts + 1,
                     is_assigned = TRUE,
                     updated_at = NOW()
       RETURNING extra_attempts`,
      [examId, studentProfileId]
    );
    return c.json({ ok: true, extra_attempts: res.rows[0].extra_attempts });
  }

  if (body.action === "save_note") {
    const note = String(body.teacher_note || "").trim();
    await pool.query(
      `INSERT INTO exam_student_targets (activity_id, student_profile_id, is_assigned, teacher_note, updated_at)
       VALUES ($1, $2, TRUE, $3, NOW())
       ON CONFLICT (activity_id, student_profile_id)
       DO UPDATE SET teacher_note = EXCLUDED.teacher_note,
                     updated_at = NOW()`,
      [examId, studentProfileId, note || null]
    );
    return c.json({ ok: true, teacher_note: note });
  }

  if (body.action === "reset_attempt") {
    if (!body.attempt_id) return c.json({ error: "attempt_id wajib diisi." }, 400);
    await pool.query(
      `DELETE FROM attempts WHERE id = $1 AND activity_id = $2 AND student_profile_id = $3`,
      [body.attempt_id, examId, studentProfileId]
    );
    return c.json({ ok: true });
  }

  return c.json({ error: "Aksi tidak dikenali." }, 400);
});

// ---------- STUDENT EXAM ROUTES ----------

app.get("/student/exams", async (c) => {
  const user = await authenticate(c.req.raw);
  if (!user?.studentProfile) return c.json({ error: "Hanya untuk siswa." }, 403);

  await autoFinalizeExpiredAttempts(user.studentProfile.id);

  const res = await pool.query(
    `SELECT a.id, a.title, a.description, a.activity_type, a.instructions,
            a.time_limit_minutes, a.passing_score, a.max_attempts,
            a.available_from, a.available_until, a.show_discussion,
            (a.access_pin IS NOT NULL AND a.access_pin != '') AS requires_pin,
            s.name AS subject_name, s.code AS subject_code, g.name AS grade_name, g.grade_number,
            (SELECT COUNT(*)::int FROM activity_questions aq WHERE aq.activity_id = a.id) AS question_count,
            COALESCE(est.extra_attempts, 0)::int AS extra_attempts
     FROM activities a
     JOIN student_enrollments se ON se.subject_grade_mapping_id = a.subject_grade_mapping_id
       AND se.student_profile_id = $1 AND se.status = 'active'
     JOIN subject_grade_mappings sgm ON sgm.id = a.subject_grade_mapping_id
     JOIN subjects s ON s.id = sgm.subject_id
     JOIN grades g ON g.id = sgm.grade_id
     LEFT JOIN exam_student_targets est ON est.activity_id = a.id AND est.student_profile_id = $1
     WHERE a.is_exam = TRUE
       AND a.status = 'published'
       AND (a.target_mode = 'all' OR COALESCE(est.is_assigned, FALSE) = TRUE)
     ORDER BY a.created_at DESC`,
    [user.studentProfile.id]
  );

  const examIds = res.rows.map((r: any) => r.id);
  const topicsByExam: Record<string, any[]> = {};
  const attemptsByExam: Record<string, any[]> = {};

  if (examIds.length > 0) {
    const [tRes, attRes] = await Promise.all([
      pool.query(
        `SELECT et.activity_id, t.id, t.sequence_number, t.title
         FROM exam_topics et
         JOIN topics t ON t.id = et.topic_id
         WHERE et.activity_id = ANY($1::uuid[])
         ORDER BY t.sequence_number`,
        [examIds]
      ),
      pool.query(
        `SELECT id, activity_id, attempt_number, score, max_score, status, started_at, submitted_at
         FROM attempts
         WHERE student_profile_id = $1 AND activity_id = ANY($2::uuid[])
         ORDER BY attempt_number DESC`,
        [user.studentProfile.id, examIds]
      ),
    ]);
    for (const t of tRes.rows) {
      if (!topicsByExam[t.activity_id]) topicsByExam[t.activity_id] = [];
      topicsByExam[t.activity_id].push({ id: t.id, sequence_number: t.sequence_number, title: t.title });
    }
    for (const a of attRes.rows) {
      if (!attemptsByExam[a.activity_id]) attemptsByExam[a.activity_id] = [];
      attemptsByExam[a.activity_id].push(a);
    }
  }

  const nowMs = Date.now();
  const exams = res.rows
    .filter((ex: any) => ex.question_count > 0)
    .map((ex: any) => {
      const atts = attemptsByExam[ex.id] || [];
      const activeAtt = atts.find((a) => a.status === "in_progress") || null;
      const doneAtts = atts.filter((a) => a.status === "graded" || a.status === "submitted");
      const allowedAttempts = Number(ex.max_attempts || 1) + Number(ex.extra_attempts || 0);
      const fromMs = ex.available_from ? Date.parse(ex.available_from) : null;
      const untilMs = ex.available_until ? Date.parse(ex.available_until) : null;

      let scheduleStatus: "upcoming" | "open" | "closed" = "open";
      if (fromMs && nowMs < fromMs) scheduleStatus = "upcoming";
      else if (untilMs && nowMs > untilMs) scheduleStatus = "closed";

      const passingScore = Number(ex.passing_score || 75);
      const latestDone = doneAtts[0] || null;
      const latestPct =
        latestDone && Number(latestDone.max_score) > 0
          ? Math.round((Number(latestDone.score) / Number(latestDone.max_score)) * 100)
          : null;

      return {
        id: ex.id,
        title: ex.title,
        description: ex.description,
        activity_type: ex.activity_type,
        time_limit_minutes: ex.time_limit_minutes,
        passing_score: passingScore,
        available_from: ex.available_from,
        available_until: ex.available_until,
        requires_pin: Boolean(ex.requires_pin),
        show_discussion: Boolean(ex.show_discussion),
        subject_name: ex.subject_name,
        subject_code: ex.subject_code,
        grade_name: ex.grade_name,
        question_count: ex.question_count,
        topics: topicsByExam[ex.id] || [],
        schedule_status: scheduleStatus,
        allowed_attempts: allowedAttempts,
        used_attempts: doneAtts.length,
        active_attempt: activeAtt
          ? {
              id: activeAtt.id,
              started_at: activeAtt.started_at,
              expires_at: ex.time_limit_minutes
                ? new Date(Date.parse(activeAtt.started_at) + ex.time_limit_minutes * 60000).toISOString()
                : null,
            }
          : null,
        latest_result: latestDone
          ? {
              attempt_id: latestDone.id,
              attempt_number: latestDone.attempt_number,
              percentage: latestPct,
              passed: latestPct !== null && latestPct >= passingScore,
              submitted_at: latestDone.submitted_at,
            }
          : null,
      };
    });

  return c.json({ server_now: new Date().toISOString(), exams });
});

app.get("/student/exams/:examId/lobby", async (c) => {
  const user = await authenticate(c.req.raw);
  if (!user?.studentProfile) return c.json({ error: "Hanya untuk siswa." }, 403);
  const examId = c.req.param("examId");

  await autoFinalizeExpiredAttempts(user.studentProfile.id, examId);

  const exRes = await pool.query(
    `SELECT a.id, a.title, a.description, a.activity_type, a.instructions,
            a.time_limit_minutes, a.passing_score, a.max_attempts,
            a.available_from, a.available_until, a.show_discussion,
            a.shuffle_questions, a.shuffle_options,
            (a.access_pin IS NOT NULL AND a.access_pin != '') AS requires_pin,
            s.name AS subject_name, s.code AS subject_code, g.name AS grade_name,
            (SELECT COUNT(*)::int FROM activity_questions aq WHERE aq.activity_id = a.id) AS question_count,
            COALESCE(est.extra_attempts, 0)::int AS extra_attempts
     FROM activities a
     JOIN student_enrollments se ON se.subject_grade_mapping_id = a.subject_grade_mapping_id
       AND se.student_profile_id = $1 AND se.status = 'active'
     JOIN subject_grade_mappings sgm ON sgm.id = a.subject_grade_mapping_id
     JOIN subjects s ON s.id = sgm.subject_id
     JOIN grades g ON g.id = sgm.grade_id
     LEFT JOIN exam_student_targets est ON est.activity_id = a.id AND est.student_profile_id = $1
     WHERE a.id = $2
       AND a.is_exam = TRUE
       AND a.status = 'published'
       AND (a.target_mode = 'all' OR COALESCE(est.is_assigned, FALSE) = TRUE)`,
    [user.studentProfile.id, examId]
  );
  const ex = exRes.rows[0];
  if (!ex) return c.json({ error: "Ujian tidak ditemukan atau tidak ditugaskan untuk akun Anda." }, 404);

  const [topicsRes, attRes] = await Promise.all([
    pool.query(
      `SELECT t.id, t.sequence_number, t.title
       FROM exam_topics et
       JOIN topics t ON t.id = et.topic_id
       WHERE et.activity_id = $1
       ORDER BY t.sequence_number`,
      [examId]
    ),
    pool.query(
      `SELECT id, attempt_number, score, max_score, status, started_at, submitted_at
       FROM attempts
       WHERE activity_id = $1 AND student_profile_id = $2
       ORDER BY attempt_number DESC`,
      [examId, user.studentProfile.id]
    ),
  ]);

  const activeAtt = attRes.rows.find((a: any) => a.status === "in_progress") || null;
  const doneAtts = attRes.rows.filter((a: any) => a.status === "graded" || a.status === "submitted");
  const allowedAttempts = Number(ex.max_attempts || 1) + Number(ex.extra_attempts || 0);
  const passingScore = Number(ex.passing_score || 75);
  const nowMs = Date.now();
  const fromMs = ex.available_from ? Date.parse(ex.available_from) : null;
  const untilMs = ex.available_until ? Date.parse(ex.available_until) : null;

  let scheduleStatus: "upcoming" | "open" | "closed" = "open";
  if (fromMs && nowMs < fromMs) scheduleStatus = "upcoming";
  else if (untilMs && nowMs > untilMs) scheduleStatus = "closed";

  return c.json({
    server_now: new Date().toISOString(),
    exam: {
      ...ex,
      passing_score: passingScore,
      topics: topicsRes.rows,
      schedule_status: scheduleStatus,
      allowed_attempts: allowedAttempts,
      used_attempts: doneAtts.length,
    },
    active_attempt: activeAtt
      ? {
          id: activeAtt.id,
          attempt_number: activeAtt.attempt_number,
          started_at: activeAtt.started_at,
          expires_at: ex.time_limit_minutes
            ? new Date(Date.parse(activeAtt.started_at) + ex.time_limit_minutes * 60000).toISOString()
            : null,
        }
      : null,
    attempts_history: doneAtts.map((a: any) => {
      const pct = Number(a.max_score) > 0 ? Math.round((Number(a.score) / Number(a.max_score)) * 100) : 0;
      return {
        id: a.id,
        attempt_number: a.attempt_number,
        percentage: pct,
        passed: pct >= passingScore,
        submitted_at: a.submitted_at,
      };
    }),
  });
});

app.post("/student/exams/:examId/start", async (c) => {
  const user = await authenticate(c.req.raw);
  if (!user?.studentProfile) return c.json({ error: "Hanya untuk siswa." }, 403);
  const examId = c.req.param("examId");
  const body = await c.req.json().catch(() => ({}));

  await autoFinalizeExpiredAttempts(user.studentProfile.id, examId);

  const exRes = await pool.query(
    `SELECT a.*,
            (SELECT COUNT(*)::int FROM activity_questions aq WHERE aq.activity_id = a.id) AS question_count,
            COALESCE(est.extra_attempts, 0)::int AS extra_attempts
     FROM activities a
     JOIN student_enrollments se ON se.subject_grade_mapping_id = a.subject_grade_mapping_id
       AND se.student_profile_id = $1 AND se.status = 'active'
     LEFT JOIN exam_student_targets est ON est.activity_id = a.id AND est.student_profile_id = $1
     WHERE a.id = $2
       AND a.is_exam = TRUE
       AND a.status = 'published'
       AND (a.target_mode = 'all' OR COALESCE(est.is_assigned, FALSE) = TRUE)`,
    [user.studentProfile.id, examId]
  );
  const exam = exRes.rows[0];
  if (!exam) return c.json({ error: "Ujian tidak tersedia untuk akun Anda." }, 404);
  if (exam.question_count <= 0) return c.json({ error: "Ujian ini belum memiliki soal." }, 400);

  // Resume active in-progress attempt immediately if one exists
  const activeRes = await pool.query(
    `SELECT id FROM attempts
     WHERE activity_id = $1 AND student_profile_id = $2 AND status = 'in_progress'
     ORDER BY attempt_number DESC LIMIT 1`,
    [examId, user.studentProfile.id]
  );
  if (activeRes.rows[0]) {
    return c.json({ ok: true, attempt_id: activeRes.rows[0].id, resumed: true });
  }

  // Schedule check
  const nowMs = Date.now();
  if (exam.available_from && nowMs < Date.parse(exam.available_from)) {
    return c.json({ error: "Ujian belum dibuka sesuai jadwal." }, 400);
  }
  if (exam.available_until && nowMs > Date.parse(exam.available_until)) {
    return c.json({ error: "Waktu jadwal ujian sudah berakhir." }, 400);
  }

  // Attempt quota check
  const countRes = await pool.query(
    `SELECT COUNT(*)::int AS used_count, COALESCE(MAX(attempt_number), 0)::int AS last_num
     FROM attempts WHERE activity_id = $1 AND student_profile_id = $2`,
    [examId, user.studentProfile.id]
  );
  const allowedAttempts = Number(exam.max_attempts || 1) + Number(exam.extra_attempts || 0);
  if (countRes.rows[0].used_count >= allowedAttempts) {
    return c.json({ error: `Kesempatan pengerjaan ujian (${allowedAttempts}x) sudah habis. Hubungi guru untuk remedial.` }, 400);
  }

  // PIN verification
  if (exam.access_pin && String(exam.access_pin).trim()) {
    const enteredPin = String(body.pin || "").trim().toUpperCase();
    if (enteredPin !== String(exam.access_pin).trim().toUpperCase()) {
      return c.json({ error: "Kode PIN ujian tidak sesuai. Periksa kembali dari guru Anda." }, 403);
    }
  }

  const nextAttempt = countRes.rows[0].last_num + 1;
  const insRes = await pool.query(
    `INSERT INTO attempts (activity_id, student_profile_id, attempt_number, status, started_at)
     VALUES ($1, $2, $3, 'in_progress', NOW())
     RETURNING id`,
    [examId, user.studentProfile.id, nextAttempt]
  );

  return c.json({ ok: true, attempt_id: insRes.rows[0].id, resumed: false }, 201);
});

app.get("/student/exams/:examId/session", async (c) => {
  const user = await authenticate(c.req.raw);
  if (!user?.studentProfile) return c.json({ error: "Hanya untuk siswa." }, 403);
  const examId = c.req.param("examId");

  const attRes = await pool.query(
    `SELECT att.*, a.title, a.activity_type, a.time_limit_minutes, a.passing_score,
            a.shuffle_questions, a.shuffle_options, s.name AS subject_name, g.name AS grade_name
     FROM attempts att
     JOIN activities a ON a.id = att.activity_id
     LEFT JOIN subject_grade_mappings sgm ON sgm.id = a.subject_grade_mapping_id
     LEFT JOIN subjects s ON s.id = sgm.subject_id
     LEFT JOIN grades g ON g.id = sgm.grade_id
     WHERE att.activity_id = $1 AND att.student_profile_id = $2 AND att.status = 'in_progress'
     ORDER BY att.attempt_number DESC LIMIT 1`,
    [examId, user.studentProfile.id]
  );
  const att = attRes.rows[0];
  if (!att) return c.json({ error: "Tidak ada sesi ujian aktif." }, 404);

  const expiresMs = att.time_limit_minutes
    ? Date.parse(att.started_at) + Number(att.time_limit_minutes) * 60000
    : null;

  if (expiresMs && Date.now() > expiresMs + 5000) {
    await finalizeExamAttempt(att.id);
    return c.json({ expired: true, attempt_id: att.id });
  }

  const [qRes, savedRes] = await Promise.all([
    pool.query(
      `SELECT q.id, q.question_type, q.question_text, q.difficulty, q.topic_id,
              t.sequence_number AS topic_sequence, t.title AS topic_title,
              aq.sequence_number
       FROM activity_questions aq
       JOIN questions q ON q.id = aq.question_id
       LEFT JOIN topics t ON t.id = q.topic_id
       WHERE aq.activity_id = $1
       ORDER BY aq.sequence_number`,
      [examId]
    ),
    pool.query(
      `SELECT question_id, selected_option_id, is_flagged
       FROM attempt_answers
       WHERE attempt_id = $1`,
      [att.id]
    ),
  ]);

  const qIds = qRes.rows.map((q: any) => q.id);
  const optionsByQ: Record<string, any[]> = {};
  if (qIds.length > 0) {
    const optRes = await pool.query(
      `SELECT id, question_id, option_label, option_text, sequence_number
       FROM question_options
       WHERE question_id = ANY($1::uuid[])
       ORDER BY sequence_number`,
      [qIds]
    );
    for (const o of optRes.rows) {
      if (!optionsByQ[o.question_id]) optionsByQ[o.question_id] = [];
      optionsByQ[o.question_id].push({
        id: o.id,
        option_label: o.option_label,
        option_text: o.option_text,
      });
    }
  }

  const orderedQuestions = att.shuffle_questions ? seededShuffle(qRes.rows, att.id) : qRes.rows;
  const labels = ["A", "B", "C", "D", "E"];

  const formattedQuestions = orderedQuestions.map((q: any, idx: number) => {
    const rawOpts = optionsByQ[q.id] || [];
    const finalOpts = att.shuffle_options ? seededShuffle(rawOpts, `${att.id}:${q.id}`) : rawOpts;
    return {
      id: q.id,
      display_number: idx + 1,
      question_text: q.question_text,
      topic_sequence: q.topic_sequence,
      topic_title: q.topic_title,
      options: finalOpts.map((o: any, oi: number) => ({
        id: o.id,
        display_label: labels[oi] || o.option_label,
        option_text: o.option_text,
      })),
    };
  });

  const savedAnswers: Record<string, { selected_option_id: string | null; is_flagged: boolean }> = {};
  for (const s of savedRes.rows) {
    savedAnswers[s.question_id] = {
      selected_option_id: s.selected_option_id || null,
      is_flagged: Boolean(s.is_flagged),
    };
  }

  return c.json({
    server_now: new Date().toISOString(),
    expired: false,
    attempt: {
      id: att.id,
      attempt_number: att.attempt_number,
      started_at: att.started_at,
      expires_at: expiresMs ? new Date(expiresMs).toISOString() : null,
    },
    exam: {
      id: examId,
      title: att.title,
      activity_type: att.activity_type,
      subject_name: att.subject_name,
      grade_name: att.grade_name,
      time_limit_minutes: att.time_limit_minutes,
    },
    questions: formattedQuestions,
    saved_answers: savedAnswers,
  });
});

app.post("/student/exams/:examId/answer", async (c) => {
  const user = await authenticate(c.req.raw);
  if (!user?.studentProfile) return c.json({ error: "Hanya untuk siswa." }, 403);
  const examId = c.req.param("examId");
  const body = await c.req.json();

  const attRes = await pool.query(
    `SELECT att.id, att.status, att.started_at, a.time_limit_minutes
     FROM attempts att
     JOIN activities a ON a.id = att.activity_id
     WHERE att.id = $1 AND att.activity_id = $2 AND att.student_profile_id = $3`,
    [body.attempt_id, examId, user.studentProfile.id]
  );
  const att = attRes.rows[0];
  if (!att) return c.json({ error: "Sesi ujian tidak ditemukan." }, 404);
  if (att.status !== "in_progress") return c.json({ error: "Ujian sudah dikumpulkan." }, 400);

  if (att.time_limit_minutes) {
    const graceEnd = Date.parse(att.started_at) + Number(att.time_limit_minutes) * 60000 + 60000;
    if (Date.now() > graceEnd) {
      await finalizeExamAttempt(att.id);
      return c.json({ error: "Waktu ujian telah berakhir.", expired: true }, 400);
    }
  }

  const items = Array.isArray(body.answers)
    ? body.answers
    : body.question_id
    ? [{ question_id: body.question_id, selected_option_id: body.selected_option_id, is_flagged: body.is_flagged }]
    : [];

  for (const item of items) {
    if (!item.question_id) continue;
    await pool.query(
      `INSERT INTO attempt_answers (attempt_id, question_id, selected_option_id, is_flagged, answered_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (attempt_id, question_id) DO UPDATE
       SET selected_option_id = EXCLUDED.selected_option_id,
           is_flagged = EXCLUDED.is_flagged,
           answered_at = NOW()`,
      [att.id, item.question_id, item.selected_option_id ?? null, Boolean(item.is_flagged)]
    );
  }

  return c.json({ ok: true, saved_at: new Date().toISOString() });
});

app.post("/student/exams/:examId/submit", async (c) => {
  const user = await authenticate(c.req.raw);
  if (!user?.studentProfile) return c.json({ error: "Hanya untuk siswa." }, 403);
  const examId = c.req.param("examId");
  const body = await c.req.json().catch(() => ({}));

  const attRes = await pool.query(
    `SELECT id, status FROM attempts
     WHERE id = $1 AND activity_id = $2 AND student_profile_id = $3`,
    [body.attempt_id, examId, user.studentProfile.id]
  );
  const att = attRes.rows[0];
  if (!att) return c.json({ error: "Sesi ujian tidak ditemukan." }, 404);

  if (att.status === "in_progress" && Array.isArray(body.answers)) {
    for (const item of body.answers) {
      if (!item?.question_id) continue;
      await pool.query(
        `INSERT INTO attempt_answers (attempt_id, question_id, selected_option_id, is_flagged, answered_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (attempt_id, question_id) DO UPDATE
         SET selected_option_id = EXCLUDED.selected_option_id,
             is_flagged = EXCLUDED.is_flagged,
             answered_at = NOW()`,
        [att.id, item.question_id, item.selected_option_id ?? null, Boolean(item.is_flagged)]
      );
    }
  }

  await finalizeExamAttempt(att.id);
  return c.json({ ok: true, attempt_id: att.id });
});

app.get("/student/exams/:examId/results/:attemptId", async (c) => {
  const user = await authenticate(c.req.raw);
  if (!user?.profile) return c.json({ error: "Unauthorized" }, 401);
  const examId = c.req.param("examId");
  const attemptId = c.req.param("attemptId");
  const isTeacher = user.profile.role === "teacher";

  const checkRes = await pool.query(
    `SELECT att.id, att.student_profile_id, att.status, a.show_discussion
     FROM attempts att
     JOIN activities a ON a.id = att.activity_id
     WHERE att.id = $1 AND att.activity_id = $2`,
    [attemptId, examId]
  );
  const att = checkRes.rows[0];
  if (!att) return c.json({ error: "Hasil ujian tidak ditemukan." }, 404);
  if (!isTeacher && att.student_profile_id !== user.studentProfile?.id) {
    return c.json({ error: "Tidak diizinkan melihat hasil ujian siswa lain." }, 403);
  }
  if (att.status === "in_progress") {
    await finalizeExamAttempt(att.id);
  }

  const includeReview = isTeacher || Boolean(att.show_discussion);
  const report = await buildExamAttemptReport(attemptId, includeReview);
  if (!report) return c.json({ error: "Hasil ujian tidak ditemukan." }, 404);
  return c.json(report);
});

export default app;

