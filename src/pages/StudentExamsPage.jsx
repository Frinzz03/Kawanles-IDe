import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Calendar,
  CheckCircle2,
  Clock,
  FileCheck2,
  KeyRound,
  PlayCircle,
  RotateCcw,
} from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { Badge, Button, Card, Skeleton } from '@/components/ui';
import { getSubjectTheme } from '@/lib/subjectStyles';
import { formatDateTimeId, formatExamType } from '@/components/ExamReportCard';

export default function StudentExamsPage() {
  const navigate = useNavigate();
  const [exams, setExams] = useState([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState('all');
  const [error, setError] = useState('');

  useEffect(() => {
    setLoading(true);
    apiFetch('/student/exams')
      .then((d) => setExams(d.exams || []))
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }, []);

  const filtered = useMemo(() => {
    return exams.filter((ex) => {
      const canTake = Boolean(ex.active_attempt) || (ex.schedule_status === 'open' && ex.used_attempts < ex.allowed_attempts);
      const isDone = !ex.active_attempt && ex.used_attempts > 0;
      if (filter === 'active') return canTake;
      if (filter === 'done') return isDone;
      return true;
    });
  }, [exams, filter]);

  const activeCount = exams.filter(
    (ex) => Boolean(ex.active_attempt) || (ex.schedule_status === 'open' && ex.used_attempts < ex.allowed_attempts)
  ).length;
  const doneCount = exams.filter((ex) => !ex.active_attempt && ex.used_attempts > 0).length;

  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 py-6 sm:py-8 space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-extrabold text-[#1A2421] tracking-tight">
            Ruang Ujian
          </h1>
          <p className="text-sm text-[#51615C] mt-1">
            Kerjakan ujian per bab, PTS, maupun PAS dengan batas waktu resmi dan rekap penguasaan per bab.
          </p>
        </div>

        <div className="inline-flex rounded-xl bg-[#EFEAE0] p-1 gap-1">
          {[
            { id: 'all', label: `Semua (${exams.length})` },
            { id: 'active', label: `Tersedia (${activeCount})` },
            { id: 'done', label: `Selesai (${doneCount})` },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setFilter(t.id)}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer tabular-nums ${
                filter === t.id
                  ? 'bg-[#0F4C42] text-white'
                  : 'text-[#43524D] hover:text-[#1A2421]'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="rounded-xl bg-[#FDF2F2] border border-[#F0D0D0] text-[#9E2F2F] px-4 py-3 text-sm">
          {error}
        </div>
      )}

      {loading ? (
        <div className="grid md:grid-cols-2 gap-4">
          <Skeleton className="h-52" />
          <Skeleton className="h-52" />
        </div>
      ) : filtered.length === 0 ? (
        <Card className="p-10 text-center space-y-2.5">
          <FileCheck2 className="w-10 h-10 text-[#C1B8A8] mx-auto" />
          <div className="font-display font-bold text-base text-[#1A2421]">
            {filter === 'all' ? 'Belum ada ujian yang dibuka guru' : 'Tidak ada ujian di kategori ini'}
          </div>
          <p className="text-xs text-[#64736E] max-w-md mx-auto leading-relaxed">
            Saat guru les menerbitkan Ujian Bab, PTS, atau PAS untuk kelas Anda, paket ujiannya akan langsung muncul di sini.
          </p>
        </Card>
      ) : (
        <div className="grid md:grid-cols-2 gap-4">
          {filtered.map((ex) => {
            const theme = getSubjectTheme(ex.subject_code);
            const SubjectIcon = theme.icon;
            const hasActive = Boolean(ex.active_attempt);
            const hasRemaining = ex.used_attempts < ex.allowed_attempts;
            const isRemedial = ex.used_attempts > 0 && hasRemaining && ex.schedule_status === 'open';

            let statusBadge = { label: 'Tersedia', cls: 'bg-[#E6F2EF] text-[#0F4C42]' };
            if (hasActive) {
              statusBadge = { label: 'Sedang Dikerjakan', cls: 'bg-[#FDF0E6] text-[#B35318]' };
            } else if (isRemedial) {
              statusBadge = { label: 'Remedial Tersedia', cls: 'bg-[#FDF0E6] text-[#B35318]' };
            } else if (ex.used_attempts >= ex.allowed_attempts) {
              statusBadge = { label: 'Selesai', cls: 'bg-[#ECF6F0] text-[#175234]' };
            } else if (ex.schedule_status === 'upcoming') {
              statusBadge = { label: 'Belum Dibuka', cls: 'bg-[#EFEAE0] text-[#51615C]' };
            } else if (ex.schedule_status === 'closed') {
              statusBadge = { label: 'Jadwal Berakhir', cls: 'bg-[#FDF2F2] text-[#9E2F2F]' };
            }

            return (
              <Card key={ex.id} className="p-5 sm:p-6 flex flex-col justify-between gap-4">
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className={`w-10 h-10 rounded-xl ${theme.iconBg} flex items-center justify-center shrink-0`}>
                        <SubjectIcon className="w-5 h-5" />
                      </div>
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-[#5E6D68]">
                          {ex.subject_name} · {ex.grade_name} · {formatExamType(ex.activity_type)}
                        </div>
                        <h2 className="font-display font-bold text-base sm:text-lg text-[#1A2421] leading-snug truncate">
                          {ex.title}
                        </h2>
                      </div>
                    </div>
                    <Badge className={`${statusBadge.cls} shrink-0`}>{statusBadge.label}</Badge>
                  </div>

                  {ex.topics?.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {ex.topics.slice(0, 4).map((t) => (
                        <span
                          key={t.id}
                          className="text-[11px] px-2 py-0.5 rounded-md bg-[#FAF7F2] border border-[#E6DFD2] text-[#43524D]"
                        >
                          Bab {t.sequence_number}: {t.title}
                        </span>
                      ))}
                      {ex.topics.length > 4 && (
                        <span className="text-[11px] px-2 py-0.5 rounded-md bg-[#F3EDE2] text-[#51615C]">
                          +{ex.topics.length - 4} bab lain
                        </span>
                      )}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-[#51615C] tabular-nums pt-1">
                    <span>{ex.question_count} soal PG</span>
                    <span className="inline-flex items-center gap-1">
                      <Clock className="w-3.5 h-3.5 text-[#76857F]" />
                      {ex.time_limit_minutes || 60} menit
                    </span>
                    <span>KKM {ex.passing_score}</span>
                    <span>
                      Kesempatan {ex.used_attempts}/{ex.allowed_attempts}
                    </span>
                    {ex.requires_pin && (
                      <span className="inline-flex items-center gap-1 font-semibold text-[#B35318]">
                        <KeyRound className="w-3.5 h-3.5" /> Pakai PIN
                      </span>
                    )}
                  </div>

                  {(ex.available_from || ex.available_until) && (
                    <div className="text-[11px] text-[#64736E] flex items-center gap-1.5">
                      <Calendar className="w-3.5 h-3.5 shrink-0" />
                      <span>
                        {ex.available_from ? `Buka ${formatDateTimeId(ex.available_from)}` : 'Terbuka'}
                        {ex.available_until ? ` · Tutup ${formatDateTimeId(ex.available_until)}` : ''}
                      </span>
                    </div>
                  )}
                </div>

                <div className="pt-3 border-t border-[#EFEAE0] flex items-center justify-between gap-3">
                  {ex.latest_result ? (
                    <div className="flex items-center gap-2 text-xs tabular-nums">
                      <CheckCircle2
                        className={`w-4 h-4 ${
                          ex.latest_result.passed ? 'text-[#1D7A52]' : 'text-[#D96B27]'
                        }`}
                      />
                      <span className="text-[#51615C]">Nilai terakhir:</span>
                      <span className="font-display font-bold text-base text-[#1A2421]">
                        {ex.latest_result.percentage}
                      </span>
                    </div>
                  ) : (
                    <span className="text-xs text-[#76857F]">Belum dikerjakan</span>
                  )}

                  <Button
                    variant={hasActive || isRemedial ? 'emerald' : hasRemaining && ex.schedule_status === 'open' ? 'primary' : 'secondary'}
                    size="sm"
                    onClick={() => navigate(`/ujian/${ex.id}`)}
                  >
                    {hasActive ? (
                      <>
                        <PlayCircle className="w-4 h-4" /> Lanjutkan Ujian
                      </>
                    ) : isRemedial ? (
                      <>
                        <RotateCcw className="w-4 h-4" /> Kerjakan Remedial
                      </>
                    ) : hasRemaining && ex.schedule_status === 'open' ? (
                      <>
                        <PlayCircle className="w-4 h-4" /> Masuk Ruang Ujian
                      </>
                    ) : (
                      'Lihat Detail & Hasil'
                    )}
                  </Button>
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
