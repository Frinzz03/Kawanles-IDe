import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  Clock,
  Flag,
  KeyRound,
  Lock,
  PlayCircle,
  Send,
  XCircle,
} from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { BrandMark } from '@/components/AppShell';
import { Badge, Button, Card, Input, Skeleton } from '@/components/ui';
import ExamReportCard, { formatDateTimeId, formatExamType } from '@/components/ExamReportCard';

function formatClock(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

export default function StudentExamSessionPage() {
  const { examId } = useParams();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const initialAttemptParam = searchParams.get('attempt');

  const [mode, setMode] = useState(initialAttemptParam ? 'result' : 'lobby'); // 'lobby' | 'session' | 'result'
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // Lobby state
  const [lobby, setLobby] = useState(null);
  const [pinInput, setPinInput] = useState('');
  const [starting, setStarting] = useState(false);

  // Active CBT Session state
  const [sessionData, setSessionData] = useState(null);
  const [answers, setAnswers] = useState({}); // { [questionId]: { selected_option_id, is_flagged } }
  const [currentIndex, setCurrentIndex] = useState(0);
  const [remainingSec, setRemainingSec] = useState(null);
  const [saveState, setSaveState] = useState('saved'); // 'saved' | 'saving' | 'error'
  const [showConfirmSubmit, setShowConfirmSubmit] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const autoSubmittedRef = useRef(false);
  const serverOffsetRef = useRef(0);

  // Result state
  const [resultReport, setResultReport] = useState(null);

  const loadResult = useCallback(
    async (attemptId) => {
      setLoading(true);
      setError('');
      try {
        const rep = await apiFetch(`/student/exams/${examId}/results/${attemptId}`);
        setResultReport(rep);
        setMode('result');
      } catch (err) {
        setError(err.message);
      } finally {
        setLoading(false);
      }
    },
    [examId]
  );

  const loadLobby = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await apiFetch(`/student/exams/${examId}/lobby`);
      setLobby(data);
      setMode('lobby');
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [examId]);

  const loadSession = useCallback(async () => {
    setLoading(true);
    setError('');
    autoSubmittedRef.current = false;
    try {
      const data = await apiFetch(`/student/exams/${examId}/session`);
      if (data.expired && data.attempt_id) {
        await loadResult(data.attempt_id);
        return;
      }
      setSessionData(data);
      const offset = Date.parse(data.server_now) - Date.now();
      serverOffsetRef.current = Number.isFinite(offset) ? offset : 0;

      // Merge server saved answers with sessionStorage fallback
      let localCache = {};
      try {
        localCache = JSON.parse(sessionStorage.getItem(`kawanles_exam_${data.attempt.id}`) || '{}');
      } catch {}
      setAnswers({ ...localCache, ...(data.saved_answers || {}) });
      setCurrentIndex(0);

      if (data.attempt?.expires_at) {
        const rem = Math.max(
          0,
          Math.floor((Date.parse(data.attempt.expires_at) - (Date.now() + serverOffsetRef.current)) / 1000)
        );
        setRemainingSec(rem);
      } else {
        setRemainingSec(null);
      }
      setMode('session');
    } catch (err) {
      setError(err.message);
      setMode('lobby');
    } finally {
      setLoading(false);
    }
  }, [examId, loadResult]);

  useEffect(() => {
    if (initialAttemptParam) {
      loadResult(initialAttemptParam);
    } else {
      loadLobby();
    }
  }, [examId, initialAttemptParam, loadLobby, loadResult]);

  const submitExamNow = useCallback(
    async (isAuto = false) => {
      if (!sessionData?.attempt?.id || submitting) return;
      setSubmitting(true);
      setError('');
      try {
        const payloadAnswers = Object.entries(answers).map(([question_id, val]) => ({
          question_id,
          selected_option_id: val?.selected_option_id || null,
          is_flagged: Boolean(val?.is_flagged),
        }));
        const res = await apiFetch(`/student/exams/${examId}/submit`, {
          method: 'POST',
          body: JSON.stringify({
            attempt_id: sessionData.attempt.id,
            answers: payloadAnswers,
          }),
        });
        try {
          sessionStorage.removeItem(`kawanles_exam_${sessionData.attempt.id}`);
        } catch {}
        setShowConfirmSubmit(false);
        await loadResult(res.attempt_id || sessionData.attempt.id);
      } catch (err) {
        if (!isAuto) setError(err.message);
      } finally {
        setSubmitting(false);
      }
    },
    [answers, examId, loadResult, sessionData, submitting]
  );

  // Server-synced countdown timer
  useEffect(() => {
    if (mode !== 'session' || !sessionData?.attempt?.expires_at) return;
    const expiresMs = Date.parse(sessionData.attempt.expires_at);

    const tick = () => {
      const rem = Math.max(0, Math.floor((expiresMs - (Date.now() + serverOffsetRef.current)) / 1000));
      setRemainingSec(rem);
      if (rem <= 0 && !autoSubmittedRef.current) {
        autoSubmittedRef.current = true;
        submitExamNow(true);
      }
    };

    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [mode, sessionData, submitExamNow]);

  const handleStartExam = async (e) => {
    if (e) e.preventDefault();
    setStarting(true);
    setError('');
    try {
      await apiFetch(`/student/exams/${examId}/start`, {
        method: 'POST',
        body: JSON.stringify({ pin: pinInput.trim() || undefined }),
      });
      await loadSession();
    } catch (err) {
      setError(err.message);
    } finally {
      setStarting(false);
    }
  };

  const persistSingleAnswer = async (questionId, nextVal) => {
    if (!sessionData?.attempt?.id) return;
    const updatedMap = { ...answers, [questionId]: nextVal };
    setAnswers(updatedMap);
    try {
      sessionStorage.setItem(`kawanles_exam_${sessionData.attempt.id}`, JSON.stringify(updatedMap));
    } catch {}

    setSaveState('saving');
    try {
      await apiFetch(`/student/exams/${examId}/answer`, {
        method: 'POST',
        body: JSON.stringify({
          attempt_id: sessionData.attempt.id,
          question_id: questionId,
          selected_option_id: nextVal.selected_option_id || null,
          is_flagged: Boolean(nextVal.is_flagged),
        }),
      });
      setSaveState('saved');
    } catch (err) {
      setSaveState('error');
      if (err.message?.includes('berakhir')) {
        submitExamNow(true);
      }
    }
  };

  // Loading Skeleton
  if (loading) {
    return (
      <div className="min-h-screen bg-[#FAF7F2] px-4 sm:px-6 py-8">
        <div className="max-w-4xl mx-auto space-y-5">
          <Skeleton className="h-12 w-48" />
          <Skeleton className="h-64 w-full" />
          <Skeleton className="h-40 w-full" />
        </div>
      </div>
    );
  }

  // =========================================================================
  // MODE 1: ACTIVE CBT SESSION (Distraction-Free Focus Canvas)
  // =========================================================================
  if (mode === 'session' && sessionData) {
    const questions = sessionData.questions || [];
    const activeQ = questions[currentIndex];
    const currentAns = activeQ ? answers[activeQ.id] || {} : {};

    const answeredCount = questions.filter((q) => Boolean(answers[q.id]?.selected_option_id)).length;
    const flaggedCount = questions.filter((q) => Boolean(answers[q.id]?.is_flagged)).length;
    const unansweredCount = questions.length - answeredCount;

    const timerUrgent = remainingSec !== null && remainingSec <= 60;
    const timerWarning = remainingSec !== null && remainingSec > 60 && remainingSec <= 300;

    return (
      <div className="min-h-screen bg-[#FAF7F2] flex flex-col">
        {/* Sticky CBT Top Bar */}
        <header className="sticky top-0 z-30 bg-white border-b border-[#E6DFD2] px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <BrandMark size="sm" />
            <div className="min-w-0">
              <div className="font-display font-bold text-sm sm:text-base text-[#1A2421] truncate">
                {sessionData.exam?.title}
              </div>
              <div className="text-[11px] text-[#64736E] flex items-center gap-2">
                <span className="truncate">
                  {sessionData.exam?.subject_name} · {sessionData.exam?.grade_name}
                </span>
                <span className="hidden sm:inline">·</span>
                <span
                  className={`hidden sm:inline font-medium ${
                    saveState === 'saving'
                      ? 'text-[#D96B27]'
                      : saveState === 'error'
                      ? 'text-[#9E2F2F]'
                      : 'text-[#1D7A52]'
                  }`}
                >
                  {saveState === 'saving'
                    ? 'Menyimpan...'
                    : saveState === 'error'
                    ? 'Menunggu koneksi'
                    : 'Tersimpan otomatis'}
                </span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            {remainingSec !== null && (
              <div
                className={`px-3 py-1.5 rounded-xl font-mono text-sm sm:text-base font-bold tabular-nums flex items-center gap-1.5 border ${
                  timerUrgent
                    ? 'bg-[#FDF2F2] border-[#ECCACA] text-[#9E2F2F] animate-pulse'
                    : timerWarning
                    ? 'bg-[#FDF5EC] border-[#EED9C0] text-[#B35318]'
                    : 'bg-[#FAF7F2] border-[#E6DFD2] text-[#0F4C42]'
                }`}
              >
                <Clock className="w-4 h-4 shrink-0" />
                {formatClock(remainingSec)}
              </div>
            )}
            <Button
              variant="emerald"
              size="sm"
              onClick={() => setShowConfirmSubmit(true)}
              disabled={submitting}
            >
              <Send className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Kumpulkan</span>
            </Button>
          </div>
        </header>

        {/* Submit Confirmation Modal */}
        {showConfirmSubmit && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <div
              className="fixed inset-0 bg-[#1A2421]/45 backdrop-blur-xs"
              onClick={() => !submitting && setShowConfirmSubmit(false)}
            />
            <Card elevated className="relative z-10 w-full max-w-md p-6 space-y-4">
              <h2 className="font-display text-lg font-bold text-[#1A2421]">
                Kumpulkan Ujian Sekarang?
              </h2>
              <div className="grid grid-cols-3 gap-2 text-center tabular-nums">
                <div className="p-3 rounded-xl bg-[#ECF6F0] text-[#175234]">
                  <div className="font-display text-xl font-bold">{answeredCount}</div>
                  <div className="text-[11px] font-semibold">Terjawab</div>
                </div>
                <div className="p-3 rounded-xl bg-[#FDF5EC] text-[#B35318]">
                  <div className="font-display text-xl font-bold">{flaggedCount}</div>
                  <div className="text-[11px] font-semibold">Ragu-ragu</div>
                </div>
                <div className="p-3 rounded-xl bg-[#FAF7F2] border border-[#E6DFD2] text-[#51615C]">
                  <div className="font-display text-xl font-bold">{unansweredCount}</div>
                  <div className="text-[11px] font-semibold">Kosong</div>
                </div>
              </div>
              {(unansweredCount > 0 || flaggedCount > 0) && (
                <p className="text-xs text-[#7A3F13] bg-[#FDF5EC] border border-[#EED9C0] rounded-xl p-3 leading-relaxed">
                  Masih ada {unansweredCount > 0 ? `${unansweredCount} soal belum dijawab` : ''}
                  {unansweredCount > 0 && flaggedCount > 0 ? ' dan ' : ''}
                  {flaggedCount > 0 ? `${flaggedCount} soal ditandai ragu-ragu` : ''}. Anda masih bisa memeriksa ulang sebelum mengumpulkan.
                </p>
              )}
              <div className="flex justify-end gap-2 pt-2">
                <Button
                  variant="secondary"
                  disabled={submitting}
                  onClick={() => setShowConfirmSubmit(false)}
                >
                  Periksa Lagi
                </Button>
                <Button
                  variant="emerald"
                  disabled={submitting}
                  onClick={() => submitExamNow(false)}
                >
                  {submitting ? 'Mengumpulkan...' : 'Ya, Kumpulkan Ujian'}
                </Button>
              </div>
            </Card>
          </div>
        )}

        {/* Main 2-Column CBT Workspace */}
        <main className="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-6 grid lg:grid-cols-12 gap-6 items-start">
          {/* Active Question Card */}
          <div className="lg:col-span-8 space-y-4">
            {error && (
              <div className="rounded-xl bg-[#FDF2F2] border border-[#F0D0D0] text-[#9E2F2F] px-4 py-3 text-sm">
                {error}
              </div>
            )}

            {activeQ && (
              <Card className="p-5 sm:p-7 space-y-6">
                <div className="flex flex-wrap items-center justify-between gap-2 pb-4 border-b border-[#EFEAE0]">
                  <div className="flex items-center gap-2">
                    <span className="font-display font-bold text-base text-[#0F4C42] tabular-nums">
                      Soal {activeQ.display_number} dari {questions.length}
                    </span>
                    {currentAns.is_flagged && (
                      <Badge className="bg-[#FDF0E6] text-[#B35318]">
                        <Flag className="w-3 h-3" /> Ragu-ragu
                      </Badge>
                    )}
                  </div>
                  {activeQ.topic_title && (
                    <span className="text-xs text-[#64736E] truncate max-w-xs">
                      Bab {activeQ.topic_sequence}: {activeQ.topic_title}
                    </span>
                  )}
                </div>

                <div className="text-base sm:text-[17px] font-medium text-[#1A2421] leading-relaxed whitespace-pre-line">
                  {activeQ.question_text}
                </div>

                <div className="space-y-2.5">
                  {(activeQ.options || []).map((opt) => {
                    const selected = currentAns.selected_option_id === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() =>
                          persistSingleAnswer(activeQ.id, {
                            selected_option_id: opt.id,
                            is_flagged: Boolean(currentAns.is_flagged),
                          })
                        }
                        className={`w-full p-3.5 sm:p-4 rounded-xl border text-left text-sm sm:text-[15px] transition cursor-pointer flex items-start gap-3 ${
                          selected
                            ? 'bg-[#0F4C42] text-white border-[#0F4C42]'
                            : 'bg-white text-[#2F3C38] border-[#DDD5C7] hover:border-[#0F4C42]/50 hover:bg-[#FAF7F2]'
                        }`}
                      >
                        <span
                          className={`w-7 h-7 rounded-lg flex items-center justify-center text-xs font-bold shrink-0 mt-0.5 ${
                            selected ? 'bg-white/20 text-white' : 'bg-[#F3EDE2] text-[#1A2421]'
                          }`}
                        >
                          {opt.display_label}
                        </span>
                        <span className="leading-relaxed">{opt.option_text}</span>
                      </button>
                    );
                  })}
                </div>

                {/* Bottom Action Controls */}
                <div className="pt-4 border-t border-[#EFEAE0] flex flex-wrap items-center justify-between gap-3">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={currentIndex === 0}
                    onClick={() => setCurrentIndex((i) => Math.max(0, i - 1))}
                  >
                    <ArrowLeft className="w-4 h-4" /> Sebelumnya
                  </Button>

                  <button
                    type="button"
                    onClick={() =>
                      persistSingleAnswer(activeQ.id, {
                        selected_option_id: currentAns.selected_option_id || null,
                        is_flagged: !currentAns.is_flagged,
                      })
                    }
                    className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                      currentAns.is_flagged
                        ? 'bg-[#FDF0E6] border-[#D96B27] text-[#B35318]'
                        : 'bg-white border-[#DDD5C7] text-[#51615C] hover:bg-[#FAF7F2]'
                    }`}
                  >
                    <Flag className="w-3.5 h-3.5" />
                    {currentAns.is_flagged ? 'Hapus Tanda Ragu' : 'Tandai Ragu-ragu'}
                  </button>

                  {currentIndex < questions.length - 1 ? (
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => setCurrentIndex((i) => Math.min(questions.length - 1, i + 1))}
                    >
                      Selanjutnya <ArrowRight className="w-4 h-4" />
                    </Button>
                  ) : (
                    <Button
                      variant="emerald"
                      size="sm"
                      onClick={() => setShowConfirmSubmit(true)}
                    >
                      Selesai & Periksa <Send className="w-3.5 h-3.5" />
                    </Button>
                  )}
                </div>
              </Card>
            )}
          </div>

          {/* Right Rail: Question Number Navigator */}
          <aside className="lg:col-span-4 lg:sticky lg:top-20 space-y-4">
            <Card className="p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="font-display font-bold text-sm text-[#1A2421]">Peta Nomor Soal</h2>
                <span className="text-xs font-semibold text-[#51615C] tabular-nums">
                  {answeredCount}/{questions.length} dijawab
                </span>
              </div>

              <div className="grid grid-cols-5 sm:grid-cols-6 lg:grid-cols-5 gap-2">
                {questions.map((q, idx) => {
                  const ans = answers[q.id] || {};
                  const isCurrent = idx === currentIndex;
                  const isFlagged = Boolean(ans.is_flagged);
                  const isAnswered = Boolean(ans.selected_option_id);

                  let tone = 'bg-white text-[#35443F] border-[#DDD5C7] hover:bg-[#FAF7F2]';
                  if (isFlagged) {
                    tone = 'bg-[#FDF0E6] text-[#B35318] border-[#D96B27]';
                  } else if (isAnswered) {
                    tone = 'bg-[#1D7A52] text-white border-[#1D7A52]';
                  }

                  return (
                    <button
                      key={q.id}
                      type="button"
                      onClick={() => setCurrentIndex(idx)}
                      className={`h-10 rounded-xl border text-xs font-bold tabular-nums transition cursor-pointer ${tone} ${
                        isCurrent ? 'ring-2 ring-offset-2 ring-[#0F4C42]' : ''
                      }`}
                    >
                      {q.display_number}
                    </button>
                  );
                })}
              </div>

              <div className="pt-3 border-t border-[#EFEAE0] flex flex-wrap gap-3 text-[11px] text-[#51615C]">
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3 h-3 rounded bg-[#1D7A52]" /> Dijawab ({answeredCount})
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3 h-3 rounded bg-[#FDF0E6] border border-[#D96B27]" /> Ragu ({flaggedCount})
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3 h-3 rounded bg-white border border-[#DDD5C7]" /> Kosong ({unansweredCount})
                </span>
              </div>

              <Button
                variant="emerald"
                className="w-full"
                onClick={() => setShowConfirmSubmit(true)}
                disabled={submitting}
              >
                <Send className="w-4 h-4" /> Kumpulkan Ujian
              </Button>
            </Card>
          </aside>
        </main>
      </div>
    );
  }

  // =========================================================================
  // MODE 2: RESULT & DISCUSSION VIEW
  // =========================================================================
  if (mode === 'result' && resultReport) {
    return (
      <div className="min-h-screen bg-[#FAF7F2] py-6 px-4 sm:px-6">
        <div className="max-w-4xl mx-auto space-y-6">
          <div className="flex items-center justify-between gap-3 print:hidden">
            <Button variant="secondary" size="sm" onClick={() => navigate('/ujian')}>
              <ArrowLeft className="w-4 h-4" /> Kembali ke Ruang Ujian
            </Button>
            <Button variant="ghost" size="sm" onClick={loadLobby}>
              Lobi Ujian
            </Button>
          </div>

          <ExamReportCard report={resultReport} />

          {/* Conditional Discussion Section */}
          {resultReport.show_discussion && Array.isArray(resultReport.review) ? (
            <section className="space-y-4 print:hidden">
              <h3 className="font-display text-lg font-bold text-[#1A2421]">
                Pembahasan Setiap Soal
              </h3>
              <div className="space-y-3">
                {resultReport.review.map((item, idx) => (
                  <Card key={item.question_id} className="p-5 space-y-3">
                    <div className="flex items-start justify-between gap-3">
                      <div className="space-y-1">
                        {item.topic_title && (
                          <div className="text-[11px] font-semibold text-[#76857F]">
                            Bab {item.topic_sequence}: {item.topic_title}
                          </div>
                        )}
                        <div className="font-semibold text-sm sm:text-[15px] text-[#1A2421] leading-relaxed">
                          {idx + 1}. {item.question_text}
                        </div>
                      </div>
                      {item.is_correct ? (
                        <Badge className="bg-[#ECF6F0] text-[#175234] shrink-0">
                          <CheckCircle2 className="w-3.5 h-3.5" /> Benar
                        </Badge>
                      ) : (
                        <Badge className="bg-[#FDF2F2] text-[#9E2F2F] shrink-0">
                          <XCircle className="w-3.5 h-3.5" />{' '}
                          {item.selected_option_id ? 'Kurang Tepat' : 'Tidak Dijawab'}
                        </Badge>
                      )}
                    </div>

                    <div className="grid sm:grid-cols-2 gap-2 text-xs">
                      <div className="p-2.5 rounded-lg bg-[#FAF7F2] border border-[#EFEAE0]">
                        <span className="text-[#76857F]">Jawaban Kamu: </span>
                        <span className="font-semibold text-[#1A2421]">
                          {item.selected_option_label
                            ? `${item.selected_option_label}. ${item.selected_option_text}`
                            : 'Tidak dijawab'}
                        </span>
                      </div>
                      <div className="p-2.5 rounded-lg bg-[#ECF6F0] border border-[#C6E3D2]">
                        <span className="text-[#175234]">Kunci Benar: </span>
                        <span className="font-semibold text-[#14452B]">
                          {item.correct_option_label}. {item.correct_option_text}
                        </span>
                      </div>
                    </div>

                    {item.explanation && (
                      <div className="text-xs sm:text-sm text-[#35443F] bg-[#FAF7F2] border border-[#EFEAE0] p-3.5 rounded-xl leading-relaxed">
                        <span className="font-bold text-[#1A2421]">Pembahasan: </span>
                        {item.explanation}
                      </div>
                    )}
                  </Card>
                ))}
              </div>
            </section>
          ) : (
            <Card className="p-5 bg-[#F3EDE2] border-[#E2D9C9] flex items-start gap-3 print:hidden">
              <Lock className="w-5 h-5 text-[#0F4C42] shrink-0 mt-0.5" />
              <div className="space-y-1">
                <div className="font-display font-bold text-sm text-[#1A2421]">
                  Kunci Jawaban & Pembahasan Sedang Dikunci Guru
                </div>
                <p className="text-xs text-[#51615C] leading-relaxed">
                  Nilai akhir dan analisis penguasaan tiap bab Anda sudah tercatat. Pembahasan tiap butir soal akan otomatis tampil di sini setelah dibuka oleh Guru Les.
                </p>
              </div>
            </Card>
          )}
        </div>
      </div>
    );
  }

  // =========================================================================
  // MODE 3: EXAM LOBBY
  // =========================================================================
  const ex = lobby?.exam;
  const activeAttempt = lobby?.active_attempt;
  const history = lobby?.attempts_history || [];
  const canStartNew =
    ex &&
    !activeAttempt &&
    ex.schedule_status === 'open' &&
    ex.used_attempts < ex.allowed_attempts &&
    ex.question_count > 0;

  return (
    <div className="min-h-screen bg-[#FAF7F2] py-6 sm:py-10 px-4 sm:px-6">
      <div className="max-w-3xl mx-auto space-y-6">
        <div className="flex items-center justify-between gap-3">
          <Button variant="secondary" size="sm" onClick={() => navigate('/ujian')}>
            <ArrowLeft className="w-4 h-4" /> Kembali ke Ruang Ujian
          </Button>
          <div className="flex items-center gap-2">
            <BrandMark size="sm" />
            <span className="font-display font-bold text-sm text-[#1A2421]">Kawanles IDe</span>
          </div>
        </div>

        {error && (
          <div className="rounded-xl bg-[#FDF2F2] border border-[#F0D0D0] text-[#9E2F2F] px-4 py-3 text-sm flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {ex ? (
          <>
            <Card elevated className="overflow-hidden">
              <div className="px-6 py-4 bg-[#0F4C42] text-white space-y-1">
                <div className="text-xs font-semibold text-[#C8E0DA]">
                  {ex.subject_name} · {ex.grade_name} · {formatExamType(ex.activity_type)}
                </div>
                <h1 className="font-display text-2xl font-extrabold text-white leading-snug">
                  {ex.title}
                </h1>
              </div>

              <div className="p-6 sm:p-7 space-y-6 bg-white">
                {ex.description && (
                  <p className="text-sm text-[#51615C] leading-relaxed">{ex.description}</p>
                )}

                <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3 py-4 border-y border-[#EFEAE0] tabular-nums">
                  <div>
                    <dt className="text-xs text-[#76857F]">Jumlah Soal</dt>
                    <dd className="font-display text-xl font-bold text-[#1A2421] mt-0.5">
                      {ex.question_count} PG
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-[#76857F]">Durasi Ujian</dt>
                    <dd className="font-display text-xl font-bold text-[#0F4C42] mt-0.5">
                      {ex.time_limit_minutes || 60} menit
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-[#76857F]">KKM Tuntas</dt>
                    <dd className="font-display text-xl font-bold text-[#1A2421] mt-0.5">
                      {ex.passing_score}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-[#76857F]">Kesempatan</dt>
                    <dd className="font-display text-xl font-bold text-[#D96B27] mt-0.5">
                      {ex.used_attempts}/{ex.allowed_attempts}
                    </dd>
                  </div>
                </dl>

                {ex.topics?.length > 0 && (
                  <div className="space-y-2">
                    <div className="text-xs font-bold uppercase tracking-wider text-[#51615C] flex items-center gap-1.5">
                      <BookOpen className="w-3.5 h-3.5 text-[#0F4C42]" /> Cakupan Materi Ujian
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {ex.topics.map((t) => (
                        <span
                          key={t.id}
                          className="text-xs px-3 py-1 rounded-lg bg-[#FAF7F2] border border-[#E6DFD2] text-[#2F3C38] font-medium"
                        >
                          Bab {t.sequence_number}: {t.title}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                <div className="p-4 rounded-xl bg-[#FAF7F2] border border-[#E6DFD2] space-y-1.5 text-xs text-[#35443F] leading-relaxed">
                  <div className="font-bold text-[#1A2421]">Petunjuk Pengerjaan</div>
                  <p>{ex.instructions || 'Kerjakan setiap soal dengan jujur dan teliti.'}</p>
                  <ul className="list-disc pl-4 space-y-1 pt-1">
                    <li>Waktu berjalan otomatis sejak tombol mulai ditekan dan akan tersimpan bila halaman di-refresh.</li>
                    <li>Anda dapat berpindah nomor soal secara bebas dan menandai soal dengan tombol Ragu-ragu.</li>
                    <li>Jika waktu habis, seluruh jawaban yang tersimpan akan dikumpulkan secara otomatis.</li>
                  </ul>
                </div>

                {/* Start / Resume Form */}
                {activeAttempt ? (
                  <div className="p-4 rounded-xl bg-[#FDF5EC] border border-[#EED9C0] flex flex-wrap items-center justify-between gap-4">
                    <div>
                      <div className="font-display font-bold text-sm text-[#7A3F13]">
                        Anda memiliki sesi ujian yang sedang berlangsung
                      </div>
                      <div className="text-xs text-[#9C5720] mt-0.5">
                        Batas akhir sesi: {formatDateTimeId(activeAttempt.expires_at)}
                      </div>
                    </div>
                    <Button variant="emerald" size="lg" disabled={starting} onClick={() => loadSession()}>
                      <PlayCircle className="w-4 h-4" /> Lanjutkan Ujian Sekarang
                    </Button>
                  </div>
                ) : canStartNew ? (
                  <form onSubmit={handleStartExam} className="space-y-4">
                    {ex.requires_pin && (
                      <div className="max-w-xs space-y-1.5">
                        <label className="text-xs font-semibold text-[#1A2421] flex items-center gap-1.5">
                          <KeyRound className="w-3.5 h-3.5 text-[#D96B27]" /> Masukkan Kode PIN Ujian dari Guru
                        </label>
                        <Input
                          required
                          placeholder="Contoh: MTK7A1"
                          value={pinInput}
                          onChange={(e) => setPinInput(e.target.value.toUpperCase())}
                          className="font-mono tracking-widest uppercase"
                        />
                      </div>
                    )}
                    <Button type="submit" variant="primary" size="lg" disabled={starting}>
                      <PlayCircle className="w-4 h-4" />
                      {starting ? 'Menyiapkan Soal...' : 'Mulai Kerjakan Ujian'}
                    </Button>
                  </form>
                ) : (
                  <div className="p-4 rounded-xl bg-[#F3EDE2] border border-[#E2D9C9] text-sm text-[#51615C]">
                    {ex.schedule_status === 'upcoming'
                      ? `Ujian akan dibuka pada ${formatDateTimeId(ex.available_from)}.`
                      : ex.schedule_status === 'closed'
                      ? `Jadwal ujian telah ditutup pada ${formatDateTimeId(ex.available_until)}.`
                      : 'Kesempatan pengerjaan ujian Anda sudah selesai. Lihat hasil ujian di bawah atau hubungi guru untuk remedial.'}
                  </div>
                )}
              </div>
            </Card>

            {/* Previous Attempts */}
            {history.length > 0 && (
              <Card className="p-5 sm:p-6 space-y-3">
                <h2 className="font-display font-bold text-base text-[#1A2421]">
                  Riwayat Hasil Ujian Anda
                </h2>
                <div className="divide-y divide-[#EFEAE0]">
                  {history.map((h) => (
                    <div
                      key={h.id}
                      className="py-3 first:pt-0 last:pb-0 flex flex-wrap items-center justify-between gap-3"
                    >
                      <div className="space-y-0.5">
                        <div className="text-sm font-semibold text-[#1A2421]">
                          Percobaan ke-{h.attempt_number}
                        </div>
                        <div className="text-xs text-[#76857F]">
                          Dikumpulkan {formatDateTimeId(h.submitted_at)}
                        </div>
                      </div>
                      <div className="flex items-center gap-3">
                        <Badge
                          className={`tabular-nums ${
                            h.passed
                              ? 'bg-[#ECF6F0] text-[#175234]'
                              : 'bg-[#FDF0E6] text-[#B35318]'
                          }`}
                        >
                          Nilai {h.percentage} · {h.passed ? 'Tuntas' : 'Belum Tuntas'}
                        </Badge>
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => loadResult(h.id)}
                        >
                          Lihat Rapor
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </Card>
            )}
          </>
        ) : (
          <Card className="p-8 text-center">
            <p className="text-sm text-[#76857F]">Data ujian tidak dapat dimuat.</p>
          </Card>
        )}
      </div>
    </div>
  );
}
