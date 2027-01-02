import React, { useState, useEffect, useCallback } from 'react';
import { toDateStr } from './constants';
import MonthListTab from './MonthListTab';
import CalendarTab, { type CalendarSessionRow } from './CalendarTab';
import MissedTab from './MissedTab';
import { db } from '../../../supabaseClient';
import { fetchMissedSessions } from '../../../shared/lib/dataAccess';
import { I } from '../../../constants';
import { toast } from '../../../shared/lib/notifications';
import { loadFollowUpSheet, buildFollowUpSheetHtml, setupSheetWindow } from '../../../shared/lib/followUpSheet';
import type { MappedCase, MappedClient } from '../../../hooks/useAppData';
import type { CaseSessionRow } from '../../../types';
import type { NavigationState } from '../../../useNavigation';
import type { PermissionBearing } from '../../../shared/lib/permissions';
// ⚡ PERF (خطة تحسين الأداء، المرحلة 2 — 6 سبتمبر 2026): كان static import
// رغم إن المودال بيتعرض بس لما standaloneTarget يتحدد (شرط `&&` تحت) —
// نفس الفيكس المطبَّق في DashboardTab.tsx. حوّلناه لـReact.lazy مع Suspense
// في نقطة الرندر تحت. صفر تغيير في props أو سلوك المودال نفسه.
const StandaloneSessionDetailModal = React.lazy(() => import('./StandaloneSessionDetailModal'));

interface SessionsCalendarProps {
    cases: MappedCase[];
    clients: MappedClient[];
    onOpenCase: (c: MappedCase) => void;
    onOpenReminders: () => void;
    onClientAdded?: () => void;
    initialTab?: 'month' | 'calendar' | 'missed';
    // ⚠️ FIX (19 يوليو 2026): نفس إصلاح BUG-08 — مودال تفاصيل الجلسة
    // المستقلة (وكل المودالات المتفرعة منه: تحديث/تعديل/ربط/حذف) كان
    // React state محلي بحت مش مسجّل في useNavigation. زر الرجوع كان بيقفل
    // تاب التقويم كله بدل ما يقفل المودال بس.
    nav: NavigationState;
    // ⚡ NEW (خطة توحيد مصدر بيانات الموكل، مرحلة 3): زرار "✏️ عدّل من
    // ملف الموكل" جوه EditStandaloneModal.
    onOpenClientProfile?: (client: MappedClient) => void;
    // ⚡ REMOVED (خطة إلغاء ربط/إنشاء موكل من الجلسة المستقلة، المرحلة 6 — 9
    // أغسطس 2026): onOpenCreateClientForSessionParty وopenNewClientModal
    // كانوا بيتوصّلوا لـ StandaloneSessionDetailModal تحت، لكن دي بقت prop
    // بلا استخدام داخلي فيها من المراحل السابقة (2 و3).
    // ⚡ NEW (توحيد "المحكمة"/"نوع القضية" مع فورمي القضية — 12 أغسطس 2026):
    // بيتمرروا لـStandaloneSessionDetailModal تحت (فورم تعديل الجلسة
    // المستقلة) — نفس props اللي App.tsx بيبعتها لـNewCaseModal.tsx
    // (COUNTRY_CONFIGS[country]).
    countryCourts?: string[];
    countryCaseTypes?: string[];
    // ⚡ NEW (خطة تفعيل الصلاحيات الناقصة — الجلسات، 11 سبتمبر 2026):
    // بيتمرر لـStandaloneSessionDetailModal لحساب can_edit_sessions/
    // can_delete_sessions.
    profile?: PermissionBearing | null;
}

interface OverdueReminderRow {
    id: string;
    done: boolean;
}

