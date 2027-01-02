// كشف متابعة الفائت: صفحة A4 بالعرض بالجلسات والمهام الفائتة، مرتبة بالمحكمة،
// وفيها خانات فاضية يكتب فيها المحامي بخط إيده.
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../../database.types';
import { fetchMissedSessions } from './dataAccess';
import { escapeHtml } from './sanitize';
import { PDF_FONT_FAMILY, PDF_FONT_LINK } from './pdf';
import { deriveFullPartiesDisplay } from '../parties/partiesDisplay';

export interface SheetSessionRow {
    court: string;
    circuit: string;
    caseNumber: string;
    plaintiff: string;
    defendant: string;
    sessionDate: string;
    lastDecision: string;
    lastDecisionDate: string;
}

export interface SheetTaskRow {
    title: string;
    notes: string;
    dueDate: string;
}

const NO_COURT = 'بدون محكمة مسجلة';

/** توحيد الكتابات المختلفة لنفس المحكمة (أ/إ/آ، ة/ه، ى/ي، المسافات). */
export function courtKey(name: string): string {
    return name.trim().replace(/\s+/g, ' ')
        .replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي')
        .replace(/^محكمه /, '');
}

export function groupByCourt(rows: SheetSessionRow[]): Array<{ court: string; rows: SheetSessionRow[] }> {
    const groups = new Map<string, { court: string; rows: SheetSessionRow[] }>();
    for (const r of rows) {
        const court = r.court.trim() || NO_COURT;
        const key = courtKey(court);
        if (!groups.has(key)) groups.set(key, { court, rows: [] });
        groups.get(key)!.rows.push(r);
    }
    return [...groups.values()]
        // اللي من غير محكمة في الآخر
        .sort((a, b) => Number(a.court === NO_COURT) - Number(b.court === NO_COURT) || courtKey(a.court).localeCompare(courtKey(b.court), 'ar'))
        .map((g) => ({
            court: g.court,
            rows: g.rows.sort((a, b) => a.circuit.localeCompare(b.circuit, 'ar', { numeric: true }) || a.sessionDate.localeCompare(b.sessionDate)),
        }));
}

// علامة RLM حوالين الشرطة عشان اليوم يظهر على اليمين بعد تحويل الأرقام
const fmt = (d: string) => (d ? d.slice(0, 10).split('-').reverse().join('\u200F/\u200F') : '');
const cell = (v: string) => escapeHtml(v || '—');

/** أرقام إنجليزي/فارسي → أرقام عربية، من غير ما تلمس وسوم HTML أو رموز زي &#39; */
export function toArabicDigits(html: string): string {
    return html.replace(/(<[^>]*>|&#?\w+;)|[0-9۰-۹]/g, (match: string, skip?: string) => {
        if (skip) return skip;
        const code = match.charCodeAt(0);
        return String.fromCharCode(0x0660 + (code >= 0x06f0 ? code - 0x06f0 : code - 0x30));
    });
}

// بيقسّم محتوى الكشف على ورق A4 بالعرض (نفس التقسيم على الشاشة وفي الطباعة).
// كل صفحة بتتكرر فيها عناوين الجدول، والمحكمة اللي بتكمّل بتتكتب "(تابع)".
const PAGINATE_SCRIPT = `
function paginate(){
  var src=document.getElementById('src'),pages=document.getElementById('pages'),body;
  function newPage(){
    var page=document.createElement('section');page.className='page';
    body=document.createElement('div');body.className='body';
    page.appendChild(body);pages.appendChild(page);
  }
  function full(){return body.scrollHeight>body.clientHeight+1}
  newPage();
  var heading=null;
  Array.prototype.slice.call(src.children).forEach(function(el){
    if(el.tagName==='H2'){heading=el;return}
    if(el.tagName!=='TABLE'){body.appendChild(el);return}
    var rows=Array.prototype.slice.call(el.tBodies[0].rows),title,table;
    function start(continued){
      title=heading.cloneNode(true);
      if(continued)title.appendChild(document.createTextNode(' (تابع)'));
      table=el.cloneNode(true);table.tBodies[0].innerHTML='';
      body.appendChild(title);body.appendChild(table);
    }
    start(false);
    var continued=false;
    rows.forEach(function(row){
      table.tBodies[0].appendChild(row);
      if(!full())return;
      var alone=table.tBodies[0].rows.length===1;
      if(alone&&body.firstChild===title)return; // صف أطول من صفحة كاملة
      table.tBodies[0].removeChild(row);
      if(alone){body.removeChild(title);body.removeChild(table)}else{continued=true}
      newPage();start(continued);table.tBodies[0].appendChild(row);
    });
  });
  src.parentNode.removeChild(src);
  function ar(n){return String(n).replace(/[0-9]/g,function(d){return String.fromCharCode(1632+Number(d))})}
  var all=pages.children;
  for(var i=0;i<all.length;i++){
    var foot=document.createElement('div');foot.className='foot';
    foot.textContent='صفحة '+ar(i+1)+' من '+ar(all.length);all[i].appendChild(foot);
  }
  // على الموبايل: صغّر الورقة لعرض الشاشة
  var zoom=Math.min(1,(document.documentElement.clientWidth-16)/all[0].offsetWidth);
  pages.style.zoom=zoom;
  document.getElementById('print').disabled=false;
}
var fontsTimeout=new Promise(function(r){setTimeout(r,2500)});
Promise.race([document.fonts.ready,fontsTimeout]).then(paginate);
`;

