import React from 'react';
import {
  Award,
  BookOpen,
  CheckCircle2,
  Clock,
  MinusCircle,
  Printer,
  XCircle,
} from 'lucide-react';
import { BrandMark } from '@/components/AppShell';
import { Badge, Button, Card } from '@/components/ui';

export function formatExamType(type) {
  if (type === 'exam_midterm') return 'PTS / UTS';
  if (type === 'exam_final') return 'PAS / UAS';
  return 'Ujian Bab';
}

export function formatDurationText(seconds) {
  const sec = Math.max(0, Number(seconds || 0));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m === 0) return `${s} detik`;
  if (s === 0) return `${m} menit`;
  return `${m} menit ${s} detik`;
}

export function formatDateTimeId(iso) {
  if (!iso) return '-';
  try {
    return new Date(iso).toLocaleString('id-ID', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

export default function ExamReportCard({ report, onPrint, hidePrintButton = false }) {
  if (!report) return null;

  const chapters = Array.isArray(report.chapter_breakdown) ? report.chapter_breakdown : [];
  const handlePrint = () => {
    if (onPrint) onPrint();
    else window.print();
  };

  return (
    <Card className="overflow-hidden print:shadow-none print:border-[#1A2421]/30">
      {/* Official Kawanles IDe Header Band */}
      <div className="px-6 py-4 bg-[#0F4C42] text-white flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="bg-white/10 p-1 rounded-xl">
            <BrandMark size="sm" />
          </div>
          <div>
            <div className="font-display font-bold text-base leading-tight">
              Kawanles IDe — Laporan Hasil Ujian
            </div>
            <div className="text-xs text-[#C8E0DA]">
              {report.exam?.subject_name} · {report.exam?.grade_name} · {formatExamType(report.exam?.activity_type)}
            </div>
          </div>
        </div>
        {!hidePrintButton && (
          <Button
            variant="secondary"
            size="sm"
            onClick={handlePrint}
            className="print:hidden bg-white text-[#0F4C42] border-transparent hover:bg-[#FAF7F2]"
          >
            <Printer className="w-4 h-4" /> Cetak / Simpan PDF
          </Button>
        )}
      </div>

      <div className="p-6 sm:p-7 space-y-6 bg-white">
        {/* Student Identity + Final Score Summary */}
        <div className="grid md:grid-cols-12 gap-5 items-stretch">
          <div className="md:col-span-7 p-4 sm:p-5 rounded-2xl bg-[#FAF7F2] border border-[#E6DFD2] flex flex-col justify-between gap-3">
            <div>
              <h2 className="font-display text-xl font-bold text-[#1A2421] leading-snug">
                {report.exam?.title}
              </h2>
              <div className="mt-3 grid sm:grid-cols-2 gap-x-4 gap-y-2 text-xs">
                <div>
                  <span className="text-[#76857F]">Nama Siswa</span>
                  <div className="font-bold text-sm text-[#1A2421]">
                    {report.student?.full_name || '-'}
                  </div>
                </div>
                <div>
                  <span className="text-[#76857F]">Sekolah / Kode</span>
                  <div className="font-semibold text-[#35443F]">
                    {report.student?.school_name || '-'}
                    {report.student?.student_code ? ` · ${report.student.student_code}` : ''}
                  </div>
                </div>
                <div>
                  <span className="text-[#76857F]">Waktu Pengumpulan</span>
                  <div className="font-medium text-[#35443F] tabular-nums">
                    {formatDateTimeId(report.submitted_at)}
                  </div>
                </div>
                <div>
                  <span className="text-[#76857F]">Durasi & Percobaan</span>
                  <div className="font-medium text-[#35443F] tabular-nums flex items-center gap-1">
                    <Clock className="w-3.5 h-3.5 text-[#76857F]" />
                    {formatDurationText(report.duration_seconds)} · Ke-{report.attempt_number}
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div
            className={`md:col-span-5 p-5 rounded-2xl border flex flex-col justify-between ${
              report.passed
                ? 'bg-[#ECF6F0] border-[#C3E2CF] text-[#14452B]'
                : 'bg-[#FDF5EC] border-[#EED9C0] text-[#7A3F13]'
            }`}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="text-xs font-bold uppercase tracking-wider flex items-center gap-1.5">
                <Award className="w-4 h-4" />
                {report.passed ? 'Tuntas KKM' : 'Perlu Penguatan'}
              </div>
              <span className="text-xs font-semibold tabular-nums opacity-80">
                KKM {report.passing_score}
              </span>
            </div>

            <div className="my-2 flex items-baseline gap-2">
              <span className="font-display text-5xl font-extrabold tabular-nums leading-none">
                {report.percentage}
              </span>
              <span className="text-sm font-semibold opacity-75">/ 100</span>
            </div>

            <div className="flex flex-wrap items-center gap-3 text-xs font-semibold tabular-nums pt-2 border-t border-current/15">
              <span className="inline-flex items-center gap-1 text-[#175234]">
                <CheckCircle2 className="w-3.5 h-3.5" /> {report.correct_count} benar
              </span>
              <span className="inline-flex items-center gap-1 text-[#9E2F2F]">
                <XCircle className="w-3.5 h-3.5" /> {report.wrong_count} salah
              </span>
              {report.unanswered_count > 0 && (
                <span className="inline-flex items-center gap-1 opacity-80">
                  <MinusCircle className="w-3.5 h-3.5" /> {report.unanswered_count} kosong
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Per-Chapter Mastery Breakdown */}
        {chapters.length > 0 && (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-display text-base font-bold text-[#1A2421] flex items-center gap-2">
                <BookOpen className="w-4 h-4 text-[#0F4C42]" /> Penguasaan Materi per Bab
              </h3>
              <span className="text-xs text-[#76857F]">
                Panduan fokus belajar untuk sesi les berikutnya
              </span>
            </div>

            <div className="divide-y divide-[#EFEAE0] rounded-2xl border border-[#E6DFD2] overflow-hidden">
              {chapters.map((ch) => {
                const level =
                  ch.percentage >= 80
                    ? { label: 'Kuat', badge: 'bg-[#ECF6F0] text-[#175234]', bar: 'bg-[#1D7A52]' }
                    : ch.percentage >= 60
                    ? { label: 'Cukup', badge: 'bg-[#FDF5EC] text-[#B35318]', bar: 'bg-[#D96B27]' }
                    : { label: 'Perlu Diulang', badge: 'bg-[#FDF2F2] text-[#9E2F2F]', bar: 'bg-[#B93838]' };

                return (
                  <div key={ch.topic_id} className="p-4 bg-white space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="text-sm font-semibold text-[#1A2421]">
                        {ch.sequence_number && ch.sequence_number < 999
                          ? `Bab ${ch.sequence_number}: `
                          : ''}
                        {ch.topic_title}
                      </div>
                      <div className="flex items-center gap-2 tabular-nums">
                        <span className="text-xs font-semibold text-[#51615C]">
                          {ch.correct}/{ch.total} benar ({ch.percentage}%)
                        </span>
                        <Badge className={level.badge}>{level.label}</Badge>
                      </div>
                    </div>
                    <div className="h-2 rounded-full bg-[#EFEAE0] overflow-hidden">
                      <div
                        className={`h-full rounded-full ${level.bar}`}
                        style={{ width: `${Math.max(4, ch.percentage)}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Teacher Note for Parents */}
        {report.teacher_note && (
          <div className="p-4 rounded-2xl bg-[#FAF7F2] border border-[#E6DFD2] space-y-1">
            <div className="text-xs font-bold uppercase tracking-wider text-[#0F4C42]">
              Catatan Guru Les untuk Orang Tua & Siswa
            </div>
            <p className="text-sm text-[#2F3C38] leading-relaxed whitespace-pre-line">
              {report.teacher_note}
            </p>
          </div>
        )}
      </div>
    </Card>
  );
}
