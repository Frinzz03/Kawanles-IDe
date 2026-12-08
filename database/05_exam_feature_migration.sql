-- ============================================================================
-- 05_exam_feature_migration.sql
-- Fitur Ujian (CBT Ringan) Siswa & Manajemen Ujian Guru — Kawanles IDe
-- 100% Idempotent untuk Neon PostgreSQL
-- ============================================================================

-- 1. Perluas CHECK constraint activities.activity_type agar mendukung jenis ujian
DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'activities'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) ILIKE '%activity_type%'
    LOOP
        EXECUTE format('ALTER TABLE activities DROP CONSTRAINT IF EXISTS %I', r.conname);
    END LOOP;
END $$;

ALTER TABLE activities
    ADD CONSTRAINT activities_activity_type_check
    CHECK (activity_type IN (
        'practice',
        'chapter_evaluation',
        'final_evaluation',
        'exam_chapter',
        'exam_midterm',
        'exam_final'
    ));

-- 2. Kolom khusus Ujian pada tabel activities
ALTER TABLE activities ADD COLUMN IF NOT EXISTS is_exam BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE activities ADD COLUMN IF NOT EXISTS shuffle_options BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE activities ADD COLUMN IF NOT EXISTS access_pin VARCHAR(20);
ALTER TABLE activities ADD COLUMN IF NOT EXISTS available_from TIMESTAMPTZ;
ALTER TABLE activities ADD COLUMN IF NOT EXISTS available_until TIMESTAMPTZ;
ALTER TABLE activities ADD COLUMN IF NOT EXISTS target_mode VARCHAR(20) NOT NULL DEFAULT 'all';
ALTER TABLE activities ADD COLUMN IF NOT EXISTS show_discussion BOOLEAN NOT NULL DEFAULT FALSE;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'activities'::regclass
          AND conname = 'activities_target_mode_check'
    ) THEN
        ALTER TABLE activities
            ADD CONSTRAINT activities_target_mode_check
            CHECK (target_mode IN ('all', 'selected'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_activities_is_exam
    ON activities(is_exam, subject_grade_mapping_id);

-- 3. Tabel cakupan bab dalam satu paket ujian (M:N)
CREATE TABLE IF NOT EXISTS exam_topics (
    activity_id UUID NOT NULL REFERENCES activities(id) ON DELETE CASCADE,
    topic_id UUID NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    PRIMARY KEY (activity_id, topic_id)
);

CREATE INDEX IF NOT EXISTS idx_exam_topics_topic
    ON exam_topics(topic_id);

-- 4. Tabel target siswa tertentu, kuota remedial tambahan, & catatan rapor guru
CREATE TABLE IF NOT EXISTS exam_student_targets (
    activity_id UUID NOT NULL REFERENCES activities(id) ON DELETE CASCADE,
    student_profile_id UUID NOT NULL REFERENCES student_profiles(id) ON DELETE CASCADE,
    is_assigned BOOLEAN NOT NULL DEFAULT TRUE,
    extra_attempts SMALLINT NOT NULL DEFAULT 0 CHECK (extra_attempts >= 0),
    teacher_note TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (activity_id, student_profile_id)
);

CREATE INDEX IF NOT EXISTS idx_exam_student_targets_student
    ON exam_student_targets(student_profile_id);

-- 5. Hubungkan bank soal langsung ke bab (topics) + backfill seluruh soal eksisting
ALTER TABLE questions
    ADD COLUMN IF NOT EXISTS topic_id UUID REFERENCES topics(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_questions_topic_id
    ON questions(topic_id);

UPDATE questions q
SET topic_id = COALESCE(a.topic_id, st.topic_id)
FROM activity_questions aq
JOIN activities a ON a.id = aq.activity_id
LEFT JOIN subtopics st ON st.id = a.subtopic_id
WHERE aq.question_id = q.id
  AND q.topic_id IS NULL
  AND COALESCE(a.topic_id, st.topic_id) IS NOT NULL;

-- 6. Penanda "Ragu-ragu" pada jawaban siswa agar persisten saat refresh
ALTER TABLE attempt_answers
    ADD COLUMN IF NOT EXISTS is_flagged BOOLEAN NOT NULL DEFAULT FALSE;