export function buildFollowUpSheetHtml(sessions: SheetSessionRow[], tasks: SheetTaskRow[], todayStr: string): string {
    let n = 0;
    const courts = groupByCourt(sessions).map((g) => `
<h2>🏛 ${escapeHtml(g.court)} <small>(${g.rows.length})</small></h2>
<table>
<colgroup><col style="width:3%"><col style="width:9%"><col style="width:17%"><col style="width:7%"><col style="width:12%"><col style="width:17%"><col style="width:23%"><col style="width:12%"></colgroup>
<thead><tr><th>م</th><th>رقم الدعوى</th><th>الخصوم</th><th>الدائرة</th><th>الجلسة الفائتة</th><th>آخر قرار</th><th>القرار الجديد</th><th>الجلسة القادمة</th></tr></thead>
<tbody>${g.rows.map((r) => `
<tr><td>${++n}</td><td>${cell(r.caseNumber)}</td>
<td>${cell(r.plaintiff)}<div class="vs">ضد</div>${cell(r.defendant)}</td>
<td>${cell(r.circuit)}</td><td class="date">${fmt(r.sessionDate)}</td>
<td>${cell(r.lastDecision)}${r.lastDecisionDate ? `<div class="muted">بجلسة ${fmt(r.lastDecisionDate)}</div>` : ''}</td>
<td></td><td></td></tr>`).join('')}
</tbody></table>`).join('');

    const taskTable = tasks.length ? `
<h2>📋 المهام والتذكيرات الفائتة <small>(${tasks.length})</small></h2>
<table>
<colgroup><col style="width:3%"><col style="width:43%"><col style="width:12%"><col style="width:42%"></colgroup>
<thead><tr><th>م</th><th>المهمة</th><th>تاريخها</th><th>ما تم</th></tr></thead>
<tbody>${tasks.map((t, i) => `
<tr><td>${i + 1}</td><td>${cell(t.title)}${t.notes ? `<div class="muted">${escapeHtml(t.notes)}</div>` : ''}</td><td class="date">${fmt(t.dueDate)}</td><td></td></tr>`).join('')}
</tbody></table>` : '';

    return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>كشف متابعة الفائت - ${toArabicDigits(fmt(todayStr))}</title>${PDF_FONT_LINK}
<style>
@page{size:A4 landscape;margin:0}
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:${PDF_FONT_FAMILY};color:#000;background:#666;font-size:11pt}
.bar{position:sticky;top:0;z-index:1;display:flex;gap:8px;justify-content:center;padding:10px;background:#1a1a2e}
.bar button{font:inherit;font-weight:700;font-size:16px;padding:10px 28px;border:0;border-radius:8px;background:#D4AF37;color:#1a1a2e}
.bar button:disabled{opacity:.5}
.page{position:relative;width:297mm;height:209mm;margin:8px auto;padding:10mm 10mm 12mm;background:#fff;overflow:hidden}
.body{height:100%;overflow:hidden;display:flow-root}
.foot{position:absolute;bottom:4mm;left:0;right:0;text-align:center;font-size:9pt}
#src{position:absolute;visibility:hidden;width:277mm}
@media print{body{background:#fff}.bar{display:none}#pages{zoom:1!important}.page{margin:0;break-after:page}.page:last-child{break-after:auto}}
h1{font-size:16pt;text-align:center}
.meta{display:flex;justify-content:space-between;margin:8px 0}
h2{font-size:13pt;margin:12px 0 4px;break-after:avoid}
table{width:100%;border-collapse:collapse;table-layout:fixed}
thead{display:table-header-group}
tr{break-inside:avoid}
th,td{border:1px solid #000;padding:4px;vertical-align:top;text-align:right;overflow-wrap:anywhere}
th{background:#eee;-webkit-print-color-adjust:exact;print-color-adjust:exact}
td{height:52px}
.date{white-space:nowrap;overflow-wrap:normal}
.vs,.muted{font-size:9pt;color:#444}
</style></head><body>
<div class="bar"><button id="print" disabled onclick="window.print()">🖨️ طباعة / حفظ PDF</button><button onclick="window.close()">إغلاق</button></div>
<div id="pages"></div><div id="src">${toArabicDigits(`
<h1>كشف متابعة الجلسات والمهام الفائتة</h1>
<div class="meta"><span>تاريخ الكشف: ${fmt(todayStr)}</span><span>المحامي: ........................</span></div>
${courts || '<p>لا توجد جلسات فائتة.</p>'}${taskTable}`)}</div>
<script>${PAGINATE_SCRIPT}</script>
</body></html>`;
}

function chunk<T>(items: T[], size = 100): T[][] {
    const out: T[][] = [];
    for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
    return out;
}

/** بيجمع بيانات الكشف. أي استعلام يفشل بيرمي Error عشان مايطلعش كشف ناقص. */
export async function loadFollowUpSheet(db: SupabaseClient<Database>, todayStr: string) {
    const [missed, reminders] = await Promise.all([
        fetchMissedSessions(db, todayStr),
        db.from('reminders').select('title,notes,due_date').eq('done', false).lt('due_date', todayStr).order('due_date'),
    ]);
    if (missed.error) throw missed.error;
    if (reminders.error) throw reminders.error;
    const sessions = missed.data || [];
    const caseIds = sessions.map((s) => s.case_id).filter((id): id is string => !!id);
    const soloIds = sessions.filter((s) => !s.case_id).map((s) => s.id);

    const cases = new Map<string, Database['public']['Tables']['cases']['Row']>();
    const history: Array<{ case_id: string | null; session_date: string | null; result: string | null; next_action: string | null }> = [];
    const parties: Array<{ case_id: string | null; session_id: string | null; side: string | null; name: string | null }> = [];

    for (const ids of chunk(caseIds)) {
        const [c, h, p] = await Promise.all([
            db.from('cases').select('*').in('id', ids),
            db.from('case_sessions').select('case_id,session_date,result,next_action').in('case_id', ids).lt('session_date', todayStr).order('session_date', { ascending: false }),
            db.from('case_parties').select('case_id,session_id,side,name').in('case_id', ids).order('sort_order'),
        ]);
        const error = c.error || h.error || p.error;
        if (error) throw error;
        (c.data || []).forEach((row) => cases.set(row.id, row));
        history.push(...(h.data || []));
        parties.push(...(p.data || []));
    }
    for (const ids of chunk(soloIds)) {
        const p = await db.from('case_parties').select('case_id,session_id,side,name').in('session_id', ids).order('sort_order');
        if (p.error) throw p.error;
        parties.push(...(p.data || []));
    }

    const rows: SheetSessionRow[] = [];
    for (const s of sessions) {
        const c = s.case_id ? cases.get(s.case_id) : undefined;
        if (c?.deleted_at) continue; // قضية مؤرشفة: متتبعتش للمحامي
        const own = parties.filter((p) => (s.case_id ? p.case_id === s.case_id : p.session_id === s.id));
        const last = s.case_id ? history.find((h) => h.case_id === s.case_id && (h.result?.trim() || h.next_action?.trim())) : undefined;
        const names = deriveFullPartiesDisplay(own, {
            plaintiffLegalTitle: c?.plaintiff_legal_title, defendantLegalTitle: c?.defendant_legal_title,
        });
        rows.push({
            court: c?.court_name || c?.court || s.court || '',
            circuit: c?.circuit_number || s.circuit_number || '',
            caseNumber: c?.case_number_official || c?.case_number || s.case_number || '',
            plaintiff: names.plaintiff || '',
            defendant: names.defendant || '',
            sessionDate: s.session_date || '',
            lastDecision: last ? [last.result, last.next_action].filter((v) => v?.trim()).join(' — ') : '',
            lastDecisionDate: last?.session_date || '',
        });
    }
    const tasks: SheetTaskRow[] = (reminders.data || []).map((r) => ({ title: r.title || '', notes: r.notes || '', dueDate: r.due_date || '' }));
    return { rows, tasks };
}
