import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  BarChart3,
  BookOpen,
  Check,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  Copy,
  Eye,
  FileCheck2,
  KeyRound,
  Lock,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Shuffle,
  Sparkles,
  Trash2,
  Unlock,
  Users,
  X,
  XCircle,
} from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { Badge, Button, Card, Input, Select, Skeleton, Textarea } from '@/components/ui';
import { getSubjectTheme } from '@/lib/subjectStyles';
import ExamReportCard, {
  formatDateTimeId,
  formatDurationText,
  formatExamType,
} from '@/components/ExamReportCard';

function generateRandomPin() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

function toDatetimeLocalValue(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return '';
  }
}

export default function TeacherExamsPage() {
  const [overview, setOverview] = useState(null);
  const [exams, setExams] = useState([]);
  const [allStudents, setAllStudents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [filterGrade, setFilterGrade] = useState('all');
  const [filterMapping, setFilterMapping] = useState('all');
  const [toast, setToast] = useState('');

  // Selected Exam Detail Workspace
  const [selectedExamId, setSelectedExamId] = useState(null);
  const [detailTab, setDetailTab] = useState('questions'); // 'questions' | 'results'
  const [examDetail, setExamDetail] = useState(null);
  const [examResults, setExamResults] = useState(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  // Create / Edit Exam Modal
  const [showExamModal, setShowExamModal] = useState(false);
  const [editingExamId, setEditingExamId] = useState(null);
  const [modalTopics, setModalTopics] = useState([]);
  const [savingExam, setSavingExam] = useState(false);
  const [examForm, setExamForm] = useState({
    grade_number: '4',
    subject_grade_mapping_id: '',
    activity_type: 'exam_chapter',
    title: '',
    description: '',
    instructions: 'Kerjakan setiap soal dengan jujur dan teliti sebelum waktu berakhir.',
    topic_ids: [],
    time_limit_minutes: '45',
    passing_score: '75',
    max_attempts: '1',
    shuffle_questions: true,
    shuffle_options: true,
    access_pin: '',
    available_from: '',
    available_until: '',
    target_mode: 'all',
    student_profile_ids: [],
    show_discussion: false,
    status: 'published',
    auto_pick_count: '15',
    auto_pick_difficulty: '',
  });

  // Question Assembly tools inside Detail Workspace
  const [autoPickCount, setAutoPickCount] = useState('10');
  const [autoPickDiff, setAutoPickDiff] = useState('');
  const [attaching, setAttaching] = useState(false);
  const [showBankModal, setShowBankModal] = useState(false);
  const [bankQuestions, setBankQuestions] = useState([]);
  const [bankLoading, setBankLoading] = useState(false);
  const [bankSearch, setBankSearch] = useState('');
  const [bankDiff, setBankDiff] = useState('');
  const [selectedBankIds, setSelectedBankIds] = useState([]);

  const [showNewQForm, setShowNewQForm] = useState(false);
  const [newQForm, setNewQForm] = useState({
    topic_id: '',
    difficulty: 'intermediate',
    question_text: '',
    optA: '',
    optB: '',
    optC: '',
    optD: '',
    correct: 'A',
    explanation: '',
  });

  // AI Exam Question Generator
  const [geminiKey, setGeminiKey] = useState(() => localStorage.getItem('modul_les_gemini_key') || '');
  const [showKeyBox, setShowKeyBox] = useState(false);
  const [aiCount, setAiCount] = useState('5');
  const [generatingAi, setGeneratingAi] = useState(false);

  // Student Report Card Modal (with Parent Print & Teacher Note)
  const [reportModalData, setReportModalData] = useState(null);
  const [loadingReport, setLoadingReport] = useState(false);
  const [noteInput, setNoteInput] = useState('');
  const [savingNote, setSavingNote] = useState(false);

  const notify = (msg) => {
    setToast(msg);
    setTimeout(() => setToast(''), 4500);
  };

  const loadList = async () => {
    setLoading(true);
    try {
      const [ov, exRes, stRes] = await Promise.all([
        overview ? Promise.resolve(overview) : apiFetch('/curriculum/overview'),
        apiFetch('/teacher/exams'),
        apiFetch('/teacher/students'),
      ]);
      if (!overview) setOverview(ov);
      setExams(exRes.exams || []);
      setAllStudents(stRes.students || []);
    } catch (err) {
      notify(`Gagal memuat data ujian: ${err.message}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadList();
  }, []);

  const loadExamDetail = async (examId, targetTab = detailTab) => {
    setSelectedExamId(examId);
    setDetailTab(targetTab);
    setLoadingDetail(true);
    try {
      const [det, res] = await Promise.all([
        apiFetch(`/teacher/exams/${examId}`),
        apiFetch(`/teacher/exams/${examId}/results`),
      ]);
      setExamDetail(det);
      setExamResults(res);
      if (det.topics?.[0]) {
        setNewQForm((prev) => ({ ...prev, topic_id: det.topics[0].id }));
      }
    } catch (err) {
      notify(`Gagal memuat detail ujian: ${err.message}`);
    } finally {
      setLoadingDetail(false);
    }
  };

  const fetchTopicsForMapping = async (mappingId, autoSelectAll = false) => {
    if (!mappingId) {
      setModalTopics([]);
      return;
    }
    const res = await apiFetch(`/curriculum/mappings/${mappingId}/topics`);
    const list = res.topics || [];
    setModalTopics(list);
    if (autoSelectAll) {
      setExamForm((prev) => ({ ...prev, topic_ids: list.map((t) => t.id) }));
    }
  };

  const openCreateModal = async () => {
    setEditingExamId(null);
    const defaultGrade = filterGrade !== 'all' ? filterGrade : '4';
    const matchingMaps = (overview?.mappings || []).filter(
      (m) => String(m.grade_number) === String(defaultGrade)
    );
    const defaultMap =
      (filterMapping !== 'all' && matchingMaps.find((m) => m.id === filterMapping)) ||
      matchingMaps[0] ||
      overview?.mappings?.[0];

    const mapId = defaultMap?.id || '';
    setExamForm({
      grade_number: String(defaultMap?.grade_number || defaultGrade),
      subject_grade_mapping_id: mapId,
      activity_type: 'exam_chapter',
      title: '',
      description: '',
      instructions: 'Kerjakan setiap soal dengan jujur dan teliti sebelum waktu berakhir.',
      topic_ids: [],
      time_limit_minutes: '45',
      passing_score: '75',
      max_attempts: '1',
      shuffle_questions: true,
      shuffle_options: true,
      access_pin: '',
      available_from: '',
      available_until: '',
      target_mode: 'all',
      student_profile_ids: [],
      show_discussion: false,
      status: 'published',
      auto_pick_count: '15',
      auto_pick_difficulty: '',
    });
    setShowExamModal(true);
    if (mapId) {
      const res = await apiFetch(`/curriculum/mappings/${mapId}/topics`);
      const list = res.topics || [];
      setModalTopics(list);
      if (list[0]) {
        setExamForm((prev) => ({
          ...prev,
          topic_ids: [list[0].id],
          title: `Ujian Bab ${list[0].sequence_number}: ${list[0].title}`,
        }));
      }
    }
  };

  const openEditModal = async (det) => {
    const ex = det.exam;
    setEditingExamId(ex.id);
    setExamForm({
      grade_number: String(ex.grade_number || '4'),
      subject_grade_mapping_id: ex.subject_grade_mapping_id || '',
      activity_type: ex.activity_type || 'exam_chapter',
      title: ex.title || '',
      description: ex.description || '',
      instructions: ex.instructions || '',
      topic_ids: (det.topics || []).map((t) => t.id),
      time_limit_minutes: String(ex.time_limit_minutes || 45),
      passing_score: String(ex.passing_score ?? 75),
      max_attempts: String(ex.max_attempts || 1),
      shuffle_questions: Boolean(ex.shuffle_questions),
      shuffle_options: ex.shuffle_options !== false,
      access_pin: ex.access_pin || '',
      available_from: toDatetimeLocalValue(ex.available_from),
      available_until: toDatetimeLocalValue(ex.available_until),
      target_mode: ex.target_mode || 'all',
      student_profile_ids: (det.targets || []).filter((t) => t.is_assigned).map((t) => t.student_profile_id),
      show_discussion: Boolean(ex.show_discussion),
      status: ex.status || 'published',
      auto_pick_count: '0',
      auto_pick_difficulty: '',
    });
    setShowExamModal(true);
    if (ex.subject_grade_mapping_id) {
      await fetchTopicsForMapping(ex.subject_grade_mapping_id, false);
    }
  };

  const handleSaveExam = async (e) => {
    e.preventDefault();
    if (examForm.topic_ids.length === 0) {
      notify('Pilih minimal 1 bab sebagai cakupan ujian.');
      return;
    }
    setSavingExam(true);
    try {
      const payload = {
        subject_grade_mapping_id: examForm.subject_grade_mapping_id,
        activity_type: examForm.activity_type,
        title: examForm.title,
        description: examForm.description,
        instructions: examForm.instructions,
        topic_ids: examForm.topic_ids,
        time_limit_minutes: Number(examForm.time_limit_minutes || 45),
        passing_score: Number(examForm.passing_score ?? 75),
        max_attempts: Number(examForm.max_attempts || 1),
        shuffle_questions: examForm.shuffle_questions,
        shuffle_options: examForm.shuffle_options,
        access_pin: examForm.access_pin.trim() || null,
        available_from: examForm.available_from ? new Date(examForm.available_from).toISOString() : null,
        available_until: examForm.available_until ? new Date(examForm.available_until).toISOString() : null,
        target_mode: examForm.target_mode,
        student_profile_ids: examForm.target_mode === 'selected' ? examForm.student_profile_ids : [],
        show_discussion: examForm.show_discussion,
        status: examForm.status,
      };

      if (editingExamId) {
        await apiFetch(`/teacher/exams/${editingExamId}`, {
          method: 'PATCH',
          body: JSON.stringify(payload),
        });
        notify('Pengaturan ujian berhasil diperbarui!');
        setShowExamModal(false);
        await loadExamDetail(editingExamId, detailTab);
        loadList();
      } else {
        const res = await apiFetch('/teacher/exams', {
          method: 'POST',
          body: JSON.stringify({
            ...payload,
            auto_pick_count: Number(examForm.auto_pick_count || 0),
            auto_pick_difficulty: examForm.auto_pick_difficulty || undefined,
          }),
        });
        notify(
          `Paket ujian dibuat${res.questions_attached ? ` dengan ${res.questions_attached} soal dari Bank Soal!` : '!'}`
        );
        setShowExamModal(false);
        await loadList();
        if (res.exam?.id) {
          await loadExamDetail(res.exam.id, 'questions');
        }
      }
    } catch (err) {
      notify(`Gagal menyimpan ujian: ${err.message}`);
    } finally {
      setSavingExam(false);
    }
  };

  const quickToggleExam = async (examId, patch, successMsg) => {
    try {
      await apiFetch(`/teacher/exams/${examId}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      notify(successMsg);
      await loadList();
      if (selectedExamId === examId) {
        if (patch.status === 'archived') {
          setSelectedExamId(null);
          setExamDetail(null);
        } else {
          await loadExamDetail(examId, detailTab);
        }
      }
    } catch (err) {
      notify(`Gagal memperbarui: ${err.message}`);
    }
  };

  const handleAutoPickMore = async () => {
    if (!selectedExamId) return;
    setAttaching(true);
    try {
      const res = await apiFetch(`/teacher/exams/${selectedExamId}/questions/attach`, {
        method: 'POST',
        body: JSON.stringify({
          auto_pick_count: Number(autoPickCount || 10),
          difficulty: autoPickDiff || undefined,
        }),
      });
      notify(
        res.added > 0
          ? `${res.added} soal baru berhasil ditarik dari Bank Soal!`
          : 'Semua soal di Bank Soal untuk bab ini sudah masuk ke ujian.'
      );
      await loadExamDetail(selectedExamId, 'questions');
      loadList();
    } catch (err) {
      notify(`Gagal menarik soal: ${err.message}`);
    } finally {
      setAttaching(false);
    }
  };

  const openBankPicker = async (search = bankSearch, diff = bankDiff) => {
    if (!examDetail?.topics?.length) return;
    setShowBankModal(true);
    setBankLoading(true);
    try {
      const topicIds = examDetail.topics.map((t) => t.id).join(',');
      const qs = new URLSearchParams({
        topic_ids: topicIds,
        exclude_activity_id: selectedExamId,
        limit: '120',
      });
      if (search.trim()) qs.set('q', search.trim());
      if (diff) qs.set('difficulty', diff);
      const res = await apiFetch(`/teacher/exams/question-bank?${qs.toString()}`);
      setBankQuestions(res.questions || []);
    } catch (err) {
      notify(`Gagal memuat Bank Soal: ${err.message}`);
    } finally {
      setBankLoading(false);
    }
  };

  const handleAttachSelectedBank = async () => {
    if (selectedBankIds.length === 0) return;
    setAttaching(true);
    try {
      const res = await apiFetch(`/teacher/exams/${selectedExamId}/questions/attach`, {
        method: 'POST',
        body: JSON.stringify({ question_ids: selectedBankIds }),
      });
      notify(`${res.added} soal pilihan ditambahkan ke ujian!`);
      setSelectedBankIds([]);
      setShowBankModal(false);
      await loadExamDetail(selectedExamId, 'questions');
      loadList();
    } catch (err) {
      notify(`Gagal menambahkan soal: ${err.message}`);
    } finally {
      setAttaching(false);
    }
  };

  const handleCreateNewQuestion = async (e) => {
    e.preventDefault();
    try {
      await apiFetch(`/teacher/exams/${selectedExamId}/questions/create`, {
        method: 'POST',
        body: JSON.stringify({
          topic_id: newQForm.topic_id || undefined,
          difficulty: newQForm.difficulty,
          question_text: newQForm.question_text,
          explanation: newQForm.explanation,
          options: [
            { option_label: 'A', option_text: newQForm.optA, is_correct: newQForm.correct === 'A' },
            { option_label: 'B', option_text: newQForm.optB, is_correct: newQForm.correct === 'B' },
            { option_label: 'C', option_text: newQForm.optC, is_correct: newQForm.correct === 'C' },
            { option_label: 'D', option_text: newQForm.optD, is_correct: newQForm.correct === 'D' },
          ],
        }),
      });
      setNewQForm((prev) => ({
        ...prev,
        question_text: '',
        optA: '',
        optB: '',
        optC: '',
        optD: '',
        explanation: '',
      }));
      setShowNewQForm(false);
      notify('Soal ujian baru berhasil ditambahkan!');
      await loadExamDetail(selectedExamId, 'questions');
      loadList();
    } catch (err) {
      notify(`Gagal menyimpan soal: ${err.message}`);
    }
  };

  const handleGenerateAiQuestions = async () => {
    if (!geminiKey.trim()) {
      setShowKeyBox(true);
      notify('Masukkan Gemini API Key gratis terlebih dahulu.');
      return;
    }
    setGeneratingAi(true);
    try {
      localStorage.setItem('modul_les_gemini_key', geminiKey.trim());
      const res = await apiFetch(`/teacher/exams/${selectedExamId}/questions/generate-ai`, {
        method: 'POST',
        body: JSON.stringify({
          gemini_api_key: geminiKey.trim(),
          count: Number(aiCount || 5),
        }),
      });
      notify(`AI (${res.model}) berhasil membuat ${res.created} soal ujian baru!`);
      await loadExamDetail(selectedExamId, 'questions');
      loadList();
    } catch (err) {
      notify(`Gagal generate AI: ${err.message}`);
    } finally {
      setGeneratingAi(false);
    }
  };

  const handleRemoveQuestion = async (questionId) => {
    try {
      await apiFetch(`/teacher/exams/${selectedExamId}/questions/${questionId}`, {
        method: 'DELETE',
      });
      notify('Soal dikeluarkan dari ujian (tetap aman di Bank Soal).');
      await loadExamDetail(selectedExamId, 'questions');
      loadList();
    } catch (err) {
      notify(`Gagal menghapus soal: ${err.message}`);
    }
  };

  const openStudentReportModal = async (attemptId) => {
    setLoadingReport(true);
    setReportModalData(null);
    try {
      const rep = await apiFetch(`/teacher/exams/${selectedExamId}/attempts/${attemptId}`);
      setReportModalData(rep);
      setNoteInput(rep.teacher_note || '');
    } catch (err) {
      notify(`Gagal membuka rapor siswa: ${err.message}`);
    } finally {
      setLoadingReport(false);
    }
  };

  const handleStudentAction = async (studentProfileId, payload, msg) => {
    try {
      await apiFetch(`/teacher/exams/${selectedExamId}/students/${studentProfileId}/action`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      notify(msg);
      await loadExamDetail(selectedExamId, 'results');
      if (reportModalData && payload.action === 'save_note') {
        setReportModalData((prev) => (prev ? { ...prev, teacher_note: payload.teacher_note } : prev));
      }
    } catch (err) {
      notify(`Gagal memproses aksi: ${err.message}`);
    }
  };

  const mappingsByFilterGrade = useMemo(() => {
    if (filterGrade === 'all') return [];
    return (overview?.mappings || []).filter((m) => String(m.grade_number) === String(filterGrade));
  }, [overview, filterGrade]);

  const mappingsForModalGrade = useMemo(() => {
    return (overview?.mappings || []).filter((m) => String(m.grade_number) === String(examForm.grade_number));
  }, [overview, examForm.grade_number]);

  const filteredExams = useMemo(() => {
    return exams.filter((ex) => {
      if (filterGrade !== 'all' && String(ex.grade_number) !== String(filterGrade)) return false;
      if (filterMapping !== 'all' && ex.subject_grade_mapping_id !== filterMapping) return false;
      return true;
    });
  }, [exams, filterGrade, filterMapping]);

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-5">
      {toast && (
        <div className="fixed bottom-5 right-5 z-50 bg-[#1A2421] text-[#FAF7F2] px-4 py-3 rounded-xl shadow-lg text-sm font-medium max-w-md border border-[#32423D] print:hidden">
          {toast}
        </div>
      )}

      {/* ===================================================================== */}
      {/* CREATE / EDIT EXAM MODAL                                              */}
      {/* ===================================================================== */}
      {showExamModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-y-auto print:hidden">
          <div className="fixed inset-0 bg-[#1A2421]/45 backdrop-blur-xs" onClick={() => setShowExamModal(false)} />
          <Card elevated className="relative z-10 w-full max-w-2xl max-h-[90vh] overflow-y-auto p-6 space-y-5">
            <div className="flex items-center justify-between border-b border-[#EFEAE0] pb-3.5">
              <div className="flex items-center gap-2 font-display font-bold text-lg text-[#1A2421]">
                <FileCheck2 className="w-5 h-5 text-[#0F4C42]" />
                <span>{editingExamId ? 'Edit Pengaturan Ujian' : 'Buat Paket Ujian Baru'}</span>
              </div>
              <button
                type="button"
                onClick={() => setShowExamModal(false)}
                className="p-1.5 rounded-lg text-[#76857F] hover:bg-[#F3EDE2] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveExam} className="space-y-4">
              {/* Grade + Subject + Exam Type */}
              <div className="grid sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-[#35443F] mb-1">Kelas</label>
                  <Select
                    disabled={Boolean(editingExamId)}
                    value={examForm.grade_number}
                    onChange={(e) => {
                      const g = e.target.value;
                      const first = (overview?.mappings || []).find((m) => String(m.grade_number) === g);
                      setExamForm((prev) => ({
                        ...prev,
                        grade_number: g,
                        subject_grade_mapping_id: first?.id || '',
                        topic_ids: [],
                      }));
                      if (first?.id) fetchTopicsForMapping(first.id, examForm.activity_type === 'exam_final');
                    }}
                  >
                    {(overview?.grades || []).map((g) => (
                      <option key={g.id} value={g.grade_number}>
                        {g.name}
                      </option>
                    ))}
                  </Select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-[#35443F] mb-1">Mata Pelajaran</label>
                  <Select
                    required
                    disabled={Boolean(editingExamId)}
                    value={examForm.subject_grade_mapping_id}
                    onChange={(e) => {
                      const mid = e.target.value;
                      setExamForm((prev) => ({ ...prev, subject_grade_mapping_id: mid, topic_ids: [] }));
                      fetchTopicsForMapping(mid, examForm.activity_type === 'exam_final');
                    }}
                  >
                    {mappingsForModalGrade.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.subject_name}
                      </option>
                    ))}
                  </Select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-[#35443F] mb-1">Jenis Ujian</label>
                  <Select
                    value={examForm.activity_type}
                    onChange={(e) => {
                      const nextType = e.target.value;
                      setExamForm((prev) => ({
                        ...prev,
                        activity_type: nextType,
                        topic_ids:
                          nextType === 'exam_final'
                            ? modalTopics.map((t) => t.id)
                            : nextType === 'exam_chapter' && prev.topic_ids.length > 1
                            ? [prev.topic_ids[0]]
                            : prev.topic_ids,
                      }));
                    }}
                  >
                    <option value="exam_chapter">Ujian Per Bab</option>
                    <option value="exam_midterm">PTS / UTS (Beberapa Bab)</option>
                    <option value="exam_final">PAS / UAS (Seluruh Bab)</option>
                  </Select>
                </div>
              </div>

              {/* Multi-Chapter Checkboxes */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-semibold text-[#35443F]">
                    Cakupan Bab Ujian ({examForm.topic_ids.length} dipilih)
                  </label>
                  <div className="flex gap-2 text-xs">
                    <button
                      type="button"
                      onClick={() => setExamForm((prev) => ({ ...prev, topic_ids: modalTopics.map((t) => t.id) }))}
                      className="font-semibold text-[#0F4C42] hover:underline cursor-pointer"
                    >
                      Pilih Semua
                    </button>
                    <button
                      type="button"
                      onClick={() => setExamForm((prev) => ({ ...prev, topic_ids: [] }))}
                      className="font-semibold text-[#76857F] hover:underline cursor-pointer"
                    >
                      Kosongkan
                    </button>
                  </div>
                </div>
                <div className="max-h-36 overflow-y-auto rounded-xl border border-[#DDD5C7] bg-[#FAF7F2] p-2.5 grid sm:grid-cols-2 gap-1.5">
                  {modalTopics.length === 0 ? (
                    <div className="text-xs text-[#76857F] p-2">Memuat daftar bab...</div>
                  ) : (
                    modalTopics.map((t) => {
                      const checked = examForm.topic_ids.includes(t.id);
                      return (
                        <label
                          key={t.id}
                          className={`flex items-start gap-2 p-2 rounded-lg text-xs cursor-pointer transition ${
                            checked ? 'bg-[#E6F2EF] text-[#0F4C42] font-semibold' : 'bg-white text-[#35443F] hover:bg-[#F3EDE2]'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => {
                              setExamForm((prev) => ({
                                ...prev,
                                topic_ids: checked
                                  ? prev.topic_ids.filter((id) => id !== t.id)
                                  : [...prev.topic_ids, t.id],
                              }));
                            }}
                            className="mt-0.5 accent-[#0F4C42]"
                          />
                          <span className="leading-snug">
                            Bab {t.sequence_number}: {t.title}
                          </span>
                        </label>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Title & Instructions */}
              <div>
                <label className="block text-xs font-semibold text-[#35443F] mb-1">Judul Ujian</label>
                <Input
                  required
                  placeholder="Contoh: PTS Matematika Semester Ganjil Kelas 7"
                  value={examForm.title}
                  onChange={(e) => setExamForm({ ...examForm, title: e.target.value })}
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#35443F] mb-1">Instruksi Pengerjaan</label>
                <Textarea
                  rows={2}
                  value={examForm.instructions}
                  onChange={(e) => setExamForm({ ...examForm, instructions: e.target.value })}
                />
              </div>

              {/* Duration, KKM, Max Attempts, PIN */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-[#35443F] mb-1">Durasi (menit)</label>
                  <Input
                    type="number"
                    min={5}
                    max={240}
                    required
                    value={examForm.time_limit_minutes}
                    onChange={(e) => setExamForm({ ...examForm, time_limit_minutes: e.target.value })}
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-[#35443F] mb-1">KKM (0–100)</label>
                  <Input
                    type="number"
                    min={0}
                    max={100}
                    required
                    value={examForm.passing_score}
                    onChange={(e) => setExamForm({ ...examForm, passing_score: e.target.value })}
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-[#35443F] mb-1">Maks. Percobaan</label>
                  <Input
                    type="number"
                    min={1}
                    max={10}
                    required
                    value={examForm.max_attempts}
                    onChange={(e) => setExamForm({ ...examForm, max_attempts: e.target.value })}
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-[#35443F] mb-1">Kode PIN (Opsional)</label>
                  <div className="flex gap-1">
                    <Input
                      placeholder="Kosong = bebas"
                      value={examForm.access_pin}
                      onChange={(e) => setExamForm({ ...examForm, access_pin: e.target.value.toUpperCase() })}
                      className="font-mono uppercase text-xs"
                    />
                    <button
                      type="button"
                      title="Acak PIN 6 karakter"
                      onClick={() => setExamForm({ ...examForm, access_pin: generateRandomPin() })}
                      className="px-2.5 rounded-xl border border-[#DDD5C7] bg-[#FAF7F2] hover:bg-[#F3EDE2] text-[#0F4C42] cursor-pointer"
                    >
                      <Shuffle className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>

              {/* Optional Schedule */}
              <div className="grid sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-[#35443F] mb-1">
                    Jadwal Mulai (Opsional)
                  </label>
                  <Input
                    type="datetime-local"
                    value={examForm.available_from}
                    onChange={(e) => setExamForm({ ...examForm, available_from: e.target.value })}
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-[#35443F] mb-1">
                    Jadwal Tutup (Opsional)
                  </label>
                  <Input
                    type="datetime-local"
                    value={examForm.available_until}
                    onChange={(e) => setExamForm({ ...examForm, available_until: e.target.value })}
                  />
                </div>
              </div>

              {/* Target Students */}
              <div className="p-3.5 rounded-xl bg-[#FAF7F2] border border-[#E6DFD2] space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-bold text-[#1A2421]">Target Peserta Ujian</span>
                  <div className="inline-flex rounded-lg bg-[#EAE3D6] p-0.5 text-xs">
                    <button
                      type="button"
                      onClick={() => setExamForm({ ...examForm, target_mode: 'all' })}
                      className={`px-2.5 py-1 rounded-md font-semibold cursor-pointer ${
                        examForm.target_mode === 'all' ? 'bg-white text-[#1A2421]' : 'text-[#51615C]'
                      }`}
                    >
                      Semua Siswa Sekelas
                    </button>
                    <button
                      type="button"
                      onClick={() => setExamForm({ ...examForm, target_mode: 'selected' })}
                      className={`px-2.5 py-1 rounded-md font-semibold cursor-pointer ${
                        examForm.target_mode === 'selected' ? 'bg-white text-[#1A2421]' : 'text-[#51615C]'
                      }`}
                    >
                      Pilih Siswa Tertentu
                    </button>
                  </div>
                </div>

                {examForm.target_mode === 'selected' && (
                  <div className="max-h-32 overflow-y-auto grid sm:grid-cols-2 gap-1.5 pt-1">
                    {allStudents.length === 0 ? (
                      <div className="text-xs text-[#76857F]">Belum ada siswa terdaftar.</div>
                    ) : (
                      allStudents.map((st) => {
                        const checked = examForm.student_profile_ids.includes(st.id);
                        return (
                          <label
                            key={st.id}
                            className={`flex items-center gap-2 p-2 rounded-lg text-xs cursor-pointer ${
                              checked ? 'bg-[#E6F2EF] text-[#0F4C42] font-semibold' : 'bg-white text-[#35443F]'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                setExamForm((prev) => ({
                                  ...prev,
                                  student_profile_ids: checked
                                    ? prev.student_profile_ids.filter((id) => id !== st.id)
                                    : [...prev.student_profile_ids, st.id],
                                }))
                              }
                              className="accent-[#0F4C42]"
                            />
                            <span className="truncate">
                              {st.full_name} {st.school_name ? `(${st.school_name})` : ''}
                            </span>
                          </label>
                        );
                      })
                    )}
                  </div>
                )}
              </div>

              {/* Behavior Checkboxes */}
              <div className="grid sm:grid-cols-3 gap-2.5 text-xs">
                <label className="flex items-center gap-2 p-2.5 rounded-xl border border-[#E6DFD2] bg-white cursor-pointer">
                  <input
                    type="checkbox"
                    checked={examForm.shuffle_questions}
                    onChange={(e) => setExamForm({ ...examForm, shuffle_questions: e.target.checked })}
                    className="accent-[#0F4C42]"
                  />
                  <span className="font-medium text-[#1A2421]">Acak urutan soal</span>
                </label>
                <label className="flex items-center gap-2 p-2.5 rounded-xl border border-[#E6DFD2] bg-white cursor-pointer">
                  <input
                    type="checkbox"
                    checked={examForm.shuffle_options}
                    onChange={(e) => setExamForm({ ...examForm, shuffle_options: e.target.checked })}
                    className="accent-[#0F4C42]"
                  />
                  <span className="font-medium text-[#1A2421]">Acak opsi A–D</span>
                </label>
                <label className="flex items-center gap-2 p-2.5 rounded-xl border border-[#E6DFD2] bg-white cursor-pointer">
                  <input
                    type="checkbox"
                    checked={examForm.show_discussion}
                    onChange={(e) => setExamForm({ ...examForm, show_discussion: e.target.checked })}
                    className="accent-[#0F4C42]"
                  />
                  <span className="font-medium text-[#1A2421]">Langsung buka pembahasan</span>
                </label>
              </div>

              {/* Initial Auto-Pick Bank Soal (Only on Create) */}
              {!editingExamId && (
                <div className="p-4 rounded-xl bg-[#EFF6F4] border border-[#C6DFD7] grid sm:grid-cols-2 gap-3 items-end">
                  <div>
                    <label className="block text-xs font-bold text-[#0F4C42] mb-1">
                      Tarik Otomatis dari Bank Soal (Opsional)
                    </label>
                    <Select
                      value={examForm.auto_pick_count}
                      onChange={(e) => setExamForm({ ...examForm, auto_pick_count: e.target.value })}
                    >
                      <option value="0">Kosong dulu (saya pilih / tulis sendiri)</option>
                      <option value="5">5 soal acak merata per bab</option>
                      <option value="10">10 soal acak merata per bab</option>
                      <option value="15">15 soal acak merata per bab</option>
                      <option value="20">20 soal acak merata per bab</option>
                      <option value="25">25 soal acak merata per bab</option>
                      <option value="30">30 soal acak merata per bab</option>
                    </Select>
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-[#0F4C42] mb-1">Status Awal</label>
                    <Select
                      value={examForm.status}
                      onChange={(e) => setExamForm({ ...examForm, status: e.target.value })}
                    >
                      <option value="published">Langsung Diterbitkan (Tampil ke Siswa)</option>
                      <option value="draft">Simpan sebagai Draf dulu</option>
                    </Select>
                  </div>
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2 border-t border-[#EFEAE0]">
                <Button type="button" variant="secondary" onClick={() => setShowExamModal(false)}>
                  Batal
                </Button>
                <Button type="submit" disabled={savingExam}>
                  {savingExam ? 'Menyimpan...' : editingExamId ? 'Simpan Perubahan' : 'Buat Paket Ujian'}
                </Button>
              </div>
            </form>
          </Card>
        </div>
      )}

      {/* ===================================================================== */}
      {/* BANK SOAL MANUAL PICKER MODAL                                         */}
      {/* ===================================================================== */}
      {showBankModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 print:hidden">
          <div className="fixed inset-0 bg-[#1A2421]/45 backdrop-blur-xs" onClick={() => setShowBankModal(false)} />
          <Card elevated className="relative z-10 w-full max-w-3xl max-h-[85vh] flex flex-col overflow-hidden">
            <div className="p-5 border-b border-[#EFEAE0] flex items-center justify-between gap-3">
              <div>
                <h2 className="font-display font-bold text-base text-[#1A2421]">
                  Pilih Soal Manual dari Bank Soal ({selectedBankIds.length} dipilih)
                </h2>
                <p className="text-xs text-[#64736E]">
                  Menampilkan bank soal pada bab-bab yang tercakup dalam ujian ini.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowBankModal(false)}
                className="p-1.5 rounded-lg text-[#76857F] hover:bg-[#F3EDE2] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 bg-[#FAF7F2] border-b border-[#EFEAE0] flex flex-wrap gap-2">
              <div className="relative flex-1 min-w-[200px]">
                <Search className="w-4 h-4 text-[#8A9690] absolute left-3 top-1/2 -translate-y-1/2" />
                <Input
                  placeholder="Cari kata kunci soal..."
                  value={bankSearch}
                  onChange={(e) => setBankSearch(e.target.value)}
                  className="pl-9 py-2 text-xs"
                />
              </div>
              <Select
                value={bankDiff}
                onChange={(e) => {
                  setBankDiff(e.target.value);
                  openBankPicker(bankSearch, e.target.value);
                }}
                className="w-40 py-2 text-xs"
              >
                <option value="">Semua Level</option>
                <option value="basic">Dasar (Basic)</option>
                <option value="intermediate">Menengah</option>
                <option value="advanced">Lanjutan</option>
              </Select>
              <Button size="sm" variant="secondary" onClick={() => openBankPicker(bankSearch, bankDiff)}>
                Cari
              </Button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-2.5">
              {bankLoading ? (
                <div className="space-y-2">
                  <Skeleton className="h-20" />
                  <Skeleton className="h-20" />
                </div>
              ) : bankQuestions.length === 0 ? (
                <div className="text-center py-10 text-xs text-[#76857F]">
                  Tidak ada soal tambahan yang tersedia di Bank Soal untuk filter ini.
                </div>
              ) : (
                bankQuestions.map((q) => {
                  const picked = selectedBankIds.includes(q.id);
                  return (
                    <div
                      key={q.id}
                      onClick={() =>
                        setSelectedBankIds((prev) =>
                          picked ? prev.filter((id) => id !== q.id) : [...prev, q.id]
                        )
                      }
                      className={`p-3.5 rounded-xl border cursor-pointer transition space-y-1.5 ${
                        picked
                          ? 'bg-[#E6F2EF] border-[#0F4C42]'
                          : 'bg-white border-[#E6DFD2] hover:bg-[#FAF7F2]'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="text-xs font-semibold text-[#1A2421] leading-relaxed">
                          {q.question_text}
                        </div>
                        <span
                          className={`w-5 h-5 rounded-md flex items-center justify-center shrink-0 border ${
                            picked
                              ? 'bg-[#0F4C42] border-[#0F4C42] text-white'
                              : 'border-[#C9BFA9] bg-white'
                          }`}
                        >
                          {picked && <Check className="w-3.5 h-3.5" />}
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1.5 text-[11px] text-[#51615C]">
                        <Badge className="bg-[#FAF7F2] border border-[#E6DFD2] text-[#43524D]">
                          Bab {q.topic_sequence}: {q.topic_title}
                        </Badge>
                        <Badge className="bg-[#EFEAE0] text-[#43524D]">{q.difficulty}</Badge>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            <div className="p-4 border-t border-[#EFEAE0] flex items-center justify-between bg-white">
              <span className="text-xs font-semibold text-[#51615C] tabular-nums">
                {selectedBankIds.length} soal terpilih
              </span>
              <div className="flex gap-2">
                <Button variant="secondary" size="sm" onClick={() => setShowBankModal(false)}>
                  Tutup
                </Button>
                <Button
                  size="sm"
                  disabled={selectedBankIds.length === 0 || attaching}
                  onClick={handleAttachSelectedBank}
                >
                  {attaching ? 'Menambahkan...' : `Tambahkan ${selectedBankIds.length} Soal`}
                </Button>
              </div>
            </div>
          </Card>
        </div>
      )}

      {/* ===================================================================== */}
      {/* STUDENT REPORT CARD & PRINT MODAL (FOR PARENTS)                       */}
      {/* ===================================================================== */}
      {(reportModalData || loadingReport) && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-y-auto bg-[#1A2421]/45 backdrop-blur-xs print:static print:bg-white print:p-0">
          <div className="relative w-full max-w-4xl max-h-[92vh] overflow-y-auto bg-[#FAF7F2] rounded-2xl p-4 sm:p-6 space-y-5 shadow-2xl print:max-h-none print:shadow-none print:bg-white print:p-0">
            <div className="flex items-center justify-between print:hidden">
              <div className="font-display font-bold text-base text-[#1A2421]">
                Kartu Hasil Ujian & Analisis Jawaban Siswa
              </div>
              <Button variant="secondary" size="sm" onClick={() => setReportModalData(null)}>
                <X className="w-4 h-4" /> Tutup
              </Button>
            </div>

            {loadingReport ? (
              <Skeleton className="h-80 w-full" />
            ) : (
              reportModalData && (
                <>
                  <ExamReportCard report={reportModalData} />

                  {/* Editable Teacher Note for Parent Report */}
                  <Card className="p-5 space-y-3 print:hidden">
                    <div className="font-display font-bold text-sm text-[#1A2421]">
                      Tulis / Edit Catatan Guru untuk Orang Tua (Ikut Tercetak di PDF)
                    </div>
                    <Textarea
                      rows={2}
                      placeholder="Contoh: Ananda sudah sangat baik di Bab 1, namun perlu latihan tambahan pada Bab 2 sebelum ulangan sekolah."
                      value={noteInput}
                      onChange={(e) => setNoteInput(e.target.value)}
                    />
                    <div className="flex justify-end">
                      <Button
                        size="sm"
                        disabled={savingNote}
                        onClick={async () => {
                          setSavingNote(true);
                          await handleStudentAction(
                            reportModalData.student.id,
                            { action: 'save_note', teacher_note: noteInput },
                            'Catatan guru tersimpan ke rapor siswa!'
                          );
                          setSavingNote(false);
                        }}
                      >
                        {savingNote ? 'Menyimpan...' : 'Simpan Catatan ke Rapor'}
                      </Button>
                    </div>
                  </Card>

                  {/* Detailed Per-Question Answer Sheet */}
                  {Array.isArray(reportModalData.review) && (
                    <div className="space-y-2.5 print:hidden">
                      <h3 className="font-display font-bold text-sm text-[#1A2421]">
                        Lembar Jawaban Detail ({reportModalData.review.length} soal)
                      </h3>
                      {reportModalData.review.map((item, idx) => (
                        <Card key={item.question_id} className="p-4 space-y-2">
                          <div className="flex items-start justify-between gap-2">
                            <div className="text-xs sm:text-sm font-semibold text-[#1A2421]">
                              {idx + 1}. {item.question_text}
                            </div>
                            {item.is_correct ? (
                              <Badge className="bg-[#ECF6F0] text-[#175234] shrink-0">
                                <CheckCircle2 className="w-3.5 h-3.5" /> Benar
                              </Badge>
                            ) : (
                              <Badge className="bg-[#FDF2F2] text-[#9E2F2F] shrink-0">
                                <XCircle className="w-3.5 h-3.5" /> Salah
                              </Badge>
                            )}
                          </div>
                          <div className="flex flex-wrap gap-3 text-xs">
                            <span className="text-[#51615C]">
                              Jawaban siswa:{' '}
                              <strong className="text-[#1A2421]">
                                {item.selected_option_label
                                  ? `${item.selected_option_label}. ${item.selected_option_text}`
                                  : 'Kosong'}
                              </strong>
                            </span>
                            <span className="text-[#175234]">
                              Kunci:{' '}
                              <strong>
                                {item.correct_option_label}. {item.correct_option_text}
                              </strong>
                            </span>
                          </div>
                        </Card>
                      ))}
                    </div>
                  )}
                </>
              )
            )}
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* MAIN VIEW: EXAM DETAIL WORKSPACE OR EXAM LIST                         */}
      {/* ===================================================================== */}
      {selectedExamId ? (
        <div className="space-y-5 print:hidden">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setSelectedExamId(null);
                setExamDetail(null);
                setExamResults(null);
              }}
            >
              <ArrowLeft className="w-4 h-4" /> Kembali ke Daftar Ujian
            </Button>

            {examDetail?.exam && (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() =>
                    quickToggleExam(
                      examDetail.exam.id,
                      { show_discussion: !examDetail.exam.show_discussion },
                      examDetail.exam.show_discussion
                        ? 'Pembahasan ujian dikunci kembali.'
                        : 'Pembahasan & kunci jawaban dibuka bagi siswa yang selesai!'
                    )
                  }
                >
                  {examDetail.exam.show_discussion ? (
                    <>
                      <Unlock className="w-3.5 h-3.5 text-[#1D7A52]" /> Pembahasan Terbuka
                    </>
                  ) : (
                    <>
                      <Lock className="w-3.5 h-3.5 text-[#D96B27]" /> Buka Pembahasan
                    </>
                  )}
                </Button>
                <Button
                  variant={examDetail.exam.status === 'published' ? 'secondary' : 'emerald'}
                  size="sm"
                  onClick={() =>
                    quickToggleExam(
                      examDetail.exam.id,
                      { status: examDetail.exam.status === 'published' ? 'draft' : 'published' },
                      examDetail.exam.status === 'published'
                        ? 'Ujian dipindahkan ke Draf.'
                        : 'Ujian diterbitkan & tampil ke siswa!'
                    )
                  }
                >
                  {examDetail.exam.status === 'published' ? 'Jadikan Draf' : 'Terbitkan Ujian'}
                </Button>
                <Button variant="secondary" size="sm" onClick={() => openEditModal(examDetail)}>
                  <Pencil className="w-3.5 h-3.5" /> Pengaturan
                </Button>
              </div>
            )}
          </div>

          {loadingDetail || !examDetail ? (
            <Skeleton className="h-72 w-full" />
          ) : (
            <>
              {/* Exam Header Card */}
              <Card className="p-5 sm:p-6 space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="space-y-1">
                    <div className="text-xs font-semibold text-[#0F4C42]">
                      {examDetail.exam.subject_name} · {examDetail.exam.grade_name} ·{' '}
                      {formatExamType(examDetail.exam.activity_type)}
                    </div>
                    <h1 className="font-display text-2xl font-bold text-[#1A2421]">
                      {examDetail.exam.title}
                    </h1>
                    <div className="flex flex-wrap items-center gap-3 text-xs text-[#51615C] tabular-nums pt-1">
                      <span>{examDetail.questions.length} soal PG</span>
                      <span>· {examDetail.exam.time_limit_minutes} menit</span>
                      <span>· KKM {examDetail.exam.passing_score}</span>
                      <span>· Maks. {examDetail.exam.max_attempts || 1}x</span>
                      {examDetail.exam.access_pin && (
                        <button
                          type="button"
                          onClick={() => {
                            navigator.clipboard?.writeText(examDetail.exam.access_pin);
                            notify(`PIN ${examDetail.exam.access_pin} disalin!`);
                          }}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#FDF0E6] text-[#B35318] font-mono font-bold cursor-pointer"
                        >
                          <KeyRound className="w-3 h-3" /> PIN: {examDetail.exam.access_pin}
                          <Copy className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="inline-flex rounded-xl bg-[#F3EDE2] p-1 gap-1">
                    <button
                      type="button"
                      onClick={() => setDetailTab('questions')}
                      className={`px-3.5 py-2 rounded-lg text-xs font-semibold transition cursor-pointer flex items-center gap-1.5 ${
                        detailTab === 'questions' ? 'bg-[#0F4C42] text-white' : 'text-[#43524D]'
                      }`}
                    >
                      <ClipboardCheck className="w-3.5 h-3.5" />
                      Kelola Soal ({examDetail.questions.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setDetailTab('results')}
                      className={`px-3.5 py-2 rounded-lg text-xs font-semibold transition cursor-pointer flex items-center gap-1.5 ${
                        detailTab === 'results' ? 'bg-[#0F4C42] text-white' : 'text-[#43524D]'
                      }`}
                    >
                      <BarChart3 className="w-3.5 h-3.5" />
                      Hasil & Analisis ({examResults?.attempts?.length || 0})
                    </button>
                  </div>
                </div>

                {examDetail.topics?.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 pt-2 border-t border-[#EFEAE0]">
                    {examDetail.topics.map((t) => (
                      <span
                        key={t.id}
                        className="text-xs px-2.5 py-1 rounded-lg bg-[#FAF7F2] border border-[#E6DFD2] text-[#35443F]"
                      >
                        Bab {t.sequence_number}: {t.title}
                      </span>
                    ))}
                  </div>
                )}
              </Card>

              {/* DETAIL TAB 1: QUESTION ASSEMBLY */}
              {detailTab === 'questions' && (
                <div className="space-y-4">
                  {/* Hybrid Question Assembly Toolbar */}
                  <Card className="p-4 sm:p-5 bg-[#FAF7F2] space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="font-display font-bold text-sm text-[#1A2421]">
                        Tambah Soal ke Paket Ujian
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <div className="flex items-center gap-1.5 bg-white p-1 rounded-xl border border-[#DDD5C7]">
                          <Select
                            value={autoPickCount}
                            onChange={(e) => setAutoPickCount(e.target.value)}
                            className="w-24 py-1 text-xs border-0"
                          >
                            <option value="5">5 soal</option>
                            <option value="10">10 soal</option>
                            <option value="15">15 soal</option>
                            <option value="20">20 soal</option>
                          </Select>
                          <Select
                            value={autoPickDiff}
                            onChange={(e) => setAutoPickDiff(e.target.value)}
                            className="w-28 py-1 text-xs border-0"
                          >
                            <option value="">Semua Level</option>
                            <option value="basic">Dasar</option>
                            <option value="intermediate">Menengah</option>
                            <option value="advanced">Lanjutan</option>
                          </Select>
                          <Button size="sm" disabled={attaching} onClick={handleAutoPickMore}>
                            <Shuffle className="w-3.5 h-3.5" /> Tarik Acak
                          </Button>
                        </div>

                        <Button variant="secondary" size="sm" onClick={() => openBankPicker()}>
                          <BookOpen className="w-3.5 h-3.5" /> Pilih Manual Bank Soal
                        </Button>

                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => setShowNewQForm((v) => !v)}
                        >
                          <Plus className="w-3.5 h-3.5" /> Tulis Soal Baru
                        </Button>

                        <Button
                          variant="emerald"
                          size="sm"
                          disabled={generatingAi}
                          onClick={handleGenerateAiQuestions}
                        >
                          <Sparkles className="w-3.5 h-3.5" />
                          {generatingAi ? 'Membuat AI...' : `Generate ${aiCount} Soal AI`}
                        </Button>

                        <button
                          type="button"
                          onClick={() => setShowKeyBox((v) => !v)}
                          title="Pengaturan Gemini API Key & Jumlah Soal AI"
                          className={`p-2 rounded-xl border cursor-pointer ${
                            geminiKey.trim()
                              ? 'bg-[#ECF6F0] border-[#C6E3D2] text-[#175234]'
                              : 'bg-white border-[#DDD5C7] text-[#51615C]'
                          }`}
                        >
                          <KeyRound className="w-4 h-4" />
                        </button>
                      </div>
                    </div>

                    {showKeyBox && (
                      <div className="p-3.5 rounded-xl bg-white border border-[#C6DFD7] grid sm:grid-cols-12 gap-3 items-end">
                        <div className="sm:col-span-7">
                          <label className="block text-xs font-bold text-[#0F4C42] mb-1">
                            Gemini API Key Gratis (aistudio.google.com/apikey)
                          </label>
                          <Input
                            type="password"
                            placeholder="AIzaSy..."
                            value={geminiKey}
                            onChange={(e) => {
                              setGeminiKey(e.target.value);
                              if (e.target.value.trim()) localStorage.setItem('modul_les_gemini_key', e.target.value.trim());
                            }}
                          />
                        </div>
                        <div className="sm:col-span-3">
                          <label className="block text-xs font-bold text-[#0F4C42] mb-1">Jumlah Soal AI</label>
                          <Select value={aiCount} onChange={(e) => setAiCount(e.target.value)}>
                            <option value="3">3 soal</option>
                            <option value="5">5 soal</option>
                            <option value="8">8 soal</option>
                            <option value="10">10 soal</option>
                          </Select>
                        </div>
                        <div className="sm:col-span-2">
                          <Button variant="secondary" size="sm" className="w-full" onClick={() => setShowKeyBox(false)}>
                            Simpan
                          </Button>
                        </div>
                      </div>
                    )}

                    {/* Inline Manual New Question Form */}
                    {showNewQForm && (
                      <form
                        onSubmit={handleCreateNewQuestion}
                        className="p-4 rounded-xl bg-white border border-[#DDD5C7] space-y-3"
                      >
                        <div className="flex items-center justify-between">
                          <div className="font-display font-bold text-sm text-[#1A2421]">
                            Tulis Soal Pilihan Ganda Khusus Ujian
                          </div>
                          <Button type="button" variant="ghost" size="sm" onClick={() => setShowNewQForm(false)}>
                            Tutup
                          </Button>
                        </div>
                        <div className="grid sm:grid-cols-2 gap-3">
                          <Select
                            value={newQForm.topic_id}
                            onChange={(e) => setNewQForm({ ...newQForm, topic_id: e.target.value })}
                          >
                            {(examDetail.topics || []).map((t) => (
                              <option key={t.id} value={t.id}>
                                Bab {t.sequence_number}: {t.title}
                              </option>
                            ))}
                          </Select>
                          <Select
                            value={newQForm.difficulty}
                            onChange={(e) => setNewQForm({ ...newQForm, difficulty: e.target.value })}
                          >
                            <option value="basic">Tingkat: Dasar</option>
                            <option value="intermediate">Tingkat: Menengah</option>
                            <option value="advanced">Tingkat: Lanjutan</option>
                          </Select>
                        </div>
                        <Textarea
                          required
                          rows={2}
                          placeholder="Tulis pertanyaan ujian..."
                          value={newQForm.question_text}
                          onChange={(e) => setNewQForm({ ...newQForm, question_text: e.target.value })}
                        />
                        <div className="grid sm:grid-cols-2 gap-2.5">
                          <Input required placeholder="Pilihan A" value={newQForm.optA} onChange={(e) => setNewQForm({ ...newQForm, optA: e.target.value })} />
                          <Input required placeholder="Pilihan B" value={newQForm.optB} onChange={(e) => setNewQForm({ ...newQForm, optB: e.target.value })} />
                          <Input required placeholder="Pilihan C" value={newQForm.optC} onChange={(e) => setNewQForm({ ...newQForm, optC: e.target.value })} />
                          <Input required placeholder="Pilihan D" value={newQForm.optD} onChange={(e) => setNewQForm({ ...newQForm, optD: e.target.value })} />
                        </div>
                        <div className="grid sm:grid-cols-3 gap-3">
                          <Select value={newQForm.correct} onChange={(e) => setNewQForm({ ...newQForm, correct: e.target.value })}>
                            <option value="A">Kunci Benar: A</option>
                            <option value="B">Kunci Benar: B</option>
                            <option value="C">Kunci Benar: C</option>
                            <option value="D">Kunci Benar: D</option>
                          </Select>
                          <Input
                            required
                            className="sm:col-span-2"
                            placeholder="Pembahasan singkat..."
                            value={newQForm.explanation}
                            onChange={(e) => setNewQForm({ ...newQForm, explanation: e.target.value })}
                          />
                        </div>
                        <div className="flex justify-end">
                          <Button type="submit" size="sm">Simpan ke Ujian</Button>
                        </div>
                      </form>
                    )}
                  </Card>

                  {/* Exam Questions List */}
                  {examDetail.questions.length === 0 ? (
                    <Card className="p-10 text-center space-y-2">
                      <ClipboardCheck className="w-9 h-9 text-[#C4BCAE] mx-auto" />
                      <div className="font-display font-bold text-[#1A2421]">
                        Paket ujian ini belum memiliki soal
                      </div>
                      <p className="text-xs text-[#64736E]">
                        Gunakan tombol <strong>Tarik Acak</strong>, <strong>Pilih Manual Bank Soal</strong>, <strong>Tulis Soal Baru</strong>, atau <strong>Generate AI</strong> di atas.
                      </p>
                    </Card>
                  ) : (
                    <div className="space-y-3">
                      {examDetail.questions.map((q, idx) => (
                        <Card key={q.id} className="p-4 sm:p-5 space-y-2.5">
                          <div className="flex items-start justify-between gap-3">
                            <div className="space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                                <span className="font-bold text-[#0F4C42] tabular-nums">No. {idx + 1}</span>
                                {q.topic_title && (
                                  <Badge className="bg-[#FAF7F2] border border-[#E6DFD2] text-[#43524D]">
                                    Bab {q.topic_sequence}: {q.topic_title}
                                  </Badge>
                                )}
                                <Badge className="bg-[#EFEAE0] text-[#43524D]">{q.difficulty}</Badge>
                              </div>
                              <div className="font-semibold text-sm text-[#1A2421] leading-relaxed">
                                {q.question_text}
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => handleRemoveQuestion(q.id)}
                              title="Keluarkan dari ujian"
                              className="p-1.5 rounded-lg border border-[#ECCACA] text-[#9E2F2F] hover:bg-[#FDF2F2] shrink-0 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>

                          <div className="grid sm:grid-cols-2 gap-1.5 text-xs">
                            {(q.options || []).map((o) => (
                              <div
                                key={o.id}
                                className={`px-3 py-2 rounded-lg border ${
                                  o.is_correct
                                    ? 'bg-[#ECF6F0] border-[#C6E3D2] text-[#14452B] font-semibold'
                                    : 'bg-[#FAF7F2] border-[#EFEAE0] text-[#51615C]'
                                }`}
                              >
                                <span className="font-bold mr-1.5">{o.option_label}.</span>
                                {o.option_text}
                              </div>
                            ))}
                          </div>
                        </Card>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* DETAIL TAB 2: RESULTS, PER-CHAPTER ANALYTICS, PARENT REPORT & REMEDIAL */}
              {detailTab === 'results' && examResults && (
                <div className="space-y-5">
                  {/* Class Summary KPIs */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    {[
                      { label: 'Peserta Mengumpulkan', value: examResults.summary.participant_count, accent: 'text-[#1A2421]' },
                      { label: 'Rata-Rata Nilai', value: examResults.summary.avg_percentage, accent: 'text-[#0F4C42]' },
                      {
                        label: 'Tertinggi / Terendah',
                        value: `${examResults.summary.highest_percentage} / ${examResults.summary.lowest_percentage}`,
                        accent: 'text-[#1A2421]',
                      },
                      {
                        label: 'Tuntas KKM',
                        value: `${examResults.summary.pass_count} / ${examResults.summary.total_attempts}`,
                        accent: 'text-[#D96B27]',
                      },
                    ].map((s) => (
                      <Card key={s.label} className="p-4">
                        <div className="text-xs text-[#76857F] font-medium">{s.label}</div>
                        <div className={`font-display text-2xl font-bold mt-1 tabular-nums ${s.accent}`}>
                          {s.value}
                        </div>
                      </Card>
                    ))}
                  </div>

                  {/* Class-Wide Per-Chapter Mastery */}
                  {examResults.summary.chapter_summary?.length > 0 && (
                    <Card className="p-5 space-y-3">
                      <h2 className="font-display font-bold text-base text-[#1A2421]">
                        Analisis Penguasaan Kelas per Bab
                      </h2>
                      <div className="grid sm:grid-cols-2 gap-3">
                        {examResults.summary.chapter_summary.map((ch) => (
                          <div
                            key={ch.topic_id}
                            className="p-3.5 rounded-xl bg-[#FAF7F2] border border-[#E6DFD2] space-y-2"
                          >
                            <div className="flex items-center justify-between gap-2 text-xs">
                              <span className="font-semibold text-[#1A2421] truncate">
                                Bab {ch.sequence_number}: {ch.topic_title}
                              </span>
                              <span className="font-bold tabular-nums text-[#0F4C42] shrink-0">
                                {ch.percentage}% ({ch.correct}/{ch.total})
                              </span>
                            </div>
                            <div className="h-2 rounded-full bg-[#EAE3D6] overflow-hidden">
                              <div
                                className={`h-full rounded-full ${
                                  ch.percentage >= 80
                                    ? 'bg-[#1D7A52]'
                                    : ch.percentage >= 60
                                    ? 'bg-[#D96B27]'
                                    : 'bg-[#B93838]'
                                }`}
                                style={{ width: `${Math.max(4, ch.percentage)}%` }}
                              />
                            </div>
                          </div>
                        ))}
                      </div>
                    </Card>
                  )}

                  {/* Student Results Table */}
                  <Card className="overflow-hidden">
                    <div className="p-5 border-b border-[#EFEAE0]">
                      <h2 className="font-display font-bold text-base text-[#1A2421]">
                        Rekap Nilai & Remedial per Siswa
                      </h2>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-sm text-left tabular-nums">
                        <thead className="bg-[#F3EDE2] text-xs text-[#51615C] uppercase tracking-wider">
                          <tr>
                            <th className="px-4 py-3">Siswa</th>
                            <th className="px-4 py-3">Ke-</th>
                            <th className="px-4 py-3">Durasi</th>
                            <th className="px-4 py-3">Nilai</th>
                            <th className="px-4 py-3">Bab Perlu Penguatan</th>
                            <th className="px-4 py-3 text-right">Aksi</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#EFEAE0]">
                          {examResults.attempts.length === 0 ? (
                            <tr>
                              <td colSpan={6} className="px-5 py-10 text-center text-xs text-[#76857F]">
                                Belum ada siswa yang mengumpulkan ujian ini.
                              </td>
                            </tr>
                          ) : (
                            examResults.attempts.map((a) => (
                              <tr key={a.id} className="hover:bg-[#FAF7F2]">
                                <td className="px-4 py-3.5">
                                  <div className="font-semibold text-[#1A2421]">{a.student_name}</div>
                                  <div className="text-[11px] text-[#76857F]">
                                    {a.school_name || a.student_code || '-'} · {formatDateTimeId(a.submitted_at)}
                                  </div>
                                </td>
                                <td className="px-4 py-3.5 text-xs text-[#51615C]">
                                  #{a.attempt_number}
                                  {a.extra_attempts > 0 && (
                                    <div className="text-[10px] text-[#0F4C42] font-semibold">
                                      +{a.extra_attempts} remedial
                                    </div>
                                  )}
                                </td>
                                <td className="px-4 py-3.5 text-xs text-[#51615C]">
                                  {formatDurationText(a.duration_seconds)}
                                </td>
                                <td className="px-4 py-3.5">
                                  <Badge
                                    className={
                                      a.passed
                                        ? 'bg-[#ECF6F0] text-[#175234]'
                                        : 'bg-[#FDF0E6] text-[#B35318]'
                                    }
                                  >
                                    {a.percentage} · {a.passed ? 'Tuntas' : 'Remedial'}
                                  </Badge>
                                </td>
                                <td className="px-4 py-3.5 text-xs text-[#51615C]">
                                  {a.weakest_chapter ? (
                                    <span>
                                      Bab {a.weakest_chapter.sequence_number} ({a.weakest_chapter.percentage}%)
                                    </span>
                                  ) : (
                                    '-'
                                  )}
                                </td>
                                <td className="px-4 py-3.5">
                                  <div className="flex justify-end flex-wrap gap-1.5">
                                    <Button
                                      size="sm"
                                      variant="primary"
                                      onClick={() => openStudentReportModal(a.id)}
                                    >
                                      <Eye className="w-3.5 h-3.5" /> Rapor & PDF
                                    </Button>
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      onClick={() =>
                                        handleStudentAction(
                                          a.student_profile_id,
                                          { action: 'grant_remedial' },
                                          `+1 kesempatan remedial diberikan untuk ${a.student_name}!`
                                        )
                                      }
                                    >
                                      <RotateCcw className="w-3.5 h-3.5" /> +1 Remedial
                                    </Button>
                                    <button
                                      type="button"
                                      title="Hapus percobaan ini (reset teknis)"
                                      onClick={() => {
                                        if (window.confirm(`Hapus hasil percobaan ke-${a.attempt_number} milik ${a.student_name}?`)) {
                                          handleStudentAction(
                                            a.student_profile_id,
                                            { action: 'reset_attempt', attempt_id: a.id },
                                            'Percobaan berhasil direset.'
                                          );
                                        }
                                      }}
                                      className="p-1.5 rounded-lg border border-[#ECCACA] text-[#9E2F2F] hover:bg-[#FDF2F2] cursor-pointer"
                                    >
                                      <Trash2 className="w-3.5 h-3.5" />
                                    </button>
                                  </div>
                                </td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>
                  </Card>
                </div>
              )}
            </>
          )}
        </div>
      ) : (
        /* ===================================================================== */
        /* EXAM DIRECTORY LIST                                                   */
        /* ===================================================================== */
        <div className="space-y-5 print:hidden">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h1 className="font-display text-2xl sm:text-[26px] font-bold text-[#1A2421] tracking-tight">
                Manajemen Ujian
              </h1>
              <p className="text-xs sm:text-sm text-[#51615C] mt-0.5">
                Susun Ujian Per Bab, PTS, atau PAS dari 4.783 Bank Soal maupun soal baru, atur PIN & jadwal, serta cetak rapor penguasaan bab.
              </p>
            </div>
            <Button onClick={openCreateModal}>
              <Plus className="w-4 h-4" /> Buat Paket Ujian Baru
            </Button>
          </div>

          {/* Filter Bar */}
          <Card className="p-3 flex flex-col md:flex-row md:items-center gap-3">
            <div className="w-full md:w-44 shrink-0">
              <Select
                value={filterGrade}
                className="py-2 font-semibold"
                onChange={(e) => {
                  setFilterGrade(e.target.value);
                  setFilterMapping('all');
                }}
              >
                <option value="all">Semua Kelas (1–9)</option>
                {(overview?.grades || []).map((g) => (
                  <option key={g.id} value={g.grade_number}>
                    {g.name}
                  </option>
                ))}
              </Select>
            </div>

            {filterGrade !== 'all' && (
              <>
                <div className="h-6 w-px bg-[#E6DFD2] hidden md:block" />
                <div className="flex flex-wrap gap-1.5 flex-1">
                  <button
                    type="button"
                    onClick={() => setFilterMapping('all')}
                    className={`px-3 py-1.5 rounded-xl text-xs font-semibold border cursor-pointer ${
                      filterMapping === 'all'
                        ? 'bg-[#0F4C42] text-white border-[#0F4C42]'
                        : 'bg-white text-[#35443F] border-[#DDD5C7]'
                    }`}
                  >
                    Semua Mapel
                  </button>
                  {mappingsByFilterGrade.map((m) => {
                    const theme = getSubjectTheme(m.subject_code);
                    const SubjectIcon = theme.icon;
                    const active = filterMapping === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => setFilterMapping(m.id)}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border cursor-pointer ${
                          active
                            ? 'bg-[#0F4C42] text-white border-[#0F4C42]'
                            : 'bg-white text-[#35443F] border-[#DDD5C7] hover:bg-[#FAF7F2]'
                        }`}
                      >
                        <SubjectIcon className={`w-3.5 h-3.5 ${active ? 'text-[#F6C49D]' : theme.accent}`} />
                        <span>{m.subject_name}</span>
                      </button>
                    );
                  })}
                </div>
              </>
            )}
          </Card>

          {loading ? (
            <div className="grid md:grid-cols-2 gap-4">
              <Skeleton className="h-48" />
              <Skeleton className="h-48" />
            </div>
          ) : filteredExams.length === 0 ? (
            <Card className="p-10 text-center space-y-3">
              <FileCheck2 className="w-10 h-10 text-[#C1B8A8] mx-auto" />
              <div className="font-display font-bold text-base text-[#1A2421]">
                Belum ada paket ujian
              </div>
              <p className="text-xs text-[#64736E] max-w-md mx-auto leading-relaxed">
                Buat Ujian Bab, PTS, atau PAS pertama Anda — soal bisa langsung ditarik otomatis dari 4.783 Bank Soal yang sudah tersedia.
              </p>
              <div className="pt-1">
                <Button onClick={openCreateModal}>
                  <Plus className="w-4 h-4" /> Buat Paket Ujian Pertama
                </Button>
              </div>
            </Card>
          ) : (
            <div className="grid md:grid-cols-2 gap-4">
              {filteredExams.map((ex) => {
                const theme = getSubjectTheme(ex.subject_code);
                const SubjectIcon = theme.icon;
                return (
                  <Card key={ex.id} className="p-5 flex flex-col justify-between gap-4">
                    <div className="space-y-3">
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-center gap-3 min-w-0">
                          <div className={`w-10 h-10 rounded-xl ${theme.iconBg} flex items-center justify-center shrink-0`}>
                            <SubjectIcon className="w-5 h-5" />
                          </div>
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-[#5E6D68]">
                              {ex.subject_name} · {ex.grade_name} · {formatExamType(ex.activity_type)}
                            </div>
                            <h2 className="font-display font-bold text-base text-[#1A2421] truncate">
                              {ex.title}
                            </h2>
                          </div>
                        </div>
                        <Badge
                          className={
                            ex.status === 'published'
                              ? 'bg-[#ECF6F0] text-[#175234] shrink-0'
                              : 'bg-[#EFEAE0] text-[#51615C] shrink-0'
                          }
                        >
                          {ex.status === 'published' ? 'Diterbitkan' : 'Draf'}
                        </Badge>
                      </div>

                      {ex.topics?.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {ex.topics.slice(0, 3).map((t) => (
                            <span
                              key={t.id}
                              className="text-[11px] px-2 py-0.5 rounded-md bg-[#FAF7F2] border border-[#E6DFD2] text-[#43524D]"
                            >
                              Bab {t.sequence_number}: {t.title}
                            </span>
                          ))}
                          {ex.topics.length > 3 && (
                            <span className="text-[11px] px-2 py-0.5 rounded-md bg-[#F3EDE2] text-[#51615C]">
                              +{ex.topics.length - 3} bab
                            </span>
                          )}
                        </div>
                      )}

                      <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1.5 text-xs text-[#51615C] tabular-nums">
                        <span>{ex.question_count} soal</span>
                        <span className="inline-flex items-center gap-1">
                          <Clock className="w-3.5 h-3.5 text-[#76857F]" /> {ex.time_limit_minutes} mnt
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <Users className="w-3.5 h-3.5 text-[#76857F]" /> {ex.participant_count} selesai
                        </span>
                        {ex.avg_percentage !== null && ex.avg_percentage !== undefined && (
                          <span className="font-semibold text-[#0F4C42]">
                            Rata-rata {ex.avg_percentage}
                          </span>
                        )}
                        {ex.access_pin && (
                          <span className="font-mono font-bold text-[#B35318]">PIN: {ex.access_pin}</span>
                        )}
                      </div>
                    </div>

                    <div className="pt-3 border-t border-[#EFEAE0] flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap gap-1.5">
                        <Button
                          size="sm"
                          variant="primary"
                          onClick={() => loadExamDetail(ex.id, 'questions')}
                        >
                          Kelola Soal
                        </Button>
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => loadExamDetail(ex.id, 'results')}
                        >
                          <BarChart3 className="w-3.5 h-3.5" /> Hasil ({ex.participant_count})
                        </Button>
                      </div>

                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          title={ex.show_discussion ? 'Kunci Pembahasan' : 'Buka Pembahasan'}
                          onClick={() =>
                            quickToggleExam(
                              ex.id,
                              { show_discussion: !ex.show_discussion },
                              ex.show_discussion
                                ? 'Pembahasan dikunci.'
                                : 'Pembahasan dibuka untuk siswa!'
                            )
                          }
                          className={`p-1.5 rounded-lg border cursor-pointer ${
                            ex.show_discussion
                              ? 'bg-[#ECF6F0] border-[#C6E3D2] text-[#175234]'
                              : 'bg-white border-[#DDD5C7] text-[#76857F] hover:text-[#1A2421]'
                          }`}
                        >
                          {ex.show_discussion ? <Unlock className="w-3.5 h-3.5" /> : <Lock className="w-3.5 h-3.5" />}
                        </button>
                        <button
                          type="button"
                          title="Arsipkan ujian"
                          onClick={() => {
                            if (window.confirm(`Arsipkan paket ujian "${ex.title}"?`)) {
                              quickToggleExam(ex.id, { status: 'archived' }, 'Ujian diarsipkan.');
                            }
                          }}
                          className="p-1.5 rounded-lg border border-[#ECCACA] text-[#9E2F2F] hover:bg-[#FDF2F2] cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