function SessionsCalendar({ cases, clients, onOpenCase, onOpenReminders, onClientAdded, initialTab, nav, onOpenClientProfile, externalRefreshSignal, countryCourts, countryCaseTypes, profile }: SessionsCalendarProps & { externalRefreshSignal?: number }) {
    const [activeTab, setActiveTab] = useState<'month'|'calendar'|'missed'>(initialTab || 'calendar');
    const [missedCount, setMissedCount] = useState(0);
    // النوع الأعم (CalendarSessionRow) بيغطي كل الاستخدامات التلاتة (Calendar/Missed/Month)
    // لأن MonthSessionRow بيمتد منه فعليًا.
    const [standaloneTargetRaw, setStandaloneTargetRaw] = useState<CalendarSessionRow | null>(null);
    const standaloneTarget = nav.isOpen('sessionDetail') ? standaloneTargetRaw : null;
    const setStandaloneTarget = (v: CalendarSessionRow | null) => { setStandaloneTargetRaw(v); if (v) nav.openModal('sessionDetail'); else nav.closeModal('sessionDetail'); };
    // ⚡ [جديد] بيزيد كل ما إجراء يحصل على جلسة مستقلة من جوه المودال (ربط
    // بقضية جديدة، تعديل، حذف، تحديث) — ده اللي بيجبر CalendarTab/MonthListTab/
    // MissedTab تعيد جلب الجلسات فورًا، عشان لو جلسة اتحولت لقضية عن طريق
    // زرار "🔗 ربط"، الضغط عليها تاني يفتح صفحة القضية على الجلسات مباشرة
    // مش يرجع يفتح مودال الجلسة المستقلة القديم (كان بيحصل قبل كده لأن
    // بيانات التاب كانت فاضلة فاكرة case_id القديم لحد ما تتغيّر الشهر
    // أو يتبدّل التاب يدويًا).
    const [refreshKey, setRefreshKey] = useState(0);

    // externalRefreshSignal بيتغيّر لما جلسة مستقلة جديدة تتحفظ من بره
    // (App.tsx/AppModals.tsx) — نزوّد refreshKey المحلي بنفس الطريقة
    // اللي الإجراءات جوه المودال بتعملها. skippedFirstRun بيمنع فetch
    // مزدوج عند أول تحميل (externalRefreshSignal بيوصل بقيمة ابتدائية
    // معرّفة من App.tsx مش undefined).
    const skippedFirstRun = React.useRef(false);
    useEffect(() => {
        if (!skippedFirstRun.current) { skippedFirstRun.current = true; return; }
        if (externalRefreshSignal !== undefined) setRefreshKey((k) => k + 1);
    }, [externalRefreshSignal]);

    // جلب عدد الفائتة لعرضه على الـ badge
    // ⚡ NEW (خطة "إغلاق سلسلة الجلسات"، مرحلة 8 — 12 سبتمبر 2026): بقى
    // بينادي fetchMissedSessions الموحّدة (dataAccess.ts) بدل تعريفه
    // المحلي القديم ("أي جلسة فات تاريخها ومفيهاش result/next_action" —
    // من غير اعتبار لو القضية عندها جلسة جاية أو لو هي أصلاً "منتهية")،
    // عشان الرقم هنا يطابق بالظبط عدد الكروت الظاهرة في MissedTab.tsx —
    // ده سبب "تعارض عداد 63/14" (12 سبتمبر 2026).
    const fetchMissedCount = useCallback(async () => {
        const todayStr = toDateStr(new Date());
        const [sessRes, taskCnt] = await Promise.all([
            fetchMissedSessions(db, todayStr),
            db.from('reminders')
              .select('id,done')
              .eq('done', false)
              .lt('due_date', todayStr)
              .then(({ data }) => ((data || []) as unknown as OverdueReminderRow[]).length)
        ]);
        setMissedCount((sessRes.data || []).length + taskCnt);
    }, []);

    useEffect(() => {
        fetchMissedCount();

        // Realtime: أي تغيير في الجلسات أو التذكيرات يحدّث الـ badge فوراً
        const sessionsSub = db
            .channel('missed-badge-sessions')
            .on('postgres_changes', { event: '*', schema: 'public', table: 'case_sessions' }, fetchMissedCount)
            .subscribe();

        const remindersSub = db
            .channel('missed-badge-reminders')
            .on('postgres_changes', { event: '*', schema: 'public', table: 'reminders' }, fetchMissedCount)
            .subscribe();

        return () => {
            db.removeChannel(sessionsSub);
            db.removeChannel(remindersSub);
        };
    }, [fetchMissedCount]);

    const [printing, setPrinting] = useState(false);
    const printFollowUpSheet = async () => {
        // لازم النافذة تتفتح مع الضغطة نفسها، وإلا المتصفح بيمنعها
        const win = window.open('', '_blank');
        if (!win) { toast('❌ المتصفح منع فتح صفحة الطباعة — اسمح بالنوافذ المنبثقة', true); return; }
        setPrinting(true);
        try {
            const todayStr = toDateStr(new Date());
            const { rows, tasks } = await loadFollowUpSheet(db, todayStr);
            win.document.write(buildFollowUpSheetHtml(rows, tasks, todayStr));
            win.document.close();
            setupSheetWindow(win);
        } catch (e) {
            console.error('[followUpSheet]', e);
            win.close();
            toast('❌ تعذّر تجهيز الكشف — تحقق من الاتصال وأعد المحاولة', true);
        } finally {
            setPrinting(false);
        }
    };

    const tabs = [
        { id: 'calendar', label: 'التقويم', emoji: '📅' },
        { id: 'month',    label: 'الشهر',   emoji: '🗓' },
        { id: 'missed',   label: 'الفائتة', emoji: '⚠️', count: missedCount },
    ] as const;

    return React.createElement(React.Fragment, null,
        // ⚡ PERF (المرحلة 2 — Suspense مطلوب هنا لأن StandaloneSessionDetailModal
        // بقى React.lazy فوق؛ نفس fallback المستخدم لباقي lazy tabs في App.tsx).
        standaloneTarget && React.createElement(React.Suspense, {
            fallback: React.createElement('div', { className: 'flex items-center justify-center pt-24' },
                React.createElement(I.Spin)
            )
        },
        React.createElement(StandaloneSessionDetailModal, {
            session: standaloneTarget as unknown as CaseSessionRow,
            db,
            onClose: () => setStandaloneTarget(null),
            onDone: () => { setStandaloneTarget(null); setRefreshKey((k: number) => k + 1); },
            onClientAdded,
            clients,
            onOpenClientProfile,
            // 🔒 FIX (نفس باگ CaseDetailView — 12 أغسطس 2026): nav موجودة
            // أصلًا كـprop هنا، فبنحسب clientProfileOpen مباشرة بدل ما
            // نضيف prop جديدة.
            clientProfileOpen: nav.isOpen('clientDetail'),
            // ⚡ NEW (استرجاع ميزة "تحويل الجلسة المستقلة لقضية" + فتحها
            // فورًا — 12 أغسطس 2026): onOpenCase موجودة أصلًا كـprop
            // مطلوبة من الأعلى (App.tsx) لفتح قضية مربوطة من كارت الجلسة
            // — بنعيد استخدامها هنا بالظبط بعد تحويل جلسة مستقلة لقضية.
            onOpenCase,
            countryCourts,
            countryCaseTypes,
            profile,
        })),
        React.createElement('div', { className: "space-y-2 fade-in" },

        // ── التابس ──
        React.createElement('div', { className: "flex bg-white/5 border border-white/10 rounded-xl p-0.5 gap-0.5" },
            tabs.map((t: typeof tabs[number]) => React.createElement('button', {
                key: t.id,
                onClick: () => setActiveTab(t.id),
                'data-testid': `calendar-subtab-${t.id}`,
                className: `flex-1 flex items-center justify-center gap-0.5 px-1 py-2 rounded-lg text-[12px] font-black transition-all relative ${
                    activeTab === t.id
                        ? t.id === 'missed'
                            ? 'bg-rose-500/80 text-white shadow-md'
                            : 'bg-premium-gold text-premium-bg shadow-md'
                        : 'text-slate-400 hover:text-white'
                }`
            },
                React.createElement('span', null, t.emoji),
                t.label,
                // badge عدد الفائتة
                t.id === 'missed' && t.count > 0 && React.createElement('span', {
                    className: `absolute -top-1 -left-1 min-w-[16px] h-4 flex items-center justify-center text-[8px] font-black rounded-full px-1 ${
                        activeTab === 'missed' ? 'bg-white text-rose-600' : 'bg-rose-500 text-white'
                    }`
                }, t.count)
            ))
        ),
        React.createElement('button', {
            onClick: printFollowUpSheet,
            disabled: printing,
            'data-testid': 'print-follow-up-sheet',
            className: "w-full flex items-center justify-center gap-1.5 py-2 rounded-xl bg-white/5 border border-white/10 text-[12px] font-black text-slate-300 active:scale-95 disabled:opacity-50"
        }, printing ? '⏳ جاري تجهيز الكشف...' : '🖨️ طباعة كشف الفائت'),
        activeTab === 'month'    && React.createElement(MonthListTab,  { cases, clients, onOpenCase, onOpenReminders, onOpenStandalone: setStandaloneTarget, refreshKey }),
        activeTab === 'calendar' && React.createElement(CalendarTab,   { cases, clients, onOpenCase, onOpenStandalone: setStandaloneTarget, refreshKey }),
        activeTab === 'missed'   && React.createElement(MissedTab,     { cases, clients, onOpenCase, onOpenReminders, onOpenStandalone: setStandaloneTarget, refreshKey })
        )
    );
}

export default SessionsCalendar;
