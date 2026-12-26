/* ============================================================
   EXAM BANK  —  admin.js  (Firebase + Claude API edition)
   Requires: firebase-config.js loaded first (via script tag)
   ============================================================ */

/* ── UTILS ─────────────────────────────────────────────────── */
function esc(s) {
  if (!s && s !== 0) return '';
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function safeUrl(u) {
  if (!u) return '';
  try { const p = new URL(u); return ['https:','http:'].includes(p.protocol) ? esc(u) : ''; }
  catch { return ''; }
}

function normalizeHttpUrl(u) {
  if (!u) return '';
  try {
    const p = new URL(String(u).trim());
    return ['https:','http:'].includes(p.protocol) ? p.toString() : '';
  } catch {
    return '';
  }
}

function sanitizeStorageFileName(name) {
  return String(name || 'image')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'image';
}

function toast(msg, type = '') {
  const c = document.getElementById('toast-wrap');
  if (!c) return;
  const t = document.createElement('div');
  t.className = 'toast ' + type;
  t.textContent = msg;
  c.appendChild(t);
  setTimeout(() => t.remove(), 2800);
}

const ICONS = ['📐','📊','⚛️','🧮','🔬','🧬','💻','🌍','🏛️','📖',
               '🎓','🔭','📈','🧪','🔢','📜','🗓️','🖥️','🎯','⚙️'];
function randIcon() { return ICONS[Math.floor(Math.random() * ICONS.length)]; }

/* ══════════════════════════════════════════════════════════════
   CLAUDE API via Edge Function — server-side proxy.
   No timeout. Tries Opus → Sonnet → Haiku.
   ═══════════════════════════════════════════════════════════ */
const PARSE_EXAM_ENDPOINT = '/api/parse-exam';
let _geminiKey       = null;
const FEW_SHOT_MAX_EXAMPLES = 3;
const LOW_CONFIDENCE_THRESHOLD = 70;
const _fewShotCache = new Map();
let _lastParseQuality = null;

async function loadApiKeys() {
  try {
    const doc = await db.collection('settings').doc('api_keys').get();
    if (doc.exists && doc.data().gemini) {
      _geminiKey = doc.data().gemini;
      console.log('✅ Gemini API key loaded');
    }
    console.log('✅ Anthropic API key is server-side (edge function)');
  } catch (e) { console.warn('Could not load API keys:', e.message); }
}

/**
 * Call Claude via the parse-exam edge function.
 * Client drives fallback: Opus → Sonnet → Haiku with live spinner.
 * @param {Array} messages — Claude messages array
 * @returns {Promise<{questions, metadata, usage, model}>}
 */
let _parseAbortController = null;
// Persistent abort flag — survives the gap between sequential callClaudeViaEdge
// calls in the chunked pipeline where a new AbortController replaces the old one.
let _parseAbortRequested = false;

const CLAUDE_MODELS_DISPLAY = [
  { id: 'claude-sonnet-4-6',          name: 'Sonnet' },
  { id: 'claude-opus-4-6',            name: 'Opus' },
  { id: 'claude-haiku-4-5-20251001',  name: 'Haiku' },
];

function abortParsing() {
  _parseAbortRequested = true;
  if (_parseAbortController) {
    _parseAbortController.abort();
    _parseAbortController = null;
  }
  toast('⛔ הניתוח בוטל', 'error');
  hideSpinner();
}

async function callClaudeViaEdge(messages, opts = {}) {
  // Check persistent flag before creating a new controller — catches aborts
  // requested in the gap between chunk calls.
  if (_parseAbortRequested) throw new DOMException('Parsing aborted', 'AbortError');
  _parseAbortController = new AbortController();
  const signal = _parseAbortController.signal;
  const idToken = await auth.currentUser?.getIdToken();
  if (!idToken) throw new Error('לא מחובר — יש להתחבר מחדש');

  // opts.models — restrict/reorder the model fallback list (e.g. Haiku-first for
  //   the cheap metadata pass). opts.spinnerLabel — override the spinner prefix.
  const modelList = Array.isArray(opts.models) && opts.models.length
    ? opts.models
    : CLAUDE_MODELS_DISPLAY;

  let lastErr = null;

  for (let i = 0; i < modelList.length; i++) {
    const { id: modelId, name: modelName } = modelList[i];
    const attempt = i + 1;
    const total = modelList.length;

    // Update spinner with current model attempt
    const prefix = opts.spinnerLabel || '🤖 מנתח עם Claude';
    showSpinner(`${prefix} ${modelName} — ניסיון ${attempt}/${total}`, true);

    if (signal.aborted) throw new DOMException('Parsing aborted', 'AbortError');

    try {
      const response = await fetch(PARSE_EXAM_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${idToken}`,
        },
        body: JSON.stringify({ messages, model: modelId }),
        signal,
      });

      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        let errData = {};
        try { errData = JSON.parse(errText); } catch {}
        const errMsg = errData.error || `HTTP ${response.status}`;

        // If retryable (529/5xx/invalid format), try next model
        if (errData.retryable && i < modelList.length - 1) {
          console.warn(`⚠️ ${modelName}: ${errMsg} — trying next model...`);
          showSpinner(`⚠️ ${modelName} נכשל — עובר למודל הבא...`);
          await new Promise(r => setTimeout(r, 800)); // brief pause so user sees the message
          lastErr = errMsg;
          continue;
        }
        throw new Error(errMsg);
      }

      const data = await response.json();

      if (!data.questions || !Array.isArray(data.questions)) {
        throw new Error('תשובה לא תקנית מהשרת');
      }

      // Show which model succeeded
      const usedModel = modelName;
      showSpinner(`✅ ${usedModel} — ${data.questions.length} שאלות`);
      console.log(`✅ ${data.model}: ${data.questions.length} questions parsed (via edge function)`);
      return data;

    } catch (err) {
      if (err.name === 'AbortError') throw err;
      if (err.message && i < modelList.length - 1 && !err.message.startsWith('לא מחובר')) {
        console.warn(`⚠️ ${modelName}: ${err.message}`);
        lastErr = err.message;
        continue;
      }
      throw err;
    }
  }

  throw new Error(lastErr || 'כל המודלים נכשלו');
}

/* ── Prompt builder for vision/PDF ────────────────────────── */
function _parseFilenameHint(filename) {
  if (!filename) return {};
  const f = filename.replace(/\.[^/.]+$/, '');
  const result = {};
  const ym = f.match(/20\d{2}/); if (ym) result.year = parseInt(ym[0]);
  const sc = f.match(/20\d{2}([A-Za-z])([A-Za-z])/);
  if (sc) {
    const sm = { A:'א',B:'ב',S:'קיץ',C:'קיץ' }, mm = { A:'א',B:'ב',C:'ג' };
    if (sm[sc[1].toUpperCase()]) result.semester = sm[sc[1].toUpperCase()];
    if (mm[sc[2].toUpperCase()]) result.moed = mm[sc[2].toUpperCase()];
  }
  return result;
}

function _buildDirectPrompt(filenameHint) {
  const k = _parseFilenameHint(filenameHint);
  const kl = [];
  if (k.year) kl.push(`year: ${k.year}`);
  if (k.semester) kl.push(`semester: "${k.semester}"`);
  if (k.moed) kl.push(`moed: "${k.moed}"`);
  const kb = kl.length ? `\n⚠️ פרטים משם הקובץ: ${kl.join(', ')}\n` : '';
  const ye = k.year||2024, se = k.semester||'א', me = k.moed||'ב';

  return `אתה מומחה לחילוץ מידע ממבחנים אקדמיים בעברית.${kb}

════ מטאדאטה ════
▸ courseName — שם הקורס המלא מכותרת המבחן.
▸ lecturers — מצא "מרצים:"/"מרצה:" → פצל לפי פסיקים → הסר תארים → שם פרטי + משפחה בלבד.
▸ year — ${k.year ? k.year+' (אל תשנה)' : '4 ספרות'}
▸ semester — ${k.semester ? '"'+k.semester+'" (אל תשנה)' : '"א"/"ב"/"קיץ"/null'}
▸ moed — ${k.moed ? '"'+k.moed+'" (אל תשנה)' : '"א"/"ב"/"ג"/null'}

════ שאלות ════
⚠️ אל תוסיף ניקוד. אל תכלול "(X נק')".
▸ subject — אם אפשר לזהות נושא ברור, החזר אותו גם ברמת השאלה וגם ברמת סעיף.
• LaTeX: $...$ inline, $$...$$ display, \\begin{pmatrix}, \\frac, \\sqrt
• סעיפים (א)(ב)(ג) / (1)(2)(3) → parts[].letter
• parts[].letter = אות/ספרה בלבד, בלי סוגריים בכלל (למשל "א" ולא "(א)" ולא "((א))")
• parts[].text לא יתחיל באות הסעיף — אל תשכפל את התווית בתוך הטקסט
• חלץ את כל השאלות ואת כל הסעיפים — אל תדלג, אל תאחד שאלות, אל תקצר טקסט
• שמור על הנוסח העברי המקורי במדויק, כולל נוסחאות
• שאלת בונוס → isBonus: true
• אל תכלול הוראות בחינה, לוגו, מספרי עמוד

════ JSON בלבד — ללא markdown, ללא \`\`\` ════
{"metadata":{"courseName":"...","lecturers":["..."],"year":${ye},"semester":"${se}","moed":"${me}"},"questions":[{"number":1,"text":"...","isBonus":false,"parts":[{"letter":"א","text":"..."}]}]}`;
}

function _tokenizeForSimilarity(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\.[^/.]+$/, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .map(t => t.trim())
    .filter(t => t.length >= 2);
}

function _overlapScore(a, b) {
  if (!a.length || !b.length) return 0;
  const sa = new Set(a);
  const sb = new Set(b);
  let common = 0;
  sa.forEach(x => { if (sb.has(x)) common++; });
  return common / Math.max(sa.size, sb.size);
}

function _truncate(s, n = 280) {
  const str = String(s || '').trim();
  return str.length > n ? str.slice(0, n - 1) + '…' : str;
}

function normalizeSubLabel(raw, fallbackIndex = 0) {
  const heLetters = ['א','ב','ג','ד','ה','ו','ז','ח','ט','י','כ','ל'];
  const fallback = heLetters[fallbackIndex] || String(fallbackIndex + 1);
  const cleaned = String(raw || '')
    .trim()
    .replace(/^[\(\[\{<\s]+/, '')
    .replace(/[\)\]\}>\s]+$/, '')
    .replace(/[׳'״"`]+/g, '')
    .trim();
  const letter = cleaned || fallback;
  return `(${letter})`;
}

function _escapeRegExp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeSubText(rawText, rawLabel = '', fallbackIndex = 0) {
  let text = String(rawText || '').trim();
  if (!text) return '';
  const canonicalLabel = normalizeSubLabel(rawLabel, fallbackIndex);
  const bareLabel = canonicalLabel.replace(/^[\(\[]+/, '').replace(/[\)\]]+$/, '');
  const escapedBare = _escapeRegExp(bareLabel);
  const patterns = [
    new RegExp(`^\\s*[\\(\\[]+\\s*${escapedBare}\\s*[\\)\\]]+\\s*[-–—:.,]?\\s*`, 'u'),
    new RegExp(`^\\s*${escapedBare}\\s*[\\)\\].:,-]\\s*`, 'u'),
  ];
  patterns.forEach(rx => {
    text = text.replace(rx, '');
  });
  return text.trim();
}

function normalizeSubEntry(rawSub, fallbackIndex = 0) {
  const sub = rawSub || {};
  const label = normalizeSubLabel(sub.label || sub.letter || '', fallbackIndex);
  const text = normalizeSubText(sub.text || '', label, fallbackIndex);
  return {
    ...sub,
    label,
    text,
    subject: normalizeQuestionSubject(sub.subject || sub.topic || ''),
  };
}

/**
 * Auto-repair pass for parsed questions:
 * - drops empty questions/subs
 * - re-normalizes labels and strips duplicated label prefixes
 * - merges duplicate sub labels within a question
 * - fixes missing/duplicate question numbering
 */
function repairParsedQuestions(questions) {
  const repaired = [];
  const notes = [];
  (Array.isArray(questions) ? questions : []).forEach(rawQ => {
    if (!rawQ) return;
    const q = { ...rawQ };
    q.text = String(q.text || '').trim();

    const seenLabels = new Set();
    const subs = [];
    (q.subs || q.parts || []).forEach((rawSub, si) => {
      const s = normalizeSubEntry(rawSub, si);
      if (!s.text) {
        notes.push('הוסר סעיף ריק');
        return;
      }
      if (seenLabels.has(s.label)) {
        const prev = subs[subs.length - 1];
        if (prev) {
          prev.text = `${prev.text}\n${s.text}`.trim();
          notes.push(`אוחד סעיף כפול ${s.label}`);
          return;
        }
      }
      seenLabels.add(s.label);
      subs.push(s);
    });
    q.subs = subs;

    if (!q.text && !q.subs.length) {
      notes.push('הוסרה שאלה ריקה');
      return;
    }
    repaired.push(q);
  });

  repaired.forEach((q, i) => {
    const idx = Number(q.index || q.number || 0);
    if (!idx || idx <= 0) q.index = i + 1;
  });

  return { questions: repaired, notes };
}

function normalizeQuestionSubject(raw) {
  return String(raw || '')
    .trim()
    .replace(/\s+/g, ' ');
}

function normalizeParsedQuestion(q) {
  return {
    ...q,
    subject: normalizeQuestionSubject(q.subject || q.topic || ''),
    subs: (q.subs || q.parts || []).map((s, si) => normalizeSubEntry(s, si)),
  };
}

const _subjectCatalogCache = new Map();
let _subjectCatalogRefreshToken = 0;

function collectQuestionSubjects(items) {
  const subjects = new Set();
  (items || []).forEach(q => {
    const questionSubject = normalizeQuestionSubject(q.subject || q.topic || '');
    if (questionSubject) subjects.add(questionSubject);
    (q.subs || q.parts || []).forEach(s => {
      const subSubject = normalizeQuestionSubject(s.subject || s.topic || '');
      if (subSubject) subjects.add(subSubject);
    });
  });
  return [...subjects].sort((a, b) => a.localeCompare(b, 'he'));
}

async function loadCourseSubjectCatalog(courseId, forceReload = false) {
  if (!courseId) return [];
  if (!forceReload && _subjectCatalogCache.has(courseId)) {
    return _subjectCatalogCache.get(courseId);
  }

  const snap = await db.collection('exams')
    .where('courseId', '==', courseId)
    .get();
  const exams = snap.docs
    .map(d => ({ ...d.data(), id: d.id }))
    .sort((a, b) => (b.year || 0) - (a.year || 0));
  const subjects = collectQuestionSubjects(exams.flatMap(exam => exam.questions || []));
  _subjectCatalogCache.set(courseId, subjects);
  return subjects;
}

function _normalizeSubjectKey(value) {
  return normalizeQuestionSubject(value)
    .toLowerCase()
    .replace(/[\s\u200f\u200e]/g, '');
}

function levenshteinDistance(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  const prev = new Array(t.length + 1);
  const curr = new Array(t.length + 1);
  for (let j = 0; j <= t.length; j++) prev[j] = j;
  for (let i = 1; i <= s.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + cost
      );
    }
    for (let j = 0; j <= t.length; j++) prev[j] = curr[j];
  }
  return prev[t.length];
}

function getCourseSubjectSuggestions(courseId = document.getElementById('ae-course')?.value || '') {
  const courseSubjects = courseId ? (_subjectCatalogCache.get(courseId) || []) : [];
  const draftSubjects = collectQuestionSubjects(parsedQuestions);
  return [...new Set([...courseSubjects, ...draftSubjects])].sort((a, b) => a.localeCompare(b, 'he'));
}

function scoreSubjectSuggestion(subject, query) {
  const s = _normalizeSubjectKey(subject);
  const q = _normalizeSubjectKey(query);
  if (!q) return 1;
  if (s === q) return 1000;
  if (s.startsWith(q)) return 900 - s.length;
  if (s.includes(q)) return 700 - s.indexOf(q);
  if (q.includes(s)) return 650 - s.length;
  const dist = levenshteinDistance(s, q);
  if (dist <= 2) return 600 - dist * 40;
  if (dist <= 4) return 420 - dist * 25;
  return 0;
}

const _subjectAutocompleteState = {
  activeInput: null,
  hideTimer: null,
  suppressNextOpen: false,
  aiSuggestion: null,
  aiLoading: false,
  aiAbortController: null,
  repositionRaf: null,
};

function hideSubjectAutocomplete() {
  const panel = document.getElementById('subject-suggestions');
  if (panel) {
    panel.style.display = 'none';
    panel.innerHTML = '';
    panel.dataset.open = '0';
  }
  if (_subjectAutocompleteState.aiAbortController) {
    _subjectAutocompleteState.aiAbortController.abort();
    _subjectAutocompleteState.aiAbortController = null;
  }
  _subjectAutocompleteState.aiSuggestion = null;
  _subjectAutocompleteState.aiLoading = false;
  _subjectAutocompleteState.activeInput = null;
}

function scheduleHideSubjectAutocomplete() {
  clearTimeout(_subjectAutocompleteState.hideTimer);
  _subjectAutocompleteState.hideTimer = setTimeout(() => hideSubjectAutocomplete(), 120);
}

function positionSubjectAutocomplete(input) {
  const panel = document.getElementById('subject-suggestions');
  if (!panel || !input) return;
  const rect = input.getBoundingClientRect();
  const minWidth = Math.max(320, Math.round(rect.width));
  const left = Math.min(Math.max(12, Math.round(rect.left)), Math.max(12, window.innerWidth - minWidth - 12));
  panel.style.top = `${Math.round(rect.bottom + 8)}px`;
  panel.style.left = `${left}px`;
  panel.style.width = `${minWidth}px`;
  panel.style.maxWidth = `${Math.max(320, window.innerWidth - 24)}px`;
}

function scheduleSubjectAutocompleteReposition() {
  if (_subjectAutocompleteState.repositionRaf) return;
  _subjectAutocompleteState.repositionRaf = requestAnimationFrame(() => {
    _subjectAutocompleteState.repositionRaf = null;
    if (_subjectAutocompleteState.activeInput) {
      positionSubjectAutocomplete(_subjectAutocompleteState.activeInput);
    }
  });
}

function renderSubjectAutocomplete(input) {
  const panel = document.getElementById('subject-suggestions');
  if (!panel || !input) return [];

  const query = normalizeQuestionSubject(input.value || '');
  const suggestions = getCourseSubjectSuggestions();
  const ranked = suggestions
    .map(subject => ({ subject, score: scoreSubjectSuggestion(subject, query) }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || a.subject.localeCompare(b.subject, 'he'));
  const aiSubject = normalizeQuestionSubject(_subjectAutocompleteState.aiSuggestion || '');
  const aiKey = _normalizeSubjectKey(aiSubject);
  const visible = [];
  if (aiSubject) visible.push({ subject: aiSubject, isAi: true });
  for (const item of ranked) {
    if (visible.length >= 8) break;
    if (aiKey && _normalizeSubjectKey(item.subject) === aiKey) continue;
    visible.push(item);
  }
  const hasTypedValue = !!query;

  panel.innerHTML = `
    <div class="subject-autocomplete-card" role="listbox" aria-label="נושאים קיימים" onwheel="event.stopPropagation()">
      <div class="subject-autocomplete-head">
        <div class="subject-autocomplete-head-main">
          <span>נושאים בקורס</span>
          <span class="subject-autocomplete-count">${suggestions.length}</span>
        </div>
        <button type="button" class="subject-autocomplete-action" ${_subjectAutocompleteState.aiLoading ? 'disabled' : ''}
          onmousedown="event.preventDefault(); requestSubjectAISuggestion()">
          ${_subjectAutocompleteState.aiLoading ? 'מחשב...' : '✨ הצעה עם AI'}
        </button>
      </div>
      <div class="subject-autocomplete-list">
        ${visible.map(({ subject, isAi }, idx) => `
          <button type="button" class="subject-autocomplete-item${isAi ? ' subject-autocomplete-item-ai' : ''}" role="option"
            onmousedown='selectSubjectSuggestion(${JSON.stringify(subject)})'>
            <span class="subject-autocomplete-item-main">${esc(subject)}</span>
            ${isAi ? `<span class="subject-autocomplete-item-tag subject-autocomplete-item-tag-ai">AI</span>` : (idx === 0 && query ? `<span class="subject-autocomplete-item-tag">הכי קרוב</span>` : '')}
          </button>
        `).join('')}
        ${!visible.length ? `<div class="subject-autocomplete-empty">${_subjectAutocompleteState.aiLoading ? 'מפיק הצעה חכמה...' : (hasTypedValue ? 'אין התאמות קרובות' : 'התחל להקליד כדי לראות נושאים')}</div>` : ''}
      </div>
    </div>`;

  panel.dataset.open = '1';
  panel.style.display = 'block';
  panel.style.position = 'fixed';
  panel.style.zIndex = '10000';
  positionSubjectAutocomplete(input);
  return visible;
}

function getSubjectAiSuggestionContext(input) {
  const courseId = document.getElementById('ae-course')?.value || '';
  const courseName = document.getElementById('ae-course')?.selectedOptions?.[0]?.textContent?.trim() || '';
  const suggestions = getCourseSubjectSuggestions(courseId);
  const matchQuestion = input?.id?.match(/^qs-(\d+)$/);
  const matchSub = input?.id?.match(/^ss-(\d+)-(\d+)$/);
  const question = matchQuestion ? parsedQuestions[Number(matchQuestion[1])] : null;
  const parentQuestion = matchSub ? parsedQuestions[Number(matchSub[1])] : null;
  const sub = matchSub ? parsedQuestions[Number(matchSub[1])]?.subs?.[Number(matchSub[2])] : null;
  const fullQuestionText = question
    ? [
        normalizeQuestionSubject(question.text || ''),
        ...(question.subs || question.parts || []).map((part, si) => {
          const partText = normalizeQuestionSubject(part.text || '');
          if (!partText) return '';
          const label = normalizeSubLabel(part.label || part.letter || '', si);
          return `${label} ${partText}`.trim();
        }).filter(Boolean),
      ].filter(Boolean).join('\n')
    : '';
  return {
    courseId,
    courseName,
    suggestions,
    currentValue: normalizeQuestionSubject(input?.value || ''),
    questionText: normalizeQuestionSubject(fullQuestionText || parentQuestion?.text || ''),
    subText: normalizeQuestionSubject(sub?.text || ''),
    subjectScope: sub ? 'סעיף' : 'שאלה',
  };
}

function extractSubjectAiResult(rawText) {
  const text = normalizeQuestionSubject(String(rawText || ''));
  if (!text) return '';
  const withoutFence = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    const parsed = JSON.parse(withoutFence);
    if (typeof parsed === 'string') return normalizeQuestionSubject(parsed);
    if (parsed && typeof parsed === 'object') {
      return normalizeQuestionSubject(parsed.subject || parsed.noun || parsed.topic || '');
    }
  } catch (_) {}
  const firstLine = withoutFence.split(/\r?\n/).map(line => line.trim()).find(Boolean) || withoutFence;
  return normalizeQuestionSubject(firstLine.replace(/^[-*•\d.\s]+/, ''));
}

async function callGenerateQuestionApi(prompt) {
  const user = auth.currentUser;
  if (!user) throw new Error('יש להתחבר כדי להשתמש ב-AI');
  const idToken = await user.getIdToken();
  const res = await fetch('/api/generate-question', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${idToken}`,
    },
    body: JSON.stringify({ prompt }),
    signal: _subjectAutocompleteState.aiAbortController?.signal,
  });

  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    const error = new Error(errData?.error || `Server error: ${res.status}`);
    error.status = res.status;
    throw error;
  }

  let fullText = '';
  const reader = res.body?.getReader();
  if (!reader) return fullText;
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const payload = line.slice(6).trim();
      if (payload === '[DONE]') continue;
      try {
        const chunk = JSON.parse(payload);
        if (chunk.error) throw new Error(chunk.error);
        if (chunk.text) fullText += chunk.text;
      } catch (e) {
        if (e.message && !e.message.startsWith('Unexpected')) throw e;
      }
    }
  }

  return fullText;
}

const SUBJECT_AI_CHUNK_SIZE = 18;
const SUBJECT_AI_ITEM_TEXT_LIMIT = 900;
const SUBJECT_AI_MAX_ATTEMPTS = 3;

function _chunkArray(items, chunkSize) {
  const source = Array.isArray(items) ? items : [];
  const result = [];
  for (let i = 0; i < source.length; i += chunkSize) {
    result.push(source.slice(i, i + chunkSize));
  }
  return result;
}

function _isRetryableAiError(error) {
  const status = Number(error?.status || 0);
  if ([408, 429, 500, 502, 503, 504].includes(status)) return true;
  const msg = String(error?.message || '').toLowerCase();
  return msg.includes('502') || msg.includes('bad gateway') || msg.includes('timeout');
}

async function _callGenerateQuestionApiWithRetry(prompt, maxAttempts = SUBJECT_AI_MAX_ATTEMPTS) {
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await callGenerateQuestionApi(prompt);
    } catch (error) {
      lastError = error;
      if (!_isRetryableAiError(error) || attempt === maxAttempts) throw error;
      await new Promise(resolve => setTimeout(resolve, 350 * attempt));
    }
  }
  throw lastError || new Error('AI request failed');
}

async function requestSubjectAISuggestion() {
  const input = _subjectAutocompleteState.activeInput;
  if (!input) return;
  if (_subjectAutocompleteState.aiLoading) return;

  const ctx = getSubjectAiSuggestionContext(input);
  if (!ctx.questionText && !ctx.subText && !ctx.currentValue) {
    toast('יש לבחור שאלה או להתחיל להקליד כדי לקבל הצעת AI', 'error');
    return;
  }

  _subjectAutocompleteState.aiLoading = true;
  _subjectAutocompleteState.aiSuggestion = null;
  _subjectAutocompleteState.aiAbortController = new AbortController();
  renderSubjectAutocomplete(input);

  const listText = ctx.suggestions.length
    ? ctx.suggestions.map((subject, i) => `${i + 1}. ${subject}`).join('\n')
    : 'אין נושאים קיימים בקורס עדיין';

  const prompt = [
    'אתה עוזר לבחור נושא לשאלה במבחן.',
    'החזר רק JSON תקין בפורמט {"subject":"..."} בלי הסברים ובלי קוד בלוק.',
    'בחר נושא קצר וברור בעברית.',
    'אם יש נושא מתאים ברשימת הנושאים הקיימים, עדיף לבחור אותו בדיוק.',
    'אם אין התאמה טובה, אפשר להציע נושא חדש וקצר.',
    '',
    `סוג הסיווג: ${ctx.subjectScope}`,
    `שם הקורס: ${ctx.courseName || 'לא ידוע'}`,
    `נושא נוכחי שהמשתמש הקליד: ${ctx.currentValue || '—'}`,
    `טקסט השאלה: ${ctx.questionText || '—'}`,
    `טקסט הסעיף: ${ctx.subText || '—'}`,
    '',
    'נושאים קיימים בקורס:',
    listText,
  ].join('\n');

  try {
    const raw = await callGenerateQuestionApi(prompt);
    const subject = extractSubjectAiResult(raw);
    if (!subject) throw new Error('AI לא החזיר נושא תקין');
    _subjectAutocompleteState.aiSuggestion = subject;
  } catch (err) {
    if (err?.name === 'AbortError' || String(err?.message || '').toLowerCase().includes('aborted')) return;
    toast('שגיאה בהצעת AI: ' + err.message, 'error');
  } finally {
    _subjectAutocompleteState.aiLoading = false;
    _subjectAutocompleteState.aiAbortController = null;
    if (_subjectAutocompleteState.activeInput === input) {
      renderSubjectAutocomplete(input);
    }
  }
}

async function openSubjectAutocomplete(input) {
  clearTimeout(_subjectAutocompleteState.hideTimer);
  if (_subjectAutocompleteState.suppressNextOpen) {
    _subjectAutocompleteState.suppressNextOpen = false;
    return [];
  }
  _subjectAutocompleteState.activeInput = input;
  const courseId = document.getElementById('ae-course')?.value || '';
  const token = ++_subjectCatalogRefreshToken;
  if (courseId) await loadCourseSubjectCatalog(courseId, true);
  if (token !== _subjectCatalogRefreshToken) return [];
  return renderSubjectAutocomplete(input);
}

function selectSubjectSuggestion(value) {
  const input = _subjectAutocompleteState.activeInput;
  if (!input) return;
  hideSubjectAutocomplete();
  input.value = value;
  const matchQuestion = input.id.match(/^qs-(\d+)$/);
  const matchSub = input.id.match(/^ss-(\d+)-(\d+)$/);
  if (matchQuestion) {
    updateQuestionSubject(Number(matchQuestion[1]), value);
  } else if (matchSub) {
    updateSubSubject(Number(matchSub[1]), Number(matchSub[2]), value);
  }
  _subjectAutocompleteState.suppressNextOpen = true;
  input.focus();
}

async function refreshSubjectSuggestions(forceReload = false) {
  const courseId = document.getElementById('ae-course')?.value || '';
  const token = ++_subjectCatalogRefreshToken;
  if (courseId) await loadCourseSubjectCatalog(courseId, forceReload === true);
  if (token !== _subjectCatalogRefreshToken) return [];
  if (_subjectAutocompleteState.activeInput) {
    return renderSubjectAutocomplete(_subjectAutocompleteState.activeInput);
  }
  return getCourseSubjectSuggestions(courseId);
}

function onAddExamCourseChange() {
  refreshSubjectSuggestions(true).catch(err => console.warn('refreshSubjectSuggestions failed:', err));
}
window.onAddExamCourseChange = onAddExamCourseChange;

const _subjectAiMapperState = {
  running: false,
  stopRequested: false,
};

function _setSubjectAiStatus(text, isError = false) {
  const el = document.getElementById('asm-status');
  if (!el) return;
  el.textContent = text || '';
  el.style.color = isError ? '#b91c1c' : 'var(--muted)';
}

function _logSubjectAi(text, type = '') {
  const log = document.getElementById('asm-log');
  if (!log) return;
  const row = document.createElement('div');
  row.textContent = text;
  if (type === 'error') row.style.color = '#b91c1c';
  if (type === 'success') row.style.color = '#166534';
  log.prepend(row);
}

function _parseSubjectList(raw) {
  return [...new Set(
    String(raw || '')
      .split(/\r?\n/)
      .map(s => normalizeQuestionSubject(s))
      .filter(Boolean)
  )];
}

function _extractJsonPayload(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;
  const withoutFence = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    return JSON.parse(withoutFence);
  } catch (_) {}
  const start = withoutFence.indexOf('{');
  const end = withoutFence.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(withoutFence.slice(start, end + 1));
    } catch (_) {}
  }
  return null;
}

function _extractAllowedSubject(rawSubject, byKey) {
  const normalized = normalizeQuestionSubject(rawSubject || '');
  if (!normalized) return '';
  const key = _normalizeSubjectKey(normalized);
  return byKey.get(key) || '';
}

function _collectSubjectItemsForExam(exam) {
  const items = [];
  (exam.questions || []).forEach((q, qi) => {
    const questionText = normalizeQuestionSubject(q.text || '');
    const parts = q.subs || q.parts || [];
    const partsText = parts.map((part, si) => {
      const txt = normalizeQuestionSubject(part.text || '');
      if (!txt) return '';
      return `${normalizeSubLabel(part.label || part.letter || '', si)} ${txt}`.trim();
    }).filter(Boolean).join('\n');
    items.push({
      id: `q:${qi}`,
      scope: 'question',
      text: [questionText, partsText].filter(Boolean).join('\n'),
    });
    parts.forEach((part, si) => {
      items.push({
        id: `s:${qi}:${si}`,
        scope: 'sub',
        text: [questionText, normalizeQuestionSubject(part.text || '')].filter(Boolean).join('\n'),
      });
    });
  });
  return items;
}

async function _classifyExamSubjectsWithAi({ courseName, exam, items, allowedSubjects }) {
  const byKey = new Map(allowedSubjects.map(subject => [_normalizeSubjectKey(subject), subject]));
  const subjectList = allowedSubjects.map((subject, idx) => `${idx + 1}. ${subject}`).join('\n');
  const chunks = _chunkArray(items, SUBJECT_AI_CHUNK_SIZE);
  const result = new Map();

  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
    const chunk = chunks[chunkIndex];
    chunk.forEach(item => result.set(item.id, ''));
    const itemsText = chunk.map(item =>
      `- id: ${item.id}\n  scope: ${item.scope}\n  text: ${normalizeQuestionSubject(item.text || '').slice(0, SUBJECT_AI_ITEM_TEXT_LIMIT) || '—'}`
    ).join('\n');
    const chunkIds = new Set(chunk.map(item => item.id));
    const prompt = [
      'אתה ממיין נושאים לשאלות במבחן.',
      'מותר לבחור אך ורק נושא אחד מהרשימה שניתנה.',
      'אם אין התאמה טובה - החזר subject ריק "".',
      'חובה להחזיר שיוכים רק עבור מזהים שמופיעים ברשימת הפריטים.',
      'החזר JSON תקין בלבד בלי הסברים בפורמט:',
      '{"assignments":[{"id":"q:0","subject":"..."}]}',
      '',
      `שם הקורס: ${courseName || 'לא ידוע'}`,
      `שם המבחן: ${normalizeQuestionSubject(exam.title || '') || 'ללא כותרת'}`,
      `אצווה: ${chunkIndex + 1}/${chunks.length}`,
      '',
      'רשימת נושאים אפשריים:',
      subjectList,
      '',
      'פריטים לסיווג:',
      itemsText,
    ].join('\n');

    const raw = await _callGenerateQuestionApiWithRetry(prompt);
    const parsed = _extractJsonPayload(raw);
    if (!parsed || !Array.isArray(parsed.assignments)) continue;

    parsed.assignments.forEach(entry => {
      const id = normalizeQuestionSubject(entry?.id || '');
      if (!id || !chunkIds.has(id)) return;
      result.set(id, _extractAllowedSubject(entry?.subject || '', byKey));
    });
  }
  return result;
}

function _applyExamSubjectAssignments(exam, assignments) {
  let changed = 0;
  const questions = Array.isArray(exam.questions) ? exam.questions : [];
  questions.forEach((q, qi) => {
    const questionId = `q:${qi}`;
    if (assignments.has(questionId)) {
      const nextQuestionSubject = assignments.get(questionId) || '';
      const currentQuestionSubject = normalizeQuestionSubject(q.subject || '');
      const currentQuestionTopic = normalizeQuestionSubject(q.topic || '');
      if (currentQuestionSubject !== nextQuestionSubject || currentQuestionTopic !== nextQuestionSubject) {
        q.subject = nextQuestionSubject;
        if (Object.prototype.hasOwnProperty.call(q, 'topic') || currentQuestionTopic) {
          q.topic = nextQuestionSubject;
        }
        changed++;
      }
    }
    const parts = q.subs || q.parts || [];
    parts.forEach((part, si) => {
      const partId = `s:${qi}:${si}`;
      if (assignments.has(partId)) {
        const nextPartSubject = assignments.get(partId) || '';
        const currentPartSubject = normalizeQuestionSubject(part.subject || '');
        const currentPartTopic = normalizeQuestionSubject(part.topic || '');
        if (currentPartSubject !== nextPartSubject || currentPartTopic !== nextPartSubject) {
          part.subject = nextPartSubject;
          if (Object.prototype.hasOwnProperty.call(part, 'topic') || currentPartTopic) {
            part.topic = nextPartSubject;
          }
          changed++;
        }
      }
    });
  });
  return changed;
}

function _clearExamSubjectAssignments(exam) {
  let changed = 0;
  const questions = Array.isArray(exam.questions) ? exam.questions : [];
  questions.forEach(q => {
    const currentQuestionSubject = normalizeQuestionSubject(q.subject || '');
    const currentQuestionTopic = normalizeQuestionSubject(q.topic || '');
    if (currentQuestionSubject || currentQuestionTopic) {
      q.subject = '';
      if (Object.prototype.hasOwnProperty.call(q, 'topic') || currentQuestionTopic) {
        q.topic = '';
      }
      changed++;
    }
    const parts = q.subs || q.parts || [];
    parts.forEach(part => {
      const currentPartSubject = normalizeQuestionSubject(part.subject || '');
      const currentPartTopic = normalizeQuestionSubject(part.topic || '');
      if (currentPartSubject || currentPartTopic) {
        part.subject = '';
        if (Object.prototype.hasOwnProperty.call(part, 'topic') || currentPartTopic) {
          part.topic = '';
        }
        changed++;
      }
    });
  });
  return changed;
}

function renderSubjectAiMapperSection() {
  const log = document.getElementById('asm-log');
  if (log && !log.children.length) {
    log.innerHTML = '<div style="color:var(--muted)">בחר קורס כדי להתחיל שיוך.</div>';
  }
  _setSubjectAiStatus(_subjectAiMapperState.running ? 'שיוך נושאים רץ...' : 'מוכן לשיוך נושאים');
  const courseId = document.getElementById('asm-course')?.value || '';
  if (courseId) _loadAsmTopics(courseId);
}

// Fires when the course dropdown changes — load that course's topics from Firestore.
async function onAsmCourseChange() {
  const courseId = document.getElementById('asm-course')?.value || '';
  const container = document.getElementById('asm-topics-list');
  if (!container) return;
  if (!courseId) {
    container.innerHTML = '<span style="color:var(--muted);font-size:.88rem">בחר קורס כדי לטעון נושאים</span>';
    return;
  }
  await _loadAsmTopics(courseId);
}

async function _loadAsmTopics(courseId) {
  const container = document.getElementById('asm-topics-list');
  if (!container) return;
  container.innerHTML = '<span style="color:var(--muted);font-size:.88rem">טוען נושאים...</span>';
  try {
    const topics = await TopicCategorization.fetchCourseTopics(courseId);
    _renderAsmTopicPills(courseId, topics);
  } catch (e) {
    container.innerHTML = `<span style="color:#b91c1c;font-size:.88rem">שגיאה בטעינת נושאים: ${esc(e.message)}</span>`;
  }
}

function _renderAsmTopicPills(courseId, topics) {
  const container = document.getElementById('asm-topics-list');
  if (!container) return;
  if (!topics.length) {
    container.innerHTML = '<span style="color:var(--muted);font-size:.88rem">אין נושאים — הוסף נושאים למטה</span>';
    return;
  }
  container.innerHTML = topics.map(t => `
    <span style="display:inline-flex;align-items:center;gap:.35rem;background:var(--primary-light,#dbeafe);color:var(--primary,#1d4ed8);border-radius:999px;padding:.2rem .75rem;font-size:.84rem;font-weight:500">
      ${esc(t.name)}
      <button onclick="deleteAsmTopic('${esc(courseId)}','${esc(t.id)}')"
              style="background:none;border:none;cursor:pointer;color:inherit;padding:0;line-height:1;font-size:.95rem"
              title="מחק נושא ${esc(t.name)}">×</button>
    </span>`).join('');
}

async function addAsmTopic() {
  const courseId = document.getElementById('asm-course')?.value || '';
  if (!courseId) { toast('יש לבחור קורס תחילה', 'error'); return; }
  const input = document.getElementById('asm-new-topic-name');
  const name = (input?.value || '').trim();
  if (!name) { toast('יש להזין שם נושא', 'error'); return; }
  try {
    await TopicCategorization.upsertTopic(courseId, { name });
    if (input) input.value = '';
    await _loadAsmTopics(courseId);
    toast(`נושא "${name}" נוסף`, 'success');
  } catch (e) {
    toast('שגיאה בהוספת נושא: ' + e.message, 'error');
  }
}

async function deleteAsmTopic(courseId, topicId) {
  if (!confirm(`למחוק את הנושא "${topicId}"?`)) return;
  try {
    await TopicCategorization.deleteTopic(courseId, topicId);
    await _loadAsmTopics(courseId);
    toast('נושא נמחק', 'success');
  } catch (e) {
    toast('שגיאה במחיקת נושא: ' + e.message, 'error');
  }
}

async function importAsmTopicsFromText() {
  const courseId = document.getElementById('asm-course')?.value || '';
  if (!courseId) { toast('יש לבחור קורס תחילה', 'error'); return; }
  const raw = document.getElementById('asm-import-text')?.value || '';
  const names = [...new Set(raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
  if (!names.length) { toast('יש להזין לפחות נושא אחד', 'error'); return; }
  let added = 0;
  for (const name of names) {
    try { await TopicCategorization.upsertTopic(courseId, { name }); added++; }
    catch (e) { console.warn('upsertTopic failed for', name, e.message); }
  }
  const el = document.getElementById('asm-import-text');
  if (el) el.value = '';
  await _loadAsmTopics(courseId);
  toast(`יובאו ${added} נושאים`, 'success');
}

async function resetCourseTopicsUI(mode) {
  const courseId = document.getElementById('asm-course')?.value || '';
  if (!courseId) { toast('יש לבחור קורס תחילה', 'error'); return; }
  const label = mode === 'assignments_and_topics' ? 'שיוכים ונושאים' : 'שיוכים';
  if (!confirm(`למחוק את כל ה${label} של הקורס?\nפעולה זו תמחק את כל השיוכים הקיימים.`)) {
    toast('איפוס בוטל', '');
    return;
  }
  try {
    _setSubjectAiStatus('מאפס...');
    const result = await TopicCategorization.resetCourseTopics(courseId, mode);
    _logSubjectAi(`🗑️ איפוס הושלם: ${result.deletedAssignments} שיוכים, ${result.deletedTopics} נושאים`, 'success');
    _setSubjectAiStatus('איפוס הושלם');
    await _loadAsmTopics(courseId);
    toast('איפוס הושלם', 'success');
  } catch (e) {
    toast('שגיאה באיפוס: ' + e.message, 'error');
    _setSubjectAiStatus('שגיאה באיפוס', true);
  }
}

function stopSubjectAiMapper() {
  if (!_subjectAiMapperState.running) return;
  _subjectAiMapperState.stopRequested = true;
  _logSubjectAi('⏹️ התקבלה בקשת עצירה — מסיים את המבחן הנוכחי...', 'error');
  _setSubjectAiStatus('עוצר אחרי המבחן הנוכחי...');
}

async function runSubjectAiMapper() {
  if (_subjectAiMapperState.running) return;
  const courseId = document.getElementById('asm-course')?.value || '';
  const courseName = document.getElementById('asm-course')?.selectedOptions?.[0]?.textContent?.trim() || '';
  if (!courseId) { toast('יש לבחור קורס יעד', 'error'); return; }

  const overrideManual = document.getElementById('asm-reset-first')?.checked === true;
  const startBtn = document.getElementById('asm-start-btn');
  const stopBtn = document.getElementById('asm-stop-btn');
  _subjectAiMapperState.running = true;
  _subjectAiMapperState.stopRequested = false;
  if (startBtn) startBtn.disabled = true;
  if (stopBtn) stopBtn.style.display = 'inline-flex';
  _setSubjectAiStatus('טוען מבחנים...');
  _logSubjectAi(`🚀 התחלת שיוך נושאים עם AI עבור הקורס: ${courseName || courseId}`);

  let updatedExams = 0;
  let reviewCount = 0;
  try {
    const snap = await db.collection('exams').where('courseId', '==', courseId).get();
    const exams = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    _logSubjectAi(`ℹ️ נמצאו ${exams.length} מבחנים בקורס`);

    for (let i = 0; i < exams.length; i++) {
      if (_subjectAiMapperState.stopRequested) break;
      const exam = exams[i];
      if (!Array.isArray(exam.questions) || !exam.questions.length) {
        _logSubjectAi(`⏭️ דילוג על מבחן "${exam.title || exam.id}" — אין שאלות`);
        continue;
      }
      _setSubjectAiStatus(`מעבד מבחן ${i + 1}/${exams.length}: ${exam.title || exam.id}`);

      try {
        const result = await TopicCategorization.categorizeExam(courseId, exam.id, {
          overrideManual,
          onProgress: ({ done, total, questionId, proposal, error, skipped }) => {
            if (error) _logSubjectAi(`  ⚠️ שאלה ${questionId}: ${error}`, 'error');
            else if (skipped) _logSubjectAi(`  ↷ שאלה ${questionId}: דילוג (שיוך ידני קיים)`);
            else if (proposal) {
              const scope = proposal.scope === 'clause' ? 'סעיף' : 'שאלה';
              _logSubjectAi(`  ✓ שאלה ${questionId} [${scope}] — ${proposal.relatedness}`);
            }
          },
        });
        updatedExams++;
        reviewCount += result.reviewCount || 0;
        _logSubjectAi(`✅ "${exam.title || exam.id}" — ${result.categorized} שאלות סווגו`, 'success');
      } catch (e) {
        _logSubjectAi(`❌ שגיאה במבחן "${exam.title || exam.id}": ${e.message}`, 'error');
      }
    }

    const stopped = _subjectAiMapperState.stopRequested;
    const summary = `${stopped ? 'נעצר' : 'הושלם'}. עודכנו ${updatedExams} מבחנים${reviewCount ? `, ${reviewCount} שאלות לבדיקה ידנית` : ''}`;
    toast(summary, stopped ? 'error' : 'success');
    _setSubjectAiStatus(summary);
    if (reviewCount) _logSubjectAi(`⚠️ ${reviewCount} שאלות סווגו בביטחון נמוך — מומלץ לבדוק ידנית`, 'error');
  } catch (err) {
    console.error('runSubjectAiMapper error:', err);
    toast('שגיאה בשיוך נושאים: ' + err.message, 'error');
    _setSubjectAiStatus('שגיאה בשיוך נושאים', true);
    _logSubjectAi(`❌ שגיאה: ${err.message}`, 'error');
  } finally {
    _subjectAiMapperState.running = false;
    _subjectAiMapperState.stopRequested = false;
    if (startBtn) startBtn.disabled = false;
    if (stopBtn) stopBtn.style.display = 'none';
  }
}

window.renderSubjectAiMapperSection = renderSubjectAiMapperSection;
window.runSubjectAiMapper = runSubjectAiMapper;
window.stopSubjectAiMapper = stopSubjectAiMapper;

function _sampleQuestionsForPrompt(questions, limit = 3) {
  return (questions || []).slice(0, limit).map((q, i) => ({
    number: q.number || q.index || i + 1,
    text: _truncate(q.text || '', 300),
    isBonus: q.isBonus === true,
    subject: normalizeQuestionSubject(q.subject || q.topic || ''),
    parts: (q.parts || q.subs || []).slice(0, 3).map((p, pi) => ({
      letter: normalizeSubLabel(p.letter || p.label || '', pi),
      text: _truncate(p.text || '', 220),
    }))
  }));
}

async function getApprovedFewShotExamples({ courseId = '', titleHint = '', filenameHint = '', limit = FEW_SHOT_MAX_EXAMPLES } = {}) {
  try {
    const key = JSON.stringify({ courseId: courseId || '', titleHint: titleHint || '', filenameHint: filenameHint || '', limit });
    if (_fewShotCache.has(key)) return _fewShotCache.get(key);

    const snap = await db.collection('parse_examples')
      .where('approved', '==', true)
      .limit(80)
      .get();

    const queryTokens = _tokenizeForSimilarity(`${titleHint || ''} ${filenameHint || ''}`);
    const scored = snap.docs.map(d => ({ id: d.id, ...d.data() })).map(ex => {
      const exTokens = _tokenizeForSimilarity(`${ex.title || ''} ${ex.filenameHint || ''} ${ex.titlePattern || ''}`);
      const overlap = _overlapScore(queryTokens, exTokens);
      const courseBoost = (courseId && ex.courseId === courseId) ? 0.45 : 0;
      const qualityBoost = typeof ex.parseQualityScore === 'number'
        ? Math.max(0, Math.min(1, ex.parseQualityScore / 100)) * 0.2
        : 0;
      return { ex, score: overlap + courseBoost + qualityBoost };
    });

    const best = scored
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .filter(x => x.score > 0.05)
      .map(x => x.ex);

    _fewShotCache.set(key, best);
    return best;
  } catch (e) {
    console.warn('Few-shot retrieval skipped:', e.message);
    return [];
  }
}

function buildFewShotPromptBlock(examples = []) {
  if (!examples.length) return '';
  const rows = examples.map((ex, i) => {
    const payload = {
      metadata: {
        courseName: ex.metadata?.courseName || ex.courseName || null,
        lecturers: ex.metadata?.lecturers || ex.lecturers || [],
        year: ex.metadata?.year || ex.year || null,
        semester: ex.metadata?.semester || ex.semester || null,
        moed: ex.metadata?.moed || ex.moed || null,
      },
      questions: _sampleQuestionsForPrompt(ex.questions || [], 3),
    };
    return `דוגמה ${i + 1} (מאושרת):\n${JSON.stringify(payload)}`;
  }).join('\n\n');

  return `\n\n════ דוגמאות מאושרות ללמידת סגנון (Few-shot) ════\n` +
    `חקה את מבנה הפלט, חלוקת הסעיפים, וסגנון LaTeX כפי שמודגם בדוגמאות.\n` +
    `אל תעתיק תוכן מילולי לא רלוונטי; שמור על דיוק לטקסט הקלט הנוכחי בלבד.\n\n` +
    rows + `\n\n`;
}

function computeParseQuality(result, context = {}) {
  const questions = result?.questions || [];
  const metadata  = result?.metadata || {};
  const flags = [];
  let score = 100;

  if (!questions.length) {
    score -= 85;
    flags.push('לא זוהו שאלות');
  }

  const avgLen = questions.length
    ? questions.reduce((s, q) => s + String(q.text || '').trim().length, 0) / questions.length
    : 0;
  if (questions.length && avgLen < 24) {
    score -= 18;
    flags.push('טקסט שאלות קצר מהרגיל');
  }

  const emptyQuestions = questions.filter(q => !String(q.text || '').trim() && !(q.subs || []).length).length;
  if (emptyQuestions > 0) {
    score -= Math.min(22, emptyQuestions * 8);
    flags.push(`יש ${emptyQuestions} שאלות ריקות`);
  }

  const noPartsRatio = questions.length
    ? (questions.filter(q => !(q.subs || []).length).length / questions.length)
    : 1;
  if (questions.length >= 4 && noPartsRatio > 0.9) {
    score -= 10;
    flags.push('רוב השאלות ללא סעיפים');
  }

  if (!metadata.year) { score -= 6; flags.push('שנה חסרה במטאדאטה'); }
  if (!metadata.semester) { score -= 5; flags.push('סמסטר חסר במטאדאטה'); }
  if (!metadata.moed) { score -= 5; flags.push('מועד חסר במטאדאטה'); }

  const allText = questions.map(q => String(q.text || '')).join(' ');
  const dollarCount = (allText.match(/\$/g) || []).length;
  if (dollarCount % 2 !== 0) {
    score -= 8;
    flags.push('ייתכן LaTeX לא מאוזן ($)');
  }

  const filenameInfo = _parseFilenameHint(context.filenameHint || '');
  if (filenameInfo.year && metadata.year && Number(filenameInfo.year) !== Number(metadata.year)) {
    score -= 7;
    flags.push('שנה לא תואמת לשם הקובץ');
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  const confidence = score >= 85 ? 'high' : score >= LOW_CONFIDENCE_THRESHOLD ? 'medium' : 'low';

  return {
    score,
    confidence,
    flags,
    needsManualReview: score < LOW_CONFIDENCE_THRESHOLD,
  };
}

async function saveParseExample(exam, opts = {}) {
  if (!exam?.id) return;
  const approved = opts.approved === true;
  const quality = opts.quality || null;
  const payload = {
    examId: exam.id,
    approved,
    source: opts.source || 'single',
    title: exam.title || '',
    titlePattern: (exam.title || '').replace(/\d/g, '#'),
    filenameHint: opts.filenameHint || null,
    courseId: exam.courseId || null,
    year: exam.year || null,
    semester: exam.semester || null,
    moed: exam.moed || null,
    lecturers: exam.lecturers || [],
    metadata: {
      courseName: opts.courseName || null,
      lecturers: exam.lecturers || [],
      year: exam.year || null,
      semester: exam.semester || null,
      moed: exam.moed || null,
    },
    questions: (exam.questions || []).map((q, i) => ({
      number: q.index || i + 1,
      text: q.text || '',
      isBonus: q.isBonus === true,
      parts: (q.subs || []).map(s => ({ letter: s.label || '', text: s.text || '' })),
    })),
    parsedModel: exam.parsedModel || null,
    parseQualityScore: quality?.score ?? null,
    parseConfidence: quality?.confidence ?? null,
    parseFlags: quality?.flags || [],
    updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
    updatedBy: adminUser?.email || 'admin',
  };

  await db.collection('parse_examples').doc(`exam_${exam.id}`).set(payload, { merge: true });
  _fewShotCache.clear();
}

/**
 * Phase 3 helper: export approved examples as JSONL for optional fine-tune/open-model workflows.
 * This is optional and invoked manually from console: exportApprovedExamplesForFineTune()
 */
async function exportApprovedExamplesForFineTune(limit = 300) {
  const snap = await db.collection('parse_examples')
    .where('approved', '==', true)
    .limit(Math.max(1, Math.min(limit, 1000)))
    .get();

  const lines = snap.docs.map(d => d.data()).map(ex => {
    const input = {
      filenameHint: ex.filenameHint || ex.title || '',
      metadataHint: ex.metadata || {},
      instruction: 'חלץ מטאדאטה ושאלות בפורמט JSON תקני',
    };
    const output = {
      metadata: ex.metadata || {},
      questions: ex.questions || [],
    };
    return JSON.stringify({ input, output, tags: { courseId: ex.courseId || null, examId: ex.examId || null } });
  });

  const blob = new Blob([lines.join('\n')], { type: 'application/jsonl;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `parse-examples-approved-${Date.now()}.jsonl`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);

  await db.collection('model_training_exports').add({
    createdAt: firebase.firestore.FieldValue.serverTimestamp(),
    createdBy: adminUser?.email || 'admin',
    examples: lines.length,
    format: 'jsonl',
    note: 'approved parse examples export',
  });

  toast(`📦 יוצאו ${lines.length} דוגמאות לאימון`, 'success');
}

/* ── Multi-lecturer widget ─────────────────────────────── */
let _lecturers = [];

function addLecturer() {
  const inp = document.getElementById('ae-lecturer-input');
  if (!inp) return;
  const name = inp.value.trim();
  if (!name) return;
  if (_lecturers.includes(name)) { toast('מרצה זה כבר נוסף', 'error'); inp.value = ''; return; }
  _lecturers.push(name);
  inp.value = '';
  _renderLecturersWidget();
}

function removeLecturer(idx) {
  _lecturers.splice(idx, 1);
  _renderLecturersWidget();
}

function _renderLecturersWidget() {
  const el = document.getElementById('lecturers-list');
  if (!el) return;
  el.innerHTML = _lecturers.length
    ? _lecturers.map((n, i) => `<span class="lecturer-tag">
        <span class="lecturer-tag-name">${esc(n)}</span>
        <button class="lecturer-tag-rm" onclick="removeLecturer(${i})" title="הסר">✕</button>
      </span>`).join('')
    : '<span class="lecturer-empty">לא נוספו מרצים</span>';
}

function _setLecturers(val) {
  _lecturers = Array.isArray(val) ? val.filter(Boolean)
             : (val ? [val] : []);
  _renderLecturersWidget();
}

function _fmtLecturers(val) {
  if (!val) return '-';
  return Array.isArray(val) ? val.map(esc).join(', ') : esc(val);
}

function _clearLecturers() {
  _lecturers = [];
  const inp = document.getElementById('ae-lecturer-input');
  if (inp) inp.value = '';
  _renderLecturersWidget();
}

/* ── Assigned lecturers (uid-based) widget ─────────────── */
// Each entry: { uid, label }
let _assignedLecturers = [];
let _instructorOptionsCache = null; // [{ uid, email, displayName }]

async function _loadInstructorOptions() {
  if (_instructorOptionsCache) return _instructorOptionsCache;
  try {
    // Accept both canonical 'instructor' and legacy Hebrew 'מרצה' role values
    const snap = await db.collection('users').where('role', 'in', ['instructor', 'מרצה']).get();
    const seen = new Set();
    _instructorOptionsCache = snap.docs
      .map(d => {
        const data = d.data() || {};
        return { uid: d.id, email: data.email || '', displayName: data.displayName || '' };
      })
      .filter(u => { if (seen.has(u.uid)) return false; seen.add(u.uid); return true; })
      .sort((a, b) => (a.email || '').localeCompare(b.email || ''));
  } catch (e) {
    console.warn('_loadInstructorOptions failed:', e.message);
    _instructorOptionsCache = [];
  }
  return _instructorOptionsCache;
}

async function _populateAssignedLecturerSelect() {
  const sel = document.getElementById('ae-assigned-lecturer-select');
  if (!sel) return;
  const list = await _loadInstructorOptions();
  const taken = new Set(_assignedLecturers.map(a => a.uid));
  const opts = list
    .filter(u => !taken.has(u.uid))
    .map(u => {
      const label = u.displayName ? `${u.displayName} <${u.email}>` : u.email || u.uid;
      return `<option value="${esc(u.uid)}">${esc(label)}</option>`;
    }).join('');
  sel.innerHTML = `<option value="">— בחר מרצה רשום —</option>${opts}`;
}

function _renderAssignedLecturersWidget() {
  const el = document.getElementById('assigned-lecturers-list');
  if (!el) return;
  el.innerHTML = _assignedLecturers.length
    ? _assignedLecturers.map((a, i) => `<span class="lecturer-tag">
        <span class="lecturer-tag-name">${esc(a.label || a.uid)}</span>
        <button class="lecturer-tag-rm" onclick="removeAssignedLecturer(${i})" title="הסר">✕</button>
      </span>`).join('')
    : '<span class="lecturer-empty">לא שויכו מרצים</span>';
  _populateAssignedLecturerSelect();
}

async function addAssignedLecturer() {
  const sel = document.getElementById('ae-assigned-lecturer-select');
  if (!sel) return;
  const uid = sel.value;
  if (!uid) return;
  if (_assignedLecturers.some(a => a.uid === uid)) return;
  const list = await _loadInstructorOptions();
  const u = list.find(x => x.uid === uid);
  const label = u ? (u.displayName ? `${u.displayName} <${u.email}>` : u.email || uid) : uid;
  _assignedLecturers.push({ uid, label });
  sel.value = '';
  _renderAssignedLecturersWidget();
}

function removeAssignedLecturer(idx) {
  _assignedLecturers.splice(idx, 1);
  _renderAssignedLecturersWidget();
}

async function _setAssignedLecturers(uids) {
  if (!Array.isArray(uids)) uids = [];
  const list = await _loadInstructorOptions();
  _assignedLecturers = uids.filter(Boolean).map(uid => {
    const u = list.find(x => x.uid === uid);
    const label = u ? (u.displayName ? `${u.displayName} <${u.email}>` : u.email || uid) : uid;
    return { uid, label };
  });
  _renderAssignedLecturersWidget();
}

function _clearAssignedLecturers() {
  _assignedLecturers = [];
  _renderAssignedLecturersWidget();
}

/* ── FIREBASE AUTH (Admin login) ───────────────────────────── */
let adminUser = null; // Firebase user object

function showLoginScreen() {
  document.getElementById('adm-login').style.display = '';
  document.getElementById('adm-app').style.display   = 'none';
}

function showAdminApp() {
  document.getElementById('adm-login').style.display = 'none';
  document.getElementById('adm-app').style.display   = 'flex';
  initAdmin();
}

async function adminLogin() {
  const email = document.getElementById('adm-email').value.trim().toLowerCase();
  const pass  = document.getElementById('adm-pass').value;
  const err   = document.getElementById('adm-err');
  err.classList.remove('show');

  if (!email || !pass) {
    err.textContent = 'נא למלא אימייל וסיסמה';
    err.classList.add('show');
    return;
  }

  // Pre-check: is this email an admin? (quick check before Auth round-trip)
  // Full role verification happens after sign-in via Firestore
  const btn = document.querySelector('#adm-login .btn-primary');
  if (btn) { btn.disabled = true; btn.textContent = 'מתחבר...'; }

  try {
    const cred = await auth.signInWithEmailAndPassword(email, pass);

    // Verify role from Firestore after sign-in
    const userDoc = await db.collection('users').doc(cred.user.uid).get();
    if (!userDoc.exists || userDoc.data()?.role !== 'admin') {
      await auth.signOut();
      err.textContent = 'אין הרשאת גישה לפאנל הניהול';
      err.classList.add('show');
      return;
    }

    adminUser = { ...cred.user, role: 'admin' };
    showAdminApp();
  } catch (e) {
    console.error('adminLogin error:', e.code, e.message);
    const messages = {
      // auth/user-not-found is no longer emitted by newer Firebase SDK versions.
      // Kept here for emulator / legacy SDK compatibility only.
      'auth/user-not-found':       'אימייל לא קיים במערכת',
      'auth/wrong-password':       'סיסמה שגויה',
      // auth/invalid-login-credentials replaces both auth/wrong-password and
      // auth/user-not-found in newer SDK versions — use a generic message to
      // avoid leaking whether the email or password is incorrect (user enumeration).
      'auth/invalid-login-credentials': 'אימייל או סיסמה שגויים',
      'auth/invalid-credential':   'אימייל או סיסמה שגויים',
      'auth/invalid-email':        'פורמט אימייל לא תקין',
      'auth/too-many-requests':    'יותר מדי ניסיונות — נסה שוב מאוחר יותר',
      'auth/network-request-failed': 'שגיאת רשת — בדוק חיבור לאינטרנט',
    };
    err.textContent = messages[e.code] || 'שגיאת התחברות — נסה שוב';
    err.classList.add('show');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'כניסה ←'; }
  }
}

async function adminLogout() {
  await auth.signOut();
  adminUser = null;
  showLoginScreen();
}

document.addEventListener('DOMContentLoaded', () => {
  // Show dev-mode banner when running on localhost (emulator)
  if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
    const banner = document.getElementById('dev-banner');
    if (banner) banner.style.display = 'block';
  }

  document.getElementById('adm-pass')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') adminLogin();
  });
  document.getElementById('adm-email')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') adminLogin();
  });
  document.addEventListener('click', e => {
    const panel = document.getElementById('subject-suggestions');
    const active = _subjectAutocompleteState.activeInput;
    if (!panel || panel.style.display === 'none') return;
    if (panel.contains(e.target)) return;
    if (active && active.contains && active.contains(e.target)) return;
    hideSubjectAutocomplete();
  });
  window.addEventListener('scroll', scheduleSubjectAutocompleteReposition, true);
  window.addEventListener('resize', scheduleSubjectAutocompleteReposition);

  // Listen for auth state changes
  auth.onAuthStateChanged(async (user) => {
    if (user) {
      const userDoc = await db.collection('users').doc(user.uid).get();
      const userData = userDoc.exists ? userDoc.data() : null;

      // ── Forced password change gate ─────────────────────────
      // If an admin flagged this account, block admin panel access
      // and bounce to the main app where the change-password UI lives.
      if (userData?.mustChangePassword === true) {
        try { sessionStorage.setItem('vaultau_forced_pw_redirect', '1'); } catch (_) {}
        // Don't sign out — keep the session so course.js can clear the flag
        // after they set a new password.
        location.href = '/index.html';
        return;
      }

      if (userData?.role === 'admin') {
        adminUser = { ...user, role: 'admin' };
        // Stamp initial history state so Back works from first section
        if (!history.state?.section) {
          history.replaceState({ section: 'dashboard' }, '');
        }
        showAdminApp();
      } else {
        showLoginScreen();
      }
    } else {
      showLoginScreen();
    }
  });

  // Browser Back / Forward — restore admin section
  window.addEventListener('popstate', (e) => {
    if (!adminUser) return; // not logged in — ignore
    const section = e.state?.section || 'dashboard';
    // Call internal _showSection without pushing another history entry
    _applySectionUI(section);
  });
});

/* ── INIT ─────────────────────────────────────────────────── */
async function initAdmin() {
  try {
    setupUploadZone();
    setupBulkZone();
    setupBulkSolZone();

    // Load only the data needed by the visible dashboard during startup.
    await Promise.all([
      populateAllSelects(),
      refreshDashboard(),
    ]);

    loadApiKeys();
    _loadReportsBadge();
    _renderLecturersWidget();
    // ── Auto-add lecturer when user leaves the input field ───────
    const lecInp = document.getElementById('ae-lecturer-input');
    if (lecInp) {
      lecInp.addEventListener('blur', () => {
        if (lecInp.value.trim()) addLecturer();
      });
    }
  } catch (e) {
    console.error('Init error:', e);
    toast('שגיאה בטעינה: ' + e.message, 'error');
  }
}

/* ── NAV ─────────────────────────────────────────────────── */
// Internal — only updates UI, no history push (used by popstate)
function _applySectionUI(name) {
  document.querySelectorAll('.adm-section').forEach(s => s.classList.remove('active'));
  document.querySelectorAll('.admin-nav a').forEach(a => a.classList.remove('active'));
  const sec = document.getElementById('sec-' + name);
  if (sec) sec.classList.add('active');
  const nav = document.getElementById('nav-' + name);
  if (nav) nav.classList.add('active');
  if (name === 'manage')      renderManageTable();
  if (name === 'dashboard')   refreshDashboard();
  if (name === 'courses')     renderCoursesList();
  if (name === 'purchases')   renderStoreCoursesAdmin();
  if (name === 'add-exam')    { populateAllSelects(); _renderAssignedLecturersWidget(); }
  if (name === 'users')       renderUserStats();
  if (name === 'manage-users') renderManageUsers();
  if (name === 'survey')      { populateAllSelects(); renderSurveyManager(); }
  if (name === 'reports')     renderReportsSection();
  if (name === 'ai-monitor')  renderAIMonitor();
  if (name === 'subject-ai')  renderSubjectAiMapperSection();
  if (name === 'broadcast')   renderBroadcastSection();
}

// Public — called from nav clicks; pushes history entry
function showSection(name) {
  _applySectionUI(name);
  history.pushState({ section: name }, '');
}

async function populateAllSelects() {
  try {
    const courses = await fetchCourses();
    const opts = courses.map(c =>
      `<option value="${c.id}">${esc(c.name)} (${esc(c.code)})</option>`
    ).join('');
    ['ae-course', 'manage-filter', 'an-filter', 'bulk-course', 'bc-course', 'asm-course', 'survey-course-select'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.innerHTML =
        (id === 'manage-filter' || id === 'an-filter' ? '<option value="">כל הקורסים</option>' :
          '<option value="">-- בחר קורס --</option>') + opts;
    });
    refreshSubjectSuggestions().catch(e => console.warn('refreshSubjectSuggestions failed:', e));
  } catch (e) {
    console.error(e);
  }
}

/* ══════════════════════════════════════════════════════════
   LECTURER NORMALIZATION
   Compares detected names against all existing lecturer
   names in Firestore to reduce OCR errors.
══════════════════════════════════════════════════════════ */

let _knownLecturers = null; // cached flat list of all lecturer names in the system

async function loadKnownLecturers() {
  if (_knownLecturers) return _knownLecturers;
  try {
    const snap = await db.collection('exams').get();
    const names = new Set();
    snap.docs.forEach(d => {
      const lecs = d.data().lecturers;
      if (Array.isArray(lecs)) lecs.forEach(n => { if (n) names.add(n.trim()); });
    });
    _knownLecturers = [...names];
  } catch (e) {
    _knownLecturers = [];
  }
  return _knownLecturers;
}

/**
 * Read the manual lecturer list from the bulk textarea.
 * Returns a cleaned array of names (one per line, no titles).
 */
function getBulkKnownLecturers() {
  const ta = document.getElementById('bulk-known-lecturers');
  if (!ta || !ta.value.trim()) return [];
  return ta.value
    .split('\n')
    .map(line => line
      .trim()
      .replace(/^(ד"ר|פרופ'|פרופסור|Prof\.|Dr\.|Assoc\.)\s*/i, '')
      .trim()
    )
    .filter(Boolean);
}

/**
 * For each detected lecturer name, check if it is similar enough
 * to a known name in the system and replace it if so.
 * manualList (optional) takes priority over Firestore names.
 */
async function normalizeLecturerNames(detectedNames, manualList) {
  if (!detectedNames || !detectedNames.length) return detectedNames;

  const hasManual = manualList && manualList.length > 0;

  if (hasManual) {
    // Manual list: only keep names that match something in the list.
    // Use word-level matching so partial OCR names still match.
    return detectedNames
      .map(detected => {
        let bestName  = null;
        let bestScore = 0;
        manualList.forEach(k => {
          const score = _lecturerMatchScore(detected, k);
          if (score > bestScore) { bestScore = score; bestName = k; }
        });
        return bestScore >= 0.40 ? bestName : null;
      })
      .filter(Boolean);
  }

  // No manual list → Firestore fallback, keep original if no match
  const firestoreNames = await loadKnownLecturers();
  if (!firestoreNames.length) return detectedNames;

  return detectedNames.map(detected => {
    let bestName  = detected;
    let bestScore = 0;
    firestoreNames.forEach(k => {
      const score = _lecturerMatchScore(detected, k);
      if (score > bestScore) { bestScore = score; bestName = k; }
    });
    return bestScore >= 0.40 ? bestName : detected;
  });
}

/* ══════════════════════════════════════════════════════════
   BULK UPLOAD
══════════════════════════════════════════════════════════ */

let _bulkFiles = []; // Array of File objects
let _bulkSolFiles = []; // Array of File objects for solution PDFs

function onBulkFilesSelected(input) {
  const files = Array.from(input.files || []);
  if (!files.length) return;
  files.forEach(f => {
    if (!_bulkFiles.find(x => x.name === f.name)) _bulkFiles.push(f);
  });
  renderBulkFileList();
  input.value = ''; // reset so same file can be re-added after clear
}

function renderBulkFileList() {
  const list = document.getElementById('bulk-file-list');
  if (!list) return;

  if (!_bulkFiles.length) {
    list.style.display = 'none';
    updateBulkStartBtn();
    return;
  }

  list.style.display = 'flex';
  updateBulkStartBtn();

  list.innerHTML = _bulkFiles.map((f, i) => `
    <div id="bulk-file-row-${i}" style="display:flex;align-items:center;gap:.6rem;padding:.5rem .75rem;
         background:var(--bg,#f9fafb);border:1.5px solid var(--border,#e5e7eb);border-radius:8px">
      <span style="font-size:1.1rem">📄</span>
      <span style="flex:1;font-size:.85rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(f.name)}</span>
      <span style="font-size:.75rem;color:var(--muted)">${(f.size/1024).toFixed(0)} KB</span>
      <span id="bulk-status-${i}" style="font-size:.8rem;min-width:60px;text-align:center"></span>
      <button class="btn btn-danger btn-sm" onclick="removeBulkFile(${i})" style="flex-shrink:0">✕</button>
    </div>`).join('');

  // Setup drag-and-drop on zone
  const zone = document.getElementById('bulk-zone');
  if (zone) {
    zone.querySelector('.uz-text').textContent = `${_bulkFiles.length} קבצים נבחרו`;
    zone.querySelector('.uz-sub').textContent  = 'לחץ להוספת קבצים נוספים';
  }
}

function removeBulkFile(i) {
  _bulkFiles.splice(i, 1);
  renderBulkFileList();
}

function clearBulkFiles() {
  _bulkFiles = [];
  _bulkSolFiles = [];
  const zone = document.getElementById('bulk-zone');
  if (zone) {
    zone.querySelector('.uz-text').textContent = 'גרור מספר קבצי PDF לכאן';
    zone.querySelector('.uz-sub').textContent  = 'או לחץ לבחירה — ניתן לבחור מספר קבצים בו-זמנית';
  }
  const solZone = document.getElementById('bulk-sol-zone');
  if (solZone) {
    solZone.querySelector('.uz-text').textContent = 'גרור קבצי פתרונות לכאן';
    solZone.querySelector('.uz-sub').textContent  = 'או לחץ לבחירה — ניתן לבחור מספר קבצים בו-זמנית';
  }
  renderBulkFileList();
  renderBulkSolFileList();
  const logCard = document.getElementById('bulk-log-card');
  if (logCard) logCard.style.display = 'none';
}

/* ── Bulk solution file management ─────────────────────────── */

function onBulkSolFilesSelected(input) {
  const files = Array.from(input.files || []);
  if (!files.length) return;
  files.forEach(f => {
    if (!_bulkSolFiles.find(x => x.name === f.name)) _bulkSolFiles.push(f);
  });
  renderBulkSolFileList();
  input.value = '';
}

function renderBulkSolFileList() {
  const list = document.getElementById('bulk-sol-file-list');
  if (!list) return;

  if (!_bulkSolFiles.length) {
    list.style.display = 'none';
    updateBulkStartBtn();
    return;
  }

  list.style.display = 'flex';
  updateBulkStartBtn();

  list.innerHTML = _bulkSolFiles.map((f, i) => `
    <div id="bulk-sol-row-${i}" style="display:flex;align-items:center;gap:.6rem;padding:.5rem .75rem;
         background:var(--bg,#f9fafb);border:1.5px solid var(--border,#e5e7eb);border-radius:8px">
      <span style="font-size:1.1rem">📝</span>
      <span style="flex:1;font-size:.85rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(f.name)}</span>
      <span style="font-size:.75rem;color:var(--muted)">${(f.size/1024).toFixed(0)} KB</span>
      <span id="bulk-sol-status-${i}" style="font-size:.8rem;min-width:60px;text-align:center"></span>
      <button class="btn btn-danger btn-sm" onclick="removeBulkSolFile(${i})" style="flex-shrink:0">✕</button>
    </div>`).join('');

  const zone = document.getElementById('bulk-sol-zone');
  if (zone) {
    zone.querySelector('.uz-text').textContent = `${_bulkSolFiles.length} קבצי פתרונות נבחרו`;
    zone.querySelector('.uz-sub').textContent  = 'לחץ להוספת קבצים נוספים';
  }
}

function removeBulkSolFile(i) {
  _bulkSolFiles.splice(i, 1);
  renderBulkSolFileList();
}

function setBulkSolFileStatus(i, icon, color) {
  const el = document.getElementById(`bulk-sol-status-${i}`);
  if (el) { el.textContent = icon; el.style.color = color; }
}

function _normalizeSolutionExamTitleToken(rawToken) {
  const token = String(rawToken || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!token) return [];
  const out = new Set();

  // Canonical format: 2022AB
  if (/^20\d{2}[A-Z]{2}$/.test(token)) out.add(token);

  // Short year format: 22AB -> 2022AB
  const shortYear = token.match(/^(\d{2})([A-Z]{2})$/);
  if (shortYear) out.add(`20${shortYear[1]}${shortYear[2]}`);

  // Prefix + canonical/short: DS2022AB / DS22AB -> 2022AB
  const withPrefixCanonical = token.match(/^[A-Z]{1,6}(20\d{2}[A-Z]{2})$/);
  if (withPrefixCanonical) out.add(withPrefixCanonical[1]);
  const withPrefixShort = token.match(/^[A-Z]{1,6}(\d{2}[A-Z]{2})$/);
  if (withPrefixShort) out.add(`20${withPrefixShort[1]}`);

  // Keep raw token too, for legacy/custom title formats in DB.
  out.add(token);
  return [...out];
}

/** Parse solution filename: e.g. 2022AB_sol.pdf or ds20AA_sol.pdf */
function parseSolFilename(filename) {
  const f = filename.replace(/\.[^/.]+$/, ''); // strip extension
  const m = f.match(/^(.+?)_(sol|all)$/i);
  if (!m) return null;
  const candidates = _normalizeSolutionExamTitleToken(m[1]);
  if (!candidates.length) return null;
  return {
    title: candidates[0],
    candidates,
    type: m[2].toLowerCase(),
  };
}

/** Enable bulk start button when at least one file (exam or solution) is selected */
function updateBulkStartBtn() {
  const btn = document.getElementById('bulk-start-btn');
  if (btn) btn.disabled = !_bulkFiles.length && !_bulkSolFiles.length;
}

function bulkLog(msg, type = '') {
  const log = document.getElementById('bulk-log');
  if (!log) return;
  const colors = { success: '#065f46', error: '#991b1b', info: 'var(--text)', warn: '#92400e' };
  const icons  = { success: '✅', error: '❌', warn: '⚠️', info: '·' };
  const el = document.createElement('div');
  el.style.cssText = `color:${colors[type]||colors.info};padding:.15rem 0;border-bottom:1px solid var(--border,#f3f4f6)`;
  el.textContent = `${icons[type]||''} ${msg}`;
  log.appendChild(el);
  log.scrollTop = log.scrollHeight;
}

function setBulkFileStatus(i, icon, color) {
  const el = document.getElementById(`bulk-status-${i}`);
  if (el) { el.textContent = icon; el.style.color = color; }
}

async function startBulkUpload() {
  const courseId = document.getElementById('bulk-course').value;
  if (!courseId) { toast('נא לבחור קורס', 'error'); return; }
  if (!_bulkFiles.length && !_bulkSolFiles.length) { toast('לא נבחרו קבצים', 'error'); return; }

  const btn = document.getElementById('bulk-start-btn');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ מעלה...'; }

  // Show log
  const logCard = document.getElementById('bulk-log-card');
  const logEl   = document.getElementById('bulk-log');
  if (logCard) logCard.style.display = '';
  if (logEl)   logEl.innerHTML = '';

  // Invalidate lecturer cache so we pick up any newly added names
  _knownLecturers = null;

  // Collect manual lecturer list once before the loop
  const manualLecturers = getBulkKnownLecturers();
  if (manualLecturers.length) {
    bulkLog(`רשימת מרצים ידועים: ${manualLecturers.join(', ')}`, 'info');
  }

  let succeeded = 0;
  let failed    = 0;
  const totalExams = _bulkFiles.length;

  // ── Phase 1: Upload exam files ───────────────────────────
  for (let i = 0; i < _bulkFiles.length; i++) {
    const file = _bulkFiles[i];
    const label = document.getElementById(`bulk-progress-label`);
    if (label) label.textContent = `מבחנים: ${i + 1} / ${_bulkFiles.length}`;

    setBulkFileStatus(i, '⏳', '#d97706');
    bulkLog(`מתחיל: ${file.name}`, 'info');

    try {
      // 1. Parse with the same PDF pipeline as single upload (Vision-first + fallback).
      //    Retry once automatically when parsing returns nothing or quality is very low.
      const BULK_PARSE_ATTEMPTS = 2;
      let result = null;
      let questions = [];
      let meta = {};
      let quality = null;
      let title = '';
      const known = parseFilenameForBulk(file.name);

      for (let attempt = 1; attempt <= BULK_PARSE_ATTEMPTS; attempt++) {
        if (attempt > 1) bulkLog(`  ניסיון פענוח חוזר (${attempt}/${BULK_PARSE_ATTEMPTS})...`, 'warn');
        result = await parsePdfWithSharedPipeline(file, {
          onRenderStart: () => {
            showSpinner(`🖼️ ${file.name} — ממיר PDF לתמונות...`);
          },
          onVisionStart: (pages) => {
            showSpinner(`🤖 ${file.name} — Claude Vision מנתח ${pages} עמודים...`);
          },
          onFallbackStart: () => {
            showSpinner(`🤖 ${file.name} — Claude מנתח PDF...`);
          }
        }, {
          courseId,
          filenameHint: file.name,
          titleHint: file.name,
        });
        if (!result.questions) result = { questions: result, metadata: null };

        meta = result.metadata || {};

        // 2. Auto-repair pass: normalize labels, strip duplicated prefixes,
        //    merge duplicate sub labels, drop empties, fix numbering.
        const normalized = (result.questions || []).map(normalizeParsedQuestion);
        const repair = repairParsedQuestions(normalized);
        questions = repair.questions;
        if (repair.notes.length) {
          const summary = [...new Set(repair.notes)].join(' | ');
          bulkLog(`  🛠️ תיקונים אוטומטיים: ${summary}`, 'info');
        }

        title = generateExamTitle(known.year || meta.year, known.semester || meta.semester, known.moed || meta.moed);
        quality = computeParseQuality({ questions, metadata: meta }, {
          filenameHint: file.name,
          titleHint: title,
        });

        // Good enough — stop retrying
        if (questions.length && quality.confidence !== 'low') break;
        if (attempt < BULK_PARSE_ATTEMPTS) {
          bulkLog(`  איכות פענוח נמוכה (${quality.score}/100) — מנסה שוב`, 'warn');
        }
      }

      // 3. Normalize lecturer names against manual list + Firestore
      let lecturers = meta.lecturers || [];
      lecturers = await normalizeLecturerNames(lecturers, manualLecturers);

      // Guard: if repair removed everything, try raw normalized parse,
      // then fall back to legacy local text parser before skipping.
      if (!questions.length) {
        const rawFallback = (result?.questions || [])
          .map(normalizeParsedQuestion)
          .filter(q => String(q.text || '').trim() || (q.subs || []).some(s => String(s.text || '').trim()));
        if (rawFallback.length) {
          questions = rawFallback;
          bulkLog(`  ⚠️ לא זוהו שאלות אחרי תיקון אוטומטי — נשמר פענוח גולמי (${questions.length} שאלות)`, 'warn');
        } else {
          try {
            bulkLog(`  לא זוהו שאלות ב-AI — מנסה פענוח מקומי (PDF→Text)...`, 'warn');
            const localText = await extractTextFromPDF(file);
            const localQuestions = parseExamText(localText).map(normalizeParsedQuestion);
            if (localQuestions.length) {
              questions = localQuestions;
              bulkLog(`  ✅ פענוח מקומי הצליח (${questions.length} שאלות)`, 'success');
            }
          } catch (localErr) {
            bulkLog(`  פענוח מקומי נכשל: ${localErr.message}`, 'warn');
          }

          if (!questions.length) {
            setBulkFileStatus(i, '❌', '#991b1b');
            bulkLog(`  לא זוהו שאלות גם אחרי ניסיון חוזר — דולג (העלה ידנית)`, 'error');
            failed++;
            continue;
          }
        }
      }

      // 4. Build title from filename
      bulkLog(`  זוהו ${questions.length} שאלות | כותרת: ${title || '(ללא)'} | מרצים: ${lecturers.join(', ') || '—'} | מודל: ${result.model || '?'}`, 'info');
      if (quality.needsManualReview) {
        bulkLog(`  נדרש מעבר ידני — איכות פענוח ${quality.score}/100`, 'warn');
      }

      // 5. Upload PDF to Storage
      showSpinner(`📤 ${file.name} — מעלה PDF...`);
      const examId = genId();
      let pdfUrl = null;
      try {
        const stor = typeof storage !== 'undefined' && storage ? storage : firebase.storage();
        const ref  = stor.ref(`exam-pdfs/${examId}.pdf`);
        await ref.put(file);
        pdfUrl = await ref.getDownloadURL();
      } catch (e) {
        bulkLog(`  ⚠️ העלאת PDF נכשלה: ${e.message}`, 'warn');
      }

      // 6. Check for duplicate title in this course
      const finalTitle = title || file.name.replace(/\.[^/.]+$/, '');
      const dupSnap = await db.collection('exams')
        .where('courseId', '==', courseId)
        .where('title', '==', finalTitle)
        .get();
      if (!dupSnap.empty) {
        setBulkFileStatus(i, '⚠️', '#d97706');
        bulkLog(`  דולג — מבחן בשם "${finalTitle}" כבר קיים בקורס`, 'warn');
        failed++;
        continue;
      }

      // 7. Save exam to Firestore
      const exam = {
        id: examId, courseId,
        title: finalTitle,
        year:      known.year     || meta.year     || null,
        semester:  known.semester || meta.semester || null,
        moed:      known.moed     || meta.moed     || null,
        lecturers: lecturers.length ? lecturers : null,
        assignedLecturers: [],
        hiddenFromStudents: false,
        pdfUrl,
        solutionPdfUrl: null,
        parsedModel: result.model || null,
        parseQualityScore: quality.score,
        parseConfidence: quality.confidence,
        parseFlags: quality.flags,
        needsManualReview: quality.needsManualReview,
        verified: false,
        questions: questions.map(q => ({
          id: q.id || genId(),
          text: q.text,
          subject: normalizeQuestionSubject(q.subject || ''),
          isBonus: q.isBonus === true,
          timerEnabled: q.timerEnabled === true,
          subs: (q.subs || []).map((s, si) => {
            const normalized = normalizeSubEntry(s, si);
            return ({
            id: s.id || genId(),
            label: normalized.label,
            text: normalized.text,
            subject: normalized.subject,
            timerEnabled: s.timerEnabled === true,
            isBonus: s.isBonus === true
            });
          })
        })),
        createdAt: firebase.firestore.FieldValue.serverTimestamp(),
        updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
        createdBy: adminUser?.email || 'admin',
      };

      await db.collection('exams').doc(examId).set(exam);
        _subjectCatalogCache.delete(courseId);

        // Bulk uploads are stored as non-approved examples for future curation.
        try {
          await saveParseExample(exam, {
            approved: false,
          quality,
          source: 'bulk',
          filenameHint: file.name,
          courseName: meta.courseName || null,
        });
      } catch (exErr) {
        console.warn('Could not save bulk parse example:', exErr.message);
      }

      // Invalidate cache so next file benefits from this lecturer
      _knownLecturers = null;

      setBulkFileStatus(i, '✅', '#065f46');
      bulkLog(`  הועלה בהצלחה → ${title}`, 'success');
      succeeded++;

    } catch (err) {
      console.error(err);
      setBulkFileStatus(i, '❌', '#991b1b');
      bulkLog(`  שגיאה: ${err.message}`, 'error');
      failed++;
    }
  }

  // ── Phase 2: Upload solution files ───────────────────────
  let solSucceeded = 0;
  let solFailed    = 0;

  if (_bulkSolFiles.length) {
    bulkLog(`\n━━━ מתחיל העלאת ${_bulkSolFiles.length} פתרונות ━━━`, 'info');
  }

  for (let i = 0; i < _bulkSolFiles.length; i++) {
    const file = _bulkSolFiles[i];
    const label = document.getElementById('bulk-progress-label');
    if (label) label.textContent = `פתרונות: ${i + 1} / ${_bulkSolFiles.length}`;

    setBulkSolFileStatus(i, '⏳', '#d97706');
    bulkLog(`פתרון: ${file.name}`, 'info');

    try {
      // 1. Parse filename to extract exam title and type
      const parsed = parseSolFilename(file.name);
      if (!parsed) {
        setBulkSolFileStatus(i, '⚠️', '#d97706');
        bulkLog(`  דולג — שם קובץ לא תקין. דוגמאות תקינות: 2022AB_sol, 22AB_sol, ds20AA_sol`, 'warn');
        solFailed++;
        continue;
      }

      // 2. Find the matching exam in this course (try all parsed title candidates)
      let examDoc = null;
      for (const candidate of (parsed.candidates || [parsed.title])) {
        const examSnap = await db.collection('exams')
          .where('courseId', '==', courseId)
          .where('title', '==', candidate)
          .get();
        if (!examSnap.empty) {
          examDoc = examSnap.docs[0];
          break;
        }
      }

      if (!examDoc) {
        setBulkSolFileStatus(i, '⚠️', '#d97706');
        bulkLog(`  לא נמצא מבחן תואם (${parsed.title}) בקורס — דולג`, 'warn');
        solFailed++;
        continue;
      }
      const examData = examDoc.data();

      // 3. Determine solutionPdfUrl
      let solutionPdfUrl;

      if (parsed.type === 'all') {
        // _all: same file as the exam PDF — just point to pdfUrl
        if (examData.pdfUrl) {
          solutionPdfUrl = examData.pdfUrl;
          bulkLog(`  _all — משתמש ב-PDF המבחן הקיים כפתרון`, 'info');
        } else {
          // No exam PDF exists, upload this file as both exam and solution
          showSpinner(`📤 ${file.name} — מעלה PDF...`);
          const stor = typeof storage !== 'undefined' && storage ? storage : firebase.storage();
          const ref = stor.ref(`exam-pdfs/${examDoc.id}.pdf`);
          await ref.put(file);
          solutionPdfUrl = await ref.getDownloadURL();
          bulkLog(`  _all — הועלה כ-PDF מבחן + פתרון`, 'info');
        }
      } else {
        // _sol: upload as separate solution PDF
        showSpinner(`📤 ${file.name} — מעלה פתרון...`);
        const stor = typeof storage !== 'undefined' && storage ? storage : firebase.storage();
        const ref = stor.ref(`solution-pdfs/${examDoc.id}.pdf`);
        await ref.put(file);
        solutionPdfUrl = await ref.getDownloadURL();
      }

      // 4. Update exam document with solutionPdfUrl
      await db.collection('exams').doc(examDoc.id).update({
        solutionPdfUrl,
        updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
      });

      setBulkSolFileStatus(i, '✅', '#065f46');
      bulkLog(`  פתרון עודכן בהצלחה → ${parsed.title}`, 'success');
      solSucceeded++;

    } catch (err) {
      console.error(err);
      setBulkSolFileStatus(i, '❌', '#991b1b');
      bulkLog(`  שגיאה: ${err.message}`, 'error');
      solFailed++;
    }
  }

  hideSpinner();
  if (btn) { btn.disabled = false; btn.textContent = '🚀 התחל העלאה'; }

  const label = document.getElementById('bulk-progress-label');
  const totalAll = totalExams + _bulkSolFiles.length;
  const successAll = succeeded + solSucceeded;
  const failAll = failed + solFailed;
  if (label) label.textContent = `הסתיים — ${successAll} הצליחו, ${failAll} נכשלו`;

  if (totalExams) {
    bulkLog(`━━━ מבחנים: ${succeeded}/${totalExams} הועלו בהצלחה ━━━`, succeeded === totalExams ? 'success' : 'warn');
  }
  if (_bulkSolFiles.length) {
    bulkLog(`━━━ פתרונות: ${solSucceeded}/${_bulkSolFiles.length} עודכנו בהצלחה ━━━`, solSucceeded === _bulkSolFiles.length ? 'success' : 'warn');
  }
  toast(`סיום: ${successAll}/${totalAll} הועלו`, successAll === totalAll ? 'success' : '');

  await refreshDashboard();
  await populateAllSelects();
}

// Thin wrapper so bulk upload can call parseFilename without circular issues
function parseFilenameForBulk(filename) {
  return typeof parseFilename === 'function' ? parseFilename(filename) : {};
}

/* ══════════════════════════════════════════════════════════
   PARSER ENGINE  (unchanged from original — local parsing)
══════════════════════════════════════════════════════════ */

function parseExamText(raw) {
  if (!raw || !raw.trim()) return [];
  let text = cleanLyX(raw);
  const blocks = splitIntoQuestions(text);
  return blocks.map(({ index, body, isBonus }) => {
    const { mainText, subs } = parseSubQuestions(body.trim());
    return {
      id:      genId(),
      index,
      text:    mainText.trim(),
      subs:    subs.map((s, si) => ({
        id: genId(),
        ...normalizeSubEntry({ label: s.label, text: s.text }, si),
      })),
      isBonus: isBonus || BONUS_REGEX.test(mainText),
      timerEnabled: true,
    };
  }).filter(q => q.text.length > 1 || q.subs.length > 0);
}

function cleanLyX(text) {
  return text
    .replace(/\\begin_layout\s+\w+/g, '')
    .replace(/\\end_layout/g, '\n')
    .replace(/\\begin_inset\s+\w+[^\n]*/g, '')
    .replace(/\\end_inset/g, '')
    .replace(/\\begin_body/g, '')
    .replace(/\\end_body/g, '')
    .replace(/\\begin_document/g, '')
    .replace(/\\end_document/g, '')
    .replace(/\\lyxformat\s+\d+/g, '')
    .replace(/\\textclass\s+\w+/g, '')
    .replace(/\\use_\w+[^\n]*/g, '')
    .replace(/\\language\s+\w+/g, '')
    .replace(/\\inputencoding[^\n]*/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const BONUS_TITLE  = 'שאלת בונוס לקבוצות B ו-C';
const BONUS_REGEX  = /שאלת\s*בונוס(?:\s+לקבוצות\s+[A-Cא-ג]\s+ו[-–]\s*[A-Cא-ג])?/u;

function splitIntoQuestions(text) {
  // ── Pre-pass: extract bonus question block before normal splitting ──
  const bonusSplit = text.split(/(?=(?:^|\n)\s*שאלת\s*בונוס)/mu);
  let bonusBlock   = null;
  if (bonusSplit.length > 1) {
    bonusBlock = bonusSplit.pop().trim();   // everything from "שאלת בונוס" onwards
    text       = bonusSplit.join('').trim(); // rest without the bonus block
  }

  const hePattern = /(?:^|\n)\s*(שאלה\s*\d+)/mu;
  if (hePattern.test(text)) {
    const parts = text.split(/(?=(?:^|\n)\s*שאלה\s*\d+)/mu);
    const result = [];
    for (const part of parts) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const numMatch = trimmed.match(/^שאלה\s*(\d+)/u);
      const index = numMatch ? parseInt(numMatch[1]) : result.length + 1;
      const body = trimmed.replace(/^שאלה\s*\d+\s*[:\.\-–]?\s*/u, '').trim();
      if (body.length > 1) result.push({ index, body });
    }
    // Re-attach bonus block at end
    if (bonusBlock) {
      const bonusBody = bonusBlock.replace(/^שאלת\s*בונוס[^\n]*/mu, '').trim();
      result.push({ index: result.length + 1, body: bonusBody || bonusBlock, isBonus: true });
    }
    if (result.length > 1) return result;
  }

  const enPattern = /(?:^|\n)\s*(?:question|problem|ex\.?|exercise)\s*\d+/mi;
  if (enPattern.test(text)) {
    const parts = text.split(/(?=(?:^|\n)\s*(?:question|problem|ex\.?|exercise)\s*\d+)/mi);
    const result = [];
    for (const part of parts) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const numMatch = trimmed.match(/^(?:question|problem|ex\.?|exercise)\s*(\d+)/i);
      const index = numMatch ? parseInt(numMatch[1]) : result.length + 1;
      const body = trimmed.replace(/^(?:question|problem|ex\.?|exercise)\s*\d+\s*[:\.\-–]?\s*/i, '').trim();
      if (body.length > 1) result.push({ index, body });
    }
    if (result.length > 1) return result;
  }

  const numPattern = /(?:^|\n)\s*\d+\s*[\.)\]]\s+/m;
  if (numPattern.test(text)) {
    const parts = text.split(/(?=(?:^|\n)\s*\d+\s*[\.)\]]\s)/m);
    const result = [];
    for (const part of parts) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const numMatch = trimmed.match(/^(\d+)\s*[\.)\]]\s+/);
      const index = numMatch ? parseInt(numMatch[1]) : result.length + 1;
      const body = trimmed.replace(/^\d+\s*[\.)\]]\s+/, '').trim();
      if (body.length > 1) result.push({ index, body });
    }
    if (result.length > 1) return result;
  }

  const paragraphs = text.split(/\n{2,}/).map(p => p.trim()).filter(p => p.length > 3);
  return paragraphs.map((body, i) => ({ index: i + 1, body }));
}

function parseSubQuestions(block) {
  let fixed = block
    .replace(/\)\s*([א-תa-zA-Z])\s*\(\s*$/gmu, '\n($1) ')
    .replace(/\)\s*([א-תa-zA-Z])\s*\(\s*/g, '\n($1) ');
  fixed = fixed.replace(/\(([א-תa-zA-Z])\)(?!\s*\))/g, '($1) ');
  const SUB = /(?:^|\n)\s*\(([א-תa-zA-Z])\)\s+/gmu;
  const matches = [...fixed.matchAll(SUB)];
  if (!matches.length) return { mainText: block.trim(), subs: [] };
  const firstPos = matches[0].index;
  const mainText = fixed.slice(0, firstPos).trim();
  const subs = [];
  for (let i = 0; i < matches.length; i++) {
    const m     = matches[i];
    const label = '(' + m[1] + ')';
    const start = m.index + m[0].length;
    const end   = (i + 1 < matches.length) ? matches[i + 1].index : fixed.length;
    const text  = fixed.slice(start, end).trim();
    if (label && text) subs.push({ label, text });
  }
  return { mainText, subs };
}

function inferExamMeta(title) {
  const meta = { year: '', semester: '', moed: '' };
  if (!title) return meta;
  const yearMatch = title.match(/\b(20\d{2}|19\d{2})\b/);
  if (yearMatch) meta.year = yearMatch[1];
  const shortPattern = title.match(/(?:20|19)\d{2}([א-ב]|[AB])?([א-ג]|[ABC])?/i);
  if (shortPattern) {
    if (shortPattern[1]) {
      const s = shortPattern[1].toUpperCase();
      meta.semester = s === 'A' ? 'א' : s === 'B' ? 'ב' : shortPattern[1];
    }
    if (shortPattern[2]) {
      const m = shortPattern[2].toUpperCase();
      meta.moed = m === 'A' ? 'א' : m === 'B' ? 'ב' : m === 'C' ? 'ג' : shortPattern[2];
    }
  }
  if (!meta.semester) {
    if (/סמסטר\s*א|semester\s*a/i.test(title))    meta.semester = 'א';
    else if (/סמסטר\s*ב|semester\s*b/i.test(title)) meta.semester = 'ב';
    else if (/קיץ|summer/i.test(title))              meta.semester = 'קיץ';
  }
  if (!meta.moed) {
    if (/מועד\s*א|moed\s*a/i.test(title))    meta.moed = 'א';
    else if (/מועד\s*ב|moed\s*b/i.test(title)) meta.moed = 'ב';
    else if (/מועד\s*ג|moed\s*c/i.test(title)) meta.moed = 'ג';
  }
  return meta;
}

/* ══════════════════════════════════════════════════════════
   CLAUDE API  (via your backend endpoint)
══════════════════════════════════════════════════════════ */

/**
 * Generate exam title code like "2025AB":
 * year + semester letter (A=א, B=ב, S=קיץ) + moed letter (A=א, B=ב, C=ג)
 */
function generateExamTitle(year, semester, moed) {
  if (!year) return '';
  const semMap  = { 'א': 'A', 'ב': 'B', 'קיץ': 'S' };
  const moedMap = { 'א': 'A', 'ב': 'B', 'ג': 'C' };
  const s = semMap[semester]  || '';
  const m = moedMap[moed]     || '';
  return `${year}${s}${m}`;
}

/**
 * Apply extracted metadata to the form fields.
 */
function applyExamMetadata(metadata) {
  if (!metadata) return;

  // Year
  if (metadata.year) {
    const el = document.getElementById('ae-year');
    if (el && !el.value) el.value = metadata.year;
  }

  // Semester
  if (metadata.semester) {
    const el = document.getElementById('ae-sem');
    if (el && !el.value) el.value = metadata.semester;
  }

  // Moed
  if (metadata.moed) {
    const el = document.getElementById('ae-moed');
    if (el && !el.value) el.value = metadata.moed;
  }

  // Lecturers — normalize against known names then add to widget
  if (Array.isArray(metadata.lecturers) && metadata.lecturers.length) {
    normalizeLecturerNames(metadata.lecturers).then(normalized => {
      normalized.forEach(n => {
        const name = (n || '').trim();
        if (name && !_lecturers.includes(name)) _lecturers.push(name);
      });
      _renderLecturersWidget();
    });
  }

  // Auto-generate title if not already set
  const titleEl = document.getElementById('ae-title');
  if (titleEl && !titleEl.value.trim()) {
    const title = generateExamTitle(metadata.year, metadata.semester, metadata.moed);
    if (title) titleEl.value = title;
  }

  // Course matching — try to match courseName to an existing course in the select
  let courseMatched = false;
  if (metadata.courseName) {
    const sel = document.getElementById('ae-course');
    if (sel && !sel.value) {
      const needle = _normalizeForMatch(metadata.courseName);
      let bestOption = null;
      let bestScore  = 0;

      Array.from(sel.options).forEach(opt => {
        if (!opt.value) return; // skip placeholder
        const score = _matchScore(needle, _normalizeForMatch(opt.text));
        if (score > bestScore) { bestScore = score; bestOption = opt; }
      });

      // Accept if similarity is good enough (>0.45)
      if (bestOption && bestScore > 0.45) {
        sel.value    = bestOption.value;
        courseMatched = true;
      }
    }
  }

  // Banner
  const filled = [];
  if (metadata.courseName) {
    filled.push(courseMatched
      ? `קורס: ${metadata.courseName} ✓`
      : `קורס שזוהה: "${metadata.courseName}" (לא נמצא — בחר ידנית)`);
  }
  if (metadata.year)              filled.push(`שנה: ${metadata.year}`);
  if (metadata.semester)          filled.push(`סמסטר: ${metadata.semester}`);
  if (metadata.moed)              filled.push(`מועד: ${metadata.moed}`);
  if (metadata.lecturers?.length) filled.push(`מרצים: ${metadata.lecturers.join(', ')}`);

  if (filled.length) {
    const banner = document.getElementById('meta-autofill-banner');
    if (banner) {
      banner.textContent = '✨ זוהה אוטומטית: ' + filled.join(' | ');
      banner.style.display = 'block';
      setTimeout(() => { banner.style.display = 'none'; }, 8000);
    }
  }
}

/** Normalize string for fuzzy matching: lowercase, strip punctuation/spaces */
function _normalizeForMatch(s) {
  return (s || '').toLowerCase()
    .replace(/['"״׳\-–]/g, '')
    .replace(/\b(ד"ר|דר|פרופ|פרופסור|prof|dr|assoc|mr|ms|mrs)\b\.?/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * General similarity score (used for course matching).
 */
function _matchScore(a, b) {
  if (!a || !b) return 0;
  if (a === b)  return 1;
  if (b.includes(a) || a.includes(b)) return 0.92;
  const wordsA = a.split(' ').filter(Boolean);
  const wordsB = b.split(' ').filter(Boolean);
  const setA   = new Set(wordsA);
  const setB   = new Set(wordsB);
  const lastA  = wordsA[wordsA.length - 1];
  const lastB  = wordsB[wordsB.length - 1];
  if (lastA && lastB && lastA === lastB) return 0.88;
  let common = 0;
  setA.forEach(w => { if (setB.has(w)) common++; });
  if (common > 0 && (wordsA.length === 1 || wordsB.length === 1)) return 0.85;
  return (2 * common) / (setA.size + setB.size);
}

/**
 * Lecturer-specific match: returns the best known name for a detected name.
 * Strategy: any significant word (≥2 chars) shared between detected and known
 * name counts as a match. This handles OCR returning partial names.
 */
function _lecturerMatchScore(detected, known) {
  if (!detected || !known) return 0;
  const d = _normalizeForMatch(detected);
  const k = _normalizeForMatch(known);
  if (!d || !k) return 0;
  if (d === k) return 1;
  if (k.includes(d) || d.includes(k)) return 0.95;

  const wordsD = d.split(' ').filter(w => w.length >= 2);
  const wordsK = k.split(' ').filter(w => w.length >= 2);
  const setK   = new Set(wordsK);

  // Any word from detected found in known name → strong match
  const anyMatch = wordsD.some(w => setK.has(w));
  if (anyMatch) return 0.85;

  // Partial word match: a word from detected starts with/contains a word from known
  const partialMatch = wordsD.some(wd =>
    wordsK.some(wk => wd.startsWith(wk) || wk.startsWith(wd))
  );
  if (partialMatch) return 0.70;

  return 0;
}

/**
 * Render PDF pages to base64 JPEG images using pdf.js canvas.
 * This replicates app.py's image-based Vision approach in the browser.
 */
async function renderPdfToBase64Images(file, maxPages = 15) {
  if (!pdfjsLib) initPdfJs();
  if (!pdfjsLib) throw new Error('pdf.js לא נטען');

  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const total = Math.min(pdf.numPages, maxPages);
  const images = [];

  for (let i = 1; i <= total; i++) {
    showSpinner(`🖼️ מעבד עמוד ${i}/${total}...`);
    const page    = await pdf.getPage(i);
    const scale   = 2.0;                  // ~200 DPI equivalent
    const viewport = page.getViewport({ scale });
    const canvas  = document.createElement('canvas');
    canvas.width  = viewport.width;
    canvas.height = viewport.height;
    const ctx = canvas.getContext('2d');
    await page.render({ canvasContext: ctx, viewport }).promise;
    // toDataURL gives "data:image/jpeg;base64,..."
    const dataUrl = canvas.toDataURL('image/jpeg', 0.90);
    images.push(dataUrl.split(',')[1]);   // strip the prefix, keep base64 only
  }
  return images;
}

/**
 * Shared PDF parsing pipeline used by both single and bulk upload.
 * Tries Vision first, then falls back to PDF document mode.
 */
async function parsePdfWithSharedPipeline(file, hooks = {}, parseOpts = {}) {
  const { onRenderStart, onVisionStart, onFallbackStart } = hooks;

  // Reset abort flag at the start of each new exam parse so a previous abort
  // doesn't bleed into the next file (especially important in bulk mode).
  _parseAbortRequested = false;

  // ── Digital-PDF text route ────────────────────────────────
  // A solid text layer parses more reliably and cheaply as text than as Vision.
  // Large digital exams go through the chunked pipeline; small ones use one call.
  // Fall through to Vision if the layer is weak or the text parse yields nothing.
  try {
    const layer = await assessPdfTextLayer(file);
    if (layer.digital) {
      console.log(`📄 Digital text layer detected (${layer.chars} chars, ${layer.pages} pages)`);
      if (onFallbackStart) onFallbackStart();
      let result;
      if (layer.text.length > CHUNK_TEXT_THRESHOLD_CHARS) {
        result = await parseExamChunked('text', layer.text, {
          filenameHint: file.name,
          titleHint: parseOpts.titleHint || '',
          courseId: parseOpts.courseId || '',
        });
      } else {
        const data = await processWithClaude(layer.text, {
          filenameHint: file.name,
          titleHint: parseOpts.titleHint || '',
          courseId: parseOpts.courseId || '',
        });
        result = typeof data === 'object' && data.questions ? data : { questions: data, metadata: null };
      }
      if ((result.questions || []).length > 0) return result;
      console.warn('Text-mode parse returned no questions — falling back to Vision');
    }
  } catch (textErr) {
    console.warn('Digital text-mode parse failed, falling back to Vision:', textErr.message);
  }

  if (onRenderStart) onRenderStart();

  let images;
  try {
    images = await renderPdfToBase64Images(file, 15);
  } catch (renderErr) {
    // pdf.js not available or render failed — fall back to base64 PDF mode
    console.warn('Vision render failed, falling back to PDF base64 mode:', renderErr.message);
    images = null;
  }

  if (images && images.length > 0) {
    if (onVisionStart) onVisionStart(images.length);
    // Large image exams go through the chunked pipeline; small ones use one call.
    if (images.length > CHUNK_VISION_PAGE_THRESHOLD) {
      return await parseExamChunked('vision', images, {
        filenameHint: file.name,
        titleHint: parseOpts.titleHint || '',
        courseId: parseOpts.courseId || '',
      });
    }
    return await processWithVision(images, file.name, parseOpts);
  }

  if (onFallbackStart) onFallbackStart();
  const base64 = await new Promise((res, rej) => {
    const r = new FileReader();
    r.onload  = () => res(r.result.split(',')[1]);
    r.onerror = () => rej(new Error('קריאת קובץ נכשלה'));
    r.readAsDataURL(file);
  });

  const data = await processWithClaude('', {
    isPDF: true,
    base64,
    filenameHint: file.name,
    titleHint: parseOpts.titleHint || '',
    courseId: parseOpts.courseId || '',
  });
  return typeof data === 'object' && data.questions ? data : { questions: data, metadata: null };
}

/**
 * Send images to Claude via edge function (Opus → Sonnet → Haiku fallback server-side).
 */
async function processWithVision(images, filenameHint, opts = {}) {
  const examples = await getApprovedFewShotExamples({
    courseId: opts.courseId || '',
    filenameHint: filenameHint || '',
    titleHint: opts.titleHint || '',
  });
  const fewShot = buildFewShotPromptBlock(examples);
  const content = [
    { type: 'text', text: _buildDirectPrompt(filenameHint || '') + fewShot },
  ];
  images.forEach((imgBase64, i) => {
    content.push({ type: 'text', text: `\n=== עמוד ${i + 1} ===` });
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: imgBase64 } });
  });

  showSpinner('🤖 מתחיל ניתוח...');
  const data = await callClaudeViaEdge(
    [{ role: 'user', content }]
  );
  return _normalizeResult(data);
}

async function processSingleQuestionImage(file) {
  if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
    throw new Error('יש לבחור תמונה מסוג PNG, JPG, GIF או WebP');
  }
  if (file.size > MAX_IMAGE_SIZE_BYTES) {
    throw new Error(`הקובץ גדול מדי — המקסימום הוא ${(MAX_IMAGE_SIZE_BYTES / 1024 / 1024).toFixed(0)} MB`);
  }

  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('קריאת התמונה נכשלה'));
    reader.readAsDataURL(file);
  });
  const base64 = String(dataUrl).split(',')[1];
  if (!base64) throw new Error('לא ניתן לקרוא את התמונה');

  _parseAbortRequested = false;
  const prompt = `אתה מומחה לחילוץ שאלות אקדמיות מתמונה.
חלץ מהתמונה שאלה אחת בלבד, כולל כל סעיפי המשנה שלה.
שמור על הנוסח המקורי בעברית ובנוסחאות LaTeX.
אל תכלול ניקוד, הוראות בחינה, לוגו או מספרי עמוד.
אם יש סעיפים (א)(ב)(ג) או (1)(2)(3), החזר אותם ב-parts עם letter ללא סוגריים.
החזר את הטקסט של הסעיף בלי לחזור על תווית הסעיף בתחילתו.
אם לא ניתן לזהות נושא, השאר subject ריק.
החזר JSON מובנה בלבד באמצעות הכלי:
{"questions":[{"number":1,"text":"...","subject":"","isBonus":false,"parts":[{"letter":"א","text":"...","subject":""}]}]}`;

  const data = await callClaudeViaEdge([{
    role: 'user',
    content: [
      { type: 'text', text: prompt },
      { type: 'image', source: { type: 'base64', media_type: file.type, data: base64 } },
    ],
  }], { spinnerLabel: '🤖 מחלץ שאלה מהתמונה' });

  return _normalizeResult(data);
}

/**
 * Send exam PDF/text to Claude directly (Sonnet → Opus → Haiku).
 */
async function processWithClaude(text, opts = {}) {
  // Reset abort flag when starting a fresh parse operation via text/file upload.
  _parseAbortRequested = false;
  let messages;
  const examples = await getApprovedFewShotExamples({
    courseId: opts.courseId || '',
    filenameHint: opts.filenameHint || '',
    titleHint: opts.titleHint || '',
  });
  const fewShot = buildFewShotPromptBlock(examples);

  if (opts.isPDF && opts.base64) {
    messages = [{
      role: 'user',
      content: [
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: opts.base64 } },
        { type: 'text', text: _buildDirectPrompt(opts.filenameHint || opts.titleHint || '') + fewShot },
      ],
    }];
  } else {
    const hint = opts.titleHint ? `שם/קוד המבחן: "${opts.titleHint}". ` : '';
    messages = [{
      role: 'user',
      content: `${hint}${fewShot}אתה מנתח מבחן אקדמי. שלוף שאלות וסעיפים והחזר JSON בלבד.
פורמט: {"questions":[{"number":1,"text":"...","subject":"...","isBonus":false,"parts":[{"letter":"א","text":"...","subject":"..."}]}]}
הוראות: שלוף הכל, LaTeX ב-$...$, שמור עברית מקורית, החזר JSON תקני בלבד.

טקסט המבחן:
${text}`,
    }];
  }

  showSpinner('🤖 מתחיל ניתוח...');
  const data = await callClaudeViaEdge(
    messages
  );
  return _normalizeResult(data);
}

/**
 * Normalize parsed result from any mode into { questions, metadata }.
 */
/**
 * Strip points notation from question/part text.
 * Handles all positions (start, end, after colon) and formats:
 *   (12 נק') / (12 נקודות) / (12 pts) / [10 points] / 12 נק'
 */
function stripPoints(text) {
  if (!text) return '';
  // Pattern matches the points block in any format
  const pts = /\(?\s*\d+\.?\d*\s*(נק'|נקודות|pts?|points?|נק)\s*\)?/gi;
  return text
    .replace(pts, '')   // remove all occurrences anywhere in the string
    .replace(/^\s*[-–—:,]\s*/, '')  // clean leftover leading punctuation
    .replace(/\s*[-–—:,]\s*$/, '')  // clean leftover trailing punctuation
    .replace(/\s{2,}/g, ' ')        // collapse double spaces
    .trim();
}

function _normalizeResult(parsed) {
  const questions = (parsed.questions || []).map((q, i) => {
    const text  = stripPoints(q.text || '');
    const bonus = q.isBonus === true || BONUS_REGEX.test(text);
    return {
      id:      genId(),
      index:   q.number || i + 1,
      text,
      subject: normalizeQuestionSubject(q.subject || q.topic || ''),
      inlineImages: {},
      isBonus: bonus,
      subs:    (q.parts || []).map((p, pi) => ({
        id:    genId(),
        ...normalizeSubEntry({
          label: p.letter || p.label || '',
          text: stripPoints(p.text || ''),
          subject: p.subject || p.topic || '',
        }, pi),
        inlineImages: {},
      }))
    };
  });
  return { questions, metadata: parsed.metadata || null, model: parsed.model || null };
}

function _normalizeQuestions(parsed) {
  return _normalizeResult(parsed).questions;
}

/* ══════════════════════════════════════════════════════════
   PHASE 2 — CHUNKED PARSING PIPELINE
   Large exams are split into page/boundary-aligned chunks that are
   extracted independently, then merged deterministically in code.
   This removes single-request truncation and multimodal-overload failures.
   Small exams keep the proven single-call path (see parsePdfWithSharedPipeline).
   ═══════════════════════════════════════════════════════════ */

// Chunk sizing thresholds — below these an exam parses fine in one call.
const CHUNK_TEXT_THRESHOLD_CHARS = 12000;  // digital text: chars before we chunk
const CHUNK_TEXT_MAX_CHARS       = 12000;  // target size of each text chunk
const CHUNK_VISION_PAGE_THRESHOLD = 3;     // image pages before we chunk
const CHUNK_VISION_PAGES_PER      = 2;     // pages per vision chunk

const METADATA_MODELS = [
  { id: 'claude-haiku-4-5-20251001', name: 'Haiku' },
  { id: 'claude-sonnet-4-6',         name: 'Sonnet' },
];

/**
 * Split raw exam text at question boundaries (Hebrew "שאלה N", English, or "N.").
 * Each returned segment starts at a question header, so chunk edges never fall
 * mid-question. Returns [wholeText] when no boundaries are found.
 */
function splitTextAtQuestionBoundaries(text) {
  const patterns = [
    /(?=(?:^|\n)\s*שאלה\s*\d+)/mu,
    /(?=(?:^|\n)\s*(?:question|problem|exercise|ex\.?)\s*\d+)/mi,
    /(?=(?:^|\n)\s*\d+\s*[\.)\]]\s)/m,
  ];
  for (const re of patterns) {
    const parts = text.split(re).map(s => s.trim()).filter(Boolean);
    if (parts.length > 1) return parts;
  }
  return [text.trim()].filter(Boolean);
}

/**
 * Group boundary segments into chunks under maxChars. A single oversized
 * segment becomes its own chunk (handled with continuation flags downstream).
 */
function chunkExamText(fullText, { maxChars = CHUNK_TEXT_MAX_CHARS } = {}) {
  const segments = splitTextAtQuestionBoundaries(fullText);
  const chunks = [];
  let cur = '';
  for (const seg of segments) {
    if (cur && (cur.length + seg.length + 2) > maxChars) {
      chunks.push(cur);
      cur = seg;
    } else {
      cur = cur ? `${cur}\n\n${seg}` : seg;
    }
  }
  if (cur) chunks.push(cur);
  return chunks.length ? chunks : [fullText];
}

/** Group rendered page images into fixed-size page chunks. */
function chunkImages(images, { pagesPerChunk = CHUNK_VISION_PAGES_PER } = {}) {
  const chunks = [];
  for (let i = 0; i < images.length; i += pagesPerChunk) {
    chunks.push({ images: images.slice(i, i + pagesPerChunk), startPage: i + 1 });
  }
  return chunks;
}

/** Metadata-only prompt for the cheap page-1 pass. */
function _buildMetadataPrompt(filenameHint) {
  const k = _parseFilenameHint(filenameHint);
  const kl = [];
  if (k.year) kl.push(`year: ${k.year}`);
  if (k.semester) kl.push(`semester: "${k.semester}"`);
  if (k.moed) kl.push(`moed: "${k.moed}"`);
  const kb = kl.length ? `\n⚠️ פרטים משם הקובץ (אל תשנה אותם): ${kl.join(', ')}` : '';
  return `אתה מחלץ מטאדאטה מכותרת מבחן אקדמי בעברית.${kb}

חלץ אך ורק את פרטי המבחן מהעמוד הראשון:
▸ courseName — שם הקורס המלא.
▸ lecturers — "מרצים:"/"מרצה:" → פצל בפסיקים → הסר תארים → שם פרטי + משפחה בלבד.
▸ year — 4 ספרות.
▸ semester — "א"/"ב"/"קיץ"/null.
▸ moed — "א"/"ב"/"ג"/null.

אל תחלץ שאלות. החזר questions כמערך ריק [].`;
}

/** Per-chunk extraction prompt: reuses the direct rules + continuation guidance. */
function _buildChunkPrompt(ctx) {
  const base = _buildDirectPrompt(ctx.filenameHint || '');
  const posNote = `\n\n════ קטע ${ctx.chunkIndex}/${ctx.chunkCount} ════
▸ זהו חלק ממבחן גדול שפוצל לקטעים. חלץ אך ורק את השאלות המופיעות בקטע זה.
▸ השאלה האחרונה שזוהתה עד כה: ${ctx.lastQuestionNumber || 0}. המשך מספור טבעי מכאן.
▸ אל תחלץ מטאדאטה בקטע זה (מטופלת בנפרד) — החזר metadata ריק אם צריך.
▸ אם השאלה הראשונה בקטע היא המשך של שאלה שהתחילה בקטע הקודם — סמן continuesFromPrevious=true.
▸ אם השאלה האחרונה נחתכת בסוף הקטע וממשיכה לקטע הבא — סמן continuesToNext=true.`;
  return base + posNote;
}

/**
 * Cheap metadata pass over page 1 only (Haiku-first). Never throws — returns
 * null on failure so the question pipeline still runs.
 */
async function extractExamMetadataPass(mode, payload, filenameHint) {
  try {
    const promptText = _buildMetadataPrompt(filenameHint);
    let content;
    if (mode === 'vision') {
      if (!payload.length) return null;
      content = [
        { type: 'text', text: promptText },
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: payload[0] } },
      ];
    } else {
      content = `${promptText}\n\nטקסט העמוד הראשון:\n${String(payload).slice(0, 3500)}`;
    }
    const data = await callClaudeViaEdge([{ role: 'user', content }], {
      models: METADATA_MODELS,
      spinnerLabel: '🔎 מזהה פרטי מבחן',
    });
    return data.metadata || null;
  } catch (e) {
    console.warn('Metadata pass failed:', e.message);
    return null;
  }
}

/** Extract the questions of a single chunk. Returns { questions, model }. */
async function parseChunk(mode, chunk, ctx) {
  const prompt = _buildChunkPrompt(ctx) + (ctx.fewShot || '');
  let content;
  if (mode === 'vision') {
    content = [{ type: 'text', text: prompt }];
    chunk.images.forEach((img, k) => {
      content.push({ type: 'text', text: `\n=== עמוד ${chunk.startPage + k} ===` });
      content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: img } });
    });
  } else {
    content = `${prompt}\n\nטקסט הקטע:\n${chunk}`;
  }
  const data = await callClaudeViaEdge([{ role: 'user', content }], {
    spinnerLabel: `🤖 מנתח קטע ${ctx.chunkIndex}/${ctx.chunkCount} —`,
  });
  return { questions: data.questions || [], model: data.model || null };
}

/** Join a continued question's tail onto its head without duplicating text. */
function _joinContinuation(a, b) {
  const head = String(a || '').trim();
  const tail = String(b || '').trim();
  if (!tail) return head;
  if (!head) return tail;
  return `${head}\n${tail}`;
}

const _rawQuestionWeight = (q) =>
  String(q.text || '').length + JSON.stringify(q.parts || []).length;

/**
 * Merge per-chunk raw question arrays into one exam (Pass E):
 *   1. stitch continuesToNext/continuesFromPrevious pairs across chunk edges
 *   2. dedup adjacent duplicates (same number + overlap, or very high overlap)
 *   3. renumber when the sequence is missing/non-monotonic/duplicated
 * Operates on the RAW edge shape; caller feeds the result to _normalizeResult.
 */
function mergeExamChunks(chunkQuestionArrays) {
  const merged = [];
  chunkQuestionArrays.forEach((qs) => {
    (qs || []).forEach((rawQ, j) => {
      if (!rawQ) return;
      const cand = { ...rawQ };
      if (j === 0 && cand.continuesFromPrevious && merged.length) {
        const prev = merged[merged.length - 1];
        prev.text = _joinContinuation(prev.text, cand.text);
        prev.parts = [...(prev.parts || []), ...(cand.parts || [])];
        prev.continuesToNext = cand.continuesToNext === true;
        return;
      }
      merged.push(cand);
    });
  });

  // Dedup adjacent overlap (boundary double-reads).
  const deduped = [];
  for (const q of merged) {
    const prev = deduped[deduped.length - 1];
    if (prev) {
      const sameNum = q.number != null && prev.number != null &&
        String(q.number) === String(prev.number);
      const overlap = _overlapScore(
        _tokenizeForSimilarity(prev.text || ''),
        _tokenizeForSimilarity(q.text || ''),
      );
      if ((sameNum && overlap > 0.5) || overlap > 0.85) {
        if (_rawQuestionWeight(q) > _rawQuestionWeight(prev)) {
          deduped[deduped.length - 1] = q;
        }
        continue;
      }
    }
    deduped.push(q);
  }

  // Renumber if numbers are missing / non-increasing / duplicated.
  const nums = deduped.map(q => Number(q.number));
  const needsRenumber = nums.some((n, i) =>
    !Number.isFinite(n) || (i > 0 && n <= nums[i - 1]));
  if (needsRenumber) deduped.forEach((q, i) => { q.number = i + 1; });

  return deduped;
}

/**
 * Chunked orchestrator. mode='text' (payload=string) or 'vision' (payload=images[]).
 * Returns { questions, metadata, model } in the same shape as processWithClaude.
 */
async function parseExamChunked(mode, payload, parseOpts = {}) {
  const filenameHint = parseOpts.filenameHint || '';
  const examples = await getApprovedFewShotExamples({
    courseId: parseOpts.courseId || '',
    filenameHint,
    titleHint: parseOpts.titleHint || '',
  });
  const fewShot = buildFewShotPromptBlock(examples);

  const chunks = mode === 'vision'
    ? chunkImages(payload)
    : chunkExamText(payload);

  console.log(`🧩 Chunked ${mode} parse: ${chunks.length} chunks`);

  // 1) Cheap metadata pass (page 1 only).
  const metadata = await extractExamMetadataPass(mode, payload, filenameHint);

  // 2) Per-chunk extraction (sequential — shares one abort controller).
  const chunkResults = [];
  let lastQuestionNumber = 0;
  let lastModel = null;
  for (let i = 0; i < chunks.length; i++) {
    const { questions, model } = await parseChunk(mode, chunks[i], {
      filenameHint,
      chunkIndex: i + 1,
      chunkCount: chunks.length,
      lastQuestionNumber,
      fewShot,
    });
    chunkResults.push(questions);
    if (model) lastModel = model;
    const maxNum = questions.reduce(
      (m, q) => Math.max(m, Number(q.number) || 0), lastQuestionNumber);
    if (Number.isFinite(maxNum)) lastQuestionNumber = maxNum;
  }

  // 3) Deterministic merge, then normalize to the internal shape.
  const mergedRaw = mergeExamChunks(chunkResults);
  return _normalizeResult({
    questions: mergedRaw,
    metadata,
    model: lastModel ? `${lastModel} (chunked ×${chunks.length})` : `chunked ×${chunks.length}`,
  });
}

/* ══════════════════════════════════════════════════════════
   PDF EXTRACTION  (pdf.js — unchanged)
══════════════════════════════════════════════════════════ */

let pdfjsLib = null;

function initPdfJs() {
  if (typeof window.pdfjsLib !== 'undefined') {
    pdfjsLib = window.pdfjsLib;
    pdfjsLib.GlobalWorkerOptions.workerSrc =
      'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  }
}

async function extractTextFromPDF(file) {
  if (!pdfjsLib) initPdfJs();
  if (!pdfjsLib) throw new Error('pdf.js לא נטען');
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  let fullText = '';
  for (let i = 1; i <= pdf.numPages; i++) {
    const page   = await pdf.getPage(i);
    const tc     = await page.getTextContent();
    const pageText = tc.items.map(item => item.str).join(' ');
    fullText += pageText + '\n\n';
  }
  return fullText;
}

/**
 * Assess whether a PDF has a reliable digital text layer (vs. a scan/image PDF).
 * Digital PDFs are parsed far more accurately and cheaply as text than as Vision
 * images, so we short-circuit to text mode when the layer looks solid.
 * Returns { digital, text, pages, chars, hebrewRatio } — never throws.
 */
async function assessPdfTextLayer(file) {
  try {
    if (!pdfjsLib) initPdfJs();
    if (!pdfjsLib) return { digital: false, text: '', pages: 0, chars: 0, hebrewRatio: 0 };
    const arrayBuffer = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    const pages = pdf.numPages;
    let fullText = '';
    for (let i = 1; i <= pages; i++) {
      const page = await pdf.getPage(i);
      const tc   = await page.getTextContent();
      fullText  += tc.items.map(item => item.str).join(' ') + '\n\n';
    }
    const compact     = fullText.replace(/\s/g, '');
    const chars       = compact.length;
    const hebrewCount = (compact.match(/[\u0590-\u05FF]/g) || []).length;
    const letterCount = (compact.match(/[\u0590-\u05FFa-zA-Z]/g) || []).length;
    const hebrewRatio = letterCount ? hebrewCount / letterCount : 0;
    // Heuristic: enough real text per page AND a meaningful amount of Hebrew.
    // LaTeX PDFs with broken ToUnicode maps yield garbage → low letterCount → treated as scanned.
    const digital = chars >= Math.max(200, pages * 200) && hebrewCount >= 40;
    return { digital, text: fullText, pages, chars, hebrewRatio };
  } catch (e) {
    console.warn('Text-layer assessment failed:', e.message);
    return { digital: false, text: '', pages: 0, chars: 0, hebrewRatio: 0 };
  }
}

/* ── Progress bar helper ───────────────────────────────── */
function setProgress(pct) {
  const bar  = document.getElementById('parse-progress');
  const wrap = document.getElementById('progress-wrap');
  if (bar)  bar.style.width = pct + '%';
  if (wrap) wrap.style.display = (pct > 0 && pct < 100) ? 'block' : 'none';
}

/* ── AI Spinner overlay helper ──────────────────────────── */
function showSpinner(msg = '🤖 Claude מנתח...', showAbort = false) {
  let overlay = document.getElementById('ai-spinner-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'ai-spinner-overlay';
    overlay.className = 'ai-spinner-overlay';
    overlay.innerHTML = `
      <div class="ai-spinner-card">
        <div class="ai-spinner-ring"></div>
        <div class="ai-spinner-msg" id="ai-spinner-msg">${msg}</div>
        <button class="ai-spinner-abort btn btn-sm" id="ai-spinner-abort" onclick="abortParsing()" style="display:none">⛔ ביטול</button>
      </div>`;
    document.body.appendChild(overlay);
  } else {
    document.getElementById('ai-spinner-msg').textContent = msg;
  }
  const abortBtn = document.getElementById('ai-spinner-abort');
  if (abortBtn) abortBtn.style.display = showAbort ? '' : 'none';
  overlay.classList.add('visible');
}

function hideSpinner() {
  document.getElementById('ai-spinner-overlay')?.classList.remove('visible');
}

/* ── Upload Zone ─────────────────────────────────────────── */
function setupUploadZone() {
  const zone = document.getElementById('upload-zone');
  if (!zone) return;
  zone.addEventListener('click', () => document.getElementById('pdf-input')?.click());
  zone.addEventListener('dragover',  e => { e.preventDefault(); zone.classList.add('drag'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('drag'));
  zone.addEventListener('dragenter', e => { e.preventDefault(); zone.classList.add('drag'); });
  zone.addEventListener('drop', e => {
    e.preventDefault(); zone.classList.remove('drag');
    const file = e.dataTransfer.files[0];
    if (file) handleFileInput(file);
  });
  const inp = document.getElementById('pdf-input');
  if (inp) inp.addEventListener('change', e => {
    if (e.target.files[0]) handleFileInput(e.target.files[0]);
  });
}

function setupBulkZone() {
  const zone = document.getElementById('bulk-zone');
  if (!zone) return;
  zone.addEventListener('dragover',  e => { e.preventDefault(); zone.classList.add('drag'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('drag'));
  zone.addEventListener('dragenter', e => { e.preventDefault(); zone.classList.add('drag'); });
  zone.addEventListener('drop', e => {
    e.preventDefault(); zone.classList.remove('drag');
    const files = Array.from(e.dataTransfer.files).filter(f =>
      f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf'));
    if (files.length) {
      files.forEach(f => { if (!_bulkFiles.find(x => x.name === f.name)) _bulkFiles.push(f); });
      renderBulkFileList();
    }
  });
}

function setupBulkSolZone() {
  const zone = document.getElementById('bulk-sol-zone');
  if (!zone) return;
  zone.addEventListener('dragover',  e => { e.preventDefault(); zone.classList.add('drag'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('drag'));
  zone.addEventListener('dragenter', e => { e.preventDefault(); zone.classList.add('drag'); });
  zone.addEventListener('drop', e => {
    e.preventDefault(); zone.classList.remove('drag');
    const files = Array.from(e.dataTransfer.files).filter(f =>
      f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf'));
    if (files.length) {
      files.forEach(f => { if (!_bulkSolFiles.find(x => x.name === f.name)) _bulkSolFiles.push(f); });
      renderBulkSolFileList();
    }
  });
}

async function handleFileInput(file) {
  const statusEl = document.getElementById('upload-status');
  const zone     = document.getElementById('upload-zone');
  const setStatus = (msg, color = 'var(--primary)') => {
    if (!statusEl) return;
    statusEl.textContent = msg;
    statusEl.style.color = color;
    statusEl.style.display = 'block';
  };

  if (zone) {
    const t = zone.querySelector('.uz-text');
    const s = zone.querySelector('.uz-sub');
    if (t) t.textContent = `📎 ${file.name}`;
    if (s) s.textContent = `${(file.size / 1024).toFixed(0)} KB — ממתין לניתוח Vision...`;
  }

  const isPDF = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');

  setStatus('📤 קורא קובץ...');
  setProgress(10);
  showSpinner('📄 קורא קובץ...');

  try {
    let result; // { questions, metadata }

    if (isPDF) {
      result = await parsePdfWithSharedPipeline(file, {
        onRenderStart: () => {
          setStatus('🖼️ ממיר PDF לתמונות...');
          setProgress(20);
        },
        onVisionStart: (pages) => {
          setProgress(45);
          setStatus(`🤖 Claude Vision מנתח ${pages} עמודים...`);
          showSpinner(`🤖 Claude Vision מנתח ${pages} עמודים...`);
        },
        onFallbackStart: () => {
          setProgress(45);
          setStatus('🤖 Claude מנתח PDF...');
          showSpinner('🤖 Claude מנתח PDF...');
        }
      }, {
        courseId: document.getElementById('ae-course')?.value || '',
        filenameHint: file.name,
        titleHint: document.getElementById('ae-title')?.value?.trim() || '',
      });

    } else {
      /* ── Text / LaTeX file ── */
      setProgress(30);
      showSpinner('📖 קורא טקסט...');
      const text = await file.text();
      document.getElementById('raw-text').value = text;
      setProgress(50);
      setStatus('🤖 Claude מנתח טקסט...');
      showSpinner('🤖 Claude מנתח טקסט...');
      const titleHint = document.getElementById('ae-title')?.value?.trim() || '';
      const data = await processWithClaude(text, { titleHint });
      result = typeof data === 'object' && data.questions ? data : { questions: data, metadata: null };
    }

    setProgress(95);

    parsedQuestions = repairParsedQuestions((result.questions || []).map(normalizeParsedQuestion)).questions;
    _parsedModel   = result.model || null;
    _lastParseQuality = computeParseQuality(result, {
      filenameHint: file.name,
      titleHint: document.getElementById('ae-title')?.value?.trim() || '',
    });

    if (_lastParseQuality.needsManualReview) {
      const statusMsg = `⚠️ איכות פענוח נמוכה (${_lastParseQuality.score}/100) — מומלץ לעבור ידנית`;
      setStatus(statusMsg, 'var(--danger)');
      toast(statusMsg, 'error');
    }

    // Auto-fill metadata into form fields
    if (result.metadata) {
      applyExamMetadata(result.metadata);
    }

    // Auto-set this PDF as the download file for students
    if (isPDF) {
      _examPdfFile = file;
      const nameEl  = document.getElementById('ae-pdf-name');
      const clearEl = document.getElementById('ae-pdf-clear');
      if (nameEl)  nameEl.textContent = file.name;
      if (clearEl) clearEl.style.display = '';
    }

    setProgress(100);
    const modelTag = _parsedModel ? _parsedModel.replace('claude-','').split('-202')[0] : 'unknown';
    setStatus(`✅ זוהו ${parsedQuestions.length} שאלות (${modelTag})`, 'var(--success)');
    renderPreview();
    toast(`✅ AI זיהה ${parsedQuestions.length} שאלות (מודל: ${modelTag})`, 'success');
    setTimeout(() => { if (statusEl) statusEl.style.display = 'none'; }, 3500);

  } catch (err) {
    console.error(err);
    setStatus('❌ ' + err.message, 'var(--danger)');
    setProgress(0);
    toast('שגיאה: ' + err.message, 'error');
  } finally {
    hideSpinner();
  }
}

/* ── Live text parser ─────────────────────────────────────── */
let parsedQuestions = [];
let _editingExamId  = null;  // tracks the exam being edited (for safe update, not delete-first)
let _editingExamHidden = false; // preserve hiddenFromStudents flag across edits
let _examPdfFile    = null;  // File object selected for PDF download upload
let _solPdfFile     = null;  // File object selected for solution PDF upload
let _parsedModel    = null;  // which Claude model parsed the current exam
let _loadedExamImageUrls = new Set();
let _pendingImageDeletes  = new Set(); // URLs uploaded this session but removed before save

function onExamPdfSelected(input) {
  const file = input.files[0];
  if (!file) return;
  _examPdfFile = file;
  const nameEl  = document.getElementById('ae-pdf-name');
  const clearEl = document.getElementById('ae-pdf-clear');
  if (nameEl)  nameEl.textContent = file.name;
  if (clearEl) clearEl.style.display = '';
}

function clearExamPdf() {
  _examPdfFile = null;
  const fileEl    = document.getElementById('ae-pdf-file');
  const nameEl    = document.getElementById('ae-pdf-name');
  const clearEl   = document.getElementById('ae-pdf-clear');
  const urlEl     = document.getElementById('ae-pdf-url');
  const currentEl = document.getElementById('ae-pdf-current');
  if (fileEl)    fileEl.value = '';
  if (nameEl)    nameEl.textContent = 'לא נבחר קובץ';
  if (clearEl)   clearEl.style.display = 'none';
  if (urlEl)     urlEl.value = '';
  if (currentEl) currentEl.style.display = 'none';
}

async function uploadExamPdf(examId) {
  if (!_examPdfFile) return null;

  // Use the shared storage instance from firebase-config.js
  const stor = typeof storage !== 'undefined' && storage
    ? storage
    : firebase.storage();

  if (!stor) throw new Error('Firebase Storage לא זמין — וודא שה-SDK נטען');

  const ref = stor.ref(`exam-pdfs/${examId}.pdf`);

  return await new Promise((resolve, reject) => {
    const uploadTask = ref.put(_examPdfFile);

    // Timeout — reject after 60 seconds
    const timeout = setTimeout(() => {
      uploadTask.cancel();
      reject(new Error('העלאה נכשלה: חרגה מ-60 שניות (בדוק חיבור אינטרנט והרשאות Storage)'));
    }, 60000);

    uploadTask.on('state_changed',
      (snapshot) => {
        const pct = Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100);
        showSpinner(`📤 מעלה PDF... ${pct}%`);
      },
      (error) => {
        clearTimeout(timeout);
        // Give a human-readable error based on Firebase error codes
        const messages = {
          'storage/unauthorized':     'אין הרשאה להעלות — בדוק Firebase Storage Rules',
          'storage/canceled':         'ההעלאה בוטלה',
          'storage/unknown':          'שגיאת רשת לא ידועה',
          'storage/quota-exceeded':   'חרגת ממכסת האחסון',
          'storage/unauthenticated':  'לא מחובר — יש להתחבר מחדש',
        };
        reject(new Error(messages[error.code] || `שגיאת Storage: ${error.code} — ${error.message}`));
      },
      async () => {
        clearTimeout(timeout);
        try {
          const url = await uploadTask.snapshot.ref.getDownloadURL();
          resolve(url);
        } catch (e) {
          reject(new Error('ההעלאה הצליחה אך לא ניתן לקבל URL: ' + e.message));
        }
      }
    );
  });
}

/* ── Solution PDF handlers (add/edit exam) ─────────────────── */

function onSolPdfSelected(input) {
  const file = input.files[0];
  if (!file) return;
  _solPdfFile = file;
  const nameEl  = document.getElementById('ae-sol-name');
  const clearEl = document.getElementById('ae-sol-clear');
  if (nameEl)  nameEl.textContent = file.name;
  if (clearEl) clearEl.style.display = '';
}

function clearSolPdf() {
  _solPdfFile = null;
  const fileEl    = document.getElementById('ae-sol-file');
  const nameEl    = document.getElementById('ae-sol-name');
  const clearEl   = document.getElementById('ae-sol-clear');
  const urlEl     = document.getElementById('ae-sol-url');
  const currentEl = document.getElementById('ae-sol-current');
  if (fileEl)    fileEl.value = '';
  if (nameEl)    nameEl.textContent = 'לא נבחר קובץ';
  if (clearEl)   clearEl.style.display = 'none';
  if (urlEl)     urlEl.value = '';
  if (currentEl) currentEl.style.display = 'none';
}

async function uploadSolPdf(examId) {
  if (!_solPdfFile) return null;

  const stor = typeof storage !== 'undefined' && storage
    ? storage
    : firebase.storage();

  if (!stor) throw new Error('Firebase Storage לא זמין — וודא שה-SDK נטען');

  const ref = stor.ref(`solution-pdfs/${examId}.pdf`);

  return await new Promise((resolve, reject) => {
    const uploadTask = ref.put(_solPdfFile);

    const timeout = setTimeout(() => {
      uploadTask.cancel();
      reject(new Error('העלאת פתרון נכשלה: חרגה מ-60 שניות'));
    }, 60000);

    uploadTask.on('state_changed',
      (snapshot) => {
        const pct = Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100);
        showSpinner(`📤 מעלה פתרון... ${pct}%`);
      },
      (error) => {
        clearTimeout(timeout);
        const messages = {
          'storage/unauthorized':     'אין הרשאה להעלות — בדוק Firebase Storage Rules',
          'storage/canceled':         'ההעלאה בוטלה',
          'storage/unknown':          'שגיאת רשת לא ידועה',
          'storage/quota-exceeded':   'חרגת ממכסת האחסון',
          'storage/unauthenticated':  'לא מחובר — יש להתחבר מחדש',
        };
        reject(new Error(messages[error.code] || `שגיאת Storage: ${error.code} — ${error.message}`));
      },
      async () => {
        clearTimeout(timeout);
        try {
          const url = await uploadTask.snapshot.ref.getDownloadURL();
          resolve(url);
        } catch (e) {
          reject(new Error('ההעלאה הצליחה אך לא ניתן לקבל URL: ' + e.message));
        }
      }
    );
  });
}

async function uploadInlineImageFile(file, storagePath, onProgress) {
  const stor = typeof storage !== 'undefined' && storage
    ? storage
    : firebase.storage();

  if (!stor) throw new Error('Firebase Storage לא זמין — וודא שה-SDK נטען');

  const ref = stor.ref(storagePath);

  return await new Promise((resolve, reject) => {
    const uploadTask = ref.put(file);

    const timeout = setTimeout(() => {
      uploadTask.cancel();
      reject(new Error('העלאת תמונה נכשלה: חרגה מ-60 שניות'));
    }, 60000);

    uploadTask.on('state_changed',
      (snapshot) => {
        const pct = Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100);
        if (onProgress) onProgress(pct);
      },
      (error) => {
        clearTimeout(timeout);
        const messages = {
          'storage/unauthorized':     'אין הרשאה להעלות תמונה — בדוק Firebase Storage Rules',
          'storage/canceled':         'העלאת התמונה בוטלה',
          'storage/unknown':          'שגיאת רשת לא ידועה',
          'storage/quota-exceeded':   'חרגת ממכסת האחסון',
          'storage/unauthenticated':  'לא מחובר — יש להתחבר מחדש',
        };
        reject(new Error(messages[error.code] || `שגיאת Storage: ${error.code} — ${error.message}`));
      },
      async () => {
        clearTimeout(timeout);
        try {
          const url = await uploadTask.snapshot.ref.getDownloadURL();
          resolve(url);
        } catch (e) {
          reject(new Error('ההעלאה הצליחה אך לא ניתן לקבל URL: ' + e.message));
        }
      }
    );
  });
}

const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_IMAGE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

function extractImageFileFromPasteEvent(e) {
  const items = e?.clipboardData?.items || [];
  for (const item of items) {
    if (item?.type && ALLOWED_IMAGE_TYPES.has(item.type)) {
      return item.getAsFile();
    }
  }
  return null;
}

function insertTextAtCursor(textarea, text) {
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? textarea.value.length;
  const next = textarea.value.slice(0, start) + text + textarea.value.slice(end);
  textarea.value = next;
  const caret = start + text.length;
  textarea.selectionStart = caret;
  textarea.selectionEnd = caret;
}

function removeTokenFromText(text, ref) {
  const escaped = String(ref || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return String(text || '')
    .replace(new RegExp(`\\n?!\\[[^\\]]*\\]\\(${escaped}\\)\\n?`, 'g'), '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function deleteInlineImageFromEntity(entity, ref) {
  if (!entity) return;
  entity.text = removeTokenFromText(entity.text || '', ref);
  if (String(ref || '').startsWith('img:')) {
    const key = String(ref).slice(4);
    if (entity.inlineImages && typeof entity.inlineImages === 'object') {
      delete entity.inlineImages[key];
    }
  }
}

function removeInlineImageToken(qi, si, ref) {
  const q = parsedQuestions[qi];
  if (!q) return;
  const entity = (si === null || si === undefined) ? q : q.subs?.[si];
  if (!entity) return;
  const entry = resolveInlineImageEntry(ref, entity.inlineImages || {});
  deleteInlineImageFromEntity(entity, ref);
  renderPreview();
  // Defer Storage deletion to save time so a cancel/refresh cannot orphan the Firestore token.
  if (entry?.url && !entry.uploading) {
    const safe = normalizeHttpUrl(entry.url);
    if (safe) _pendingImageDeletes.add(safe);
  }
}

function filterInlineImagesForText(text, inlineImages) {
  const keys = new Set(extractInlineImageKeysFromText(text));
  return Object.fromEntries(
    Object.entries(normalizeInlineImagesMap(inlineImages)).filter(([key]) => keys.has(key))
  );
}

function refreshInlinePreviewContainer(containerId, text, inlineImages, idPrefix, qi, si) {
  const el = document.getElementById(containerId);
  if (!el) return;
  el.innerHTML = renderEditorInlineImagePreview(text, inlineImages, idPrefix, qi, si);
}

function updateQuestionText(qi, val) {
  if (!parsedQuestions[qi]) return;
  parsedQuestions[qi].text = val;
  refreshInlinePreviewContainer(`q-inline-preview-${qi}`, val, parsedQuestions[qi].inlineImages, `q-${qi}`, qi, null);
  refreshInlinePreviewContainer(`qb-inline-preview-${qi}`, val, parsedQuestions[qi].inlineImages, `qb-${qi}`, qi, null);
}

function updateQuestionSubject(qi, val) {
  if (!parsedQuestions[qi]) return;
  parsedQuestions[qi].subject = normalizeQuestionSubject(val);
  _subjectAutocompleteState.aiSuggestion = null;
  refreshSubjectSuggestions().catch(() => {});
}

function updateSubSubject(qi, si, val) {
  if (!parsedQuestions[qi]?.subs?.[si]) return;
  parsedQuestions[qi].subs[si].subject = normalizeQuestionSubject(val);
  _subjectAutocompleteState.aiSuggestion = null;
  refreshSubjectSuggestions().catch(() => {});
}

function updateSubText(qi, si, val) {
  if (!parsedQuestions[qi]?.subs?.[si]) return;
  parsedQuestions[qi].subs[si].text = val;
  refreshInlinePreviewContainer(`s-inline-preview-${qi}-${si}`, val, parsedQuestions[qi].subs[si].inlineImages, `s-${qi}-${si}`, qi, si);
}

function setDropActive(el, on) {
  if (!el) return;
  el.classList.toggle('pq-drop-active', !!on);
}

function getImageFileFromDropEvent(e) {
  const files = Array.from(e?.dataTransfer?.files || []);
  return files.find(f => ALLOWED_IMAGE_TYPES.has(String(f.type || ''))) || null;
}

async function insertImageFileIntoEntity(file, entity, textarea, successMsg, storagePathBuilder, renderCallback) {
  if (file.size > MAX_IMAGE_SIZE_BYTES) {
    toast(`הקובץ גדול מדי (${(file.size / 1024 / 1024).toFixed(1)} MB) — המקסימום הוא 10 MB`, 'error');
    return;
  }
  entity.inlineImages = normalizeInlineImagesMap(entity.inlineImages);
  const key = genId();
  const token = `img:${key}`;
  entity.inlineImages[key] = {
    url: URL.createObjectURL(file),
    uploading: true,
    progress: 0,
    error: '',
  };
  insertTextAtCursor(textarea, `\n![image](${token})\n`);
  entity.text = textarea.value;
  renderCallback();

  showSpinner('📤 מעלה תמונה...');
  try {
    let lastPct = 0;
    const url = await uploadInlineImageFile(file, storagePathBuilder(), (pct) => {
      if (pct - lastPct < 10 && pct < 100) return;
      lastPct = pct;
      if (entity.inlineImages[key]) {
        entity.inlineImages[key].progress = pct;
        renderCallback();
      }
    });
    entity.inlineImages[key] = { url, uploading: false, progress: 100, error: '' };
    toast(successMsg, 'success');
  } catch (err) {
    if (entity.inlineImages[key]) {
      entity.inlineImages[key].uploading = false;
      entity.inlineImages[key].error = err.message || 'שגיאה בהעלאה';
    }
    toast('שגיאה בהעלאת תמונה: ' + err.message, 'error');
  } finally {
    renderCallback();
    hideSpinner();
  }
}

function collectPersistedInlineImageUrls(exam) {
  const urls = new Set();
  (exam?.questions || []).forEach(q => {
    Object.values(q.inlineImages || {}).forEach(url => {
      const safe = normalizeHttpUrl(typeof url === 'string' ? url : url?.url || '');
      if (safe) urls.add(safe);
    });
    (q.subs || q.parts || []).forEach(s => {
      Object.values(s.inlineImages || {}).forEach(url => {
        const safe = normalizeHttpUrl(typeof url === 'string' ? url : url?.url || '');
        if (safe) urls.add(safe);
      });
    });
  });
  return urls;
}

async function deleteStorageFileByUrl(url) {
  const safe = normalizeHttpUrl(url);
  if (!safe) return true;
  const stor = typeof storage !== 'undefined' && storage ? storage : firebase.storage();
  if (!stor?.refFromURL) return false;
  try {
    await stor.refFromURL(safe).delete();
    return true;
  } catch (e) {
    if (e?.code === 'storage/object-not-found') return true;
    console.warn('Could not delete removed image from storage:', safe, e?.message || e);
    return false;
  }
}

function extractImageRefsFromText(text) {
  const refs = [];
  const re = /!\[([^\]]*)\]\(([^)]+)\)/g;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    refs.push({ alt: m[1] || 'image', ref: (m[2] || '').trim() });
  }
  return refs;
}

function extractInlineImageKeysFromText(text) {
  return extractImageRefsFromText(text)
    .map(it => it.ref)
    .filter(ref => String(ref || '').startsWith('img:'))
    .map(ref => ref.slice(4));
}

function normalizeInlineImagesMap(map) {
  if (!map || typeof map !== 'object') return {};
  return map;
}

function resolveInlineImageEntry(ref, inlineImages) {
  if (!ref) return null;
  if (ref.startsWith('http://') || ref.startsWith('https://')) {
    return { url: ref, uploading: false, progress: 100, error: '' };
  }
  if (!ref.startsWith('img:')) return null;
  const key = ref.slice(4);
  const raw = normalizeInlineImagesMap(inlineImages)[key];
  if (!raw) return null;
  if (typeof raw === 'string') {
    return { url: raw, uploading: false, progress: 100, error: '' };
  }
  return {
    url: raw.url || '',
    uploading: raw.uploading === true,
    progress: Number(raw.progress || 0),
    error: raw.error || '',
  };
}

function renderEditorInlineImagePreview(text, inlineImages, idPrefix = '', qi = null, si = null) {
  const refs = extractImageRefsFromText(text);
  if (!refs.length) return '';

  const cards = refs.map((it, idx) => {
    const entry = resolveInlineImageEntry(it.ref, inlineImages);
    if (!entry || !entry.url) return '';
    const safe = safeUrl(entry.url);
    if (!safe) return '';
    const status = entry.error
      ? esc(entry.error)
      : (entry.uploading ? `מעלה תמונה... ${entry.progress}%` : 'הועלה');
    const cls = entry.error ? 'error' : (entry.uploading ? '' : 'ok');
    const qArg = qi === null || qi === undefined ? 'null' : qi;
    const sArg = si === null || si === undefined ? 'null' : si;
    return `<div class="pq-inline-image-card">
      <button type="button" class="pq-inline-image-remove" onclick="removeInlineImageToken(${qArg},${sArg},'${esc(it.ref).replace(/'/g, '&#39;')}')" title="הסר תמונה">✕</button>
      <img class="pq-inline-image-thumb" src="${safe}" alt="${esc(it.alt || 'image')}" loading="lazy" referrerpolicy="no-referrer">
      <div class="pq-inline-image-meta">${esc(it.ref)}</div>
      <div id="${idPrefix}-img-${idx}" class="pq-inline-image-status ${cls}">${status}</div>
    </div>`;
  }).join('');

  if (!cards) return '';
  return `<div class="pq-inline-image-grid">${cards}</div>`;
}

function migrateLegacyImageToInlineText(entity, alt = 'image') {
  if (!entity || typeof entity !== 'object') return entity;

  const legacyUrl = normalizeHttpUrl(entity.imageUrl || '');
  entity.inlineImages = normalizeInlineImagesMap(entity.inlineImages);

  if (legacyUrl) {
    let existingKey = '';
    for (const [k, v] of Object.entries(entity.inlineImages)) {
      const url = typeof v === 'string' ? v : (v?.url || '');
      if (normalizeHttpUrl(url) === legacyUrl) {
        existingKey = k;
        break;
      }
    }

    const key = existingKey || `imglegacy${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    if (!existingKey) entity.inlineImages[key] = legacyUrl;

    const token = `![${alt}](img:${key})`;
    const txt = String(entity.text || '');
    const hasToken = txt.includes(`img:${key}`) || txt.includes(`(${legacyUrl})`);
    if (!hasToken) {
      entity.text = txt.trim() ? `${txt.trim()}\n${token}` : token;
    }
  }

  // Keep editor source-of-truth in text + inlineImages.
  delete entity.imageUrl;
  delete entity.imageAlign;
  delete entity.imageStoragePath;
  return entity;
}

async function pasteImageIntoQuestionText(e, qi) {
  const file = extractImageFileFromPasteEvent(e);
  if (!file) return;
  e.preventDefault();

  const q = parsedQuestions[qi];
  if (!q) return;
  q.id = q.id || genId();
  const ta = e.target;
  await insertImageFileIntoEntity(
    file,
    q,
    ta,
    '✅ תמונה הודבקה לטקסט השאלה',
    () => {
      const owner = adminUser?.uid || 'admin';
      const draftExamId = _editingExamId || `draft-${owner}`;
      return `question-images/${draftExamId}/q-${q.id}-${Date.now()}-${sanitizeStorageFileName(file.name)}`;
    },
    () => renderPreview()
  );
}

async function pasteImageIntoSubText(e, qi, si) {
  const file = extractImageFileFromPasteEvent(e);
  if (!file) return;
  e.preventDefault();

  const q = parsedQuestions[qi];
  const s = q?.subs?.[si];
  if (!q || !s) return;
  q.id = q.id || genId();
  s.id = s.id || genId();
  const ta = e.target;
  await insertImageFileIntoEntity(
    file,
    s,
    ta,
    '✅ תמונה הודבקה לטקסט הסעיף',
    () => {
      const owner = adminUser?.uid || 'admin';
      const draftExamId = _editingExamId || `draft-${owner}`;
      return `question-images/${draftExamId}/q-${q.id}/s-${s.id}-${Date.now()}-${sanitizeStorageFileName(file.name)}`;
    },
    () => renderPreview()
  );
}

function allowImageDrop(e) {
  e.preventDefault();
  setDropActive(e.currentTarget, true);
}

function clearImageDropState(e) {
  setDropActive(e.currentTarget, false);
}

async function dropImageIntoQuestionText(e, qi) {
  e.preventDefault();
  setDropActive(e.currentTarget, false);
  const file = getImageFileFromDropEvent(e);
  if (!file) return;
  const q = parsedQuestions[qi];
  if (!q) return;
  q.id = q.id || genId();
  await insertImageFileIntoEntity(
    file,
    q,
    e.currentTarget,
    '✅ תמונה נוספה לשאלה',
    () => {
      const owner = adminUser?.uid || 'admin';
      const draftExamId = _editingExamId || `draft-${owner}`;
      return `question-images/${draftExamId}/q-${q.id}-${Date.now()}-${sanitizeStorageFileName(file.name)}`;
    },
    () => renderPreview()
  );
}

async function dropImageIntoSubText(e, qi, si) {
  e.preventDefault();
  setDropActive(e.currentTarget, false);
  const file = getImageFileFromDropEvent(e);
  if (!file) return;
  const q = parsedQuestions[qi];
  const s = q?.subs?.[si];
  if (!q || !s) return;
  q.id = q.id || genId();
  s.id = s.id || genId();
  await insertImageFileIntoEntity(
    file,
    s,
    e.currentTarget,
    '✅ תמונה נוספה לסעיף',
    () => {
      const owner = adminUser?.uid || 'admin';
      const draftExamId = _editingExamId || `draft-${owner}`;
      return `question-images/${draftExamId}/q-${q.id}/s-${s.id}-${Date.now()}-${sanitizeStorageFileName(file.name)}`;
    },
    () => renderPreview()
  );
}

async function runParser() {
  const raw = document.getElementById('raw-text')?.value || '';
  if (!raw.trim()) { toast('הטקסט ריק', 'error'); return; }

  const btn      = document.getElementById('parse-btn');
  const statusEl = document.getElementById('upload-status');

  if (btn) { btn.disabled = true; btn.textContent = '⏳ מנתח...'; }
  if (statusEl) { statusEl.textContent = '🤖 AI מנתח טקסט...'; statusEl.style.display = 'block'; }
  setProgress(30);
  showSpinner('🤖 Claude מנתח טקסט...');

  try {
    const titleHint = document.getElementById('ae-title')?.value?.trim() || '';
    const result = await processWithClaude(raw, {
      titleHint,
      courseId: document.getElementById('ae-course')?.value || '',
    });
    const questions = result.questions || result; // backward compat

    setProgress(100);
    parsedQuestions = Array.isArray(questions)
      ? repairParsedQuestions(questions.map(normalizeParsedQuestion)).questions
      : [];
    _lastParseQuality = computeParseQuality({ questions: parsedQuestions, metadata: result.metadata || null }, {
      titleHint,
      filenameHint: titleHint,
    });
    if (result.metadata) applyExamMetadata(result.metadata);
    if (statusEl) {
      const suffix = _lastParseQuality.needsManualReview
        ? ` | ⚠️ איכות ${_lastParseQuality.score}/100`
        : '';
      statusEl.textContent = `✅ זוהו ${parsedQuestions.length} שאלות${suffix}`;
    }

    if (titleHint && !result.metadata) {
      const meta = inferExamMeta(titleHint);
      if (meta.year     && !document.getElementById('ae-year').value)  document.getElementById('ae-year').value     = meta.year;
      if (meta.semester && !document.getElementById('ae-sem').value)   document.getElementById('ae-sem').value      = meta.semester;
      if (meta.moed     && !document.getElementById('ae-moed').value)  document.getElementById('ae-moed').value     = meta.moed;
    }

    renderPreview();
    toast(`✅ AI זיהה ${parsedQuestions.length} שאלות`, 'success');
    setTimeout(() => { if (statusEl) statusEl.style.display = 'none'; }, 3000);

  } catch (err) {
    console.error(err);
    if (statusEl) { statusEl.textContent = '❌ ' + err.message; statusEl.style.color = 'var(--danger)'; }
    setProgress(0);
    toast('שגיאה: ' + err.message, 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🤖 נתח עם AI'; }
    hideSpinner();
  }
}

/* ── Preview rendering ─────────────────────────────────────── */
function renderPreview() {
  const container = document.getElementById('preview-container');
  const countEl   = document.getElementById('preview-count');
  const grid      = document.getElementById('preview-grid');
  if (!container || !grid) return;

  if (!parsedQuestions.length) {
    container.style.display = 'none';
    toast('לא זוהו שאלות — נסה מפריד אחר', 'error');
    return;
  }

  container.style.display = 'block';
  if (countEl) countEl.textContent = `זוהו ${parsedQuestions.length} שאלות`;
  hideSubjectAutocomplete();

  parsedQuestions.forEach((q, i) => { if (!q.index) q.index = i + 1; });

  grid.innerHTML = parsedQuestions.map((q, i) => `
    <div class="pq-card${q.isBonus ? ' pq-bonus' : ''}" id="pqc-${i}">
      <div class="pq-header">
        <div class="pq-num">
          ${q.isBonus
            ? `<span class="bonus-badge">⭐ שאלת בונוס</span>`
            : `שאלה ${q.index || (i + 1)}`}
          ${q.type === 'multiple-choice' ? '<span class="mc-question-badge">שאלה אמריקאית</span>' : ''}
        </div>
        <div class="pq-actions" style="display:flex;align-items:center;gap:.5rem">
          <label class="bonus-chk-label" title="סמן כשאלת בונוס">
            <input type="checkbox" ${q.isBonus ? 'checked' : ''}
              onchange="toggleBonus(${i}, this.checked)"> בונוס
          </label>
          <label class="bonus-chk-label" title="אפשר טיימר לשאלה">
            <input type="checkbox" ${q.timerEnabled === true ? 'checked' : ''}
              onchange="toggleQuestionTimer(${i}, this.checked)"> ⏱ טיימר
          </label>
          <label class="bonus-chk-label" title="אפשר יצירת שאלת AI">
            <input type="checkbox" ${q.allowAIGen === true ? 'checked' : ''}
              onchange="toggleAIGen(${i}, this.checked)"> ✨ AI
          </label>
          ${!q.text?.trim() && !q._showIntro ? `<button class="btn btn-sm btn-secondary" onclick="addIntroToPreview(${i})">+ הקדמה</button>` : ''}
          ${q.type === 'multiple-choice' ? '' : `<button class="btn btn-sm btn-secondary" onclick="addSubToPreview(${i})">+ סעיף</button>`}
          <label class="btn btn-sm btn-secondary" title="חלץ שאלה וסעיפים מתמונה">
            📷 תמונה ל-AI
            <input type="file" accept="image/png,image/jpeg,image/gif,image/webp"
              style="display:none" onchange="extractQuestionFromImage(this,${i})">
          </label>
          <button class="btn btn-sm btn-secondary" onclick="openQuestionPreviewModal(${i})" title="תצוגה מקדימה של השאלה">👁 תצוגה</button>
          <button class="btn btn-sm" id="vbtn-${q.id}" style="background:rgba(239,68,68,.1);color:#dc2626;border-color:rgba(239,68,68,.3);padding:.28rem .38rem" onclick="openVideoAttachAdminModal('${q.id}','שאלה ${q.index||i+1}')" title="צרף סרטון פתרון"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="14" height="14" rx="2.5" ry="2.5"/><polygon points="16 8 22 12 16 16"/></svg></button>
          <button class="btn btn-sm btn-danger" onclick="removeQuestion(${i})">🗑️</button>
        </div>
      </div>
      ${(q._showIntro || (q.text && q.text.trim()))
        ? `<div style="font-size:.78rem;color:var(--muted);margin:.6rem 1.1rem .2rem;font-weight:600;display:flex;align-items:center;gap:.4rem">טקסט פתיחה (אופציונלי):
             <button class="btn-icon btn-sm btn-remove-intro" onclick="removeIntro(${i})" title="הסר הקדמה">✕</button></div>
           <textarea class="pq-textarea" id="qt-${i}" rows="2"
             oninput="updateQuestionText(${i},this.value)"
             onpaste="pasteImageIntoQuestionText(event,${i})"
             ondragover="allowImageDrop(event)"
             ondragleave="clearImageDropState(event)"
             ondrop="dropImageIntoQuestionText(event,${i})">${esc(q.text)}</textarea>
           <div id="q-inline-preview-${i}">${renderEditorInlineImagePreview(q.text, q.inlineImages, `q-${i}`, i, null)}</div>`
        : `<input type="hidden" id="qt-${i}" value="">`}
      <div style="margin:.55rem 1.1rem 0;display:flex;align-items:center;gap:.5rem;flex-wrap:wrap">
        <label for="qs-${i}" style="font-size:.78rem;color:var(--muted);font-weight:600">נושא:</label>
        <input id="qs-${i}" class="pq-subject-input" type="text" autocomplete="off" spellcheck="false" value="${esc(q.subject || '')}"
         placeholder="למשל דטרמיננטות"
         onfocus="openSubjectAutocomplete(this)"
         oninput="updateQuestionSubject(${i}, this.value); openSubjectAutocomplete(this)"
         onblur="scheduleHideSubjectAutocomplete()"
         style="flex:1;min-width:220px;padding:.5rem .65rem;border:1.5px solid var(--border);border-radius:8px;box-sizing:border-box;font:inherit;color:var(--text)">
      </div>
      ${q.subs.length ? renderSubsPreview(q.subs, i) : `
        <div style="font-size:.78rem;color:var(--muted);margin:.6rem 1.1rem .2rem;font-weight:600">תוכן השאלה:</div>
        <textarea class="pq-textarea" id="qbody-${i}" rows="4"
         oninput="updateQuestionText(${i},this.value)"
          onpaste="pasteImageIntoQuestionText(event,${i})"
          ondragover="allowImageDrop(event)"
          ondragleave="clearImageDropState(event)"
          ondrop="dropImageIntoQuestionText(event,${i})"
          placeholder="טקסט השאלה כאן...">${esc(q.text)}</textarea>
        <div id="qb-inline-preview-${i}">${renderEditorInlineImagePreview(q.text, q.inlineImages, `qb-${i}`, i, null)}</div>`}
      ${renderMultipleChoiceEditor(q, i)}
      ${renderClueSection(q.clues, `updateQuestionClue(${i},`)}
    </div>`).join('');

  _refreshAdminVideoButtons();
  if (window.MathJax) MathJax.typesetPromise([grid]);
  refreshSubjectSuggestions().catch(() => {});
}

function ensureBody(qi, val) { parsedQuestions[qi].text = val; }

/* ══════════════════════════════════════════════════════════
   STUDENT-VIEW PREVIEW  (single question + full exam)
   Renders parsedQuestions the way students see them so admins
   can verify formatting (math, images, bold) before saving.
══════════════════════════════════════════════════════════ */

// Format editor text into student-facing HTML: display math blocks,
// inline images (img:key resolved via the inlineImages map, or plain URLs),
// bold, inline-math escaping and newlines. Mirrors course.js formatMathText.
function _previewFormatText(text, inlineImages = null) {
  if (!text) return '';
  const DISPLAY_RE = /(\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\])/g;
  const parts = String(text).split(DISPLAY_RE);
  return parts.map(part => {
    if (part.startsWith('$$') || part.startsWith('\\[')) {
      const safe = part.replace(/&/g, '&amp;').replace(/</g, '&lt;');
      return `<div class="math-display">${safe}</div>`;
    }
    let trimmed = part.replace(/^\s*\n/, '').replace(/\n\s*$/, '');
    if (!trimmed) return '';
    trimmed = trimmed.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, alt, rawRef) => {
      const entry = resolveInlineImageEntry(String(rawRef || '').trim(), inlineImages);
      const safe = entry ? safeUrl(entry.url) : '';
      if (!safe) return '';
      return `<div class="qv-image-wrap align-center"><img class="qv-image" src="${safe}" alt="${esc(alt || 'image')}" loading="lazy" referrerpolicy="no-referrer"></div>`;
    });
    trimmed = trimmed.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    trimmed = trimmed.replace(/(\$[^$]+?\$)/g, m => m.replace(/&/g, '&amp;').replace(/</g, '&lt;'));
    return trimmed.replace(/\n/g, '<br>');
  }).join('');
}

// Build student-like HTML for a single parsed question (stem + sub-parts).
function _renderPreviewQuestionCard(q, qi) {
  if (!q) return '';
  const isBonus = q.isBonus === true;
  const subs    = q.subs || q.parts || [];
  const label   = isBonus ? 'שאלת בונוס' : 'שאלה ' + (q.index || qi + 1);
  const bonusBadge = isBonus ? `<span class="qv-bonus-badge">⭐ שאלת בונוס</span>` : '';
  const stem = (q.text && q.text.trim())
    ? `<div class="qv-text">${_previewFormatText(q.text, q.inlineImages)}</div>`
    : '';

  let partsHtml = '';
  if (subs.length) {
    partsHtml = `<div class="qv-parts">${subs.map((s, si) => {
      const rawLabel = normalizeSubLabel(s.label || s.letter || '', si);
      const sBonus   = s.isBonus === true;
      return `<div class="qv-part${sBonus ? ' qv-part-bonus' : ''}">
        <div class="qv-part-head">
          <span class="qv-part-lbl">${sBonus ? '⭐ ' : ''}${esc(rawLabel)}</span>
        </div>
        <div class="qv-part-text">${_previewFormatText(s.text, s.inlineImages)}</div>
      </div>`;
    }).join('')}</div>`;
  }

  const emptyNote = (!(q.text && q.text.trim()) && !subs.length)
    ? `<div class="qv-text" style="color:var(--muted);font-style:italic">— אין תוכן לשאלה זו —</div>`
    : '';
  const multipleChoice = q.type === 'multiple-choice'
    ? `<div class="mc-preview-options">${(q.options || []).map((option, index) => `
        <div class="mc-preview-option">
          <span>${String.fromCharCode(0x05D0 + index)}</span>
          <div>${_previewFormatText(option)}</div>
        </div>`).join('')}</div>`
    : '';

  return `<div class="qv-card${isBonus ? ' qv-card-bonus' : ''}">
    <div class="qv-head${isBonus ? ' qv-head-bonus' : ''}">
      <div class="qv-head-right">
        <span class="qv-num">${esc(label)}</span>
        ${bonusBadge}
      </div>
    </div>
    ${stem}
    ${multipleChoice}
    ${emptyNote}
    ${partsHtml}
  </div>`;
}

function _openPreviewModal(id, titleText, bodyHtml) {
  document.getElementById(id)?.remove();
  const overlay = document.createElement('div');
  overlay.id = id;
  overlay.className = 'admin-modal-overlay';
  overlay.innerHTML = `
    <div class="admin-modal" style="max-width:760px;width:min(760px,94vw)">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:1rem;margin-bottom:1rem">
        <h3 style="margin:0;font-size:1.02rem">${esc(titleText)}</h3>
        <button class="btn-icon" onclick="document.getElementById('${id}').remove()"
          style="font-size:1.1rem;background:none;border:none;cursor:pointer;color:var(--muted)">✕</button>
      </div>
      <div class="preview-student-view">${bodyHtml}</div>
    </div>`;
  overlay.addEventListener('click', e => { if (e.target === overlay) overlay.remove(); });
  document.body.appendChild(overlay);
  const body = overlay.querySelector('.preview-student-view');
  if (window.MathJax && MathJax.typesetPromise) MathJax.typesetPromise([body]).catch(() => {});
}

// Single-question preview — triggered by the 👁 button on each preview card.
function openQuestionPreviewModal(qi) {
  const q = parsedQuestions[qi];
  if (!q) return;
  const title = `👁 תצוגת סטודנט — ${q.isBonus ? 'שאלת בונוס' : 'שאלה ' + (q.index || qi + 1)}`;
  _openPreviewModal('question-preview-modal', title, _renderPreviewQuestionCard(q, qi));
}
window.openQuestionPreviewModal = openQuestionPreviewModal;

// Full-exam preview — triggered near the "שמור מבחן" button.
function openExamPreviewModal() {
  if (!parsedQuestions.length) { toast('אין שאלות להצגה בתצוגה מקדימה', 'error'); return; }
  const courseName = document.getElementById('ae-course')?.selectedOptions?.[0]?.textContent?.trim() || '';
  const title = (document.getElementById('ae-title')?.value || '').trim();
  const year  = (document.getElementById('ae-year')?.value || '').trim();
  const sem   = document.getElementById('ae-sem')?.value || '';
  const moed  = document.getElementById('ae-moed')?.value || '';
  const metaBits = [courseName, year, sem && ('סמסטר ' + sem), moed && ('מועד ' + moed)].filter(Boolean);
  const header = `
    <div style="background:#f8fafc;border:1px solid var(--border);border-radius:10px;padding:.8rem 1rem;margin-bottom:1rem">
      <div style="font-weight:700;font-size:1rem">${esc(title || 'מבחן ללא כותרת')}</div>
      ${metaBits.length ? `<div style="font-size:.82rem;color:var(--muted);margin-top:.25rem">${esc(metaBits.join(' · '))}</div>` : ''}
      <div style="font-size:.8rem;color:var(--muted);margin-top:.25rem">${parsedQuestions.length} שאלות</div>
    </div>`;
  const body = header + parsedQuestions.map((q, i) => _renderPreviewQuestionCard(q, i)).join('');
  _openPreviewModal('exam-preview-modal', '👁 תצוגה מקדימה של המבחן (כפי שסטודנט רואה)', body);
}
window.openExamPreviewModal = openExamPreviewModal;

function hasPendingImageUploads() {
  return parsedQuestions.some(q => {
    const qMap = normalizeInlineImagesMap(q.inlineImages);
    const qUploading = Object.values(qMap).some(v => typeof v === 'object' && v?.uploading === true);
    if (qUploading) return true;
    return (q.subs || []).some(s => {
      const sMap = normalizeInlineImagesMap(s.inlineImages);
      return Object.values(sMap).some(v => typeof v === 'object' && v?.uploading === true);
    });
  });
}

function renderSubsPreview(subs, qi) {
  return `<div class="sub-preview" id="static-subs-${qi}">
    <div style="font-size:.78rem;color:var(--muted);margin:.55rem 1.1rem .3rem;font-weight:600">סעיפים:</div>
    ${subs.map((s, si) => `
    <div class="sub-preview-item${s.isBonus ? ' pq-bonus' : ''}" style="margin:0 1.1rem .5rem">
      <div class="sub-preview-top">
        <span class="sub-preview-lbl">${s.isBonus ? '⭐ ' : ''}${esc(normalizeSubLabel(s.label, si))}</span>
        <div class="sub-preview-actions">
          <label class="bonus-chk-label" style="font-size:.72rem;white-space:nowrap" title="סמן סעיף כבונוס">
            <input type="checkbox" ${s.isBonus === true ? 'checked' : ''}
              onchange="toggleSubBonus(${qi},${si},this.checked)"> בונוס
          </label>
          <label class="bonus-chk-label" style="font-size:.72rem;white-space:nowrap" title="אפשר יצירת AI לסעיף זה">
            <input type="checkbox" ${s.allowAIGen === true ? 'checked' : ''}
              onchange="parsedQuestions[${qi}].subs[${si}].allowAIGen=this.checked"> ✨
          </label>
          <label class="bonus-chk-label" style="font-size:.72rem;white-space:nowrap" title="אפשר טיימר לסעיף זה">
            <input type="checkbox" ${s.timerEnabled === true ? 'checked' : ''}
              onchange="toggleSubTimer(${qi},${si},this.checked)"> ⏱
          </label>
          <button class="btn-icon btn-sm" id="vbtn-${s.id}" style="background:rgba(239,68,68,.1);color:#dc2626;border:1px solid rgba(239,68,68,.3);padding:.28rem .38rem" onclick="openVideoAttachAdminModal('${s.id}','${esc(s.label||'סעיף '+(si+1))}')" title="צרף סרטון"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="14" height="14" rx="2.5" ry="2.5"/><polygon points="16 8 22 12 16 16"/></svg></button>
          <button class="btn-icon btn-sm" style="background:var(--danger-l);color:var(--danger);flex-shrink:0"
            onclick="removeSub(${qi},${si})" title="מחק סעיף">✕</button>
        </div>
      </div>
      <div style="margin:.45rem 0 .45rem;display:flex;align-items:center;gap:.5rem;flex-wrap:wrap">
        <label for="ss-${qi}-${si}" style="font-size:.72rem;color:var(--muted);font-weight:600">נושא לסעיף:</label>
        <input id="ss-${qi}-${si}" class="pq-subject-input" type="text" autocomplete="off" spellcheck="false" value="${esc(s.subject || '')}"
          placeholder="למשל דטרמיננטות"
          onfocus="openSubjectAutocomplete(this)"
          oninput="updateSubSubject(${qi}, ${si}, this.value); openSubjectAutocomplete(this)"
          onblur="scheduleHideSubjectAutocomplete()"
          style="flex:1;min-width:220px;padding:.45rem .6rem;border:1.5px solid var(--border);border-radius:8px;box-sizing:border-box;font:inherit;color:var(--text)">
      </div>
      <textarea class="pq-textarea sub-pq-textarea" id="st-${qi}-${si}"
        oninput="updateSubText(${qi},${si},this.value)"
        onpaste="pasteImageIntoSubText(event,${qi},${si})"
        ondragover="allowImageDrop(event)"
        ondragleave="clearImageDropState(event)"
        ondrop="dropImageIntoSubText(event,${qi},${si})">${esc(s.text)}</textarea>
      <div id="s-inline-preview-${qi}-${si}">${renderEditorInlineImagePreview(s.text, s.inlineImages, `s-${qi}-${si}`, qi, si)}</div>
      ${renderClueSection(s.clues, `updateSubClue(${qi},${si},`, 'sub-clue-section')}
    </div>`).join('')}
  </div>`;
}

function addSubToPreview(qi) {
  const heLetters = ['א','ב','ג','ד','ה','ו','ז','ח','ט','י','כ','ל'];
  const n = parsedQuestions[qi].subs.length;
  parsedQuestions[qi].subs.push({
    id: genId(),
    label: normalizeSubLabel('', n),
    text: '',
    subject: '',
    clues: [],
    timerEnabled: false,
    inlineImages: {},
  });
  renderPreview();
  setTimeout(() => document.getElementById(`pqc-${qi}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 50);
}

function addIntroToPreview(qi) {
  parsedQuestions[qi]._showIntro = true;
  renderPreview();
  setTimeout(() => {
    const ta = document.getElementById(`qt-${qi}`);
    if (ta) { ta.focus(); }
  }, 50);
}

function removeIntro(qi) {
  parsedQuestions[qi].text = '';
  delete parsedQuestions[qi]._showIntro;
  renderPreview();
}

function removeSub(qi, si)  { parsedQuestions[qi].subs.splice(si, 1); renderPreview(); }
function removeQuestion(i)  { parsedQuestions.splice(i, 1); renderPreview(); }

function toggleSubBonus(qi, si, checked) {
  if (!parsedQuestions[qi]?.subs?.[si]) return;
  parsedQuestions[qi].subs[si].isBonus = checked === true;
  renderPreview();
}
window.toggleSubBonus = toggleSubBonus;

function toggleBonus(i, checked) {
  parsedQuestions[i].isBonus = checked;
  // Re-render just this card header (lightweight)
  const card = document.getElementById('pqc-' + i);
  if (card) {
    card.classList.toggle('pq-bonus', checked);
    const numEl = card.querySelector('.pq-num');
    if (numEl) numEl.innerHTML = checked
      ? `<span class="bonus-badge">⭐ שאלת בונוס</span>`
      : `שאלה ${parsedQuestions[i].index || (i + 1)}`;
  }
}

function toggleAIGen(i, checked) {
  parsedQuestions[i].allowAIGen = checked;
}

function toggleQuestionTimer(i, checked) {
  if (!parsedQuestions[i]) return;
  parsedQuestions[i].timerEnabled = checked === true;
}
window.toggleQuestionTimer = toggleQuestionTimer;

function toggleSubTimer(qi, si, checked) {
  if (!parsedQuestions[qi]?.subs?.[si]) return;
  parsedQuestions[qi].subs[si].timerEnabled = checked === true;
}
window.toggleSubTimer = toggleSubTimer;

/* ── Clue helpers ─────────────────────────────────────────────── */
function updateQuestionClue(qi, idx, val) {
  if (!parsedQuestions[qi]) return;
  if (!Array.isArray(parsedQuestions[qi].clues)) parsedQuestions[qi].clues = [];
  parsedQuestions[qi].clues[idx] = val;
}
window.updateQuestionClue = updateQuestionClue;

function updateSubClue(qi, si, idx, val) {
  if (!parsedQuestions[qi]?.subs?.[si]) return;
  if (!Array.isArray(parsedQuestions[qi].subs[si].clues)) parsedQuestions[qi].subs[si].clues = [];
  parsedQuestions[qi].subs[si].clues[idx] = val;
}
window.updateSubClue = updateSubClue;

/**
 * Renders a collapsible clue editor panel (up to 2 clues).
 * @param {string[]} clues - existing clue texts
 * @param {string} updateCall - JS expression for the update callback, e.g. "updateQuestionClue(0,"
 * @param {string} extraClass - optional extra CSS class
 */
function renderClueSection(clues, updateCall, extraClass) {
  const c1 = esc(clues?.[0] || '');
  const c2 = esc(clues?.[1] || '');
  const c3 = esc(clues?.[2] || '');
  const hasClues = (clues?.[0] || '').trim() || (clues?.[1] || '').trim() || (clues?.[2] || '').trim();
  return `<details class="clue-section${extraClass ? ' ' + extraClass : ''}"${hasClues ? ' open' : ''}>
    <summary>💡 רמזים (אופציונלי)</summary>
    <div class="clue-section-body">
      <div class="clue-input-row">
        <span class="clue-input-label">רמז 1:</span>
        <textarea class="clue-textarea" rows="1"
          oninput="${updateCall}0,this.value)"
          placeholder="רמז ראשון לפתרון...">${c1}</textarea>
      </div>
      <div class="clue-input-row">
        <span class="clue-input-label">רמז 2:</span>
        <textarea class="clue-textarea" rows="1"
          oninput="${updateCall}1,this.value)"
          placeholder="רמז שני, מפורט יותר...">${c2}</textarea>
      </div>
      <div class="clue-input-row">
        <span class="clue-input-label">רמז 3:</span>
        <textarea class="clue-textarea" rows="1"
          oninput="${updateCall}2,this.value)"
          placeholder="רמז שלישי, מפורט עוד יותר...">${c3}</textarea>
      </div>
    </div>
  </details>`;
}

function clearImport() {
  const rt = document.getElementById('raw-text');
  if (rt) rt.value = '';
  parsedQuestions = [];
  _lastParseQuality = null;
  const c = document.getElementById('preview-container');
  if (c) c.style.display = 'none';
  setProgress(0);
  hideSubjectAutocomplete();
  refreshSubjectSuggestions().catch(() => {});
}

/* Add an empty question manually (no PDF / no text needed) */
function addManualQuestion() {
  const newIndex = parsedQuestions.length + 1;
  parsedQuestions.push({
    id: genId(),
    index: newIndex,
    text: '',
    subject: '',
    isBonus: false,
    timerEnabled: true,
    subs: [],
    clues: [],
    inlineImages: {},
  });
  renderPreview();
  setTimeout(() => {
    const i = parsedQuestions.length - 1;
    const card = document.getElementById('pqc-' + i);
    if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const ta = document.getElementById('qbody-' + i);
    if (ta) ta.focus();
  }, 60);
  refreshSubjectSuggestions().catch(() => {});
  toast('נוספה שאלה ריקה — מלא את התוכן', 'success');
}
window.addManualQuestion = addManualQuestion;

function addAmericanQuestion() {
  const newIndex = parsedQuestions.length + 1;
  parsedQuestions.push({
    id: genId(),
    index: newIndex,
    type: 'multiple-choice',
    text: '',
    subject: '',
    isBonus: false,
    timerEnabled: true,
    subs: [],
    clues: [],
    inlineImages: {},
    options: ['', '', '', ''],
    correctOptionIndex: 0,
  });
  renderPreview();
  setTimeout(() => {
    const card = document.getElementById('pqc-' + (newIndex - 1));
    card?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    document.getElementById('qbody-' + (newIndex - 1))?.focus();
  }, 60);
  toast('נוספה שאלה אמריקאית — מלא שאלה, אפשרויות ותשובה נכונה', 'success');
}
window.addAmericanQuestion = addAmericanQuestion;

function updateMultipleChoiceOption(qi, optionIndex, value) {
  if (!Array.isArray(parsedQuestions[qi]?.options)) return;
  parsedQuestions[qi].options[optionIndex] = value;
}

function setCorrectMultipleChoiceOption(qi, optionIndex) {
  if (!parsedQuestions[qi]) return;
  parsedQuestions[qi].correctOptionIndex = Number(optionIndex);
}

function addMultipleChoiceOption(qi) {
  const q = parsedQuestions[qi];
  if (!q || !Array.isArray(q.options) || q.options.length >= 8) return;
  q.options.push('');
  renderPreview();
}

function removeMultipleChoiceOption(qi, optionIndex) {
  const q = parsedQuestions[qi];
  if (!q || !Array.isArray(q.options) || q.options.length <= 2) return;
  q.options.splice(optionIndex, 1);
  if (q.correctOptionIndex === optionIndex) q.correctOptionIndex = 0;
  else if (q.correctOptionIndex > optionIndex) q.correctOptionIndex--;
  renderPreview();
}

function renderMultipleChoiceEditor(q, qi) {
  if (q.type !== 'multiple-choice') return '';
  const options = Array.isArray(q.options) && q.options.length ? q.options : ['', '', '', ''];
  return `
    <section class="mc-editor-section">
      <div class="mc-editor-title">אפשרויות תשובה <small>סמן את התשובה הנכונה</small></div>
      <div class="mc-editor-options">
        ${options.map((option, optionIndex) => `
          <div class="mc-editor-option">
            <input type="radio" name="mc-correct-${qi}" value="${optionIndex}"
              ${Number(q.correctOptionIndex) === optionIndex ? 'checked' : ''}
              onchange="setCorrectMultipleChoiceOption(${qi},${optionIndex})"
              aria-label="סמן אפשרות ${optionIndex + 1} כנכונה">
            <span class="mc-editor-letter">${String.fromCharCode(0x05D0 + optionIndex)}</span>
            <input type="text" value="${esc(option)}" placeholder="תשובה ${optionIndex + 1}"
              oninput="updateMultipleChoiceOption(${qi},${optionIndex},this.value)">
            <button type="button" class="btn-icon btn-sm" onclick="removeMultipleChoiceOption(${qi},${optionIndex})"
              ${options.length <= 2 ? 'disabled' : ''} title="הסר אפשרות">✕</button>
          </div>`).join('')}
      </div>
      <button type="button" class="btn btn-secondary btn-sm" onclick="addMultipleChoiceOption(${qi})"
        ${options.length >= 8 ? 'disabled' : ''}>+ אפשרות</button>
    </section>`;
}

async function extractQuestionFromImage(input, qi) {
  const file = input?.files?.[0];
  if (input) input.value = '';
  const question = parsedQuestions[qi];
  if (!file || !question) return;

  if ((question.text || '').trim() || question.subs?.length) {
    if (!confirm('החילוץ מהתמונה יחליף את תוכן השאלה והסעיפים הקיימים. להמשיך?')) return;
  }

  try {
    const result = await processSingleQuestionImage(file);
    const extracted = result.questions?.[0];
    if (!extracted || (!(extracted.text || '').trim() && !extracted.subs?.length)) {
      throw new Error('לא זוהתה שאלה בתמונה');
    }
    parsedQuestions[qi] = {
      ...question,
      text: extracted.text || '',
      subject: extracted.subject || '',
      isBonus: extracted.isBonus === true,
      subs: extracted.subs || [],
      inlineImages: question.inlineImages || {},
    };
    renderPreview();
    toast('✅ השאלה והסעיפים חולצו מהתמונה', 'success');
  } catch (err) {
    console.error(err);
    toast('שגיאה בחילוץ מהתמונה: ' + err.message, 'error');
  } finally {
    hideSpinner();
  }
}
window.extractQuestionFromImage = extractQuestionFromImage;

function onTitleChange() {
  const title = document.getElementById('ae-title')?.value || '';
  const meta  = inferExamMeta(title);
  if (meta.year)     document.getElementById('ae-year').value     = meta.year;
  if (meta.semester) document.getElementById('ae-sem').value      = meta.semester;
  if (meta.moed)     document.getElementById('ae-moed').value     = meta.moed;
}

/* ══════════════════════════════════════════════════════════
   SAVE EXAM TO FIREBASE  (with Confirm & Save button)
══════════════════════════════════════════════════════════ */

async function submitAddExam() {
  const courseId = document.getElementById('ae-course').value;
  const title    = document.getElementById('ae-title').value.trim();
  const year     = document.getElementById('ae-year').value.trim();
  const sem      = document.getElementById('ae-sem').value;
  const moed     = document.getElementById('ae-moed').value;
  const lecturers = _lecturers.slice(); // snapshot of widget state
  // ── Auto-add any text still sitting in the lecturer input ──────
  const _lecInput = document.getElementById('ae-lecturer-input');
  if (_lecInput) {
    const pending = _lecInput.value.trim();
    if (pending && !lecturers.includes(pending)) {
      lecturers.push(pending);
      _lecInput.value = '';
      _lecturers.push(pending);
      _renderLecturersWidget();
    }
  }
  const err      = document.getElementById('ae-error');
  err.classList.remove('show');

  if (!courseId) { err.textContent = 'נא לבחור קורס'; err.classList.add('show'); return; }
  if (!title)    { err.textContent = 'נא להזין כותרת'; err.classList.add('show'); return; }

  // Sync textarea edits back.
  // Note: when a question has no intro and no subs, the template renders a
  // hidden input `qt-${i}` (always empty) and the actual text lives in the
  // `qbody-${i}` textarea. Prefer the visible textarea over the hidden input
  // so we don't wipe out manually-typed content.
  parsedQuestions.forEach((q, i) => {
    const body = document.getElementById(`qbody-${i}`);
    if (body && body.tagName === 'TEXTAREA') {
      q.text = body.value;
    } else {
      const ta = document.getElementById(`qt-${i}`);
      if (ta && ta.tagName === 'TEXTAREA') q.text = ta.value;
    }
    q.subs.forEach((s, si) => {
      const sta = document.getElementById(`st-${i}-${si}`);
      if (sta) s.text = sta.value;
    });
  });

  if (!parsedQuestions.length) {
    const raw = document.getElementById('raw-text')?.value || '';
    if (raw.trim()) parsedQuestions = parseExamText(raw);
  }

  if (hasPendingImageUploads()) {
    toast('יש העלאות תמונה בתהליך. המתן לסיום לפני שמירה.', 'error');
    return;
  }

  const questions = parsedQuestions.filter(q => {
    const subs = q.subs || [];
    const hasSubContent = subs.some(s => String(s.text || '').trim());
    return String(q.text || '').trim() || hasSubContent;
  });
  const invalidMultipleChoice = questions.find(q =>
    q.type === 'multiple-choice'
    && (
      !Array.isArray(q.options)
      || q.options.length < 2
      || q.options.some(option => !String(option || '').trim())
      || !Number.isInteger(Number(q.correctOptionIndex))
      || Number(q.correctOptionIndex) < 0
      || Number(q.correctOptionIndex) >= q.options.length
    )
  );
  if (invalidMultipleChoice) {
    err.textContent = 'בשאלה אמריקאית יש למלא לפחות שתי אפשרויות ולסמן תשובה נכונה';
    err.classList.add('show');
    return;
  }
  if (!questions.length && !confirm('לא זוהו שאלות. לשמור מבחן ריק?')) return;

  const currentQuality = _lastParseQuality || computeParseQuality({
    questions,
    metadata: {
      year: year ? parseInt(year) : null,
      semester: sem || null,
      moed: moed || null,
      lecturers,
    }
  }, {
    titleHint: title,
    filenameHint: title,
  });

  // ── Confirm before saving ──────────────────────────────
  if (!confirm(`לשמור את המבחן "${title}" עם ${questions.length} שאלות ל-Firebase?`)) return;

  const saveBtn = document.querySelector('[onclick="submitAddExam()"]');
  if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = '💾 שומר...'; }
  showSpinner('💾 שומר מבחן ל-Firebase...');

  try {
    // ── Duplicate detection: exact title match only ─────────────
    try {
      const dupSnap = await db.collection('exams')
        .where('courseId', '==', courseId)
        .where('title', '==', title)
        .get();
      const conflicts = dupSnap.docs.filter(d => d.id !== (_editingExamId || ''));
      if (conflicts.length) {
        const ok = confirm(
          `שים לב: כבר קיים מבחן בשם "${title}" בקורס זה.\n` +
          `האם להמשיך ולשמור כמבחן נפרד?`
        );
        if (!ok) return;
      }
    } catch (dupErr) {
      // dup check failed — log and continue with save
      console.warn('Duplicate check skipped:', dupErr.message);
    }

    // ── Build exam object ───────────────────────────────────────────
    const examId = _editingExamId || genId();   // reuse ID when editing, new ID for new exam

    // ── Upload PDF to Storage if one was selected ────────────────
    let pdfUrl = document.getElementById('ae-pdf-url')?.value || null;
    if (_examPdfFile) {
      showSpinner('📤 מעלה PDF...');
      try {
        pdfUrl = await uploadExamPdf(examId);
        toast('✅ PDF הועלה בהצלחה', 'success');
      } catch (pdfErr) {
        console.error('PDF upload failed:', pdfErr);
        const goAhead = confirm(`העלאת ה-PDF נכשלה:\n${pdfErr.message}\n\nהאם לשמור את המבחן ללא PDF?`);
        if (!goAhead) {
          if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = '💾 שמור מבחן'; }
          hideSpinner();
          return;
        }
        pdfUrl = null;
      }
    }

    // ── Upload Solution PDF if one was selected ──────────────────
    let solutionPdfUrl = document.getElementById('ae-sol-url')?.value || null;
    if (_solPdfFile) {
      showSpinner('📤 מעלה פתרון...');
      try {
        solutionPdfUrl = await uploadSolPdf(examId);
        toast('✅ פתרון הועלה בהצלחה', 'success');
      } catch (solErr) {
        console.error('Solution PDF upload failed:', solErr);
        const goAhead = confirm(`העלאת הפתרון נכשלה:\n${solErr.message}\n\nהאם לשמור את המבחן ללא פתרון?`);
        if (!goAhead) {
          if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = '💾 שמור מבחן'; }
          hideSpinner();
          return;
        }
        solutionPdfUrl = null;
      }
    }

    const exam   = {
      id:        examId,
      courseId,
      title,
      year:      year ? parseInt(year) : null,
      semester:  sem  || null,
      moed:      moed || null,
      lecturers: lecturers.length ? lecturers : null,
      assignedLecturers: _assignedLecturers.map(a => a.uid),
      hiddenFromStudents: _editingExamId ? (_editingExamHidden === true) : false,
      pdfUrl:    pdfUrl || null,
      solutionPdfUrl: solutionPdfUrl || null,
      parsedModel: _parsedModel || null,
      parseQualityScore: currentQuality.score,
      parseConfidence: currentQuality.confidence,
      parseFlags: currentQuality.flags,
      needsManualReview: currentQuality.needsManualReview,
      verified:  false,
      questions: questions.map(q => ({
        id:      q.id || genId(),
        text:    q.text,
        type:    q.type === 'multiple-choice' ? 'multiple-choice' : 'open',
        options: q.type === 'multiple-choice'
          ? (Array.isArray(q.options) ? q.options.map(value => String(value || '').trim()) : [])
          : [],
        correctOptionIndex: q.type === 'multiple-choice'
          ? Math.max(0, Math.min(Number(q.correctOptionIndex) || 0, (q.options?.length || 1) - 1))
          : null,
        subject: normalizeQuestionSubject(q.subject || ''),
        inlineImages: Object.fromEntries(
          Object.entries(filterInlineImagesForText(q.text, q.inlineImages)).map(([k, v]) => {
            const url = typeof v === 'string' ? normalizeHttpUrl(v) : normalizeHttpUrl(v?.url || '');
            return [k, url || ''];
          }).filter(([, url]) => !!url)
        ),
        isBonus: q.isBonus === true,
        allowAIGen: q.allowAIGen === true,
        timerEnabled: q.timerEnabled === true,
        clues: (q.clues || []).map(c => String(c || '')).filter(Boolean),
        subs:    (q.subs || []).map((s, si) => {
          const normalized = normalizeSubEntry(s, si);
          return ({
          id:    s.id || genId(),
          label: normalized.label,
          text:  normalized.text,
          subject: normalized.subject,
          timerEnabled: s.timerEnabled === true,
          clues: (s.clues || []).map(c => String(c || '')).filter(Boolean),
          inlineImages: Object.fromEntries(
            Object.entries(filterInlineImagesForText(normalized.text, s.inlineImages)).map(([k, v]) => {
              const url = typeof v === 'string' ? normalizeHttpUrl(v) : normalizeHttpUrl(v?.url || '');
              return [k, url || ''];
            }).filter(([, url]) => !!url)
          ),
          allowAIGen: s.allowAIGen === true,
          isBonus: s.isBonus === true,
          });
        })
      })),
      updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
      createdBy: adminUser?.email || 'admin',
    };
    // Always include createdAt so Firestore queries never exclude this doc
    if (!_editingExamId) {
      exam.createdAt = firebase.firestore.FieldValue.serverTimestamp();
    }
    // Always set createdAt for new exams; editing preserves it via the exam object
    console.log('[submitAddExam] saving with assignedLecturers=', exam.assignedLecturers, 'hiddenFromStudents=', exam.hiddenFromStudents);
    await db.collection('exams').doc(examId).set(exam);
    _subjectCatalogCache.delete(courseId);

    if (_editingExamId && _loadedExamImageUrls.size) {
      const newUrls = collectPersistedInlineImageUrls(exam);
      const removed = [..._loadedExamImageUrls].filter(url => !newUrls.has(url));
      for (const url of removed) {
        _pendingImageDeletes.delete(url); // avoid double-delete
        await deleteStorageFileByUrl(url);
      }
      _loadedExamImageUrls = newUrls;
    }
    // Delete images that were uploaded this session but removed before saving.
    for (const url of _pendingImageDeletes) {
      await deleteStorageFileByUrl(url);
    }
    _pendingImageDeletes.clear();

    // Save a curated example for few-shot prompting; low-confidence stays unapproved.
    try {
      await saveParseExample(exam, {
        approved: !currentQuality.needsManualReview,
        quality: currentQuality,
        source: 'single',
        filenameHint: title,
      });
    } catch (exErr) {
      console.warn('Could not save approved parse example:', exErr.message);
    }
    // (write complete)

    const action = _editingExamId ? 'עודכן' : 'נשמר';
    toast(`מבחן ${action} — ${exam.questions.length} שאלות`, 'success');
    resetForm();
    await refreshDashboard();
  } catch (e) {
    console.error(e);
    toast('שגיאת שמירה: ' + e.message, 'error');
  } finally {
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = '💾 שמור מבחן'; }
    hideSpinner();
  }
}

function resetForm() {
  ['ae-course','ae-sem','ae-moed'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
  ['ae-title','ae-year'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
  _clearLecturers();
  _clearAssignedLecturers();
  clearExamPdf();
  clearSolPdf();
  parsedQuestions = [];
  _editingExamId  = null;
  _editingExamHidden = false;
  _parsedModel    = null;
  _loadedExamImageUrls = new Set();
  _pendingImageDeletes  = new Set();
  _lastParseQuality = null;
  hideSubjectAutocomplete();
  clearImport();
  document.getElementById('ae-error')?.classList.remove('show');
  // Hide edit banner
  const banner = document.getElementById('edit-mode-banner');
  if (banner) banner.style.display = 'none';
}

/* ══════════════════════════════════════════════════════════
   USER STATS
══════════════════════════════════════════════════════════ */

async function renderUserStats() {
  const wrap = document.getElementById('users-table-wrap');
  if (!wrap) return;
  wrap.innerHTML = `<div style="text-align:center;padding:2rem"><div class="spinner" style="margin:0 auto"></div><p style="color:var(--muted);margin-top:.8rem;font-size:.85rem">טוען נתוני משתמשים...</p></div>`;

  try {
    // Fetch all user docs
    const snap = await db.collection('users').get();
    if (snap.empty) {
      wrap.innerHTML = `<div style="text-align:center;padding:2rem;color:var(--light)">אין משתמשים במערכת</div>`;
      return;
    }

    const allDocs = snap.docs.map(d => ({ _docId: d.id, ...d.data() }));

    // ── Deduplicate by email — keep richest doc ───────────────
    const scoreDoc = d =>
      (d.starredQuestions || []).length +
      (d.completedExams || d.doneExams || []).length * 2 +
      (d.inProgressExams || []).length +
      (d.copyCount || 0) / 10 +
      (d.acceptedTerms ? 5 : 0) +
      (d.displayName   ? 3 : 0);

    const byEmail = new Map();
    const noEmail = [];

    for (const doc of allDocs) {
      const email = (doc.email || '').toLowerCase().trim();
      if (!email) {
        // Always keep docs that have ANY real user data, OR a known UID
        const hasData = (doc.starredQuestions || []).length > 0 ||
                        (doc.completedExams || doc.doneExams || []).length > 0 ||
                        (doc.inProgressExams || []).length > 0 ||
                        (doc.copyCount || 0) > 0 ||
                        doc.acceptedTerms === true ||
                        doc.displayName ||
                        doc.uid;
        if (hasData) noEmail.push(doc);
        continue;
      }
      if (!byEmail.has(email)) {
        byEmail.set(email, doc);
      } else {
        const existing = byEmail.get(email);
        if (scoreDoc(doc) > scoreDoc(existing)) byEmail.set(email, doc);
      }
    }

    const rows = [
      ...[...byEmail.values()].sort((a, b) => (a.email || '').localeCompare(b.email || '')),
      ...noEmail.sort((a, b) => (a.uid || a._docId || '').localeCompare(b.uid || b._docId || '')),
    ];

    const ghostCount = allDocs.length - rows.length;

    // Build map of duplicate doc IDs per kept row, so deletion can sweep ghosts too
    const dupIdsByKept = new Map(); // keptDocId -> [otherDocIds]
    for (const kept of rows) {
      const email = (kept.email || '').toLowerCase().trim();
      if (!email) { dupIdsByKept.set(kept._docId, []); continue; }
      const others = allDocs
        .filter(d => (d.email || '').toLowerCase().trim() === email && d._docId !== kept._docId)
        .map(d => d._docId);
      dupIdsByKept.set(kept._docId, others);
    }

    // ── Sort options ──────────────────────────────────────────
    // Default: email alphabetical (already sorted above)
    // Build table HTML
    const tableRows = rows.map((u, idx) => {
      const starred    = (u.starredQuestions || []).length;
      const done       = (u.completedExams || u.doneExams || []).length;
      const inProgress = (u.inProgressExams || []).length;
      const copies     = u.copyCount || 0;
      const accepted   = u.acceptedTerms === true;
      const aiCount    = (u.aiQuestions || []).length;
      // analyticsConsent: true = consented, false = opted out, undefined = never shown
      const consent    = u.analyticsConsent;
      const canViewLog = consent === true;
      const uid        = u.uid || u._docId || '';

      // Email cell — show email if available, else UID
      const identifier = u.email || u.uid || u._docId || '—';
      const isUid = !u.email;
      const emailCell = isUid
        ? `<span style="font-family:monospace;font-size:.72rem;color:var(--muted);
            background:#f1f5f9;padding:2px 5px;border-radius:4px;
            border:1px solid #e2e8f0" title="אין אימייל — מוצג UID">
            ${esc(identifier)}
           </span>`
        : `<span style="font-weight:500">${esc(identifier)}</span>`;

      // 3-state consent badge + last change timestamp from audit log
      const auditLog   = u.consentAuditLog || [];
      const lastEntry  = auditLog.length ? auditLog[auditLog.length - 1] : null;
      const lastChange = lastEntry?.at
        ? new Date(lastEntry.at).toLocaleDateString('he-IL', { day:'2-digit', month:'2-digit', year:'2-digit' })
        : null;
      const consentBadge = (consent === true
        ? `<span class="consent-badge consent-badge-yes">✓ מאושר</span>`
        : consent === false
          ? `<span class="consent-badge consent-badge-no">✗ לא</span>`
          : `<span class="consent-badge consent-badge-pending">⏳ טרם</span>`)
        + (lastChange ? `<br><span style="font-size:.68rem;color:var(--muted)">${lastChange}</span>` : '');

      // Activity log button — disabled if no consent
      const logBtn = canViewLog
        ? `<button class="btn btn-sm" onclick="openActivityLogModal('${esc(uid)}','${esc(u.email || '')}')" style="padding:.2rem .5rem;font-size:.8rem">📋</button>`
        : `<button class="btn btn-sm" disabled title="המשתמש לא הסכים למעקב" style="padding:.2rem .5rem;font-size:.8rem;opacity:.35;cursor:not-allowed">📋</button>`;

      // Role dropdown — admin can promote/demote between student/instructor/admin
      const currentRole = u.role || 'student';
      const docId       = u._docId || uid;
      const dupIds      = (dupIdsByKept.get(u._docId) || []).join(',');
      const deleteBtn   = `<button class="btn btn-sm" onclick="deleteUserDoc('${esc(uid)}','${esc(u.email || '')}','${esc(docId)}','${esc(u.email || u.uid || u._docId || '')}','${esc(dupIds)}')" title="מחק משתמש (Firestore + Auth)" style="padding:.2rem .5rem;font-size:.8rem;background:#fef2f2;color:#991b1b;border:1px solid #fca5a5">🗑️</button>`;
      const roleSelect = `
        <select onchange="updateUserRole('${esc(docId)}', this.value, this)"
                data-prev="${esc(currentRole)}"
                style="font-size:.75rem;padding:.15rem .3rem;border:1px solid #cbd5e1;
                       border-radius:5px;background:#fff;cursor:pointer">
          <option value="student"    ${currentRole==='student'    ? 'selected':''}>סטודנט</option>
          <option value="instructor" ${currentRole==='instructor' ? 'selected':''}>מרצה</option>
          <option value="admin"      ${currentRole==='admin'      ? 'selected':''}>אדמין</option>
        </select>`;

      // Consent value as a stable token for filtering
      const consentTok = consent === true ? 'yes' : (consent === false ? 'no' : 'pending');

      return `<tr class="user-row" style="transition:background .15s"
        data-email="${esc((u.email || '').toLowerCase())}"
        data-name="${esc((u.displayName || '').toLowerCase())}"
        data-uid="${esc((u.uid || u._docId || '').toLowerCase())}"
        data-role="${esc(currentRole)}"
        data-consent="${consentTok}"
        data-accepted="${accepted ? 'yes' : 'no'}"
        data-copies="${copies}"
        data-done="${done}"
        data-progress="${inProgress}"
        data-starred="${starred}"
        data-ai="${aiCount}"
        onmouseover="this.style.background='#f8fafc'" onmouseout="this.style.background=''">
        <td style="font-size:.82rem;min-width:200px">
          ${emailCell}
        </td>
        <td style="font-size:.85rem;color:var(--text)">${esc(u.displayName || '—')}</td>
        <td style="text-align:center">
          ${copies > 0
            ? `<span class="badge" style="background:#eff6ff;color:#1d4ed8;border:1px solid #bfdbfe;font-weight:600">${copies}</span>`
            : `<span style="color:var(--light);font-size:.8rem">0</span>`}
        </td>
        <td style="text-align:center">
          ${done > 0
            ? `<span class="badge b-done" style="font-weight:600">✓ ${done}</span>`
            : `<span style="color:var(--light);font-size:.8rem">0</span>`}
        </td>
        <td style="text-align:center">
          ${inProgress > 0
            ? `<span class="badge" style="background:#fefce8;color:#854d0e;border:1px solid #fde047;font-weight:600">⏳ ${inProgress}</span>`
            : `<span style="color:var(--light);font-size:.8rem">0</span>`}
        </td>
        <td style="text-align:center">
          ${starred > 0
            ? `<span class="badge b-orange" style="font-weight:600">⭐ ${starred}</span>`
            : `<span style="color:var(--light);font-size:.8rem">0</span>`}
        </td>
        <td style="text-align:center">
          ${accepted
            ? `<span class="badge" style="background:#dcfce7;color:#166534;border:1px solid #86efac">✓ אישר</span>`
            : `<span class="badge" style="background:#fef2f2;color:#991b1b;border:1px solid #fca5a5">✗ טרם</span>`}
        </td>
        <td style="text-align:center">${consentBadge}</td>
        <td style="text-align:center">
          ${aiCount > 0
            ? `<span class="badge" style="background:#f5f3ff;color:#5b21b6;border:1px solid #c4b5fd;font-weight:600">🤖 ${aiCount}</span>`
            : `<span style="color:var(--light);font-size:.8rem">0</span>`}
        </td>
        <td style="text-align:center">${logBtn}</td>
      </tr>`;
    }).join('');

    // ── Summary stats bar ─────────────────────────────────────
    const totalCopies     = rows.reduce((s, u) => s + (u.copyCount || 0), 0);
    const totalDone       = rows.reduce((s, u) => s + (u.completedExams || u.doneExams || []).length, 0);
    const totalInProgress = rows.reduce((s, u) => s + (u.inProgressExams || []).length, 0);
    const totalStarred    = rows.reduce((s, u) => s + (u.starredQuestions || []).length, 0);
    const totalAccepted   = rows.filter(u => u.acceptedTerms === true).length;
    const totalConsented  = rows.filter(u => u.analyticsConsent === true).length;

    wrap.innerHTML = `
      <!-- Summary stats -->
      <div style="display:flex;gap:.75rem;flex-wrap:wrap;margin-bottom:1.2rem">
        ${[
          ['📋', 'העתקות סה"כ',    totalCopies,     '#eff6ff','#1d4ed8','#bfdbfe'],
          ['✅', 'מבחנים שהושלמו', totalDone,        '#f0fdf4','#166534','#86efac'],
          ['⏳', 'בתהליך סה"כ',    totalInProgress,  '#fefce8','#854d0e','#fde047'],
          ['⭐', 'כוכביות סה"כ',   totalStarred,     '#fff7ed','#9a3412','#fdba74'],
          ['📜', 'אישרו תנאים',    `${totalAccepted}/${rows.length}`, '#f5f3ff','#5b21b6','#c4b5fd'],
          ['🔬', 'הסכמה למעקב',   `${totalConsented}/${rows.length}`, '#ecfdf5','#065f46','#6ee7b7'],
        ].map(([icon, lbl, val, bg, fg, border]) => `
          <div style="flex:1;min-width:110px;background:${bg};border:1px solid ${border};
                      border-radius:10px;padding:.65rem .9rem;text-align:center">
            <div style="font-size:1.1rem;font-weight:700;color:${fg}">${icon} ${val}</div>
            <div style="font-size:.72rem;color:${fg};opacity:.8;margin-top:.15rem">${lbl}</div>
          </div>`).join('')}
      </div>

      <!-- Filter bar -->
      <div id="users-filter-bar" style="display:flex;flex-wrap:wrap;gap:.5rem;align-items:center;
           background:#fff;border:1px solid var(--border);border-radius:10px;padding:.6rem .8rem;margin-bottom:.8rem">
        <input id="uf-search" type="search" placeholder="🔍 חיפוש לפי אימייל / שם / UID"
          oninput="_applyUsersFilter()"
          style="flex:1;min-width:220px;font-size:.82rem;padding:.35rem .55rem;border:1px solid #cbd5e1;border-radius:6px">
        <select id="uf-role" onchange="_applyUsersFilter()"
          style="font-size:.78rem;padding:.3rem .45rem;border:1px solid #cbd5e1;border-radius:6px;background:#fff;cursor:pointer">
          <option value="">תפקיד: הכול</option>
          <option value="student">סטודנט</option>
          <option value="instructor">מרצה</option>
          <option value="admin">אדמין</option>
        </select>
        <select id="uf-consent" onchange="_applyUsersFilter()"
          style="font-size:.78rem;padding:.3rem .45rem;border:1px solid #cbd5e1;border-radius:6px;background:#fff;cursor:pointer">
          <option value="">הסכמה: הכול</option>
          <option value="yes">✓ אישר</option>
          <option value="no">✗ לא</option>
          <option value="pending">⏳ טרם</option>
        </select>
        <select id="uf-accepted" onchange="_applyUsersFilter()"
          style="font-size:.78rem;padding:.3rem .45rem;border:1px solid #cbd5e1;border-radius:6px;background:#fff;cursor:pointer">
          <option value="">תנאים: הכול</option>
          <option value="yes">✓ אישר</option>
          <option value="no">✗ טרם</option>
        </select>
        <select id="uf-activity" onchange="_applyUsersFilter()"
          style="font-size:.78rem;padding:.3rem .45rem;border:1px solid #cbd5e1;border-radius:6px;background:#fff;cursor:pointer"
          title="סנן לפי פעילות">
          <option value="">פעילות: הכול</option>
          <option value="copies">עם העתקות</option>
          <option value="done">עם מבחנים מושלמים</option>
          <option value="progress">עם מבחנים בתהליך</option>
          <option value="starred">עם כוכביות</option>
          <option value="ai">עם שאלות AI</option>
        </select>
        <button type="button" class="btn btn-sm btn-secondary"
          onclick="_resetUsersFilter()" style="padding:.3rem .65rem;font-size:.75rem">נקה מסננים</button>
        <span id="uf-count" style="font-size:.72rem;color:var(--muted);margin-right:auto"></span>
      </div>

      <!-- Table -->
      <div style="overflow-x:auto">
        <table class="tbl" style="min-width:680px">
          <thead>
            <tr>
              <th>אימייל / UID</th>
              <th>שם</th>
              <th style="text-align:center" title="מספר פעמים שלחץ על העתק">📋 העתקות</th>
              <th style="text-align:center" title="מבחנים שסומנו כבוצע">✅ הושלמו</th>
              <th style="text-align:center" title="מבחנים שסומנו בתהליך">⏳ בתהליך</th>
              <th style="text-align:center" title="שאלות מסומנות בכוכבית">⭐ כוכביות</th>
              <th style="text-align:center">📜 הצהרה</th>
              <th style="text-align:center" title="הסכמה לשימוש בנתוני שימוש למחקר">🔬 הסכמה למעקב</th>
              <th style="text-align:center" title="שאלות AI שנשמרו על ידי המשתמש">🤖 שאלות AI</th>
              <th style="text-align:center" title="יומן פעילות">📋 יומן</th>
            </tr>
          </thead>
          <tbody>${tableRows}</tbody>
        </table>

        <p style="font-size:.75rem;color:var(--light);margin-top:.6rem;display:flex;justify-content:space-between;align-items:center">
          <span>
            ${rows.length} משתמשים ייחודיים
            ${ghostCount > 0 ? ` · ${ghostCount} docs כפולים/ישנים הוסתרו` : ''}
          </span>
          <span>עודכן ${new Date().toLocaleTimeString('he-IL')}
            &nbsp;·&nbsp;
            <button class="btn btn-sm btn-secondary" onclick="renderUserStats()" style="padding:.2rem .6rem;font-size:.75rem">🔄 רענן</button>
          </span>
        </p>
      </div>`;
  } catch (e) {
    wrap.innerHTML = `<div class="form-error show">שגיאה בטעינת משתמשים: ${esc(e.message)}</div>`;
    console.error('renderUserStats error:', e);
  }
}

/* ══════════════════════════════════════════════════════════
   ACTIVITY LOG MODAL
══════════════════════════════════════════════════════════ */

const EVENT_LABELS = {
  'session_start':         'התחלת סשן',
  'course_open':           'פתיחת קורס',
  'exam_open':             'פתיחת מבחן',
  'exam_filtered':         'סינון מבחנים',
  'pdf_download':          'הורדת PDF',
  'exam_status_changed':   'שינוי סטטוס מבחן',
  'star_toggled':          'סימון כוכבית',
  'difficulty_voted':      'הצבעת קושי',
  'question_copied':       'העתקת שאלה',
  'ai_question_generated': 'יצירת שאלת AI',
  'ai_question_saved':     'שמירת שאלת AI',
  'ai_question_copied':    'העתקת שאלת AI',
  'ai_question_rated':     'דירוג שאלת AI',
};

function _fmtPayload(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const parts = [];
  if (payload.courseCode) parts.push(`קורס: ${esc(payload.courseCode)}`);
  if (payload.examId)     parts.push(`מבחן: ${esc(payload.examId)}`);
  if (payload.status)     parts.push(`סטטוס: ${esc(payload.status)}`);
  if (payload.level)      parts.push(`רמה: ${esc(payload.level)}`);
  if (payload.starred !== undefined) parts.push(payload.starred ? 'סומן' : 'הוסר');
  if (payload.fromCache !== undefined) parts.push(payload.fromCache ? 'מהמטמון' : 'מהמודל');
  if (payload.rating !== undefined) parts.push(`דירוג: ${payload.rating}`);
  return parts.join(' · ');
}

function _applyUsersFilter() {
  const q   = (document.getElementById('uf-search')?.value || '').trim().toLowerCase();
  const role = document.getElementById('uf-role')?.value || '';
  const consent = document.getElementById('uf-consent')?.value || '';
  const accepted = document.getElementById('uf-accepted')?.value || '';
  const activity = document.getElementById('uf-activity')?.value || '';
  const rows = document.querySelectorAll('tr.user-row');
  let visible = 0;
  rows.forEach(tr => {
    const ds = tr.dataset;
    let show = true;
    if (q) {
      const hay = (ds.email || '') + ' ' + (ds.name || '') + ' ' + (ds.uid || '');
      if (!hay.includes(q)) show = false;
    }
    if (show && role && ds.role !== role) show = false;
    if (show && consent && ds.consent !== consent) show = false;
    if (show && accepted && ds.accepted !== accepted) show = false;
    if (show && activity) {
      const map = { copies:'copies', done:'done', progress:'progress', starred:'starred', ai:'ai' };
      const key = map[activity];
      if (key && Number(ds[key] || 0) <= 0) show = false;
    }
    tr.style.display = show ? '' : 'none';
    if (show) visible++;
  });
  const cnt = document.getElementById('uf-count');
  if (cnt) cnt.textContent = `${visible} / ${rows.length} מוצגים`;
}

function _resetUsersFilter() {
  ['uf-search','uf-role','uf-consent','uf-accepted','uf-activity'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
  _applyUsersFilter();
}

async function deleteUserDoc(uid, email, docId, label, dupIdsCsv) {
  const dupIds = (dupIdsCsv || '').split(',').map(s => s.trim()).filter(Boolean);
  const extraDocIds = [docId, ...dupIds].filter(Boolean);
  const total = extraDocIds.length;

  const msg = `למחוק לצמיתות את המשתמש "${label}"?\n\n` +
              `הפעולה תמחק:\n` +
              `· כל המסמכים של המשתמש ב-Firestore (${total} מסמך/ים כולל כפילויות)\n` +
              `· תת-קולקציות (ai_tasks, user_grades וכו')\n` +
              `· חשבון Firebase Authentication — המשתמש לא יוכל להתחבר עוד.\n\n` +
              `אם ירצה להשתמש שוב, יהיה עליו להירשם מחדש.\n\nלהמשיך?`;
  if (!confirm(msg)) return;
  if (!confirm(`אישור סופי: למחוק לצמיתות את "${label}"?`)) return;

  try {
    const idToken = await firebase.auth().currentUser?.getIdToken();
    if (!idToken) { alert('יש להתחבר מחדש'); return; }

    const res = await fetch('/.netlify/functions/delete-user', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${idToken}`,
      },
      body: JSON.stringify({ uid: uid || '', email: email || '', extraDocIds }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    const parts = [];
    parts.push(`נמחקו ${data.firestoreDeleted || 0} מסמכי Firestore`);
    parts.push(data.authDeleted ? 'חשבון Auth נמחק' : 'חשבון Auth לא נמצא/לא נמחק');
    if (data.authError) parts.push(`⚠️ Auth: ${data.authError}`);
    if ((data.docDeleteErrors || []).length) parts.push(`⚠️ שגיאות ב-${data.docDeleteErrors.length} מסמכים`);
    toast?.(parts.join(' · '));
    renderUserStats();
  } catch (e) {
    console.error('deleteUserDoc error:', e);
    alert('שגיאה במחיקה: ' + (e.message || e));
  }
}

/* ============================================================
   ניהול משתמשים — slim management table
   ============================================================ */
async function renderManageUsers() {
  const wrap = document.getElementById('manage-users-table-wrap');
  if (!wrap) return;
  wrap.innerHTML = `<div style="text-align:center;padding:2rem"><div class="spinner" style="margin:0 auto"></div><p style="color:var(--muted);margin-top:.8rem;font-size:.85rem">טוען משתמשים...</p></div>`;

  try {
    const snap = await db.collection('users').get();
    if (snap.empty) {
      wrap.innerHTML = `<div style="text-align:center;padding:2rem;color:var(--light)">אין משתמשים במערכת</div>`;
      return;
    }
    const allDocs = snap.docs.map(d => ({ _docId: d.id, ...d.data() }));

    // Deduplicate by email — same logic as renderUserStats
    const scoreDoc = d =>
      (d.starredQuestions || []).length +
      (d.completedExams || d.doneExams || []).length * 2 +
      (d.copyCount || 0) / 10 +
      (d.acceptedTerms ? 5 : 0) +
      (d.displayName ? 3 : 0);
    const byEmail = new Map();
    const noEmail = [];
    for (const doc of allDocs) {
      const em = (doc.email || '').toLowerCase().trim();
      if (!em) {
        if (doc.uid || doc.displayName) noEmail.push(doc);
        continue;
      }
      if (!byEmail.has(em) || scoreDoc(doc) > scoreDoc(byEmail.get(em))) byEmail.set(em, doc);
    }
    const rows = [
      ...[...byEmail.values()].sort((a, b) => (a.email || '').localeCompare(b.email || '')),
      ...noEmail.sort((a, b) => (a.uid || a._docId || '').localeCompare(b.uid || b._docId || '')),
    ];
    _manageUsersByDocId = new Map(rows.map(user => [user._docId || user.uid, user]));

    // Map of duplicate IDs sharing email (for cascading deletion)
    const dupIdsByKept = new Map();
    for (const kept of rows) {
      const em = (kept.email || '').toLowerCase().trim();
      if (!em) { dupIdsByKept.set(kept._docId, []); continue; }
      dupIdsByKept.set(kept._docId, allDocs
        .filter(d => (d.email || '').toLowerCase().trim() === em && d._docId !== kept._docId)
        .map(d => d._docId));
    }

    const tableRows = rows.map(u => {
      const uid = u.uid || u._docId || '';
      const docId = u._docId || uid;
      const identifier = u.email || uid || '—';
      const isUid = !u.email;
      const emailCell = isUid
        ? `<span style="font-family:monospace;font-size:.72rem;color:var(--muted);background:#f1f5f9;padding:2px 5px;border-radius:4px;border:1px solid #e2e8f0" title="אין אימייל — מוצג UID">${esc(identifier)}</span>`
        : `<span style="font-weight:500">${esc(identifier)}</span>`;
      const accepted = u.acceptedTerms === true;
      const consent = u.analyticsConsent;
      const consentBadge = consent === true
        ? `<span class="consent-badge consent-badge-yes">✓ מאושר</span>`
        : consent === false
          ? `<span class="consent-badge consent-badge-no">✗ לא</span>`
          : `<span class="consent-badge consent-badge-pending">⏳ טרם</span>`;

      const currentRole = u.role || 'student';
      const canUploadVideos = u.canUploadVideos === true;
      const currentTierRaw = String(u.subscriptionTier || '').toLowerCase();
      const currentTier = ['free', 'basic', 'premium'].includes(currentTierRaw)
        ? currentTierRaw
        : (u.isPremium === true ? 'premium' : 'free');
      const dupIds = (dupIdsByKept.get(u._docId) || []).join(',');
      const purchaseCount = Object.values(u.purchaseTierGrants || {}).filter(grant =>
        grant?.active !== false && timestampToMillis(grant?.expiresAt) > Date.now()
      ).length;

      const roleSelect = `
        <select onchange="updateUserRole('${esc(docId)}', this.value, this)"
                data-prev="${esc(currentRole)}"
                style="font-size:.78rem;padding:.2rem .35rem;border:1px solid #cbd5e1;border-radius:5px;background:#fff;cursor:pointer">
          <option value="student"    ${currentRole==='student'    ? 'selected':''}>סטודנט</option>
          <option value="instructor" ${currentRole==='instructor' ? 'selected':''}>מרצה</option>
          <option value="admin"      ${currentRole==='admin'      ? 'selected':''}>אדמין</option>
        </select>`;
      const premiumSelect = `
        <select onchange="updateUserPremium('${esc(docId)}', this.value, this)"
                data-prev="${esc(currentTier)}"
                style="font-size:.78rem;padding:.2rem .35rem;border:1px solid #cbd5e1;border-radius:5px;background:#fff;cursor:pointer">
          <option value="free" ${currentTier === 'free' ? 'selected' : ''}>חינם</option>
          <option value="basic" ${currentTier === 'basic' ? 'selected' : ''}>בסיסי</option>
          <option value="premium" ${currentTier === 'premium' ? 'selected' : ''}>פרימיום</option>
        </select>`;

      const deleteBtn = `<button class="btn btn-sm" onclick="deleteUserDoc('${esc(uid)}','${esc(u.email || '')}','${esc(docId)}','${esc(u.email || uid || docId)}','${esc(dupIds)}')" title="מחק משתמש (Firestore + Auth)" style="padding:.25rem .55rem;font-size:.85rem;background:#fef2f2;color:#991b1b;border:1px solid #fca5a5">🗑️</button>`;

      const resetBtn = (u.email || uid)
        ? `<button class="btn btn-sm" onclick="forcePasswordReset('${esc(u.email || '')}','${esc(uid)}')" title="כפה החלפת סיסמה בכניסה הבאה" style="padding:.25rem .55rem;font-size:.85rem;background:#fff7ed;color:#9a3412;border:1px solid #fdba74">🔑</button>`
        : `<button class="btn btn-sm" disabled title="חסר מזהה משתמש" style="padding:.25rem .55rem;font-size:.85rem;opacity:.35;cursor:not-allowed">🔑</button>`;

      return `<tr class="mu-row" style="transition:background .15s"
        data-search="${esc(((u.email || '') + ' ' + (uid || '')).toLowerCase())}"
        data-role="${esc(currentRole)}"
        onmouseover="this.style.background='#f8fafc'" onmouseout="this.style.background=''">
        <td style="font-size:.85rem">${emailCell}<br><span style="font-family:monospace;font-size:.7rem;color:var(--muted)">${esc(uid)}</span></td>
        <td style="text-align:center">
          ${accepted
            ? `<span class="badge" style="background:#dcfce7;color:#166534;border:1px solid #86efac">✓ אישר</span>`
            : `<span class="badge" style="background:#fef2f2;color:#991b1b;border:1px solid #fca5a5">✗ טרם</span>`}
        </td>
        <td style="text-align:center">${consentBadge}</td>
        <td style="text-align:center">${roleSelect}</td>
        <td style="text-align:center">
          <label style="display:inline-flex;align-items:center;gap:.3rem;cursor:pointer;font-size:.78rem">
            <input type="checkbox" ${canUploadVideos ? 'checked' : ''}
              onchange="updateUserVideoUploadPermission('${esc(docId)}', this.checked, this)"
              aria-label="אפשר העלאת סרטונים למשתמש">
            <span>${canUploadVideos ? 'מורשה' : 'חסום'}</span>
          </label>
        </td>
        <td style="text-align:center">${premiumSelect}</td>
        <td style="text-align:center">
          <button class="btn btn-sm btn-secondary" onclick="openUserPurchases('${esc(docId)}')">
            ${purchaseCount ? `🧾 ${purchaseCount}` : '🧾 צפייה'}
          </button>
        </td>
        <td style="text-align:center">${resetBtn}</td>
        <td style="text-align:center">${deleteBtn}</td>
      </tr>`;
    }).join('');

    wrap.innerHTML = `
      <!-- Filter bar -->
      <div style="display:flex;flex-wrap:wrap;gap:.5rem;align-items:center;background:#fff;border:1px solid var(--border);border-radius:10px;padding:.6rem .8rem;margin-bottom:.8rem">
        <input id="mu-search" type="search" placeholder="🔍 חיפוש לפי אימייל / UID"
          oninput="_applyManageUsersFilter()"
          style="flex:1;min-width:220px;font-size:.82rem;padding:.35rem .55rem;border:1px solid #cbd5e1;border-radius:6px">
        <select id="mu-role" onchange="_applyManageUsersFilter()"
          style="font-size:.78rem;padding:.3rem .45rem;border:1px solid #cbd5e1;border-radius:6px;background:#fff;cursor:pointer">
          <option value="">תפקיד: הכול</option>
          <option value="student">סטודנט</option>
          <option value="instructor">מרצה</option>
          <option value="admin">אדמין</option>
        </select>
        <span id="mu-count" style="font-size:.72rem;color:var(--muted);margin-right:auto"></span>
      </div>

      <div style="overflow-x:auto">
        <table class="tbl" style="min-width:560px">
          <thead>
            <tr>
              <th>אימייל / UID</th>
              <th style="text-align:center">📜 הצהרה</th>
              <th style="text-align:center">🔬 הסכמה למעקב</th>
              <th style="text-align:center">👤 תפקיד</th>
              <th style="text-align:center" title="הצג למשתמש כפתור העלאת סרטון ליד שאלות ושלח את הסרטון לאישור">🎬 העלאת סרטונים</th>
              <th style="text-align:center">💎 מנוי</th>
              <th style="text-align:center">🛒 רכישות</th>
              <th style="text-align:center" title="כפה איפוס סיסמה">🔑 איפוס סיסמה</th>
              <th style="text-align:center" title="מחק משתמש לצמיתות">🗑️ מחיקה</th>
            </tr>
          </thead>
          <tbody>${tableRows}</tbody>
        </table>
        <p style="font-size:.75rem;color:var(--light);margin-top:.6rem">
          ${rows.length} משתמשים · עודכן ${new Date().toLocaleTimeString('he-IL')}
        </p>
      </div>`;

    _applyManageUsersFilter();
  } catch (e) {
    wrap.innerHTML = `<div class="form-error show">שגיאה בטעינת משתמשים: ${esc(e.message)}</div>`;
    console.error('renderManageUsers error:', e);
  }
}

function _applyManageUsersFilter() {
  const q = (document.getElementById('mu-search')?.value || '').trim().toLowerCase();
  const role = document.getElementById('mu-role')?.value || '';
  const rows = document.querySelectorAll('tr.mu-row');
  let visible = 0;
  rows.forEach(tr => {
    let show = true;
    if (q && !(tr.dataset.search || '').includes(q)) show = false;
    if (show && role && tr.dataset.role !== role) show = false;
    tr.style.display = show ? '' : 'none';
    if (show) visible++;
  });
  const cnt = document.getElementById('mu-count');
  if (cnt) cnt.textContent = `${visible} / ${rows.length} מוצגים`;
}

async function forcePasswordReset(email, uid) {
  if (!email && !uid) { alert('חסר מזהה משתמש'); return; }
  const label = email || uid;
  const msg = `לכפות איפוס סיסמה עבור ${label}?\n\n` +
              `· כל הסשנים הפעילים של המשתמש יבוטלו.\n` +
              `· בכניסה הבאה, המשתמש ייאלץ להגדיר סיסמה חדשה לפני שיוכל להמשיך.\n` +
              `· לא יישלח מייל.\n\n` +
              `להמשיך?`;
  if (!confirm(msg)) return;

  try {
    const idToken = await firebase.auth().currentUser?.getIdToken();
    if (!idToken) { alert('יש להתחבר מחדש'); return; }

    const res = await fetch('/.netlify/functions/force-password-reset', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${idToken}`,
      },
      body: JSON.stringify({ email: email || '', uid: uid || '' }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    toast?.('המשתמש יידרש להגדיר סיסמה חדשה בכניסה הבאה');
  } catch (e) {
    console.error('forcePasswordReset error:', e);
    alert('שגיאה באיפוס: ' + (e.message || e));
  }
}

async function updateUserRole(docId, newRole, selectEl) {
  const allowed = ['student', 'instructor', 'admin'];
  if (!allowed.includes(newRole)) return;
  const prev = selectEl?.dataset?.prev || 'student';
  if (newRole === prev) return;

  const labels = { student: 'סטודנט', instructor: 'מרצה', admin: 'אדמין' };
  if (!confirm(`לשנות תפקיד ל-${labels[newRole]}?`)) {
    if (selectEl) selectEl.value = prev;
    return;
  }

  const wasDisabled = selectEl?.disabled;
  if (selectEl) selectEl.disabled = true;
  try {
    await db.collection('users').doc(docId).update({ role: newRole });
    if (selectEl) selectEl.dataset.prev = newRole;
    toast?.(`התפקיד עודכן ל-${labels[newRole]}`);
  } catch (e) {
    console.error('updateUserRole error:', e);
    alert('שגיאה בעדכון התפקיד: ' + (e.message || e));
    if (selectEl) selectEl.value = prev;
  } finally {
    if (selectEl) selectEl.disabled = !!wasDisabled;
  }
}

async function updateUserPremium(docId, newTier, selectEl) {
  const allowed = ['free', 'basic', 'premium'];
  if (!allowed.includes(newTier)) return;
  const prev = selectEl?.dataset?.prev || 'free';
  if (newTier === prev) return;
  const labels = { free: 'חינם', basic: 'בסיסי', premium: 'פרימיום' };
  const isPremium = newTier === 'premium';

  const cancelPurchases = newTier === 'free';
  const warning = cancelPurchases ? '\n\nפעולה זו תבטל גם את כל הגישות והרמות שנרכשו.' : '';
  if (!confirm(`להגדיר משתמש כמסלול ${labels[newTier]}?${warning}`)) {
    if (selectEl) selectEl.value = prev;
    return;
  }

  const wasDisabled = selectEl?.disabled;
  if (selectEl) selectEl.disabled = true;
  try {
    await db.runTransaction(async transaction => {
      const userRef = db.collection('users').doc(docId);
      const userSnap = await transaction.get(userRef);
      if (!userSnap.exists) throw new Error('המשתמש לא נמצא');
      const update = {
        subscriptionTier: newTier,
        isPremium,
        subscriptionTierBase: newTier,
      };
      if (cancelPurchases) {
        const grants = Object.fromEntries(Object.entries(userSnap.data().purchaseTierGrants || {})
          .map(([id, grant]) => [id, { ...grant, active: false, cancelledAt: firebase.firestore.FieldValue.serverTimestamp() }]));
        const access = Object.fromEntries(Object.entries(userSnap.data().courseAccess || {})
          .map(([courseId, entitlement]) => [courseId, {
            ...entitlement,
            hasAccess: false,
            cancelledAt: firebase.firestore.FieldValue.serverTimestamp(),
          }]));
        Object.assign(update, { purchaseTierGrants: grants, courseAccess: access });
      }
      transaction.update(userRef, update);
    });
    if (selectEl) selectEl.dataset.prev = newTier;
    toast?.(`המנוי עודכן ל-${labels[newTier]}`);
  } catch (e) {
    console.error('updateUserPremium error:', e);
    alert('שגיאה בעדכון המנוי: ' + (e.message || e));
    if (selectEl) selectEl.value = prev;
  } finally {
    if (selectEl) selectEl.disabled = !!wasDisabled;
  }
}

let _manageUsersByDocId = new Map();

function timestampToMillis(value) {
  if (!value) return 0;
  if (typeof value.toMillis === 'function') return value.toMillis();
  if (Number.isFinite(Number(value.seconds))) return Number(value.seconds) * 1000;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

function formatPurchaseDate(value) {
  const millis = timestampToMillis(value);
  return millis ? new Date(millis).toLocaleDateString('he-IL', {
    day: '2-digit', month: '2-digit', year: 'numeric',
  }) : 'לא ידוע';
}

function formatPurchaseRemaining(value) {
  const remaining = timestampToMillis(value) - Date.now();
  if (remaining <= 0) return 'פג תוקף';
  const days = Math.ceil(remaining / (24 * 60 * 60 * 1000));
  return days === 1 ? 'יום אחד' : `${days} ימים`;
}

function effectiveUserTier(baseTier, grants) {
  const rank = { free: 0, basic: 1, premium: 2 };
  let effective = rank[baseTier] == null ? 'free' : baseTier;
  Object.values(grants || {}).forEach(grant => {
    const tier = rank[grant?.tier] == null ? 'free' : grant.tier;
    if (grant?.active !== false && timestampToMillis(grant?.expiresAt) > Date.now()
      && rank[tier] > rank[effective]) {
      effective = tier;
    }
  });
  return effective;
}

function purchaseEntriesForUser(user) {
  const access = user?.courseAccess || {};
  const grants = user?.purchaseTierGrants || {};
  const entries = Object.entries(grants).map(([purchaseId, grant]) => {
    const entitlement = Object.values(access).find(item => item?.purchaseId === purchaseId) || {};
    return {
      purchaseId,
      courseId: grant?.courseId || entitlement.courseId || '',
      purchasedAt: grant?.purchasedAt || entitlement.purchasedAt,
      expiresAt: grant?.expiresAt || entitlement.expiresAt,
      tier: grant?.tier || 'premium',
      active: grant?.active !== false,
      courseTitle: grant?.courseTitle || entitlement.courseTitle || '',
      optionTitle: grant?.optionTitle || entitlement.optionTitle || '',
      storeCourseId: grant?.storeCourseId || entitlement.storeCourseId || '',
      optionId: grant?.optionId || entitlement.optionId || '',
    };
  });
  Object.entries(access).forEach(([courseId, entitlement]) => {
    if (!entitlement?.purchaseId || grants[entitlement.purchaseId]) return;
    entries.push({
      purchaseId: entitlement.purchaseId,
      courseId,
      purchasedAt: entitlement.purchasedAt,
      expiresAt: entitlement.expiresAt,
      tier: entitlement.tier || 'premium',
      active: entitlement.hasAccess === true,
      courseTitle: entitlement.courseTitle || '',
      optionTitle: entitlement.optionTitle || '',
      storeCourseId: entitlement.storeCourseId || '',
      optionId: entitlement.optionId || '',
    });
  });
  return entries.sort((a, b) => timestampToMillis(b.purchasedAt) - timestampToMillis(a.purchasedAt));
}

async function openUserPurchases(docId) {
  document.getElementById('user-purchases-modal')?.remove();
  const user = _manageUsersByDocId.get(docId);
  if (!user) {
    alert('פרטי המשתמש לא נמצאו. טען מחדש את רשימת המשתמשים.');
    return;
  }
  const storeSnap = await db.collection('store_courses').get();
  const storeCourses = storeSnap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
  const entries = purchaseEntriesForUser(user);
  const rows = entries.map(entry => {
    const storeCourse = storeCourses.find(course =>
      course.id === entry.storeCourseId || course.linkedCourseId === entry.courseId
    );
    const option = (storeCourse?.options || []).find(item =>
      item.id === entry.optionId || item.planId === entry.optionId
    );
    const active = entry.active && timestampToMillis(entry.expiresAt) > Date.now();
    const courseTitle = entry.courseTitle || storeCourse?.title || entry.courseId || 'קורס לא ידוע';
    const optionTitle = entry.optionTitle || option?.title || `רכישה ${entry.tier}`;
    return `<tr>
      <td><strong>${esc(courseTitle)}</strong><br><small>${esc(optionTitle)}</small></td>
      <td>${esc(formatPurchaseDate(entry.purchasedAt))}</td>
      <td>${esc(formatPurchaseRemaining(entry.expiresAt))}</td>
      <td><span class="badge" style="${active ? 'background:#dcfce7;color:#166534' : 'background:#f1f5f9;color:#64748b'}">${active ? 'פעיל' : 'מבוטל / פג'}</span></td>
      <td>${active
        ? `<button class="btn btn-sm" onclick="cancelUserPurchase('${esc(docId)}','${esc(entry.purchaseId)}','${esc(entry.courseId)}',this)" style="background:#fef2f2;color:#991b1b;border:1px solid #fca5a5">ביטול פרימיום</button>`
        : '—'}</td>
    </tr>`;
  }).join('');
  const modal = document.createElement('div');
  modal.id = 'user-purchases-modal';
  modal.className = 'modal-overlay';
  modal.innerHTML = `
    <div class="modal-card" style="width:min(96vw,900px)">
      <div class="modal-header">
        <div>
          <span style="font-size:.78rem;color:var(--muted)">ניהול רכישות</span>
          <h3 style="margin:.15rem 0 0">${esc(user.displayName || user.email || user.uid || 'משתמש')}</h3>
          <small style="color:var(--muted)">${esc(user.email || user.uid || docId)}</small>
        </div>
        <button class="modal-close" onclick="document.getElementById('user-purchases-modal').remove()">✕</button>
      </div>
      ${entries.length ? `<div style="overflow-x:auto">
        <table class="tbl">
          <thead><tr><th>מה נרכש</th><th>תאריך רכישה</th><th>זמן שנותר</th><th>סטטוס</th><th></th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>` : '<div class="empty"><h3>אין רכישות למשתמש זה</h3></div>'}
    </div>`;
  document.body.appendChild(modal);
}

async function cancelUserPurchase(docId, purchaseId, courseId, button) {
  const label = _manageUsersByDocId.get(docId)?.displayName
    || _manageUsersByDocId.get(docId)?.email
    || docId;
  if (!confirm(`לבטל את הרכישה והגישה של ${label}?`)) return;
  if (button) button.disabled = true;
  try {
    await db.runTransaction(async transaction => {
      const userRef = db.collection('users').doc(docId);
      const snap = await transaction.get(userRef);
      if (!snap.exists) throw new Error('המשתמש לא נמצא');
      const user = snap.data() || {};
      const grants = { ...(user.purchaseTierGrants || {}) };
      const cancelledAt = firebase.firestore.FieldValue.serverTimestamp();
      if (grants[purchaseId]) grants[purchaseId] = { ...grants[purchaseId], active: false, cancelledAt };
      const access = { ...(user.courseAccess || {}) };
      Object.entries(access).forEach(([id, entitlement]) => {
        if (entitlement?.purchaseId === purchaseId || (!grants[purchaseId] && id === courseId)) {
          access[id] = { ...entitlement, hasAccess: false, cancelledAt };
        }
      });
      const baseTier = ['free', 'basic', 'premium'].includes(user.subscriptionTierBase)
        ? user.subscriptionTierBase
        : 'free';
      const nextTier = effectiveUserTier(baseTier, grants);
      transaction.update(userRef, {
        purchaseTierGrants: grants,
        courseAccess: access,
        subscriptionTier: nextTier,
        isPremium: nextTier === 'premium',
      });
    });
    toast?.('הרכישה והגישה בוטלו');
    document.getElementById('user-purchases-modal')?.remove();
    await renderManageUsers();
  } catch (error) {
    console.error('cancelUserPurchase error:', error);
    alert('שגיאה בביטול הרכישה: ' + (error.message || error));
    if (button) button.disabled = false;
  }
}

async function updateUserVideoUploadPermission(docId, enabled, checkboxEl) {
  const previous = !enabled;
  const action = enabled ? 'לאפשר' : 'לחסום';
  if (!confirm(`${action} למשתמש זה להעלות סרטונים לשאלות באישור אדמין?`)) {
    if (checkboxEl) checkboxEl.checked = previous;
    return;
  }

  const label = checkboxEl?.parentElement?.querySelector('span');
  if (checkboxEl) checkboxEl.disabled = true;
  try {
    await db.collection('users').doc(docId).update({ canUploadVideos: enabled });
    if (label) label.textContent = enabled ? 'מורשה' : 'חסום';
    toast?.(enabled ? 'הרשאת העלאת סרטונים הופעלה' : 'הרשאת העלאת סרטונים הוסרה');
  } catch (e) {
    console.error('updateUserVideoUploadPermission error:', e);
    alert('שגיאה בעדכון הרשאת ההעלאה: ' + (e.message || e));
    if (checkboxEl) checkboxEl.checked = previous;
    if (label) label.textContent = previous ? 'מורשה' : 'חסום';
  } finally {
    if (checkboxEl) checkboxEl.disabled = false;
  }
}

async function openActivityLogModal(uid, email) {
  const existing = document.getElementById('activity-log-modal');
  if (existing) existing.remove();
  const overlay = document.createElement('div');
  overlay.id = 'activity-log-modal';
  overlay.className = 'admin-modal-overlay';
  overlay.innerHTML = `
    <div class="admin-modal" role="dialog" aria-modal="true">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:1rem">
        <div>
          <h3 style="margin:0;font-size:1rem;font-weight:700">📋 יומן פעילות</h3>
          <p style="margin:.2rem 0 0;font-size:.78rem;color:var(--muted)">${esc(email || uid)}</p>
        </div>
        <button onclick="document.getElementById('activity-log-modal').remove()"
          style="background:none;border:none;font-size:1.3rem;cursor:pointer;color:var(--muted);line-height:1"
          aria-label="סגור">×</button>
      </div>
      <div id="activity-log-body" style="text-align:center;padding:1.5rem">
        <div class="spinner" style="margin:0 auto"></div>
        <p style="color:var(--muted);font-size:.83rem;margin-top:.6rem">טוען אירועים...</p>
      </div>
    </div>`;

  overlay.addEventListener('click', e => { if (e.target === overlay) overlay.remove(); });
  document.body.appendChild(overlay);

  const body = document.getElementById('activity-log-body');
  try {
    const snap = await db.collection('analytics_events')
      .where('uid', '==', uid)
      .orderBy('timestamp', 'desc')
      .limit(20)
      .get();

    if (snap.empty) {
      body.innerHTML = `<p style="color:var(--muted);font-size:.85rem;text-align:center">אין אירועים רשומים עבור משתמש זה</p>`;
      return;
    }

    const rows = snap.docs.map(doc => {
      const d = doc.data();
      const label   = EVENT_LABELS[d.event] || esc(d.event);
      const ts      = d.timestamp?.toDate
        ? d.timestamp.toDate().toLocaleString('he-IL', { dateStyle: 'short', timeStyle: 'short' })
        : '—';
      const details = _fmtPayload(d.payload);
      return `<div class="activity-row">
        <div style="display:flex;justify-content:space-between;align-items:baseline;gap:.5rem">
          <span style="font-weight:600;font-size:.85rem">${label}</span>
          <span style="font-size:.72rem;color:var(--muted);white-space:nowrap">${ts}</span>
        </div>
        ${details ? `<div style="font-size:.76rem;color:var(--muted);margin-top:.15rem">${details}</div>` : ''}
      </div>`;
    }).join('');

    body.innerHTML = `
      <div style="max-height:420px;overflow-y:auto;display:flex;flex-direction:column;gap:.35rem">
        ${rows}
      </div>
      <p style="font-size:.72rem;color:var(--light);text-align:center;margin-top:.75rem">
        מוצגים ${snap.docs.length} אירועים אחרונים
      </p>`;
  } catch (e) {
    body.innerHTML = `<div class="form-error show">שגיאה בטעינת יומן: ${esc(e.message)}</div>`;
    console.error('openActivityLogModal error:', e);
  }
}

/* ══════════════════════════════════════════════════════════
   DASHBOARD
══════════════════════════════════════════════════════════ */

async function refreshDashboard() {
  const sg  = document.getElementById('stats-grid');
  const dcl = document.getElementById('dash-courses');
  if (sg)  sg.innerHTML  = '<div class="spinner"></div>';
  if (dcl) dcl.innerHTML = '<div class="spinner"></div>';

  try {
    const [courses, examsSnap, usersSnap] = await Promise.all([
      fetchCourses(),
      db.collection('exams').get(),
      db.collection('users').get(),
    ]);

    const totalExams = examsSnap.size;
    let   totalQs    = 0;
    examsSnap.docs.forEach(d => totalQs += (d.data().questions || []).length);
    // Count unique users by email — same deduplication logic as renderUserStats
    const _uniqueEmails = new Set();
    let _noEmailCount = 0;
    usersSnap.docs.forEach(d => {
      const _e = (d.data().email || "").toLowerCase().trim();
      if (_e) _uniqueEmails.add(_e); else _noEmailCount++;
    });
    const totalUsers = _uniqueEmails.size + _noEmailCount;

    if (sg) sg.innerHTML = [
      ['📚', courses.length, 'קורסים'],
      ['📄', totalExams,    'מבחנים'],
      ['❓', totalQs,       'שאלות'],
      ['👥', totalUsers,    'משתמשים'],
    ].map(([icon, val, lbl]) =>
      `<div class="stat-card"><div class="stat-val">${icon} ${val}</div><div class="stat-lbl">${lbl}</div></div>`
    ).join('');

    if (!dcl) return;
    if (!courses.length) { dcl.innerHTML = '<div class="empty"><p>אין קורסים</p></div>'; return; }

    // Count exams per course
    const examsPerCourse = {};
    let   qsPerCourse    = {};
    examsSnap.docs.forEach(d => {
      const data = d.data();
      examsPerCourse[data.courseId] = (examsPerCourse[data.courseId] || 0) + 1;
      qsPerCourse[data.courseId]    = (qsPerCourse[data.courseId]    || 0) + (data.questions||[]).length;
    });

    const rows = courses.map(c => `<tr>
      <td>${esc(c.icon)} ${esc(c.name)}</td>
      <td><code>${esc(c.code)}</code></td>
      <td>${examsPerCourse[c.id] || 0}</td>
      <td>${qsPerCourse[c.id] || 0}</td>
      <td><button class="btn btn-secondary btn-sm" onclick="showSection('courses')">✏️</button></td>
    </tr>`).join('');

    dcl.innerHTML = `<table class="tbl">
      <thead><tr><th>קורס</th><th>קוד</th><th>מבחנים</th><th>שאלות</th><th></th></tr></thead>
      <tbody>${rows}</tbody></table>`;
  } catch (e) {
    console.error(e);
    if (sg)  sg.innerHTML  = `<p style="color:var(--danger)">שגיאה: ${e.message}</p>`;
    if (dcl) dcl.innerHTML = `<p style="color:var(--danger)">שגיאה: ${e.message}</p>`;
  }
}

/* ══════════════════════════════════════════════════════════
   MANAGE EXAMS TABLE
══════════════════════════════════════════════════════════ */

let _manageTab = 'all'; // 'all' | 'verified' | 'unverified'

function setManageTab(tab) {
  _manageTab = tab;
  document.querySelectorAll('.manage-tab').forEach(b => b.classList.remove('active'));
  const btn = document.getElementById(`tab-${tab}`);
  if (btn) btn.classList.add('active');
  renderManageTable();
}

let _approvedExamIds = new Set();

async function _loadApprovedExamIds() {
  try {
    const snap = await db.collection('parse_examples')
      .where('approved', '==', true)
      .limit(500)
      .get();
    _approvedExamIds = new Set(snap.docs.map(d => d.data().examId).filter(Boolean));
  } catch (e) {
    console.warn('Could not load approved example IDs:', e.message);
  }
}

async function toggleApprovedExample(examId, checked, cb) {
  try {
    const docRef = db.collection('parse_examples').doc(`exam_${examId}`);
    const docSnap = await docRef.get();

    if (checked) {
      if (docSnap.exists) {
        await docRef.update({
          approved: true,
          updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
          updatedBy: adminUser?.email || 'admin',
        });
      } else {
        // Build example from the exam document
        const exam = await fetchExam(examId);
        if (exam) {
          await saveParseExample(exam, {
            approved: true,
            source: 'manual',
            filenameHint: exam.title || '',
          });
        }
      }
      _approvedExamIds.add(examId);
      toast('🧠 דוגמה מאושרת לאימון', 'success');
    } else {
      if (docSnap.exists) {
        await docRef.update({
          approved: false,
          updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
          updatedBy: adminUser?.email || 'admin',
        });
      }
      _approvedExamIds.delete(examId);
      toast('↩️ דוגמה הוסרה מאימון');
    }
    _fewShotCache.clear();
  } catch (e) {
    toast('שגיאה: ' + e.message, 'error');
    if (cb) cb.checked = !checked;
  }
}

async function exportApprovedExamples() {
  if (!confirm('לייצא את כל הדוגמאות המאושרות לקובץ JSONL?')) return;
  try {
    showSpinner('📦 מייצא דוגמאות...');
    await exportApprovedExamplesForFineTune();
    hideSpinner();
  } catch (e) {
    hideSpinner();
    toast('שגיאת ייצוא: ' + e.message, 'error');
  }
}

async function renderManageTable() {
  const container = document.getElementById('manage-table');
  if (!container) return;
  container.innerHTML = '<div class="spinner"></div>';

  try {
    await _loadApprovedExamIds();
    const filter  = document.getElementById('manage-filter')?.value || '';
    const courses = await fetchCourses();
    const courseMap = Object.fromEntries(courses.map(c => [c.id, c.name]));

    let q = db.collection('exams');
    if (filter) q = q.where('courseId', '==', filter);
    const snap = await q.get();

    // Stats
    const allDocs    = snap.docs;
    const totalCount = allDocs.length;
    const verifiedCount   = allDocs.filter(d => d.data().verified === true).length;
    const unverifiedCount = totalCount - verifiedCount;

    // Update stats bar
    const statsEl = document.getElementById('manage-stats');
    if (statsEl) {
      statsEl.innerHTML = `
        <span class="stat-chip" style="background:#f3f4f6;color:#374151">📋 סה"כ: <strong>${totalCount}</strong></span>
        <span class="stat-chip" style="background:#d1fae5;color:#065f46">✅ נבדקו: <strong>${verifiedCount}</strong></span>
        <span class="stat-chip" style="background:#fef9c3;color:#92400e">❌ לא נבדקו: <strong>${unverifiedCount}</strong></span>
      `;
    }

    // Update tab labels with counts
    const tabAll = document.getElementById('tab-all');
    const tabV   = document.getElementById('tab-verified');
    const tabU   = document.getElementById('tab-unverified');
    if (tabAll) tabAll.textContent = `הכל (${totalCount})`;
    if (tabV)   tabV.textContent   = `✅ נבדקו (${verifiedCount})`;
    if (tabU)   tabU.textContent   = `❌ לא נבדקו (${unverifiedCount})`;

    // Filter by tab
    let filteredDocs = allDocs;
    if (_manageTab === 'verified')   filteredDocs = allDocs.filter(d => d.data().verified === true);
    if (_manageTab === 'unverified') filteredDocs = allDocs.filter(d => !d.data().verified);

    if (!filteredDocs.length) {
      const emptyMsg = _manageTab === 'verified' ? 'אין מבחנים שנבדקו' : _manageTab === 'unverified' ? 'כל המבחנים נבדקו! 🎉' : 'אין מבחנים';
      container.innerHTML = `<div class="empty"><span class="ei">📭</span><h3>${emptyMsg}</h3></div>`;
      return;
    }

    // Sort client-side: newest first
    const sortedDocs = filteredDocs.slice().sort((a, b) => {
      const ta = a.data().createdAt?.toMillis?.() || a.data().updatedAt?.toMillis?.() || 0;
      const tb = b.data().createdAt?.toMillis?.() || b.data().updatedAt?.toMillis?.() || 0;
      return tb - ta;
    });

    const rows = sortedDocs.map(d => {
      const e = { ...d.data(), id: d.id };
      const qIds = (e.questions || []).map(q => q.id).filter(Boolean).join(',');
      const modelShort = (e.parsedModel || '').replace('claude-','').split('-202')[0] || '—';
      const modelColor = e.parsedModel?.includes('opus') ? '#7c3aed'
                       : e.parsedModel?.includes('sonnet') ? '#2563eb'
                       : e.parsedModel?.includes('haiku') ? '#059669' : '#6b7280';
      const isApproved = _approvedExamIds.has(e.id);
      return `<tr style="background:${e.verified ? '#d1fae5' : '#fef9c3'}">
        <td><strong>${esc(e.title)}</strong></td>
        <td>${esc(courseMap[e.courseId] || e.courseId)}</td>
        <td>${e.year || '-'}</td>
        <td>${esc(e.semester) || '-'}</td>
        <td>${esc(e.moed) || '-'}</td>
        <td>${_fmtLecturers(e.lecturers || e.lecturer)}</td>
        <td><span class="badge b-gray">${(e.questions || []).length}</span></td>
        <td><span class="badge" style="font-size:.7rem;background:${modelColor};color:#fff">${esc(modelShort)}</span></td>
        <td style="text-align:center">
          <input type="checkbox" ${e.verified ? 'checked' : ''} onchange="toggleVerified('${e.id}',this.checked,this)" title="סמן כנבדק" style="width:18px;height:18px;cursor:pointer">
        </td>
        <td style="text-align:center">
          <input type="checkbox" ${isApproved ? 'checked' : ''} onchange="toggleApprovedExample('${e.id}',this.checked,this)" title="דוגמת אימון מאושרת" style="width:18px;height:18px;cursor:pointer;accent-color:#7c3aed">
        </td>
        <td id="votes-${e.id}" class="votes-cell">
          <button class="btn btn-sm btn-secondary" onclick="loadExamVoteStats('${e.id}','${qIds}',this)">הצג</button>
        </td>
        <td>
          <button class="btn btn-sm btn-secondary" onclick="editExam('${e.courseId}','${e.id}')">✏️</button>
          <button class="btn btn-sm btn-danger" onclick="deleteExam('${e.id}')">🗑️</button>
        </td>
      </tr>`;
    }).join('');

    container.innerHTML = `<table class="tbl">
      <thead><tr><th>כותרת</th><th>קורס</th><th>שנה</th><th>סמסטר</th><th>מועד</th><th>מרצה</th><th>שאלות</th><th>מודל</th><th>נבדק</th><th title="דוגמת אימון מאושרת">🧠</th><th>קושי</th><th></th></tr></thead>
      <tbody>${rows}</tbody></table>`;
  } catch (e) {
    container.innerHTML = `<p style="color:var(--danger)">שגיאה: ${e.message}</p>`;
    console.error(e);
  }
}

async function deleteExam(examId) {
  if (!confirm('למחוק את המבחן? פעולה זו אינה הפיכה.')) return;
  try {
    await db.collection('exams').doc(examId).delete();
    toast('🗑️ מבחן נמחק', 'error');
    renderManageTable();
    refreshDashboard();
  } catch (e) {
    toast('שגיאת מחיקה: ' + e.message, 'error');
  }
}

async function toggleVerified(examId, checked, cb) {
  try {
    // Instant visual feedback
    const row = cb?.closest?.('tr');
    if (row) row.style.background = checked ? '#d1fae5' : '#fef9c3';

    await db.collection('exams').doc(examId).update({
      verified: checked,
      verifiedAt: checked ? firebase.firestore.FieldValue.serverTimestamp() : null,
      verifiedBy: checked ? (adminUser?.email || 'admin') : null,
    });
    toast(checked ? '✅ מבחן סומן כנבדק' : '↩️ סימון נבדק הוסר');
  } catch (e) {
    toast('שגיאה: ' + e.message, 'error');
    // Revert on error
    if (cb) cb.checked = !checked;
    const row = cb?.closest?.('tr');
    if (row) row.style.background = !checked ? '#d1fae5' : '#fef9c3';
  }
}

async function editExam(courseId, examId) {
  showSpinner('📂 טוען מבחן...');
  try {
    const exam = await fetchExam(examId);
    if (!exam) { toast('מבחן לא נמצא', 'error'); return; }

    _editingExamId = examId;
    _editingExamHidden = exam.hiddenFromStudents === true;
    // Keep the original model badge when saving edited exams without re-parsing.
    _parsedModel = exam.parsedModel || null;

    showSection('add-exam');

    // ── Show edit-mode banner ───────────────────────────────────
    let banner = document.getElementById('edit-mode-banner');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'edit-mode-banner';
      banner.style.cssText = [
        'background:#fffbeb','border:2px solid #f59e0b','border-radius:10px',
        'padding:.8rem 1.25rem','margin-bottom:1rem',
        'display:flex','align-items:center','justify-content:space-between','gap:.75rem',
        'font-size:.88rem','color:#92400e','flex-wrap:wrap'
      ].join(';');
      const titleSection = document.getElementById('sec-add-exam');
      if (titleSection) titleSection.insertBefore(banner, titleSection.firstChild.nextSibling);
    }
    banner.innerHTML = `
      <span>✏️ <strong>מצב עריכה</strong> — עורך את המבחן: <strong>${esc(exam.title || examId)}</strong></span>
      <button class="btn btn-secondary btn-sm" onclick="cancelEdit()">✕ בטל עריכה</button>`;
    banner.style.display = 'flex';

    // ── Scroll to top of form ───────────────────────────────────
    banner.scrollIntoView({ behavior: 'smooth', block: 'start' });

    // ── Fill form fields (with null guards) ────────────────────
    const set = (id, val) => { const el = document.getElementById(id); if (el) el.value = val ?? ''; };
    set('ae-course', courseId);
    set('ae-title',  exam.title    || '');
    set('ae-year',   exam.year     || '');
    set('ae-sem',    exam.semester || '');
    set('ae-moed',   exam.moed     || '');
    _setLecturers(exam.lecturers || exam.lecturer || []);
    await _setAssignedLecturers(exam.assignedLecturers || []);
    await refreshSubjectSuggestions(true);

    // ── PDF ────────────────────────────────────────────────────
    const pdfUrlEl     = document.getElementById('ae-pdf-url');
    const pdfNameEl    = document.getElementById('ae-pdf-name');
    const pdfClearEl   = document.getElementById('ae-pdf-clear');
    const pdfCurrentEl = document.getElementById('ae-pdf-current');
    if (exam.pdfUrl) {
      if (pdfUrlEl)     pdfUrlEl.value = exam.pdfUrl;
      if (pdfNameEl)    pdfNameEl.textContent = 'PDF קיים (ניתן להחליף)';
      if (pdfClearEl)   pdfClearEl.style.display = '';
      if (pdfCurrentEl) {
        pdfCurrentEl.style.display = '';
        pdfCurrentEl.innerHTML = `קובץ נוכחי: <a href="${safeUrl(exam.pdfUrl)}" target="_blank" rel="noopener" style="color:var(--blue)">פתח PDF ↗</a>`;
      }
    } else {
      clearExamPdf();
    }

    // ── Solution PDF ───────────────────────────────────────────
    const solUrlEl     = document.getElementById('ae-sol-url');
    const solNameEl    = document.getElementById('ae-sol-name');
    const solClearEl   = document.getElementById('ae-sol-clear');
    const solCurrentEl = document.getElementById('ae-sol-current');
    if (exam.solutionPdfUrl) {
      if (solUrlEl)     solUrlEl.value = exam.solutionPdfUrl;
      if (solNameEl)    solNameEl.textContent = 'פתרון קיים (ניתן להחליף)';
      if (solClearEl)   solClearEl.style.display = '';
      if (solCurrentEl) {
        solCurrentEl.style.display = '';
        solCurrentEl.innerHTML = `פתרון נוכחי: <a href="${safeUrl(exam.solutionPdfUrl)}" target="_blank" rel="noopener" style="color:var(--blue)">פתח פתרון ↗</a>`;
      }
    } else {
      clearSolPdf();
    }

    // ── Questions ──────────────────────────────────────────────
    parsedQuestions = (exam.questions || []).map(q => ({
      ...migrateLegacyImageToInlineText({ ...q, inlineImages: normalizeInlineImagesMap(q.inlineImages) }, 'question-image'),
      subject: normalizeQuestionSubject(q.subject || q.topic || ''),
      subs: (q.subs || q.parts || []).map((s, si) => (
        migrateLegacyImageToInlineText({
          ...s,
          ...normalizeSubEntry(s, si),
          inlineImages: normalizeInlineImagesMap(s.inlineImages)
        }, 'sub-image')
      ))
    }));
    _loadedExamImageUrls = collectPersistedInlineImageUrls(exam);

    if (parsedQuestions.length) {
      renderPreview();
    } else {
      const pc = document.getElementById('preview-container');
      if (pc) pc.style.display = 'none';
    }

    toast(`✏️ "${exam.title}" נטען לעריכה`, 'info');
  } catch (e) {
    console.error('editExam error:', e);
    toast('שגיאה בטעינת המבחן: ' + e.message, 'error');
  } finally {
    hideSpinner();
  }
}

function cancelEdit() {
  _editingExamId = null;
  const banner = document.getElementById('edit-mode-banner');
  if (banner) banner.style.display = 'none';
  resetForm();
  toast('העריכה בוטלה', 'info');
}

/* ══════════════════════════════════════════════════════════
   COURSES ADMIN
══════════════════════════════════════════════════════════ */

const DEFAULT_COURSE_ACCESS_SETTINGS = Object.freeze({
  tier: 'free',
  freeLimits: {
    maxVideoOpens: 0,
    maxSubjectSelections: 1,
    maxStarredQuestions: 3,
    maxDoneExams: 3,
  },
  freeAllowedSubjects: [],
  upgradeContentHtml: '',
  purchasePlanId: '',
  promotion: {
    enabled: false,
    badge: '',
    title: '',
    subtitle: '',
    imageUrl: '',
    bullets: [],
    html: '',
    buttonText: 'המשך לרכישה',
  },
  payment: {
    enabled: false,
    price: 0,
    currency: 'ILS',
    durationDays: 365,
  },
});
const _adminCoursesCache = new Map();

function parseCourseFeatureLimit(value, fallback) {
  const n = Number.parseInt(String(value ?? ''), 10);
  if (Number.isNaN(n)) return fallback;
  if (n < 0) return -1;
  return n;
}

function normalizeCourseAccessSettings(raw) {
  const tier = raw?.tier === 'premium' ? 'premium' : 'free';
  const freeLimits = raw?.freeLimits || {};
  const freeAllowedSubjects = [...new Set((Array.isArray(raw?.freeAllowedSubjects) ? raw.freeAllowedSubjects : [])
    .map(s => normalizeQuestionSubject(s))
    .filter(Boolean))];
  const upgradeContentHtml = String(raw?.upgradeContentHtml || '').trim();
  const purchasePlanId = String(raw?.purchasePlanId || '').trim();
  const promotion = raw?.promotion || {};
  const promotionBullets = Array.isArray(promotion.bullets)
    ? promotion.bullets.map(value => String(value || '').trim()).filter(Boolean).slice(0, 6)
    : String(promotion.bullets || '').split(/\r?\n/).map(value => value.trim()).filter(Boolean).slice(0, 6);
  const payment = raw?.payment || {};
  const paymentPrice = Number(payment.price);
  return {
    tier,
    freeLimits: {
      maxVideoOpens: parseCourseFeatureLimit(freeLimits.maxVideoOpens, DEFAULT_COURSE_ACCESS_SETTINGS.freeLimits.maxVideoOpens),
      maxSubjectSelections: parseCourseFeatureLimit(freeLimits.maxSubjectSelections, DEFAULT_COURSE_ACCESS_SETTINGS.freeLimits.maxSubjectSelections),
      maxStarredQuestions: parseCourseFeatureLimit(freeLimits.maxStarredQuestions, DEFAULT_COURSE_ACCESS_SETTINGS.freeLimits.maxStarredQuestions),
      maxDoneExams: parseCourseFeatureLimit(freeLimits.maxDoneExams, DEFAULT_COURSE_ACCESS_SETTINGS.freeLimits.maxDoneExams),
    },
    freeAllowedSubjects,
    upgradeContentHtml,
    purchasePlanId,
    promotion: {
      enabled: promotion.enabled === true,
      badge: String(promotion.badge || '').trim(),
      title: String(promotion.title || '').trim(),
      subtitle: String(promotion.subtitle || '').trim(),
      imageUrl: safeUrl(String(promotion.imageUrl || '').trim()),
      bullets: promotionBullets,
      html: String(promotion.html || '').trim(),
      buttonText: String(promotion.buttonText || 'המשך לרכישה').trim() || 'המשך לרכישה',
    },
    payment: {
      enabled: payment.enabled === true && Number.isFinite(paymentPrice) && paymentPrice > 0,
      price: Number.isFinite(paymentPrice) && paymentPrice > 0 ? Math.round(paymentPrice * 100) / 100 : 0,
      currency: ['ILS', 'USD', 'EUR', 'GBP'].includes(String(payment.currency || '').toUpperCase())
        ? String(payment.currency).toUpperCase()
        : 'ILS',
      durationDays: (() => {
        const days = Math.floor(Number(payment.durationDays || 365));
        return Number.isInteger(days) && days >= 1 && days <= 3650 ? days : 365;
      })(),
    },
  };
}

function parsePromotionBullets(value) {
  return [...new Set(String(value || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean))].slice(0, 6);
}

function parseFreeAllowedSubjectsInput(value) {
  return [...new Set(String(value || '')
    .split(/\r?\n|,/)
    .map(s => normalizeQuestionSubject(s))
    .filter(Boolean))];
}

function describeCourseAccess(settings) {
  const cfg = normalizeCourseAccessSettings(settings);
  if (cfg.tier === 'free') return 'חינם מלא';
  const fmt = n => (n < 0 ? '∞' : String(n));
  const allowlistPart = cfg.freeAllowedSubjects.length
    ? ` · allowlist נושאים ${cfg.freeAllowedSubjects.length}`
    : '';
  const upgradePart = cfg.upgradeContentHtml ? ' · חלון שדרוג מותאם' : '';
  const paymentPart = cfg.payment.enabled
    ? ` · תשלום ${cfg.payment.price} ${cfg.payment.currency}`
    : ' · ללא רכישה אונליין';
  return `פרימיום · וידאו ${fmt(cfg.freeLimits.maxVideoOpens)} · נושאים ${fmt(cfg.freeLimits.maxSubjectSelections)} · מסומנות ${fmt(cfg.freeLimits.maxStarredQuestions)} · בוצעו ${fmt(cfg.freeLimits.maxDoneExams)}${allowlistPart}${upgradePart}${paymentPart}`;
}

async function adminAddCourse() {
  const name    = document.getElementById('c-name').value.trim();
  const code    = document.getElementById('c-code').value.trim();
  const creditsRaw = document.getElementById('c-credits').value.trim();
  const credits = parseFloat(creditsRaw);
  const tier = document.getElementById('c-access-tier')?.value || 'free';
  const accessSettings = normalizeCourseAccessSettings({
    tier,
    freeLimits: {
      maxVideoOpens: document.getElementById('c-limit-videos')?.value,
      maxSubjectSelections: document.getElementById('c-limit-subjects')?.value,
      maxStarredQuestions: document.getElementById('c-limit-stars')?.value,
      maxDoneExams: document.getElementById('c-limit-done')?.value,
    },
    freeAllowedSubjects: parseFreeAllowedSubjectsInput(document.getElementById('c-free-subjects')?.value || ''),
    upgradeContentHtml: '',
    purchasePlanId: document.getElementById('c-purchase-plan-id')?.value || '',
    promotion: {
      enabled: false,
      badge: '',
      title: '',
      subtitle: '',
      imageUrl: '',
      bullets: [],
      buttonText: 'המשך לרכישה',
    },
    payment: { enabled: false, price: 0, currency: 'ILS', durationDays: 365 },
  });
  if (!name || !code) { toast('נא למלא שם וקוד', 'error'); return; }
  if (creditsRaw === '' || isNaN(credits) || credits < 0) { toast('נא למלא נקודות זכות תקינות', 'error'); return; }

  try {
    const id = genId();
    await db.collection('courses').doc(id).set({
      id,
      name,
      code,
      creditPoints: credits,
      icon: randIcon(),
      status: 'draft',  // Default to draft - admin must publish manually
      accessSettings,
      createdAt: firebase.firestore.FieldValue.serverTimestamp(),
    });
    document.getElementById('c-name').value = '';
    document.getElementById('c-code').value = '';
    document.getElementById('c-credits').value = '';
    if (document.getElementById('c-access-tier')) document.getElementById('c-access-tier').value = 'free';
    if (document.getElementById('c-limit-videos')) document.getElementById('c-limit-videos').value = '0';
    if (document.getElementById('c-limit-subjects')) document.getElementById('c-limit-subjects').value = '1';
    if (document.getElementById('c-limit-stars')) document.getElementById('c-limit-stars').value = '3';
    if (document.getElementById('c-limit-done')) document.getElementById('c-limit-done').value = '3';
    if (document.getElementById('c-free-subjects')) document.getElementById('c-free-subjects').value = '';
    if (document.getElementById('c-purchase-plan-id')) document.getElementById('c-purchase-plan-id').value = '';
    toast('✅ קורס נוסף (בסטטוס טיוטה)', 'success');
    await renderCoursesList();
    await populateAllSelects();
    await refreshDashboard();
  } catch (e) {
    toast('שגיאה: ' + e.message, 'error');
  }
}

async function renderCoursesList() {
  const el = document.getElementById('courses-list');
  if (!el) return;
  el.innerHTML = '<div class="spinner"></div>';

  try {
    // Admin always sees all courses (direct query, no filter)
    const snap = await db.collection('courses').orderBy('name').get();
    const courses = snap.docs.map(d => ({ ...d.data(), id: d.id }));
    _adminCoursesCache.clear();
    courses.forEach(c => _adminCoursesCache.set(c.id, c));
    
    if (!courses.length) {
      el.innerHTML = '<div class="empty"><span class="ei">📭</span><h3>אין קורסים</h3></div>';
      return;
    }

    // Count exams per course
    const examSnap = await db.collection('exams').get();
    const examCount = {};
    examSnap.docs.forEach(d => {
      const cid = d.data().courseId;
      examCount[cid] = (examCount[cid] || 0) + 1;
    });

    const rows = courses.map(c => {
      const status = c.status || 'draft';
      const accessLabel = describeCourseAccess(c.accessSettings);
      return `<tr>
      <td style="font-size:1.3rem">${esc(c.icon)}</td>
      <td><strong>${esc(c.name)}</strong></td>
      <td><code>${esc(c.code)}</code></td>
      <td>${examCount[c.id] || 0}</td>
      <td><span style="font-size:.78rem;color:var(--muted)">${esc(accessLabel)}</span></td>
      <td>
        <div class="status-btn-group" data-course-id="${c.id}">
          <button class="status-btn ${status === 'published' ? 'active' : ''}" 
                  onclick="updateCourseStatus('${c.id}', 'published')" 
                  title="פורסם — גלוי לכולם">
            🟢 פורסם
          </button>
          <button class="status-btn ${status === 'admin' ? 'active' : ''}" 
                  onclick="updateCourseStatus('${c.id}', 'admin')" 
                  title="מנהלים — גלוי למנהלים בלבד">
            🔒 מנהלים
          </button>
          <button class="status-btn ${status === 'draft' ? 'active' : ''}" 
                  onclick="updateCourseStatus('${c.id}', 'draft')" 
                  title="טיוטה — מוסתר מכולם">
            📝 טיוטה
          </button>
        </div>
      </td>
      <td><button class="btn btn-secondary btn-sm" onclick="openEditCourse('${c.id}')">✏️ עריכה</button></td>
    </tr>`;
    }).join('');

    el.innerHTML = `<table class="tbl">
      <thead><tr><th>אייקון</th><th>שם</th><th>קוד</th><th>מבחנים</th><th>גישה</th><th>סטטוס</th><th></th></tr></thead>
      <tbody>${rows}</tbody></table>`;
  } catch (e) {
    el.innerHTML = `<p style="color:var(--danger)">שגיאה: ${e.message}</p>`;
  }
}

/**
 * Update course visibility status.
 */
async function updateCourseStatus(courseId, status) {
  const validStatuses = ['published', 'admin', 'draft'];
  if (!validStatuses.includes(status)) {
    toast('סטטוס לא חוקי', 'error');
    return;
  }

  // Optimistic UI update
  const btnGroup = document.querySelector(`.status-btn-group[data-course-id="${courseId}"]`);
  if (btnGroup) {
    btnGroup.querySelectorAll('.status-btn').forEach(btn => btn.classList.remove('active'));
    const btnIndex = status === 'published' ? 0 : status === 'admin' ? 1 : 2;
    btnGroup.querySelectorAll('.status-btn')[btnIndex]?.classList.add('active');
  }

  try {
    await db.collection('courses').doc(courseId).update({
      status,
      statusUpdatedAt: firebase.firestore.FieldValue.serverTimestamp(),
      statusUpdatedBy: adminUser?.email || 'unknown',
    });

    const statusLabels = { published: '🟢 פורסם', admin: '🔒 מנהלים', draft: '📝 טיוטה' };
    toast(`סטטוס עודכן ל: ${statusLabels[status]}`, 'success');
  } catch (e) {
    console.error('updateCourseStatus error:', e);
    toast('שגיאה בעדכון סטטוס: ' + e.message, 'error');
    await renderCoursesList();
  }
}

/* ── Edit Course Modal ─────────────────────────────────────── */

const COURSE_ICONS = ['📐','📊','⚛️','🧮','🔬','🧬','💻','🌍','🏛️','📖',
                      '🎓','🔭','📈','🧪','🔢','📜','🗓️','🖥️','🎯','⚙️',
                      '🔑','🌐','📡','🧲','🔐','🗂️','📋','📌','🏗️','🔍'];

function openEditCourse(id) {
  const course = _adminCoursesCache.get(id);
  if (!course) {
    toast('לא נמצא קורס לעריכה. נסה לרענן את הרשימה.', 'error');
    return;
  }
  const name = course.name || '';
  const code = course.code || '';
  const icon = course.icon || '🎓';
  const creditPoints = course.creditPoints ?? 0;
  const accessSettings = normalizeCourseAccessSettings(course.accessSettings);
  // Remove existing modal if any
  const existing = document.getElementById('edit-course-modal');
  if (existing) existing.remove();

  const iconsHtml = COURSE_ICONS.map(ic => `
    <button type="button" class="icon-pick-btn ${ic === icon ? 'selected' : ''}"
            onclick="selectCourseIcon(this, '${ic}')">${ic}</button>
  `).join('');

  const modal = document.createElement('div');
  modal.id = 'edit-course-modal';
  modal.style.cssText = `
    position:fixed;inset:0;z-index:9999;
    background:rgba(0,0,0,.55);
    display:flex;align-items:flex-start;justify-content:center;
    padding:1.2rem;
    overflow-y:auto;
  `;
  modal.innerHTML = `
    <div style="background:var(--card,#fff);border-radius:16px;padding:2rem;
                width:min(96vw,980px);max-height:88vh;overflow-y:auto;overscroll-behavior:contain;
                box-shadow:0 8px 32px rgba(0,0,0,.2);
                direction:rtl;position:relative;margin:auto 0">
      <button onclick="document.getElementById('edit-course-modal').remove()"
              style="position:absolute;top:1rem;left:1rem;background:none;border:none;
                     font-size:1.3rem;cursor:pointer;color:var(--muted,#888)">✕</button>
      <h3 style="margin:0 0 1.5rem;font-size:1.1rem;font-weight:700">✏️ עריכת קורס</h3>

      <input type="hidden" id="edit-course-id" value="${esc(id)}">

      <div class="form-group">
        <label style="font-weight:600">שם קורס</label>
        <input id="edit-course-name" type="text" value="${esc(name)}"
               placeholder="אנליזה 1">
      </div>

      <div class="form-group">
        <label style="font-weight:600">קוד קורס</label>
        <input id="edit-course-code" type="text" value="${esc(code)}"
               placeholder="104031" dir="ltr">
      </div>

      <div class="form-group">
        <label style="font-weight:600">נקודות זכות</label>
        <input id="edit-course-credits" type="number" min="0" max="20" step="0.5"
               value="${creditPoints}" placeholder="3" dir="ltr">
      </div>

      <div class="form-group">
        <label style="font-weight:600">אייקון</label>
        <div id="edit-course-icon-selected"
             style="font-size:2rem;margin:.35rem 0 .75rem;min-height:2.5rem">${esc(icon) || '🎓'}</div>
        <input type="hidden" id="edit-course-icon" value="${esc(icon) || '🎓'}">
        <div style="display:flex;flex-wrap:wrap;gap:.35rem;max-height:160px;
                    overflow-y:auto;padding:.5rem;border:1.5px solid var(--border,#e5e7eb);
                    border-radius:10px">
          ${iconsHtml}
        </div>
      </div>

      <div class="form-group">
        <label style="font-weight:600">סוג גישה בקורס</label>
        <select id="edit-course-tier">
          <option value="free" ${accessSettings.tier === 'free' ? 'selected' : ''}>חינם לכולם</option>
          <option value="premium" ${accessSettings.tier === 'premium' ? 'selected' : ''}>פרימיום (עם מגבלות לחינם)</option>
        </select>
      </div>
      <div class="form-group">
        <label style="font-weight:600">Purchase Plan ID</label>
        <input id="edit-course-purchase-plan-id" type="text"
          value="${esc(accessSettings.purchasePlanId || '')}" placeholder="linear-1a-semester">
        <small style="color:var(--muted)">מזהה plan ID המדויק מתוך ניהול רכישות וקורסים.</small>
      </div>
      <div class="form-group" style="padding:1rem;border:1px solid var(--border);border-radius:10px;background:#f8fafc">
        <label style="display:flex;align-items:center;gap:.5rem;font-weight:700">
          <input id="edit-course-promotion-enabled" type="checkbox" ${accessSettings.promotion.enabled ? 'checked' : ''}>
          הצג חלון הצעה לפני רכישה
        </label>
        <div class="form-group" style="margin-top:.75rem">
          <label>HTML של חלון ההצעה</label>
          <textarea id="edit-course-promotion-html" rows="10"
            placeholder="<div style='text-align:center'><h2>מבצע מיוחד</h2><p>...</p></div>">${esc(accessSettings.promotion.html)}</textarea>
          <small style="color:var(--muted)">אפשר להזין HTML מלא. סקריפטים והאזנה לאירועים יוסרו אוטומטית.</small>
        </div>
        <div class="form-group"><label>תגית</label><input id="edit-course-promotion-badge" value="${esc(accessSettings.promotion.badge)}" placeholder="מבצע מיוחד"></div>
        <div class="form-group">
          <label>טקסט כפתור</label>
          <input id="edit-course-promotion-button" value="${esc(accessSettings.promotion.buttonText)}" placeholder="המשך לרכישה">
        </div>
        <div class="form-group"><label>כותרת ההצעה</label><input id="edit-course-promotion-title" value="${esc(accessSettings.promotion.title)}" placeholder="גשו לכל פתרונות הקורס"></div>
        <div class="form-group"><label>תת-כותרת</label><textarea id="edit-course-promotion-subtitle" rows="2">${esc(accessSettings.promotion.subtitle)}</textarea></div>
        <div class="form-group">
          <label>תמונת הצעה</label>
          <input id="edit-course-promotion-image-file" type="file" accept="image/png,image/jpeg,image/webp,image/gif"
            onchange="previewPromotionImage(this)">
          <input id="edit-course-promotion-image" type="hidden" value="${esc(accessSettings.promotion.imageUrl)}">
          <small id="edit-course-promotion-image-status" style="color:var(--muted)">
            ${accessSettings.promotion.imageUrl ? 'קיימת תמונה שמורה' : 'JPG, PNG, WebP או GIF עד 5MB'}
          </small>
          <div id="edit-course-promotion-image-preview" style="margin-top:.5rem;${accessSettings.promotion.imageUrl ? '' : 'display:none'}">
            <img src="${esc(accessSettings.promotion.imageUrl)}" alt="תצוגה מקדימה"
              style="display:block;max-width:100%;max-height:180px;border-radius:8px">
          </div>
          <button id="edit-course-promotion-image-remove" type="button" class="btn btn-danger btn-sm"
            style="margin-top:.45rem" onclick="removePromotionImage()"
            ${accessSettings.promotion.imageUrl ? '' : 'disabled'}>
            הסר תמונה
          </button>
        </div>
        <div class="form-group"><label>נקודות יתרון — כל שורה נקודה</label><textarea id="edit-course-promotion-bullets" rows="4">${esc(accessSettings.promotion.bullets.join('\n'))}</textarea></div>
      </div>

      <div class="form-row">
        <div class="form-group">
          <label style="font-weight:600">מגבלת סרטונים לחינם</label>
          <input id="edit-course-limit-videos" type="number" min="-1" step="1" value="${accessSettings.freeLimits.maxVideoOpens}">
        </div>
        <div class="form-group">
          <label style="font-weight:600">מגבלת נושאים לחינם</label>
          <input id="edit-course-limit-subjects" type="number" min="-1" step="1" value="${accessSettings.freeLimits.maxSubjectSelections}">
        </div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label style="font-weight:600">מגבלת שאלות מסומנות לחינם</label>
          <input id="edit-course-limit-stars" type="number" min="-1" step="1" value="${accessSettings.freeLimits.maxStarredQuestions}">
        </div>
        <div class="form-group">
          <label style="font-weight:600">מגבלת מבחנים שבוצעו לחינם</label>
          <input id="edit-course-limit-done" type="number" min="-1" step="1" value="${accessSettings.freeLimits.maxDoneExams}">
        </div>
      </div>
      <div style="margin-top:-.4rem;color:var(--muted);font-size:.74rem">ערך -1 אומר "ללא הגבלה" למשתמשי חינם</div>
      <div class="form-group">
        <label style="font-weight:600">נושאים מותרים לסינון בחינם (אופציונלי)</label>
        <textarea id="edit-course-free-subjects" rows="3"
          placeholder="כל שורה = נושא אחד&#10;אם ריק: כל הנושאים מותרים">${esc((accessSettings.freeAllowedSubjects || []).join('\n'))}</textarea>
      </div>
      <div style="display:flex;gap:.75rem;justify-content:flex-end;margin-top:1.5rem">
        <button class="btn btn-secondary"
                onclick="document.getElementById('edit-course-modal').remove()">ביטול</button>
        <button class="btn btn-primary" onclick="saveEditCourse()">💾 שמור שינויים</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
  // Close on backdrop click
  modal.addEventListener('click', e => { if (e.target === modal) modal.remove(); });
}

function removePromotionImage() {
  const hidden = document.getElementById('edit-course-promotion-image');
  const preview = document.getElementById('edit-course-promotion-image-preview');
  const status = document.getElementById('edit-course-promotion-image-status');
  const file = document.getElementById('edit-course-promotion-image-file');
  const remove = document.getElementById('edit-course-promotion-image-remove');
  if (hidden) hidden.value = '';
  if (file) file.value = '';
  if (preview) {
    preview.style.display = 'none';
    const image = preview.querySelector('img');
    if (image) image.src = '';
  }
  if (status) status.textContent = 'התמונה תוסר בעת השמירה';
  if (remove) remove.disabled = true;
}

function previewPromotionImage(input) {
  const file = input?.files?.[0];
  const preview = document.getElementById('edit-course-promotion-image-preview');
  const remove = document.getElementById('edit-course-promotion-image-remove');
  const status = document.getElementById('edit-course-promotion-image-status');
  if (!file || !preview) return;
  if (!file.type.startsWith('image/') || file.size > 5 * 1024 * 1024) {
    input.value = '';
    if (status) status.textContent = 'נא לבחור תמונה עד 5MB';
    return;
  }
  let image = preview.querySelector('img');
  if (!image) {
    image = document.createElement('img');
    image.alt = 'תצוגה מקדימה';
    image.style.cssText = 'display:block;max-width:100%;max-height:180px;border-radius:8px';
    preview.appendChild(image);
  }
  const objectUrl = URL.createObjectURL(file);
  image.onload = () => URL.revokeObjectURL(objectUrl);
  image.src = objectUrl;
  preview.style.display = 'block';
  if (remove) remove.disabled = false;
  if (status) status.textContent = 'התמונה החדשה תועלה בעת השמירה';
}

function selectCourseIcon(btn, icon) {
  document.querySelectorAll('.icon-pick-btn').forEach(b => b.classList.remove('selected'));
  btn.classList.add('selected');
  document.getElementById('edit-course-icon').value = icon;
  document.getElementById('edit-course-icon-selected').textContent = icon;
}

async function saveEditCourse() {
  const id           = document.getElementById('edit-course-id').value;
  const name         = document.getElementById('edit-course-name').value.trim();
  const code         = document.getElementById('edit-course-code').value.trim();
  const icon         = document.getElementById('edit-course-icon').value;
  const creditsRaw  = document.getElementById('edit-course-credits').value.trim();
  const creditPoints = parseFloat(creditsRaw);
  const tier = document.getElementById('edit-course-tier')?.value || 'free';
  const promotionImageInput = document.getElementById('edit-course-promotion-image-file');
  let promotionImageUrl = document.getElementById('edit-course-promotion-image')?.value || '';
  if (promotionImageInput?.files?.[0]) {
    const file = promotionImageInput.files[0];
    if (!file.type.startsWith('image/') || file.size > 5 * 1024 * 1024) {
      toast('התמונה חייבת להיות עד 5MB בפורמט תמונה', 'error');
      return;
    }
    const status = document.getElementById('edit-course-promotion-image-status');
    if (status) status.textContent = 'מעלה תמונה...';
    try {
      const safeName = sanitizeStorageFileName(file.name);
      const ref = storage.ref(`course-promotions/${id}/${Date.now()}-${safeName}`);
      await ref.put(file);
      promotionImageUrl = await ref.getDownloadURL();
    } catch (uploadError) {
      toast('שגיאה בהעלאת תמונת ההצעה: ' + uploadError.message, 'error');
      return;
    }
  }

  const accessSettings = normalizeCourseAccessSettings({
    tier,
    freeLimits: {
      maxVideoOpens: document.getElementById('edit-course-limit-videos')?.value,
      maxSubjectSelections: document.getElementById('edit-course-limit-subjects')?.value,
      maxStarredQuestions: document.getElementById('edit-course-limit-stars')?.value,
      maxDoneExams: document.getElementById('edit-course-limit-done')?.value,
    },
    freeAllowedSubjects: parseFreeAllowedSubjectsInput(document.getElementById('edit-course-free-subjects')?.value || ''),
    upgradeContentHtml: '',
    purchasePlanId: document.getElementById('edit-course-purchase-plan-id')?.value || '',
    promotion: {
      enabled: document.getElementById('edit-course-promotion-enabled')?.checked === true,
      badge: document.getElementById('edit-course-promotion-badge')?.value || '',
      title: document.getElementById('edit-course-promotion-title')?.value || '',
      subtitle: document.getElementById('edit-course-promotion-subtitle')?.value || '',
      imageUrl: promotionImageUrl,
      bullets: parsePromotionBullets(document.getElementById('edit-course-promotion-bullets')?.value || ''),
      html: document.getElementById('edit-course-promotion-html')?.value || '',
      buttonText: document.getElementById('edit-course-promotion-button')?.value || 'המשך לרכישה',
    },
    payment: { enabled: false, price: 0, currency: 'ILS', durationDays: 365 },
  });

  if (!name || !code) { toast('נא למלא שם וקוד', 'error'); return; }
  if (creditsRaw === '' || isNaN(creditPoints) || creditPoints < 0) { toast('נא למלא נקודות זכות תקינות', 'error'); return; }

  const saveBtn = document.querySelector('#edit-course-modal .btn-primary');
  if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'שומר...'; }

  try {
    await db.collection('courses').doc(id).update({
      name,
      code,
      icon,
      creditPoints,
      accessSettings,
      updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
      updatedBy: adminUser?.email || 'unknown',
    });
    document.getElementById('edit-course-modal').remove();
    toast('✅ הקורס עודכן בהצלחה', 'success');
    await renderCoursesList();
    await populateAllSelects();
    await refreshDashboard();
  } catch (e) {
    toast('שגיאה בעדכון: ' + e.message, 'error');
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = '💾 שמור שינויים'; }
  }
}

/* ══════════════════════════════════════════════════════════
   STORE COURSES / PURCHASE OPTIONS
══════════════════════════════════════════════════════════ */

let _storeAdminCourses = [];
let _storeEditorOptions = [];

async function renderStoreCoursesAdmin() {
  const wrap = document.getElementById('store-courses-admin');
  if (!wrap) return;
  wrap.innerHTML = '<div class="spinner" style="margin:2rem auto"></div>';
  try {
    const snap = await db.collection('store_courses').orderBy('order').get();
    _storeAdminCourses = snap.docs.map((doc, index) => ({
      id: doc.id,
      ...doc.data(),
      order: Number.isFinite(Number(doc.data().order)) ? Number(doc.data().order) : index,
    }));
    const idToken = await firebase.auth().currentUser?.getIdToken();
    if (!idToken) throw new Error('נדרש להתחבר מחדש לטעינת נתוני הרכישות');
    const clickStatsResponse = await fetch('/.netlify/functions/track-purchase-entry', {
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
    });
    const clickStatsPayload = await clickStatsResponse.json().catch(() => ({}));
    if (!clickStatsResponse.ok) {
      throw new Error(clickStatsPayload.error || 'לא ניתן לטעון נתוני כניסות לרכישה');
    }
    const clickStats = new Map(Object.entries(clickStatsPayload.stats || {}));
    if (!_storeAdminCourses.length) {
      wrap.innerHTML = `
        <div class="empty" style="padding:2rem">
          <span class="ei">🛒</span>
          <h3>אין קורסי רכישה עדיין</h3>
          <p>הוסף קורס ומסלול רכישה כדי להציג אותם באתר הציבורי.</p>
          <button class="btn btn-primary" onclick="openStoreCourseEditor()">+ קורס לרכישה</button>
        </div>`;
      return;
    }
    wrap.innerHTML = `
      <div class="store-admin-list">
        ${_storeAdminCourses.sort((a, b) => a.order - b.order).map((course, index) => `
          <article class="store-admin-card ${course.active === false ? 'inactive' : ''}">
            <div class="store-admin-card-head">
              <div>
                <h3>${esc(course.title || course.id)}</h3>
                <p>${esc(course.description || '')}</p>
              </div>
              <span class="badge ${course.active === false ? '' : 'b-done'}">${course.active === false ? 'לא פעיל' : 'פעיל'}</span>
            </div>
            <div class="store-admin-clicks">
              <div class="store-admin-click-total">
                <strong>${Number(clickStats.get(course.id)?.totalClicks || 0).toLocaleString('he-IL')}</strong>
                <span>כניסות למחיר ולרכישה</span>
              </div>
              <div class="store-admin-click-sources">
                <span>דף ראשי: ${Number(clickStats.get(course.id)?.sources?.main || 0).toLocaleString('he-IL')}</span>
                <span>מתוך קורס: ${Number(clickStats.get(course.id)?.sources?.course || 0).toLocaleString('he-IL')}</span>
                <span>מתוך וידאו: ${Number(clickStats.get(course.id)?.sources?.video || 0).toLocaleString('he-IL')}</span>
              </div>
            </div>
            <div class="store-admin-options">
              ${(Array.isArray(course.options) ? course.options : []).sort((a, b) => Number(a.order) - Number(b.order)).map(option => `
                <div class="store-admin-option">
                  <strong>${esc(option.title || option.id)}</strong>
                  <span>₪${Number(option.price || 0).toLocaleString('he-IL')}</span>
                  <span>${Number(option.durationDays || 365)} ימים</span>
                  <span>${option.active === false ? 'לא פעיל' : 'פעיל'}</span>
                </div>`).join('')}
            </div>
            <div class="store-admin-actions">
              <button class="btn btn-secondary btn-sm" onclick="moveStoreCourse('${esc(course.id)}',-1)" ${index === 0 ? 'disabled' : ''}>↑</button>
              <button class="btn btn-secondary btn-sm" onclick="moveStoreCourse('${esc(course.id)}',1)" ${index === _storeAdminCourses.length - 1 ? 'disabled' : ''}>↓</button>
              <button class="btn btn-secondary btn-sm" onclick="toggleStoreCourse('${esc(course.id)}')">${course.active === false ? 'הפעל' : 'השבת'}</button>
              <button class="btn btn-primary btn-sm" onclick="openStoreCourseEditor('${esc(course.id)}')">עריכה</button>
              <button class="btn btn-danger btn-sm" onclick="deleteStoreCourse('${esc(course.id)}')">מחיקה</button>
            </div>
          </article>`).join('')}
      </div>`;
  } catch (error) {
    wrap.innerHTML = `<div class="form-error show">${esc(error.message)}</div>`;
  }
}

async function openStoreCourseEditor(courseId) {
  document.getElementById('store-course-editor')?.remove();
  const course = _storeAdminCourses.find(item => item.id === courseId) || {
    id: '',
    title: '',
    linkedCourseId: '',
    description: '',
    active: true,
    postPurchaseTier: 'premium',
    order: _storeAdminCourses.length,
    options: [],
  };
  let linkedCourseOptions = [..._adminCoursesCache.values()];
  if (!linkedCourseOptions.length) {
    try {
      const courseSnap = await db.collection('courses').get();
      linkedCourseOptions = courseSnap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    } catch (error) {
      toast('שגיאה בטעינת רשימת הקורסים: ' + error.message, 'error');
    }
  }
  linkedCourseOptions.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'he'));
  _storeEditorOptions = (course.options || []).map((option, index) => ({
    id: option.id || genId(),
    title: option.title || '',
    price: Number(option.price || 0),
    durationDays: Number(option.durationDays || 365),
    planId: option.planId || option.id || '',
    features: Array.isArray(option.features) ? [...option.features] : String(option.features || '').split(/\r?\n/).filter(Boolean),
    active: option.active !== false,
    order: Number.isFinite(Number(option.order)) ? Number(option.order) : index,
  }));

  const modal = document.createElement('div');
  modal.id = 'store-course-editor';
  modal.className = 'admin-modal-overlay';
  modal.innerHTML = `
    <div class="admin-modal store-course-editor-card">
      <div style="display:flex;justify-content:space-between;gap:1rem">
        <h3>${course.id ? 'עריכת קורס רכישה' : 'קורס רכישה חדש'}</h3>
        <button class="modal-close" onclick="document.getElementById('store-course-editor').remove()">✕</button>
      </div>
      <div class="form-group"><label>שם הקורס</label><input id="store-course-title" value="${esc(course.title || '')}"></div>
      <div class="form-group">
        <label>קורס באתר שיקבל את הגישה</label>
        <select id="store-course-linked">
          <option value="">— בחר קורס —</option>
          ${linkedCourseOptions.map(item => `
            <option value="${esc(item.id)}" ${item.id === course.linkedCourseId ? 'selected' : ''}>
              ${esc(item.name || item.id)}${item.code ? ` (${esc(item.code)})` : ''}
            </option>`).join('')}
        </select>
        <small style="color:var(--muted)">הבחירה נשמרת עם מזהה הקורס המדויק מ-Firestore.</small>
      </div>
      <div class="form-group"><label>תיאור</label><textarea id="store-course-description" rows="3">${esc(course.description || '')}</textarea></div>
      <div class="form-group">
        <label>רמת המשתמש אחרי הרכישה</label>
        <select id="store-course-post-tier">
          <option value="free" ${course.postPurchaseTier === 'free' ? 'selected' : ''}>חינם</option>
          <option value="basic" ${course.postPurchaseTier === 'basic' ? 'selected' : ''}>בסיסי</option>
          <option value="premium" ${!course.postPurchaseTier || course.postPurchaseTier === 'premium' ? 'selected' : ''}>פרימיום</option>
        </select>
        <small style="color:var(--muted)">המערכת לא תוריד משתמש שכבר נמצא ברמה גבוהה יותר.</small>
      </div>
      <label style="display:flex;gap:.5rem;align-items:center;margin:.5rem 0 1rem"><input id="store-course-active" type="checkbox" ${course.active !== false ? 'checked' : ''}>קורס פעיל</label>
      <div class="store-editor-head"><strong>מסלולי רכישה</strong><button class="btn btn-secondary btn-sm" onclick="addStoreOption()">+ מסלול</button></div>
      <div id="store-editor-options"></div>
      <div id="store-editor-error" class="form-error"></div>
      <div style="display:flex;justify-content:flex-end;gap:.6rem;margin-top:1rem">
        <button class="btn btn-secondary" onclick="document.getElementById('store-course-editor').remove()">ביטול</button>
        <button class="btn btn-primary" onclick="saveStoreCourse('${esc(course.id)}',${Number(course.order) || 0})">שמירה</button>
      </div>
    </div>`;
  document.body.appendChild(modal);
  renderStoreOptionEditors();
}

function renderStoreOptionEditors() {
  const wrap = document.getElementById('store-editor-options');
  if (!wrap) return;
  wrap.innerHTML = _storeEditorOptions.length
    ? _storeEditorOptions.sort((a, b) => a.order - b.order).map((option, index) => `
      <section class="store-option-editor" data-option-index="${index}">
        <div class="store-option-editor-head">
          <strong>מסלול ${index + 1}</strong>
          <label><input type="checkbox" data-field="active" ${option.active ? 'checked' : ''}> פעיל</label>
          <button class="btn btn-secondary btn-sm" onclick="removeStoreOption(${index})">הסר</button>
        </div>
        <div class="form-row">
          <div class="form-group"><label>שם המסלול</label><input data-field="title" value="${esc(option.title)}"></div>
          <div class="form-group"><label>מזהה plan ID</label><input data-field="planId" value="${esc(option.planId)}"></div>
        </div>
        <div class="form-row">
          <div class="form-group"><label>מחיר בש״ח</label><input data-field="price" type="number" min="1" step="0.01" value="${option.price}"></div>
          <div class="form-group"><label>משך גישה בימים</label><input data-field="durationDays" type="number" min="1" max="3650" value="${option.durationDays}"></div>
        </div>
        <div class="form-group"><label>מה כלול (כל שורה נקודה)</label><textarea data-field="features" rows="4">${esc(option.features.join('\n'))}</textarea></div>
      </section>`).join('')
    : '<div style="padding:1rem;color:var(--muted)">אין מסלולים עדיין</div>';
}

function collectStoreOptionEditors() {
  return [...document.querySelectorAll('.store-option-editor')].map((row, index) => {
    const value = field => row.querySelector(`[data-field="${field}"]`)?.value || '';
    const source = _storeEditorOptions[index] || {};
    return {
      id: source.id || genId(),
      title: value('title').trim(),
      planId: value('planId').trim() || source.id,
      price: Number(value('price')),
      durationDays: Math.floor(Number(value('durationDays'))),
      features: value('features').split(/\r?\n/).map(item => item.trim()).filter(Boolean),
      active: row.querySelector('[data-field="active"]')?.checked === true,
      order: index,
    };
  });
}

function addStoreOption() {
  _storeEditorOptions = collectStoreOptionEditors();
  _storeEditorOptions.push({
    id: genId(), title: '', planId: '', price: 99, durationDays: 365,
    features: [], active: true, order: _storeEditorOptions.length,
  });
  renderStoreOptionEditors();
}

function removeStoreOption(index) {
  _storeEditorOptions = collectStoreOptionEditors();
  _storeEditorOptions.splice(index, 1);
  _storeEditorOptions.forEach((option, order) => { option.order = order; });
  renderStoreOptionEditors();
}

async function saveStoreCourse(existingId, order) {
  const title = (document.getElementById('store-course-title')?.value || '').trim();
  const linkedCourseId = (document.getElementById('store-course-linked')?.value || '').trim();
  const description = (document.getElementById('store-course-description')?.value || '').trim();
  const postPurchaseTier = (document.getElementById('store-course-post-tier')?.value || 'premium');
  const active = document.getElementById('store-course-active')?.checked === true;
  const options = collectStoreOptionEditors();
  const error = document.getElementById('store-editor-error');
  const validOptions = options.length && options.every(option =>
    option.title && option.planId && Number.isFinite(option.price) && option.price > 0
    && Number.isInteger(option.durationDays) && option.durationDays > 0);
  if (!title || !linkedCourseId || !validOptions) {
    if (error) {
      error.textContent = 'יש לבחור קורס, למלא שם ולפחות מסלול אחד תקין';
      error.classList.add('show');
    }
    return;
  }
  const id = existingId || genId();
  try {
    await db.collection('store_courses').doc(id).set({
      title, linkedCourseId, description, active, order, postPurchaseTier,
      options, updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
      updatedBy: adminUser?.email || '',
    }, { merge: true });
    toast('קורס הרכישה נשמר', 'success');
    document.getElementById('store-course-editor')?.remove();
    await renderStoreCoursesAdmin();
  } catch (saveError) {
    if (error) {
      error.textContent = saveError.message;
      error.classList.add('show');
    }
  }
}

async function toggleStoreCourse(id) {
  const course = _storeAdminCourses.find(item => item.id === id);
  if (!course) return;
  await db.collection('store_courses').doc(id).update({ active: course.active === false });
  await renderStoreCoursesAdmin();
}

async function deleteStoreCourse(id) {
  if (!confirm('למחוק את קורס הרכישה?')) return;
  await db.collection('store_courses').doc(id).delete();
  await renderStoreCoursesAdmin();
}

async function moveStoreCourse(id, delta) {
  const ordered = [..._storeAdminCourses].sort((a, b) => a.order - b.order);
  const index = ordered.findIndex(item => item.id === id);
  const target = index + delta;
  if (index < 0 || target < 0 || target >= ordered.length) return;
  [ordered[index], ordered[target]] = [ordered[target], ordered[index]];
  const batch = db.batch();
  ordered.forEach((course, order) => batch.update(db.collection('store_courses').doc(course.id), { order }));
  await batch.commit();
  await renderStoreCoursesAdmin();
}

/* ══════════════════════════════════════════════════════════
   LEGAL — Terms of Use Management
══════════════════════════════════════════════════════════ */

async function renderLegalSection() {
  const el = document.getElementById('legal-current');
  const faviconEl = document.getElementById('favicon-current');
  if (faviconEl) faviconEl.innerHTML = '<span style="color:var(--muted)">טוען...</span>';
  if (!el) return;
  el.innerHTML = '<span style="color:var(--muted)">טוען...</span>';
  try {
    const doc  = await db.collection('settings').doc('global').get();
    const data = doc.exists ? doc.data() : {};
    const brandingSnap = await db.collection('settings').doc('site_branding').get();
    const faviconUrl = brandingSnap.exists ? String(brandingSnap.data()?.faviconUrl || '') : '';
    if (faviconEl) {
      faviconEl.innerHTML = faviconUrl
        ? `<div style="display:flex;align-items:center;gap:.75rem"><img src="${esc(faviconUrl)}" alt="Favicon" style="width:48px;height:48px;border-radius:10px;object-fit:contain;background:#f8fafc;border:1px solid var(--border)"><span>אייקון מותאם אישית פעיל</span></div>`
        : '<span>מוצג אייקון VaultAU המובנה.</span>';
    }
    const url  = data.termsUrl;
    const updatedAt = data.termsUpdatedAt?.toDate?.();
    if (url) {
      const dateStr = updatedAt ? updatedAt.toLocaleDateString('he-IL') : 'לא ידוע';
      el.innerHTML = `
        <div style="display:flex;align-items:center;gap:1rem;flex-wrap:wrap">
          <span>📄 <strong>terms-of-use.pdf</strong></span>
          <span style="color:var(--muted);font-size:.82rem">עודכן: ${dateStr}</span>
          <a href="${url}" target="_blank" rel="noopener noreferrer"
             class="btn btn-secondary btn-sm">👁️ צפה בקובץ</a>
        </div>`;
    } else {
      el.innerHTML = '<span style="color:var(--muted)">לא הועלה קובץ תנאי שימוש עדיין.</span>';
    }
  } catch (e) {
    el.innerHTML = `<span style="color:var(--danger)">שגיאה: ${e.message}</span>`;
  }
}

async function uploadSiteFavicon() {
  const input = document.getElementById('favicon-file-input');
  const status = document.getElementById('favicon-upload-status');
  const file = input?.files?.[0];
  if (!file) {
    toast('נא לבחור תמונת Favicon', 'error');
    return;
  }
  const allowedTypes = [
    'image/png', 'image/jpeg', 'image/webp', 'image/gif',
    'image/svg+xml', 'image/x-icon', 'image/vnd.microsoft.icon',
  ];
  if (!allowedTypes.includes(file.type)) {
    toast('אפשר להעלות PNG, JPG, WebP, GIF, SVG או ICO בלבד', 'error');
    return;
  }
  if (file.size > 2 * 1024 * 1024) {
    toast('ה-Favicon חייב להיות עד 2MB', 'error');
    return;
  }
  const button = document.querySelector('#sec-legal [onclick="uploadSiteFavicon()"]');
  if (button) { button.disabled = true; button.textContent = 'מעלה...'; }
  try {
    const safeName = sanitizeStorageFileName(file.name);
    const ref = storage.ref(`site-branding/favicon-${Date.now()}-${safeName}`);
    const snapshot = await ref.put(file);
    const faviconUrl = await snapshot.ref.getDownloadURL();
    await db.collection('settings').doc('site_branding').set({
      faviconUrl,
      updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
      updatedBy: firebase.auth().currentUser?.email || '',
    }, { merge: true });
    applySiteFavicon(faviconUrl);
    if (input) input.value = '';
    if (status) status.textContent = 'ה-Favicon עודכן באתר.';
    toast('האייקון של האתר עודכן', 'success');
    await renderLegalSection();
  } catch (error) {
    console.error('uploadSiteFavicon error:', error);
    toast('שגיאה בהעלאת ה-Favicon: ' + error.message, 'error');
  } finally {
    if (button) { button.disabled = false; button.textContent = '⬆️ העלאת Favicon'; }
  }
}

async function removeSiteFavicon() {
  if (!confirm('להחזיר את אייקון VaultAU המובנה?')) return;
  try {
    await db.collection('settings').doc('site_branding').set({
      faviconUrl: firebase.firestore.FieldValue.delete(),
      updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
      updatedBy: firebase.auth().currentUser?.email || '',
    }, { merge: true });
    applySiteFavicon('/favicon.svg');
    toast('אייקון ברירת המחדל שוחזר', 'success');
    await renderLegalSection();
  } catch (error) {
    console.error('removeSiteFavicon error:', error);
    toast('שגיאה בשחזור האייקון: ' + error.message, 'error');
  }
}

async function uploadTermsFile() {
  const input    = document.getElementById('legal-file-input');
  const statusEl = document.getElementById('legal-upload-status');
  const file     = input?.files?.[0];
  if (!file) { toast('נא לבחור קובץ PDF', 'error'); return; }
  if (file.type !== 'application/pdf') { toast('יש להעלות קובץ PDF בלבד', 'error'); return; }
  if (file.size > 10 * 1024 * 1024)   { toast('גודל הקובץ חייב להיות עד 10MB', 'error'); return; }

  const uploadBtn = document.querySelector('#sec-legal .btn-primary');
  if (uploadBtn) { uploadBtn.disabled = true; uploadBtn.textContent = 'מעלה...'; }
  if (statusEl)  statusEl.textContent = '';

  try {
    const storageRef  = firebase.storage().ref('legal/terms-of-use.pdf');
    const snapshot    = await storageRef.put(file);
    const downloadUrl = await snapshot.ref.getDownloadURL();

    await db.collection('settings').doc('global').set({
      termsUrl:       downloadUrl,
      termsUpdatedAt: firebase.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });

    toast('✅ קובץ תנאי השימוש עודכן בהצלחה', 'success');
    input.value = '';
    await renderLegalSection();
  } catch (e) {
    console.error('uploadTermsFile error:', e);
    toast('שגיאה בהעלאה: ' + e.message, 'error');
    if (statusEl) statusEl.textContent = 'שגיאה: ' + e.message;
  } finally {
    if (uploadBtn) { uploadBtn.disabled = false; uploadBtn.textContent = '⬆️ העלאה'; }
  }
}

/* ══════════════════════════════════════════════════════════
   DIFFICULTY VOTE STATS  (admin)
══════════════════════════════════════════════════════════ */

const DIFF_LABELS = { easy: 'קל', medium: 'בינוני', hard: 'קשה', unsolved: 'לא פתרתי' };

async function loadExamVoteStats(examId, qIdsStr, btn) {
  const cell = document.getElementById('votes-' + examId);
  if (!cell) return;
  cell.innerHTML = '<span style="color:var(--muted);font-size:.8rem">טוען...</span>';

  try {
    const qIds = qIdsStr ? qIdsStr.split(',').filter(Boolean) : [];
    if (!qIds.length) { cell.innerHTML = '<span style="color:var(--muted);font-size:.8rem">אין שאלות</span>'; return; }

    // Batch fetch in chunks of 30
    const totals = { easy: 0, medium: 0, hard: 0, unsolved: 0 };
    for (let i = 0; i < qIds.length; i += 30) {
      const chunk = qIds.slice(i, i + 30);
      const snap  = await db.collection('questionVotes')
        .where(firebase.firestore.FieldPath.documentId(), 'in', chunk).get();
      snap.docs.forEach(d => {
        const data = d.data();
        Object.keys(totals).forEach(k => { totals[k] += (data[k] || 0); });
      });
    }

    const total = Object.values(totals).reduce((s, n) => s + n, 0);
    if (total === 0) {
      cell.innerHTML = '<span style="color:var(--light);font-size:.8rem">אין נתונים</span>';
      return;
    }

    cell.innerHTML = Object.entries(DIFF_LABELS).map(([key, label]) => {
      const n   = totals[key] || 0;
      const pct = total > 0 ? Math.round(n / total * 100) : 0;
      return n > 0
        ? `<span class="diff-stat-badge">${label}: <strong>${n}</strong> <span style="color:var(--light)">(${pct}%)</span></span>`
        : '';
    }).filter(Boolean).join('');

  } catch(e) {
    cell.innerHTML = `<span style="color:var(--danger);font-size:.8rem">${e.message}</span>`;
  }
}

/* ══════════════════════════════════════════════════════════
   SURVEY MANAGER  (admin)
   Course-targeted campaign model:
   - settings/global.activeSurveyCampaignId → points at the live campaign
   - survey_campaigns/{id} { url, courseId, courseName, active, ... }
   - survey_campaigns/{id}/targets/{uid} { status:'pending'|'done', ... }
     snapshotted from users whose savedCourses contains courseId AT
     ACTIVATION TIME — later joiners are never added.
══════════════════════════════════════════════════════════ */

async function _getActiveSurveyCampaignId() {
  const doc = await db.collection('settings').doc('global').get();
  return doc.exists ? (doc.data().activeSurveyCampaignId || null) : null;
}

async function renderSurveyManager() {
  const statusEl = document.getElementById('survey-status-body');
  const respEl   = document.getElementById('survey-responses-body');
  if (statusEl) statusEl.innerHTML = '<div class="spinner" style="margin:0 auto"></div>';
  if (respEl)   respEl.innerHTML   = '<div class="spinner" style="margin:0 auto"></div>';

  let campaignId = null;
  let campaign   = null;

  // ── Part 1: active campaign status (independent try/catch) ───
  try {
    campaignId = await _getActiveSurveyCampaignId();
    if (campaignId) {
      const cDoc = await db.collection('survey_campaigns').doc(campaignId).get();
      campaign = cDoc.exists ? cDoc.data() : null;
    }
    const isActive = !!(campaign && campaign.active === true);
    const url      = campaign?.url || '';

    let confirmCode = '';
    if (campaignId && isActive) {
      const secretDoc = await db.collection('survey_campaigns').doc(campaignId)
        .collection('secret').doc('code').get();
      confirmCode = secretDoc.exists ? (secretDoc.data().code || '') : '';
    }

    const urlInput    = document.getElementById('survey-url-input');
    const courseSelect = document.getElementById('survey-course-select');
    if (urlInput && url) urlInput.value = url;
    if (courseSelect && campaign?.courseId) courseSelect.value = campaign.courseId;

    if (statusEl) {
      statusEl.innerHTML = `
        <div style="display:flex;align-items:center;gap:1rem;flex-wrap:wrap">
          <div style="
            display:inline-flex;align-items:center;gap:.5rem;
            padding:.5rem 1rem;border-radius:99px;font-weight:600;font-size:.9rem;
            ${isActive
              ? 'background:#dcfce7;color:#166534;border:1.5px solid #86efac'
              : 'background:#f1f5f9;color:#64748b;border:1.5px solid #cbd5e1'}">
            <span style="font-size:1rem">${isActive ? '🟢' : '⚫'}</span>
            ${isActive ? 'סקר פעיל' : 'סקר כבוי'}
          </div>
          ${isActive
            ? `<span style="font-size:.85rem;color:var(--fg)">🎓 קורס: <strong>${esc(campaign.courseName || campaign.courseId || '—')}</strong></span>`
            : ''}
          ${url
            ? `<a href="${esc(url)}" target="_blank" rel="noopener"
                style="font-size:.8rem;color:var(--blue);text-decoration:underline;word-break:break-all">
                ${esc(url.length > 60 ? url.slice(0,60)+'…' : url)}
               </a>`
            : '<span style="color:var(--muted);font-size:.85rem">אין לינק מוגדר</span>'}
        </div>
        ${isActive && confirmCode ? `
        <div style="margin-top:1rem;padding:.85rem 1rem;background:#fffbeb;border:1.5px solid #fde68a;border-radius:.6rem">
          <div style="font-size:.8rem;color:#92400e;margin-bottom:.35rem">
            🔑 קוד אימות (יש להוסיפו להודעת האישור של הטופס ב-Google Forms)
          </div>
          <div style="display:flex;align-items:center;gap:.6rem">
            <code style="font-size:1.3rem;font-weight:700;letter-spacing:.15em;color:#92400e">${esc(confirmCode)}</code>
            <button class="btn btn-secondary btn-sm" onclick="navigator.clipboard.writeText('${esc(confirmCode)}').then(()=>toast('קוד הועתק','info'))">📋 העתק</button>
          </div>
        </div>` : ''}`;
    }
  } catch(e) {
    console.error('renderSurveyManager — campaign error:', e);
    if (statusEl) {
      const isPerms = e.code === 'permission-denied';
      statusEl.innerHTML = isPerms
        ? `<div class="form-error show" style="margin:0">
            <strong>שגיאת הרשאות Firestore</strong><br>
            יש להוסיף חוקים ל-<code>survey_campaigns</code> ב-Firebase Console —
            ראה הוראות למטה.
           </div>`
        : `<p style="color:var(--danger);margin:0">${esc(e.message)}</p>`;
    }
  }

  // ── Part 2: target responses for the active campaign ──────────
  try {
    if (!campaignId || !campaign) {
      if (respEl) respEl.innerHTML = '<p style="color:var(--muted);margin:0">אין סקר פעיל כרגע</p>';
      return;
    }

    const targetsSnap = await db.collection('survey_campaigns').doc(campaignId)
      .collection('targets').get();
    const targets = targetsSnap.docs.map(d => ({ uid: d.id, ...d.data() }));

    const done    = targets.filter(t => t.status === 'done');
    const notDone = targets.filter(t => t.status !== 'done');

    const row = (t, filled) => `<tr${filled ? '' : ' style="opacity:.65"'}>
      <td style="font-size:.82rem">${esc(t.email || t.uid || '—')}</td>
      <td>${esc(t.displayName || '—')}</td>
      <td style="text-align:center">
        ${filled
          ? '<span class="badge" style="background:#dcfce7;color:#166534;border:1px solid #86efac">✓ מילא</span>'
          : '<span class="badge" style="background:#fef2f2;color:#991b1b;border:1px solid #fca5a5">✗ טרם</span>'}
      </td>
    </tr>`;

    if (respEl) {
      respEl.innerHTML = `
        <p style="font-size:.85rem;color:var(--muted);margin:0 0 .8rem">
          ${done.length} מתוך ${targets.length} משתמשים משויכי הקורס מילאו את הסקר
        </p>
        <table class="tbl">
          <thead><tr><th>אימייל</th><th>שם</th><th style="text-align:center">סטטוס</th></tr></thead>
          <tbody>
            ${done.map(t => row(t, true)).join('')}
            ${notDone.map(t => row(t, false)).join('')}
          </tbody>
        </table>`;
    }
  } catch(e) {
    console.error('renderSurveyManager — targets error:', e);
    if (respEl) respEl.innerHTML = `<p style="color:var(--danger);margin:0">${esc(e.message)}</p>`;
  }
}

async function activateSurvey() {
  const url      = document.getElementById('survey-url-input')?.value.trim();
  const courseId = document.getElementById('survey-course-select')?.value.trim();

  if (!courseId) {
    toast('נא לבחור קורס יעד לפני ההפעלה', 'error');
    document.getElementById('survey-course-select')?.focus();
    return;
  }
  if (!url) {
    toast('נא להזין קישור ל-Google Form לפני ההפעלה', 'error');
    document.getElementById('survey-url-input')?.focus();
    return;
  }
  if (!url.startsWith('http')) {
    toast('קישור לא תקין — חייב להתחיל ב-https://', 'error');
    return;
  }

  const btn = document.querySelector('#sec-survey .btn-primary');
  if (btn) { btn.disabled = true; btn.textContent = 'מפעיל...'; }

  try {
    const courses = await fetchCourses();
    const courseName = courses.find(c => c.id === courseId)?.name || courseId;

    // Snapshot every user currently enrolled in this course — later joiners
    // are intentionally excluded (frozen audience at activation time).
    const usersSnap = await db.collection('users')
      .where('savedCourses', 'array-contains', courseId)
      .get();

    if (usersSnap.empty) {
      toast('לא נמצאו משתמשים משויכים לקורס זה — לא הופעל סקר', 'error');
      if (btn) { btn.disabled = false; btn.textContent = '✅ הפעל סקר לקורס'; }
      return;
    }

    if (!confirm(`הסקר יוצג ל-${usersSnap.size} משתמשים המשויכים כרגע לקורס "${courseName}". להמשיך?`)) {
      if (btn) { btn.disabled = false; btn.textContent = '✅ הפעל סקר לקורס'; }
      return;
    }

    // Deactivate any previously active campaign first.
    const prevCampaignId = await _getActiveSurveyCampaignId();
    if (prevCampaignId) {
      await db.collection('survey_campaigns').doc(prevCampaignId).set(
        { active: false }, { merge: true }
      );
    }

    const campaignRef = db.collection('survey_campaigns').doc();
    await campaignRef.set({
      url,
      courseId,
      courseName,
      active: true,
      targetCount: usersSnap.size,
      createdAt: firebase.firestore.FieldValue.serverTimestamp(),
      createdBy: adminUser?.email || null,
    });

    // Generate a 4-digit confirmation code, stored ONLY in an admin-only
    // subcollection (never readable by students). The admin must paste
    // this same code into the Google Form's own "confirmation message"
    // (Settings → Presentation), so a student only ever sees it AFTER
    // actually submitting the form — proving real completion, not just
    // a self-report click.
    const confirmCode = String(Math.floor(1000 + Math.random() * 9000));
    await campaignRef.collection('secret').doc('code').set({ code: confirmCode });

    // Batch-write target docs (Firestore batch limit is 500 writes).
    const docs = usersSnap.docs;
    for (let i = 0; i < docs.length; i += 400) {
      const chunk = docs.slice(i, i + 400);
      const batch = db.batch();
      chunk.forEach(d => {
        const u = d.data();
        batch.set(campaignRef.collection('targets').doc(d.id), {
          status: 'pending',
          email: u.email || '',
          displayName: u.displayName || '',
        });
      });
      await batch.commit();
    }

    await db.collection('settings').doc('global').set(
      { activeSurveyCampaignId: campaignRef.id },
      { merge: true }
    );

    toast(`✅ הסקר הופעל ל-${usersSnap.size} משתמשים בקורס "${courseName}"`, 'success');
    alert(
      `הסקר הופעל בהצלחה!\n\n` +
      `קוד האימות שנוצר: ${confirmCode}\n\n` +
      `חשוב: יש להעתיק קוד זה להודעת האישור (Confirmation message) ` +
      `בהגדרות הטופס בגוגל פורמס (Settings → Presentation → Confirmation message), ` +
      `כדי שהסטודנט יראה אותו רק לאחר שסיים למלא את הסקר בפועל.\n\n` +
      `הקוד מוצג גם בכרטיס הסטטוס למטה בכל עת.`
    );
    renderSurveyManager();
  } catch(e) {
    console.error('activateSurvey error', e);
    toast('שגיאה: ' + e.message, 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '✅ הפעל סקר לקורס'; }
  }
}

async function deactivateSurvey() {
  try {
    const campaignId = await _getActiveSurveyCampaignId();
    if (!campaignId) {
      toast('אין סקר פעיל כרגע', 'info');
      return;
    }
    await db.collection('survey_campaigns').doc(campaignId).set(
      { active: false }, { merge: true }
    );
    await db.collection('settings').doc('global').set(
      { activeSurveyCampaignId: firebase.firestore.FieldValue.delete() },
      { merge: true }
    );
    toast('⛔ הסקר כובה', 'info');
    renderSurveyManager();
  } catch(e) {
    toast('שגיאה: ' + e.message, 'error');
  }
}

async function resetSurveyResponses() {
  const campaignId = await _getActiveSurveyCampaignId();
  if (!campaignId) {
    toast('אין סקר פעיל לאיפוס', 'error');
    return;
  }
  if (!confirm('איפוס יגרום לכל המשתמשים המשויכים לראות את הסקר שוב. להמשיך?')) return;
  try {
    const targetsSnap = await db.collection('survey_campaigns').doc(campaignId)
      .collection('targets').get();
    const docs = targetsSnap.docs;
    for (let i = 0; i < docs.length; i += 400) {
      const chunk = docs.slice(i, i + 400);
      const batch = db.batch();
      chunk.forEach(d => {
        batch.update(d.ref, {
          status: 'pending',
          doneAt: firebase.firestore.FieldValue.delete(),
        });
      });
      await batch.commit();
    }

    // Regenerate the confirmation code so users who already saw the old
    // code (from their first completion) can't reuse it to skip the
    // form the second time around — they must submit it again to see
    // the new code on the confirmation screen.
    const newCode = String(Math.floor(1000 + Math.random() * 9000));
    await db.collection('survey_campaigns').doc(campaignId)
      .collection('secret').doc('code').set({ code: newCode });

    toast('🔄 תשובות אופסו — הסקר יוצג שוב לכל המשויכים', 'info');
    alert(
      `התשובות אופסו וקוד אימות חדש נוצר: ${newCode}\n\n` +
      `יש לעדכן את הודעת האישור בטופס ה-Google Form לקוד החדש הזה.`
    );
    renderSurveyManager();
  } catch(e) {
    toast('שגיאה באיפוס: ' + e.message, 'error');
  }
}


/* ── AI MONITORING DASHBOARD ─────────────────────────────── */
// Token-based pricing (USD per 1M tokens)
const GEMINI_INPUT_PER_M   = 1.25;
const GEMINI_OUTPUT_PER_M  = 5.00;
const CLAUDE_INPUT_PER_M   = 3.00;
const CLAUDE_OUTPUT_PER_M  = 15.00;
// Flat-rate fallback for older docs that lack token counts
const GEMINI_COST_PER_Q    = 0.0025;
const CLAUDE_COST_PER_Q    = 0.0185;
const COST_ALERT_DAILY     = 10;   // alert if daily cost > $10

async function renderAIMonitor() {
  const statsGrid     = document.getElementById('ai-stats-grid');
  const costSummary   = document.getElementById('ai-cost-summary');
  const usageTable    = document.getElementById('ai-usage-table');
  const topUsersEl    = document.getElementById('ai-top-users');
  const alertsEl      = document.getElementById('ai-alerts');
  const hitRateEl     = document.getElementById('ai-hit-rate');
  const errorRateEl   = document.getElementById('ai-error-rate');
  const ratingsEl     = document.getElementById('ai-ratings-summary');
  const errorLogEl    = document.getElementById('ai-error-log');
  if (!statsGrid) return;

  statsGrid.innerHTML   = '<div style="color:var(--muted)">טוען...</div>';
  costSummary.innerHTML = '<div style="color:var(--muted)">טוען...</div>';

  try {
    const todayStr = new Date().toISOString().slice(0, 10);
    const [todaySnap, recentSnap, cacheSnap, ratingsSnap, errorSnap] = await Promise.all([
      db.collection('generate_usage').where('date_key', '==', todayStr).get(),
      db.collection('generate_usage').orderBy('timestamp', 'desc').limit(50).get(),
      db.collection('ai_questions_cache').get(),
      db.collection('question_ratings').orderBy('createdAt', 'desc').limit(100).get(),
      db.collection('generate_usage').where('status', '==', 'error').orderBy('timestamp', 'desc').limit(20).get(),
    ]);

    const todayDocs = todaySnap.docs.map(d => d.data());
    const totalToday  = todayDocs.length;
    const geminiToday = todayDocs.filter(d => d.api === 'gemini').length;
    const claudeToday = todayDocs.filter(d => d.api === 'claude').length;
    const errorToday  = todayDocs.filter(d => d.status === 'error').length;
    const successToday = totalToday - errorToday;
    const cacheDocs   = cacheSnap.size;
    const avgLatency  = totalToday > 0
      ? Math.round(todayDocs.reduce((s, d) => s + (d.latencyMs || 0), 0) / totalToday)
      : 0;
    const uniqueUsers = new Set(todayDocs.map(d => d.uid)).size;

    // Cache hit rate estimation: cached items served vs total requests
    const cachedToday = todayDocs.filter(d => d.cached === true).length;
    const hitRate     = totalToday > 0 ? Math.round(cachedToday / totalToday * 100) : 0;

    // Error rate
    const errorRate   = totalToday > 0 ? (errorToday / totalToday * 100).toFixed(1) : '0';

    // Quality ratings summary
    const ratingsDocs = ratingsSnap.docs.map(d => d.data());
    const thumbsUp    = ratingsDocs.filter(d => d.rating === 'up').length;
    const thumbsDown  = ratingsDocs.filter(d => d.rating === 'down').length;
    const totalRatings = thumbsUp + thumbsDown;
    const satisfactionPct = totalRatings > 0 ? Math.round(thumbsUp / totalRatings * 100) : 0;

    statsGrid.innerHTML = `
      <div class="stat-card"><div class="stat-val">🚀 ${totalToday}</div><div class="stat-lbl">יצירות היום</div></div>
      <div class="stat-card"><div class="stat-val">👤 ${uniqueUsers}</div><div class="stat-lbl">משתמשים פעילים</div></div>
      <div class="stat-card"><div class="stat-val">⚡ ${avgLatency}ms</div><div class="stat-lbl">זמן תגובה ממוצע</div></div>
      <div class="stat-card"><div class="stat-val">📦 ${cacheDocs}</div><div class="stat-lbl">שאלות במטמון</div></div>
      <div class="stat-card"><div class="stat-val">🔷 ${geminiToday}</div><div class="stat-lbl">Gemini</div></div>
      <div class="stat-card"><div class="stat-val">🔶 ${claudeToday}</div><div class="stat-lbl">Claude (fallback)</div></div>
      <div class="stat-card"><div class="stat-val" style="color:${parseFloat(errorRate) > 5 ? '#dc2626' : '#059669'}">${parseFloat(errorRate) > 5 ? '🔴' : '🟢'} ${errorRate}%</div><div class="stat-lbl">שיעור שגיאות</div></div>
      <div class="stat-card"><div class="stat-val" style="color:${hitRate > 50 ? '#059669' : '#f59e0b'}">${hitRate > 50 ? '🟢' : '🟡'} ${hitRate}%</div><div class="stat-lbl">שיעור מטמון</div></div>`;

    const costToday = todayDocs.reduce((sum, d) => {
      if (d.inputTokens || d.outputTokens) {
        const inRate  = d.api === 'claude' ? CLAUDE_INPUT_PER_M  : GEMINI_INPUT_PER_M;
        const outRate = d.api === 'claude' ? CLAUDE_OUTPUT_PER_M : GEMINI_OUTPUT_PER_M;
        return sum + ((d.inputTokens || 0) / 1_000_000 * inRate) + ((d.outputTokens || 0) / 1_000_000 * outRate);
      }
      return sum + (d.api === 'claude' ? CLAUDE_COST_PER_Q : GEMINI_COST_PER_Q);
    }, 0);
    const estMonthly = costToday * 30;
    const costPct = Math.min(Math.round(costToday / COST_ALERT_DAILY * 100), 100);
    const costBarColor = costPct > 80 ? '#dc2626' : costPct > 50 ? '#f59e0b' : '#059669';
    costSummary.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:1rem;padding:.3rem 0">
        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:1rem;text-align:center">
          <div><div style="font-size:1.4rem;font-weight:800;color:#059669">$${costToday.toFixed(4)}</div><div style="font-size:.75rem;color:var(--muted);margin-top:.15rem">עלות היום</div></div>
          <div><div style="font-size:1.4rem;font-weight:800;color:#6366f1">$${estMonthly.toFixed(2)}</div><div style="font-size:.75rem;color:var(--muted);margin-top:.15rem">הערכה חודשית</div></div>
          <div><div style="font-size:1.4rem;font-weight:800;color:#f59e0b">${totalToday > 0 ? (costToday / totalToday * 1000).toFixed(2) : '0'}¢</div><div style="font-size:.75rem;color:var(--muted);margin-top:.15rem">ממוצע לשאלה</div></div>
        </div>
        <div>
          <div style="display:flex;justify-content:space-between;font-size:.72rem;color:var(--muted);margin-bottom:.3rem"><span>תקציב יומי</span><span>$${costToday.toFixed(2)} / $${COST_ALERT_DAILY}</span></div>
          <div style="background:#f3f4f6;border-radius:6px;height:8px;overflow:hidden"><div style="width:${costPct}%;height:100%;background:${costBarColor};border-radius:6px;transition:width .3s"></div></div>
        </div>
      </div>`;

    // \u2500\u2500 Cost Alert \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500
    if (alertsEl) {
      const alerts = [];

      // Count 500 / server errors from the error log
      const errorDocs500 = errorSnap.docs.map(d => d.data()).filter(d =>
        (d.errorMessage || '').includes('[500]') || (d.errorMessage || '').includes('Server error') || (d.errorMessage || '').includes('[client]')
      );
      const errors500Today = errorDocs500.filter(d => d.date_key === todayStr).length;
      if (errors500Today > 0) alerts.push(`🔴 ${errors500Today} שגיאות שרת (500) היום — שאלות לא נוצרו למשתמשים! בדוק לוג שגיאות למטה`);

      if (costToday > COST_ALERT_DAILY) alerts.push(`\u26a0\ufe0f \u05e2\u05dc\u05d5\u05ea \u05d9\u05d5\u05de\u05d9\u05ea ($${costToday.toFixed(2)}) \u05d7\u05d5\u05e8\u05d2\u05ea \u05de-$${COST_ALERT_DAILY}`);
      if (parseFloat(errorRate) > 5) alerts.push(`\u26a0\ufe0f \u05e9\u05d9\u05e2\u05d5\u05e8 \u05e9\u05d2\u05d9\u05d0\u05d5\u05ea \u05d2\u05d1\u05d5\u05d4 (${errorRate}%) \u2014 \u05d1\u05d3\u05d5\u05e7 \u05ea\u05e7\u05d9\u05e0\u05d5\u05ea API`);
      if (estMonthly > 100) alerts.push(`\u26a0\ufe0f \u05d4\u05e2\u05e8\u05db\u05ea \u05e2\u05dc\u05d5\u05ea \u05d7\u05d5\u05d3\u05e9\u05d9\u05ea ($${estMonthly.toFixed(0)}) \u05d7\u05d5\u05e8\u05d2\u05ea \u05de-$100`);
      if (hitRate < 30 && totalToday > 20) alerts.push(`\u2139\ufe0f \u05e9\u05d9\u05e2\u05d5\u05e8 \u05de\u05d8\u05de\u05d5\u05df \u05e0\u05de\u05d5\u05da (${hitRate}%) \u2014 \u05e9\u05e7\u05d5\u05dc \u05dc\u05d4\u05d2\u05d3\u05d9\u05dc TTL`);

      if (alerts.length) {
        alertsEl.innerHTML = alerts.map(a => {
          const isCritical = a.startsWith('🔴');
          const isWarning = a.startsWith('\u26a0\ufe0f');
          const bg = isCritical ? '#fecaca' : isWarning ? '#fef2f2' : '#eff6ff';
          const fg = isCritical ? '#7f1d1d' : isWarning ? '#991b1b' : '#1e40af';
          return `<div style="padding:.5rem .8rem;background:${bg};border-radius:8px;font-size:.85rem;color:${fg};${isCritical ? 'font-weight:700;border:1.5px solid #dc2626' : ''}">${a}</div>`;
        }).join('');
        alertsEl.style.display = 'flex';
      } else {
        alertsEl.innerHTML = '<div style="padding:.5rem .8rem;background:#f0fdf4;border-radius:8px;font-size:.85rem;color:#166534">\u2705 \u05d4\u05db\u05dc \u05ea\u05e7\u05d9\u05df \u2014 \u05d0\u05d9\u05df \u05d4\u05ea\u05e8\u05d0\u05d5\u05ea</div>';
        alertsEl.style.display = 'flex';
      }
    }

    // \u2500\u2500 Quality ratings panel \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500
    if (ratingsEl) {
      if (totalRatings === 0) {
        ratingsEl.innerHTML = '<div style="color:var(--muted);padding:1.5rem;text-align:center;font-size:.9rem">אין דירוגים עדיין</div>';
      } else {
        ratingsEl.innerHTML = `
          <div style="display:flex;flex-direction:column;gap:1rem;padding:.5rem 0">
            <div style="display:flex;align-items:center;justify-content:center;gap:2.5rem">
              <div style="text-align:center"><span style="font-size:2rem">👍</span><div style="font-size:1.5rem;font-weight:800;color:#059669;margin-top:.2rem">${thumbsUp}</div><div style="font-size:.7rem;color:var(--muted)">חיובי</div></div>
              <div style="text-align:center"><span style="font-size:2rem">👎</span><div style="font-size:1.5rem;font-weight:800;color:#dc2626;margin-top:.2rem">${thumbsDown}</div><div style="font-size:.7rem;color:var(--muted)">שלילי</div></div>
            </div>
            <div>
              <div style="display:flex;justify-content:space-between;font-size:.72rem;color:var(--muted);margin-bottom:.3rem"><span>שביעות רצון</span><span>${satisfactionPct}% (${totalRatings} דירוגים)</span></div>
              <div style="background:#f3f4f6;border-radius:6px;height:8px;overflow:hidden">
                <div style="width:${satisfactionPct}%;height:100%;background:linear-gradient(90deg,#22c55e,#059669);border-radius:6px;transition:width .3s"></div>
              </div>
            </div>
          </div>`;
      }
    }

    const recentDocs = recentSnap.docs.map(d => d.data());
    if (!recentDocs.length) {
      usageTable.innerHTML = '<div style="color:var(--muted);padding:1rem">אין נתוני שימוש עדיין</div>';
    } else {
      const rows = recentDocs.map(d => {
        const ts = d.timestamp ? new Date(d.timestamp).toLocaleString('he-IL', { hour:'2-digit', minute:'2-digit', day:'numeric', month:'short' }) : '-';
        const apiBadge = d.api === 'claude'
          ? '<span style="color:#f59e0b;font-weight:600">Claude</span>'
          : d.api === 'none'
          ? '<span style="color:#dc2626;font-weight:600">None</span>'
          : '<span style="color:#6366f1;font-weight:600">Gemini</span>';
        const statusBadge = d.status === 'error'
          ? '<span style="color:#dc2626">✗</span>'
          : '<span style="color:#059669">✓</span>';
        return '<tr><td style="font-size:.8rem">' + ts + '</td><td>' + esc((d.uid || '').slice(0, 8)) + '…</td><td>' + apiBadge + '</td><td>' + statusBadge + '</td><td>' + (d.latencyMs || 0) + 'ms</td><td>' + (d.inputTokens > 0 ? d.inputTokens + ' tok' : (d.promptLength || 0) + ' ch') + '</td><td>' + (d.outputTokens > 0 ? d.outputTokens + ' tok' : (d.responseLength || 0) + ' ch') + '</td></tr>';
      }).join('');

      usageTable.innerHTML = '<table class="tbl" style="width:100%"><thead><tr><th>זמן</th><th>משתמש</th><th>API</th><th>סטטוס</th><th>השהייה</th><th>טוקנים (קלט)</th><th>טוקנים (פלט)</th></tr></thead><tbody>' + rows + '</tbody></table>';
    }

    const userCounts = {};
    todayDocs.forEach(d => { userCounts[d.uid] = (userCounts[d.uid] || 0) + 1; });
    const sorted = Object.entries(userCounts).sort((a, b) => b[1] - a[1]).slice(0, 10);

    if (!sorted.length) {
      topUsersEl.innerHTML = '<div style="color:var(--muted);padding:1rem">אין שימוש היום</div>';
    } else {
      const uids = sorted.map(([uid]) => uid);
      const userDocs = await Promise.all(uids.map(uid => db.collection('users').doc(uid).get()));
      const emailMap = {};
      userDocs.forEach(snap => { if (snap.exists) emailMap[snap.id] = snap.data().email || snap.id; });

      topUsersEl.innerHTML = sorted.map(([uid, count]) => {
        const email = emailMap[uid] || uid.slice(0, 12) + '…';
        const pct = Math.min(Math.round(count / 10 * 100), 100);
        return '<div style="display:flex;align-items:center;gap:.8rem;padding:.4rem 0"><span style="flex:1;font-size:.85rem">' + esc(email) + '</span><div style="flex:2;background:#f3f4f6;border-radius:6px;height:18px;overflow:hidden"><div style="width:' + pct + '%;height:100%;background:linear-gradient(90deg,#667eea,#764ba2);border-radius:6px"></div></div><span style="font-weight:700;min-width:2.5rem;text-align:left">' + count + '</span></div>';
      }).join('');
    }

    // ── Error log panel ─────────────────────────────────────
    if (errorLogEl) {
      const errorDocs = errorSnap.docs.map(d => d.data());
      if (!errorDocs.length) {
        errorLogEl.innerHTML = '<div style="color:#059669;padding:1rem;text-align:center;font-size:.9rem">✅ אין שגיאות אחרונות — הכל תקין</div>';
      } else {
        const errorUids = [...new Set(errorDocs.map(d => d.uid).filter(Boolean))];
        const errorUserDocs = await Promise.all(errorUids.map(uid => db.collection('users').doc(uid).get()));
        const errorEmailMap = {};
        errorUserDocs.forEach(snap => { if (snap.exists) errorEmailMap[snap.id] = snap.data().email || snap.id; });

        const errorRows = errorDocs.map(d => {
          const ts = d.timestamp ? new Date(d.timestamp).toLocaleString('he-IL', { hour:'2-digit', minute:'2-digit', day:'numeric', month:'short' }) : '-';
          const userEmail = d.uid ? (errorEmailMap[d.uid] || d.uid.slice(0, 8) + '…') : 'N/A';
          const apiBadge = d.api === 'claude'
            ? '<span style="color:#f59e0b;font-weight:600">Claude</span>'
            : d.api === 'none'
            ? '<span style="color:#9ca3af;font-weight:600">—</span>'
            : '<span style="color:#6366f1;font-weight:600">Gemini</span>';
          const errMsg = esc(d.errorMessage || 'שגיאה לא ידועה');
          const is500 = (d.errorMessage || '').includes('[500]') || (d.errorMessage || '').includes('Server error') || (d.errorMessage || '').includes('[client]');
          const rowStyle = is500 ? 'background:#fef2f2;font-weight:600' : '';
          return '<tr style="' + rowStyle + '"><td style="font-size:.8rem;white-space:nowrap">' + ts + '</td><td style="font-size:.8rem">' + esc(userEmail) + '</td><td>' + apiBadge + '</td><td style="font-size:.8rem;color:#dc2626;max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + errMsg + '">' + (is500 ? '🔴 ' : '') + errMsg + '</td></tr>';
        }).join('');
        errorLogEl.innerHTML = '<table class="tbl" style="width:100%"><thead><tr><th>זמן</th><th>משתמש</th><th>API</th><th>שגיאה</th></tr></thead><tbody>' + errorRows + '</tbody></table>';
      }
    }

  } catch (e) {
    console.error('AI Monitor error:', e);
    statsGrid.innerHTML = '<div style="color:#dc2626;padding:1rem">שגיאה בטעינה: ' + esc(e.message) + '</div>';
  }
}


async function _loadReportsBadge() {
  try {
    const snap = await db.collection('reports').where('status', '==', 'open').get();
    const visibleOpen = snap.docs.map(d => d.data()).filter(r => !r.adminDeletedAt).length;
    const badge = document.getElementById('reports-badge');
    if (!badge) return;
    if (visibleOpen > 0) { badge.textContent = visibleOpen; badge.style.display = 'inline-block'; }
    else badge.style.display = 'none';
  } catch(e) { console.warn('_loadReportsBadge:', e.message); }
}

/* ══════════════════════════════════════════════════════════════
   REPORTS SECTION
   ═══════════════════════════════════════════════════════════ */

let _reportsCurrentTab = 'open'; // 'open' | 'videos' | 'archived'

async function _fetchReportCourseNames(items) {
  const courseIds = [...new Set(items.map(r => String(r.courseId || '').trim()).filter(Boolean))];
  if (!courseIds.length) return {};

  const settled = await Promise.allSettled(
    courseIds.map(courseId => db.collection('courses').doc(courseId).get())
  );

  const namesById = {};
  settled.forEach((result, idx) => {
    if (result.status !== 'fulfilled') return;
    const doc = result.value;
    if (!doc.exists) return;
    const name = String(doc.data()?.name || '').trim();
    if (name) namesById[courseIds[idx]] = name;
  });
  return namesById;
}

function switchReportsTab(tab) {
  _reportsCurrentTab = tab;
  document.getElementById('reports-tab-open')?.classList.toggle('active', tab === 'open');
  document.getElementById('reports-tab-videos')?.classList.toggle('active', tab === 'videos');
  document.getElementById('reports-tab-archived')?.classList.toggle('active', tab === 'archived');
  _renderReportsContent();
}

async function renderReportsSection() {
  const el = document.getElementById('reports-content');
  if (el) el.innerHTML = '<div class="spinner" style="margin:2rem auto"></div>';

  // update badge with open count
  try {
    const snap = await db.collection('reports').where('status', '==', 'open').get();
    const visibleOpen = snap.docs.map(d => d.data()).filter(r => !r.adminDeletedAt).length;
    const badge = document.getElementById('reports-badge');
    if (badge) {
      if (visibleOpen > 0) { badge.textContent = visibleOpen; badge.style.display = 'inline-block'; }
      else badge.style.display = 'none';
    }
  } catch(e) { /* non-critical */ }

  _renderReportsContent();
}

async function _renderReportsContent() {
  const el = document.getElementById('reports-content');
  if (!el) return;
  el.innerHTML = '<div class="spinner" style="margin:2rem auto"></div>';

  const isArchive = _reportsCurrentTab === 'archived';
  const isVideos  = _reportsCurrentTab === 'videos';
  const status    = isArchive ? 'closed' : 'open';

  try {
    const snap = await db.collection('reports').where('status', '==', status).get();

    let items = snap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .filter(r => !r.adminDeletedAt)
      .sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));

    if (isVideos) items = items.filter(r => r.category === 'lecturer_video_submission');
    const courseNamesById = await _fetchReportCourseNames(items);

    if (!items.length) {
      el.innerHTML = `
        <div class="empty" style="padding:2.5rem;text-align:center">
          <span style="font-size:2rem;display:block;margin-bottom:.5rem">${isArchive ? '🗂️' : isVideos ? '🎬' : '📭'}</span>
          <h3 style="font-weight:600;margin-bottom:.3rem">${isArchive ? 'הארכיון ריק' : isVideos ? 'אין סרטונים בהמתנה לאישור' : 'אין דיווחים פתוחים'}</h3>
          <p style="color:var(--muted);font-size:.88rem">${isArchive ? 'עוד לא נסגרו דיווחים' : isVideos ? 'כל ההגשות טופלו' : 'כל הדיווחים טופלו'}</p>
        </div>`;
      return;
    }

    const rows = items.map(r => {
      const date = r.createdAt?.toDate?.();
      const dateStr = date
        ? date.toLocaleDateString('he-IL', { day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit' })
        : '—';

      const closedDate = r.closedAt?.toDate?.();
      const closedStr  = closedDate
        ? closedDate.toLocaleDateString('he-IL', { day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit' })
        : '—';

      const categoryBadge = r.category === 'bug'
        ? `<span class="badge" style="background:#fef3c7;color:#92400e;border:1px solid #fcd34d">⚠ תקלה</span>`
        : r.category === 'lecturer_delete_request'
          ? `<span class="badge" style="background:#fee2e2;color:#b91c1c;border:1px solid #fca5a5">🗑 בקשת מחיקה ממרצה</span>`
          : r.category === 'lecturer_video_submission'
            ? `<span class="badge" style="background:#dbeafe;color:#1e3a8a;border:1px solid #93c5fd">🎬 סרטון חדש לאישור</span>`
            : `<span class="badge" style="background:#ede9fe;color:#5b21b6;border:1px solid #c4b5fd">✉ פנייה</span>`;

      const typeBadge = r.category === 'contact' && r.typeLabel
        ? `<span class="badge b-blue" style="font-size:.72rem">${esc(r.typeLabel)}</span>`
        : '';

      const courseLabel = String(r.courseName || courseNamesById[r.courseId] || r.courseId || '').trim();
      const examLabel = String(r.examYear || r.examTitle || r.examId || '').trim();
      const sourceLabel = [courseLabel, examLabel].filter(Boolean).join(' ');
      const examInfo = sourceLabel
        ? `<div style="font-size:.78rem;color:var(--muted);margin-top:.25rem">מקור: <strong>${esc(sourceLabel)}</strong></div>`
        : '';

      const closedInfo = isArchive
        ? `<div style="font-size:.75rem;color:var(--muted);margin-top:.3rem;display:flex;flex-direction:column;gap:.15rem">
             <span>נסגר על ידי: <strong>${esc(r.closedByEmail || '—')}</strong> · ${closedStr}</span>
             ${r.closedNote ? `<span style="color:var(--text);font-size:.8rem;margin-top:.15rem">💬 ${esc(r.closedNote)}</span>` : ''}
           </div>`
        : '';

      const responseDate = r.adminResponseAt?.toDate?.();
      const responseStr = responseDate
        ? responseDate.toLocaleDateString('he-IL', { day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit' })
        : '';
      const hasResponse = Boolean(String(r.adminResponseText || '').trim());
      const responseInfo = hasResponse
        ? `<div style="background:#ecfeff;border:1px solid #a5f3fc;border-radius:8px;padding:.65rem .9rem;display:flex;flex-direction:column;gap:.35rem">
             <div style="font-size:.78rem;color:#0e7490;display:flex;align-items:center;gap:.4rem;flex-wrap:wrap">
               <span>✉ תגובת מנהל למשתמש</span>
               ${responseStr ? `<span style="margin-right:auto">${responseStr}</span>` : ''}
             </div>
             <div style="font-size:.88rem;line-height:1.6;white-space:pre-wrap;word-break:break-word">${esc(r.adminResponseText)}</div>
           </div>`
        : '';

      const responseEditor = `
        <div style="display:flex;flex-direction:column;gap:.4rem">
          <label style="font-size:.8rem;color:var(--muted);font-weight:600">${hasResponse ? 'עדכון תגובה למשתמש' : 'תגובה למשתמש'}</label>
          <textarea id="report-admin-response-${r.id}" rows="3" dir="rtl"
            placeholder="כתוב כאן תגובה שתופיע למשתמש..."
            style="width:100%;border:1.5px solid var(--border);border-radius:8px;padding:.7rem;
                   font-family:inherit;font-size:.86rem;resize:vertical;box-sizing:border-box;color:var(--text)">${esc(r.adminResponseText || '')}</textarea>
          <div style="display:flex;justify-content:flex-end">
            <button class="btn btn-primary btn-sm" id="report-admin-response-btn-${r.id}"
              onclick="saveReportResponse('${esc(r.id)}')">${hasResponse ? 'עדכן תגובה' : 'שלח תגובה'}</button>
          </div>
        </div>`;

      const actionBtn = isArchive
        ? `<button class="btn btn-sm" style="background:#fee2e2;color:#b91c1c;border-color:#fca5a5"
           onclick="deleteReport('${esc(r.id)}')">🗑 הסר מהפאנל</button>`
        : `<button class="btn btn-secondary btn-sm" onclick="closeReport('${esc(r.id)}')">✓ סגור תקלה</button>`;

      const videoReviewPanel = (r.category === 'lecturer_video_submission' && r.submissionId)
        ? `<div id="lvr-panel-${esc(r.id)}" data-submission-id="${esc(r.submissionId)}"
             style="background:#eff6ff;border:1px solid #93c5fd;border-radius:8px;padding:.65rem .9rem;display:flex;flex-direction:column;gap:.5rem">
             <div style="font-size:.78rem;color:#1e3a8a;font-weight:600">🎬 סקירת סרטון שהועלה</div>
             <div style="font-size:.78rem;color:#1e3a8a">
               ${sourceLabel ? `<span>מקור: <strong>${esc(sourceLabel)}</strong></span><br>` : ''}
               <span>שאלה: <strong>${esc(r.questionId || '')}</strong>${r.examId ? ` · מבחן: <strong>${esc(r.examId)}</strong>` : ''}</span>
             </div>
             <div style="display:flex;gap:.4rem;flex-wrap:wrap">
               <button class="btn btn-sm" onclick="openLecturerVideoReview('${esc(r.submissionId)}','${esc(r.id)}')">👁 צפה ואשר/דחה</button>
             </div>
           </div>`
        : '';

      return `
        <div class="ac" style="margin-bottom:.75rem">
          <div style="padding:1rem 1.25rem;display:flex;flex-direction:column;gap:.5rem">
            <div style="display:flex;align-items:center;gap:.5rem;flex-wrap:wrap">
              ${categoryBadge}${typeBadge}
              <span style="font-size:.78rem;color:var(--muted);margin-right:auto">${dateStr}</span>
            </div>
            <div style="font-size:.83rem;color:var(--muted)">
              <strong>${esc(r.userEmail || '—')}</strong>
            </div>
            ${examInfo}
            <div style="background:var(--bg,#f9fafb);border-radius:8px;padding:.65rem .9rem;
                        font-size:.9rem;line-height:1.6;border:1px solid var(--border);
                        white-space:pre-wrap;word-break:break-word">${esc(r.message)}</div>
            ${videoReviewPanel}
            ${responseInfo}
            ${responseEditor}
            ${closedInfo}
            <div style="display:flex;justify-content:flex-end">${actionBtn}</div>
          </div>
        </div>`;
    }).join('');

    el.innerHTML = rows;

  } catch(e) {
    el.innerHTML = `<div style="color:var(--danger);padding:1.5rem">שגיאה בטעינה: ${esc(e.message)}</div>`;
  }
}

async function saveReportResponse(reportId) {
  if (!adminUser) return;

  const ta = document.getElementById(`report-admin-response-${reportId}`);
  const btn = document.getElementById(`report-admin-response-btn-${reportId}`);
  const responseText = ta?.value.trim() || '';

  if (!responseText) {
    toast('נא למלא תגובה לפני השליחה', 'error');
    ta?.focus();
    return;
  }

  if (btn) {
    btn.disabled = true;
    btn.textContent = 'שומר...';
  }

  try {
    await db.collection('reports').doc(reportId).update({
      adminResponseText: responseText,
      adminResponseAt: firebase.firestore.FieldValue.serverTimestamp(),
      adminResponseBy: adminUser.uid || '',
      adminResponseByEmail: adminUser.email || '',
    });
    toast('התגובה נשלחה למשתמש', 'info');
    renderReportsSection();
  } catch (e) {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'שלח תגובה';
    }
    toast('שגיאה בשמירת התגובה: ' + e.message, 'error');
  }
}

function closeReport(reportId) {
  if (!adminUser) return;

  // Remove any existing close modal
  document.getElementById('close-report-modal')?.remove();

  const overlay = document.createElement('div');
  overlay.id = 'close-report-modal';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;z-index:20000;padding:1rem;backdrop-filter:blur(2px)';
  overlay.innerHTML = `
    <div style="background:#fff;border-radius:14px;width:min(94vw,440px);box-shadow:0 20px 60px rgba(0,0,0,.28);direction:rtl;overflow:hidden">
      <div style="display:flex;align-items:center;justify-content:space-between;padding:1rem 1.25rem;border-bottom:1px solid var(--border)">
        <h3 style="margin:0;font-size:1rem;font-weight:700">✓ סגור דיווח</h3>
        <button onclick="document.getElementById('close-report-modal').remove()"
          style="background:none;border:none;cursor:pointer;font-size:1rem;color:var(--muted);padding:.2rem .4rem;border-radius:6px">✕</button>
      </div>
      <div style="padding:1.25rem;display:flex;flex-direction:column;gap:.9rem">
        <div class="form-group" style="margin:0">
          <label style="font-weight:600;font-size:.85rem">הערה לסגירה <span style="font-weight:400;color:var(--muted)">(אופציונלי)</span></label>
          <textarea id="close-report-note" rows="3" dir="rtl"
            placeholder="למשל: טופל, לא ניתן לשחזר..."
            style="width:100%;border:1.5px solid var(--border);border-radius:8px;padding:.75rem;
                   font-family:inherit;font-size:.88rem;resize:vertical;box-sizing:border-box;
                   color:var(--text);margin-top:.35rem"></textarea>
        </div>
        <div id="close-report-err" style="color:var(--danger);font-size:.82rem;display:none"></div>
        <div style="display:flex;justify-content:flex-end;gap:.75rem">
          <button class="btn btn-secondary" onclick="document.getElementById('close-report-modal').remove()">ביטול</button>
          <button class="btn btn-primary" id="close-report-confirm-btn"
            onclick="_doCloseReport('${esc(reportId)}')">✓ אשר סגירה</button>
        </div>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  overlay.addEventListener('click', e => { if (e.target === overlay) overlay.remove(); });
  document.getElementById('close-report-note')?.focus();
}

async function _doCloseReport(reportId) {
  const btn  = document.getElementById('close-report-confirm-btn');
  const note = document.getElementById('close-report-note')?.value.trim() || '';
  const errEl = document.getElementById('close-report-err');
  if (btn) { btn.disabled = true; btn.textContent = 'שומר...'; }

  try {
    const update = {
      status:        'closed',
      closedAt:      firebase.firestore.FieldValue.serverTimestamp(),
      closedBy:      adminUser.uid   || '',
      closedByEmail: adminUser.email || '',
    };
    if (note) update.closedNote = note;
    await db.collection('reports').doc(reportId).update(update);
    document.getElementById('close-report-modal')?.remove();
    toast('הדיווח נסגר והועבר לארכיון', 'info');
    renderReportsSection();
  } catch(e) {
    if (btn) { btn.disabled = false; btn.textContent = '✓ אשר סגירה'; }
    if (errEl) { errEl.textContent = 'שגיאה: ' + e.message; errEl.style.display = 'block'; }
  }
}

async function deleteReport(reportId) {
  if (!confirm('להסיר את הדיווח מהפאנל הניהולי בלבד? המשתמש עדיין יוכל לראות אותו.')) return;
  try {
    const ref = db.collection('reports').doc(reportId);
    const snap = await ref.get();
    if (!snap.exists) {
      toast('הדיווח כבר לא קיים', 'info');
      renderReportsSection();
      return;
    }
    const data = snap.data() || {};

    const update = {
      adminDeletedAt: firebase.firestore.FieldValue.serverTimestamp(),
      adminDeletedBy: adminUser?.uid || '',
      adminDeletedByEmail: adminUser?.email || '',
    };
    if (data.userDeletedAt && !data.bothDeletedAt) {
      update.bothDeletedAt = firebase.firestore.FieldValue.serverTimestamp();
    }

    await ref.update(update);
    toast('הדיווח הוסר מפאנל הניהול', 'info');
    renderReportsSection();
  } catch(e) {
    toast('שגיאה במחיקה: ' + e.message, 'error');
  }
}

/* ══════════════════════════════════════════════════════════
   VIDEO ATTACH MODAL — admin panel (mirrors course.js)
══════════════════════════════════════════════════════════ */

async function openVideoAttachAdminModal(entityId, entityLabel) {
  document.getElementById('video-attach-admin-modal')?.remove();
  let existing = {};
  try {
    const doc = await db.collection('question_videos').doc(entityId).get();
    if (doc.exists) existing = doc.data();
  } catch (e) { console.warn('openVideoAttachAdminModal fetch:', e); }

  function _esc(s) {
    if (!s && s !== 0) return '';
    return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  const overlay = document.createElement('div');
  overlay.id = 'video-attach-admin-modal';
  overlay.className = 'admin-modal-overlay';
  overlay.innerHTML = `
    <div class="admin-modal" style="max-width:460px">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:1rem">
        <h3 style="margin:0;font-size:1rem">🎬 ${_esc(entityLabel)} — צרף סרטון Bunny</h3>
        <button class="btn-icon" onclick="document.getElementById('video-attach-admin-modal').remove()" style="font-size:1.1rem;background:none;border:none;cursor:pointer;color:var(--muted)">✕</button>
      </div>
      <div style="display:flex;flex-direction:column;gap:.8rem">
        <div>
          <label style="font-size:.85rem;color:var(--muted);display:block;margin-bottom:.3rem">Library ID (מספר הספרייה ב-Bunny)</label>
          <input id="vaa-lib" type="text" placeholder="למשל: 123456"
            value="${_esc(existing.libraryId || '')}"
            style="width:100%;box-sizing:border-box;padding:.5rem .7rem;border:1.5px solid var(--border);border-radius:8px;font-size:.9rem;font-family:inherit">
        </div>
        <div>
          <label style="font-size:.85rem;color:var(--muted);display:block;margin-bottom:.3rem">Video ID (ה-GUID של הסרטון ב-Bunny)</label>
          <input id="vaa-vid" type="text" placeholder="למשל: a1b2c3d4-e5f6-7890-abcd-ef1234567890"
            value="${_esc(existing.videoId || '')}"
            style="width:100%;box-sizing:border-box;padding:.5rem .7rem;border:1.5px solid var(--border);border-radius:8px;font-size:.9rem;font-family:inherit">
        </div>
        <div>
          <label style="font-size:.85rem;color:var(--muted);display:block;margin-bottom:.3rem">כותרת (אופציונלי)</label>
          <input id="vaa-title" type="text" placeholder="פתרון לשאלה..."
            value="${_esc(existing.title || '')}"
            style="width:100%;box-sizing:border-box;padding:.5rem .7rem;border:1.5px solid var(--border);border-radius:8px;font-size:.9rem;font-family:inherit">
        </div>
        <div>
          <label style="font-size:.85rem;color:var(--muted);display:block;margin-bottom:.3rem">גישה לסרטון</label>
          <select id="vaa-access-tier"
            style="width:100%;box-sizing:border-box;padding:.5rem .7rem;border:1.5px solid var(--border);border-radius:8px;font-size:.9rem;font-family:inherit">
            <option value="free" ${(existing.accessTier || 'free') !== 'premium' ? 'selected' : ''}>זמין לכולם</option>
            <option value="premium" ${(existing.accessTier || '') === 'premium' ? 'selected' : ''}>פרימיום בלבד</option>
          </select>
        </div>
        <div>
          <label style="font-size:.85rem;color:var(--muted);display:block;margin-bottom:.3rem">דקות תצוגה חינם</label>
          <input id="vaa-preview-minutes" type="number" min="0" max="120" step="0.5"
            value="${Math.max(0, Number(existing.previewSeconds ?? 0) / 60)}"
            style="width:100%;box-sizing:border-box;padding:.5rem .7rem;border:1.5px solid var(--border);border-radius:8px;font-size:.9rem;font-family:inherit">
          <small style="color:var(--muted);font-size:.76rem">חל רק על סרטון פרימיום. 0 מציג את חלון הרכישה מיד.</small>
        </div>
        <p style="font-size:.8rem;color:var(--muted);margin:0;background:#f8fafc;padding:.6rem .8rem;border-radius:8px;line-height:1.6">
          📋 <strong>איך מוצאים את המזהים?</strong><br>
          Bunny Dashboard → Stream Library → בחר סרטון → העתק Library ID (מספר) ו-Video ID (GUID).
        </p>
        <div id="vaa-err" style="color:#ef4444;font-size:.85rem;display:none"></div>
        <div style="display:flex;gap:.6rem;justify-content:flex-end;flex-wrap:wrap">
          ${existing.videoId ? `<button class="btn" style="color:#ef4444;border-color:#ef4444" onclick="detachQuestionVideoAdmin('${_esc(entityId)}')">🗑 הסר סרטון</button>` : ''}
          <button class="btn" onclick="document.getElementById('video-attach-admin-modal').remove()">ביטול</button>
          <button class="btn btn-primary" onclick="saveVideoAttachAdmin('${_esc(entityId)}')">💾 שמור</button>
        </div>
      </div>
    </div>`;

  overlay.addEventListener('click', e => { if (e.target === overlay) overlay.remove(); });
  document.body.appendChild(overlay);
  document.getElementById('vaa-lib')?.focus();
}

async function saveVideoAttachAdmin(entityId) {
  const libraryId = (document.getElementById('vaa-lib')?.value || '').trim();
  const videoId   = (document.getElementById('vaa-vid')?.value || '').trim();
  const title     = (document.getElementById('vaa-title')?.value || '').trim();
  const accessTier = (document.getElementById('vaa-access-tier')?.value || 'free') === 'premium' ? 'premium' : 'free';
  const previewMinutes = Number(document.getElementById('vaa-preview-minutes')?.value || 0);
  const errEl     = document.getElementById('vaa-err');

  if (!libraryId || !videoId) {
    errEl.textContent = 'Library ID ו-Video ID הם שדות חובה';
    errEl.style.display = 'block';
    return;
  }
  if (!/^\d+$/.test(libraryId)) {
    errEl.textContent = 'Library ID חייב להיות מספר בלבד';
    errEl.style.display = 'block';
    return;
  }
  if (!/^[a-zA-Z0-9\-]{8,}$/.test(videoId)) {
    errEl.textContent = 'Video ID לא תקין — יש להעתיק את ה-GUID מ-Bunny';
    errEl.style.display = 'block';
    return;
  }
  if (!Number.isFinite(previewMinutes) || previewMinutes < 0 || previewMinutes > 120) {
    errEl.textContent = 'דקות התצוגה חייבות להיות בין 0 ל-120';
    errEl.style.display = 'block';
    return;
  }

  const btn = document.querySelector('#video-attach-admin-modal .btn-primary');
  if (btn) { btn.disabled = true; btn.textContent = 'שומר...'; }
  try {
    await db.collection('question_videos').doc(entityId).set({
      libraryId,
      videoId,
      title: title || '',
      accessTier,
      previewSeconds: Math.round(previewMinutes * 60),
      updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
    });
    toast('✅ סרטון נשמר בהצלחה', 'success');
    document.getElementById('video-attach-admin-modal')?.remove();
      _refreshAdminVideoButtons();
  } catch (e) {
    if (errEl) { errEl.textContent = 'שגיאה בשמירה: ' + e.message; errEl.style.display = 'block'; }
    if (btn) { btn.disabled = false; btn.textContent = '💾 שמור'; }
  }
}

async function detachQuestionVideoAdmin(entityId) {
  if (!confirm('להסיר את הסרטון מהשאלה?')) return;
  try {
    await db.collection('question_videos').doc(entityId).delete();
    toast('סרטון הוסר', 'info');
    document.getElementById('video-attach-admin-modal')?.remove();
      _refreshAdminVideoButtons();
  } catch (e) {
    toast('שגיאה בהסרה: ' + e.message, 'error');
  }
}

  async function _refreshAdminVideoButtons() {
    const ids = [];
    for (const q of (parsedQuestions || [])) {
      if (q.id) ids.push(q.id);
      for (const s of (q.subs || [])) { if (s.id) ids.push(s.id); }
    }
    if (!ids.length) return;

    const videoSet = new Set();
    for (let i = 0; i < ids.length; i += 30) {
      const chunk = ids.slice(i, i + 30);
      try {
        const snap = await db.collection('question_videos')
          .where(firebase.firestore.FieldPath.documentId(), 'in', chunk).get();
        snap.forEach(d => videoSet.add(d.id));
      } catch (e) { /* ignore */ }
    }

    for (const id of ids) {
      const btn = document.getElementById('vbtn-' + id);
      if (!btn) continue;
      if (videoSet.has(id)) {
        btn.style.background = 'rgba(34,197,94,.12)';
        btn.style.color = '#16a34a';
        btn.style.borderColor = 'rgba(34,197,94,.35)';
        btn.title = 'ערוך סרטון פתרון';
      } else {
        btn.style.background = 'rgba(239,68,68,.1)';
        btn.style.color = '#dc2626';
        btn.style.borderColor = 'rgba(239,68,68,.3)';
        btn.title = 'צרף סרטון פתרון';
      }
    }
  }

/* ══════════════════════════════════════════════════════════
   BROADCAST MESSAGES
   Admins can compose a message and target either ALL users
   or only users who saved a specific course in their personal
   area (savedCourses array). Stored in `broadcasts` collection.
══════════════════════════════════════════════════════════ */

async function renderBroadcastSection() {
  // Populate course dropdown using existing helper
  try { await populateAllSelects(); } catch (_e) {}
  // Make sure form starts in clean state
  resetBroadcastForm();
  renderBroadcastList();
}

function onBroadcastAudienceChange() {
  const v = document.querySelector('input[name="bc-audience"]:checked')?.value || 'all';
  const wrap = document.getElementById('bc-course-wrap');
  if (wrap) wrap.style.display = (v === 'course') ? '' : 'none';
}

function resetBroadcastForm() {
  const t = document.getElementById('bc-title');
  const b = document.getElementById('bc-body');
  const c = document.getElementById('bc-course');
  const err = document.getElementById('bc-error');
  if (t) t.value = '';
  if (b) b.value = '';
  if (c) c.value = '';
  if (err) { err.textContent = ''; err.style.display = 'none'; }
  const allRadio = document.querySelector('input[name="bc-audience"][value="all"]');
  if (allRadio) allRadio.checked = true;
  const regRadio = document.querySelector('input[name="bc-priority"][value="regular"]');
  if (regRadio) regRadio.checked = true;
  onBroadcastAudienceChange();
}

function _bcShowError(msg) {
  const err = document.getElementById('bc-error');
  if (!err) return;
  err.textContent = msg;
  err.style.display = 'block';
}

async function sendBroadcast() {
  const title = (document.getElementById('bc-title')?.value || '').trim();
  const body  = (document.getElementById('bc-body')?.value  || '').trim();
  const audience = document.querySelector('input[name="bc-audience"]:checked')?.value || 'all';
  const priority = document.querySelector('input[name="bc-priority"]:checked')?.value || 'regular';
  const courseId = (document.getElementById('bc-course')?.value || '').trim();
  const btn = document.getElementById('bc-send-btn');
  const err = document.getElementById('bc-error');
  if (err) { err.textContent = ''; err.style.display = 'none'; }

  if (!title) return _bcShowError('יש להזין כותרת');
  if (!body)  return _bcShowError('יש להזין תוכן הודעה');
  if (audience === 'course' && !courseId) return _bcShowError('יש לבחור קורס');

  if (!confirm('לשלוח את ההודעה? לא ניתן לערוך אותה לאחר השליחה.')) return;

  if (btn) { btn.disabled = true; btn.textContent = 'שולח...'; }
  try {
    let courseName = null;
    if (audience === 'course') {
      try {
        const courses = await fetchCourses();
        courseName = courses.find(c => c.id === courseId)?.name || null;
      } catch (_e) {}
    }
    await db.collection('broadcasts').add({
      title,
      body,
      audience,                                  // 'all' | 'course'
      courseId: audience === 'course' ? courseId : null,
      courseName,
      priority,                                  // 'regular' | 'urgent'
      active: true,
      createdAt: firebase.firestore.FieldValue.serverTimestamp(),
      createdBy: adminUser?.email || null,
    });
    toast('ההודעה נשלחה בהצלחה', 'success');
    resetBroadcastForm();
    renderBroadcastList();
  } catch (e) {
    console.error('sendBroadcast error', e);
    _bcShowError('שגיאה בשליחת ההודעה: ' + (e.message || e));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '📣 שלח הודעה'; }
  }
}

async function renderBroadcastList() {
  const list = document.getElementById('bc-list');
  if (!list) return;
  list.innerHTML = '<div style="color:var(--muted);font-size:.85rem">טוען...</div>';
  try {
    const snap = await db.collection('broadcasts')
      .orderBy('createdAt', 'desc')
      .limit(50)
      .get();
    if (snap.empty) {
      list.innerHTML = '<div style="color:var(--muted);font-size:.85rem">לא נשלחו הודעות עדיין</div>';
      return;
    }
    const rows = snap.docs.map(d => {
      const x = d.data();
      const when = x.createdAt?.toDate ? x.createdAt.toDate().toLocaleString('he-IL') : '—';
      const audienceLabel = x.audience === 'course'
        ? `קורס: ${esc(x.courseName || x.courseId || '')}`
        : 'כל המשתמשים';
      const priorityBadge = x.priority === 'urgent'
        ? '<span style="background:#fef3c7;color:#92400e;padding:.1rem .5rem;border-radius:6px;font-size:.7rem;font-weight:700">⚠️ דחופה</span>'
        : '<span style="background:#e0e7ff;color:#3730a3;padding:.1rem .5rem;border-radius:6px;font-size:.7rem;font-weight:700">📥 תיבת הודעות</span>';
      const activeBadge = x.active === false
        ? '<span style="background:#fee2e2;color:#991b1b;padding:.1rem .5rem;border-radius:6px;font-size:.7rem;font-weight:700">לא פעיל</span>'
        : '<span style="background:#dcfce7;color:#166534;padding:.1rem .5rem;border-radius:6px;font-size:.7rem;font-weight:700">פעיל</span>';
      return `
        <div style="border:1px solid var(--border);border-radius:10px;padding:.85rem 1rem;margin-bottom:.75rem;background:#fff">
          <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:.75rem;margin-bottom:.4rem">
            <div style="display:flex;align-items:center;gap:.5rem;flex-wrap:wrap">
              <strong style="font-size:.95rem">${esc(x.title || '')}</strong>
              ${priorityBadge}
              ${activeBadge}
            </div>
            <div style="display:flex;gap:.4rem;flex-shrink:0">
              <button class="btn btn-secondary btn-sm" onclick="toggleBroadcastActive('${d.id}', ${x.active === false ? 'true' : 'false'})">
                ${x.active === false ? 'הפעל' : 'השבת'}
              </button>
              <button class="btn btn-danger btn-sm" onclick="deleteBroadcast('${d.id}')">מחק</button>
            </div>
          </div>
          <div style="font-size:.85rem;color:#374151;white-space:pre-wrap;margin-bottom:.5rem">${esc(x.body || '')}</div>
          <div style="font-size:.72rem;color:var(--muted);display:flex;gap:.85rem;flex-wrap:wrap">
            <span>👥 ${audienceLabel}</span>
            <span>🕒 ${when}</span>
            <span>✉️ ${esc(x.createdBy || '—')}</span>
          </div>
        </div>`;
    }).join('');
    list.innerHTML = rows;
  } catch (e) {
    console.error('renderBroadcastList error', e);
    list.innerHTML = '<div style="color:#b91c1c;font-size:.85rem">שגיאה בטעינת רשימת ההודעות</div>';
  }
}

async function toggleBroadcastActive(id, makeActive) {
  try {
    await db.collection('broadcasts').doc(id).update({ active: !!makeActive });
    toast('עודכן', 'success');
    renderBroadcastList();
  } catch (e) {
    console.error('toggleBroadcastActive error', e);
    toast('שגיאה בעדכון', 'error');
  }
}

async function deleteBroadcast(id) {
  if (!confirm('למחוק את ההודעה לצמיתות?')) return;
  try {
    await db.collection('broadcasts').doc(id).delete();
    toast('ההודעה נמחקה', 'success');
    renderBroadcastList();
  } catch (e) {
    console.error('deleteBroadcast error', e);
    toast('שגיאה במחיקה', 'error');
  }
}

/* ============================================================
   LECTURER VIDEO SUBMISSIONS — admin review / approve / reject
   ============================================================ */

function _lvrFmtTime(s) {
  s = Math.max(0, Math.floor(Number(s) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}
function _lvrParseTime(str) {
  const parts = String(str || '').trim().split(':').map(p => Number(p));
  if (parts.some(n => !Number.isFinite(n) || n < 0)) return NaN;
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return NaN;
}

async function openLecturerVideoReview(submissionId, reportId) {
  document.getElementById('lvr-modal')?.remove();

  let sub;
  try {
    const snap = await db.collection('video_submissions').doc(submissionId).get();
    if (!snap.exists) { toast('ההגשה לא נמצאה', 'error'); return; }
    sub = snap.data();
  } catch (e) {
    toast('שגיאת טעינה: ' + e.message, 'error');
    return;
  }

  // Resolve friendly labels: exam title + question number (sub-question letter if any)
  let examLabel = '';
  let qLabel    = '';
  try {
    if (sub.examId) {
      const exSnap = await db.collection('exams').doc(sub.examId).get();
      if (exSnap.exists) {
        const ex = exSnap.data();
        examLabel = ex.title || ex.name || sub.examId;
        const qs = Array.isArray(ex.questions) ? ex.questions : [];
        // Direct match on top-level question
        let qIdx = qs.findIndex(q => q && q.id === sub.questionId);
        if (qIdx >= 0) {
          qLabel = `שאלה ${qIdx + 1}`;
        } else {
          // Search inside subQuestions of each top-level question
          for (let i = 0; i < qs.length; i++) {
            const subs = Array.isArray(qs[i]?.subQuestions) ? qs[i].subQuestions : [];
            const sIdx = subs.findIndex(s => s && s.id === sub.questionId);
            if (sIdx >= 0) {
              const letter = subs[sIdx].letter || String.fromCharCode(0x05D0 + sIdx);
              qLabel = `שאלה ${i + 1} סעיף ${letter}`;
              break;
            }
          }
        }
      }
    }
  } catch (_) { /* non-fatal */ }
  if (!examLabel) examLabel = sub.examTitle || '';

  _lvrInjectStylesOnce();

  const embedUrl = `https://iframe.mediadelivery.net/embed/${encodeURIComponent(sub.libraryId)}/${encodeURIComponent(sub.videoGuid)}?autoplay=false`;
  const chapters = Array.isArray(sub.chapters) ? sub.chapters : [];
  const headerSub = [examLabel, qLabel].filter(Boolean).join(' — ') || 'סרטון להסבר שאלה';

  const overlay = document.createElement('div');
  overlay.id = 'lvr-modal';
  overlay.className = 'lvr-overlay';
  overlay.innerHTML = `
    <div class="lvr-card" role="dialog" aria-modal="true" aria-labelledby="lvr-title">
      <header class="lvr-header">
        <div class="lvr-header-icon">🎬</div>
        <div class="lvr-header-text">
          <div class="lvr-eyebrow">סקירת סרטון שהועלה</div>
          <h2 id="lvr-title" class="lvr-title-text">${esc(headerSub)}</h2>
        </div>
        <button class="lvr-close" aria-label="סגור" onclick="document.getElementById('lvr-modal').remove()">×</button>
      </header>

      <div class="lvr-body">
        <div class="lvr-video-wrap">
          <iframe src="${embedUrl}" loading="lazy"
            allow="accelerometer; gyroscope; autoplay; encrypted-media; picture-in-picture"
            allowfullscreen></iframe>
        </div>

        <div class="lvr-meta">
          <span class="lvr-meta-icon">👤</span>
          <span>הועלה ע״י <strong>${esc(sub.uploadedByEmail || sub.uploadedByUid || '')}</strong></span>
        </div>

        ${sub.notes ? `
        <section class="lvr-section">
          <div class="lvr-label"><span class="lvr-label-icon">📝</span><span>הערות המעלה</span></div>
          <div class="lvr-notes-box">${esc(sub.notes)}</div>
        </section>` : ''}

        <section class="lvr-section">
          <div class="lvr-section-head">
            <div class="lvr-label"><span class="lvr-label-icon">📑</span><span>פרקים <span class="lvr-muted">· ניתן לערוך לפני אישור</span></span></div>
            <button type="button" class="lvr-btn lvr-btn-ghost lvr-btn-sm" onclick="_lvrAddChapterRow()">＋ פרק</button>
          </div>
          <div id="lvr-chapters" class="lvr-chapters">
            ${chapters.map(c => `
              <div class="lvr-chap-row">
                <input type="text" class="lvr-chap-time" value="${esc(_lvrFmtTime(c.timeSeconds))}" placeholder="00:00">
                <input type="text" class="lvr-chap-title" value="${esc(c.title || '')}" maxlength="200" placeholder="כותרת הפרק">
                <button type="button" class="lvr-btn lvr-btn-ghost lvr-btn-sm lvr-btn-x"
                  onclick="this.parentElement.remove()" aria-label="הסר פרק">×</button>
              </div>`).join('')}
          </div>
        </section>

        <section class="lvr-section">
          <label class="lvr-label" for="lvr-admin-notes">
            <span class="lvr-label-icon">🛠</span><span>הערות אדמין <span class="lvr-muted">· אופציונלי</span></span>
          </label>
          <textarea id="lvr-admin-notes" rows="2" maxlength="4000" class="lvr-input lvr-textarea"
            placeholder="הערות פנימיות (לא יוצג למרצה או לסטודנטים)"></textarea>
        </section>

        <div id="lvr-error" class="lvr-error" hidden></div>
      </div>

      <footer class="lvr-footer">
        <button class="lvr-btn lvr-btn-ghost" onclick="document.getElementById('lvr-modal').remove()">סגור</button>
        <button class="lvr-btn lvr-btn-danger" id="lvr-reject-btn"
          onclick="_lvrDecide('${esc(submissionId)}','${esc(reportId)}','reject')">
          <span class="lvr-btn-icon">✕</span><span>דחה ומחק</span>
        </button>
        <button class="lvr-btn lvr-btn-primary" id="lvr-approve-btn"
          onclick="_lvrDecide('${esc(submissionId)}','${esc(reportId)}','approve')">
          <span class="lvr-btn-icon">✓</span><span>אשר ופרסם</span>
        </button>
      </footer>
    </div>`;
  document.body.appendChild(overlay);
}

function _lvrInjectStylesOnce() {
  if (document.getElementById('lvr-styles')) return;
  const css = `
    .lvr-overlay {
      position: fixed; inset: 0; background: rgba(15, 23, 42, .65);
      backdrop-filter: blur(4px);
      display: flex; align-items: center; justify-content: center;
      z-index: 10000; padding: 1rem;
      animation: lvrFade .15s ease-out;
    }
    @keyframes lvrFade { from { opacity: 0 } to { opacity: 1 } }
    .lvr-card {
      background: #fff; border-radius: 16px;
      width: 100%; max-width: 820px; max-height: 92vh;
      display: flex; flex-direction: column;
      box-shadow: 0 25px 70px -10px rgba(0,0,0,.45), 0 0 0 1px rgba(255,255,255,.05);
      overflow: hidden; direction: rtl;
      animation: lvrPop .18s ease-out;
    }
    @keyframes lvrPop { from { transform: translateY(8px) scale(.98); opacity: 0 } to { transform: none; opacity: 1 } }

    .lvr-header {
      background: linear-gradient(135deg, #1e3a8a 0%, #3b82f6 100%);
      padding: 1rem 1.25rem; color: #fff;
      display: flex; align-items: center; gap: .85rem;
    }
    .lvr-header-icon {
      width: 42px; height: 42px; border-radius: 50%;
      background: rgba(255,255,255,.2); display: inline-flex;
      align-items: center; justify-content: center;
      font-size: 1.3rem; flex-shrink: 0;
    }
    .lvr-header-text { flex: 1; min-width: 0; }
    .lvr-eyebrow {
      font-size: .72rem; opacity: .85; letter-spacing: .04em;
      text-transform: uppercase; margin-bottom: .15rem;
    }
    .lvr-title-text {
      margin: 0; font-size: 1.05rem; font-weight: 600; line-height: 1.3;
      display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
      overflow: hidden;
    }
    .lvr-close {
      background: rgba(255,255,255,.15); border: 0; color: #fff;
      width: 32px; height: 32px; border-radius: 50%;
      font-size: 1.3rem; line-height: 1; cursor: pointer;
      display: inline-flex; align-items: center; justify-content: center;
      transition: background .15s;
    }
    .lvr-close:hover { background: rgba(255,255,255,.3); }

    .lvr-body {
      padding: 1.1rem 1.25rem; overflow-y: auto;
      background: #f8fafc; flex: 1;
      display: flex; flex-direction: column; gap: .9rem;
    }

    .lvr-video-wrap {
      position: relative; padding-top: 56.25%;
      background: #000; border-radius: 12px; overflow: hidden;
      box-shadow: 0 4px 12px rgba(0,0,0,.15);
    }
    .lvr-video-wrap iframe {
      position: absolute; inset: 0; width: 100%; height: 100%; border: 0;
    }

    .lvr-meta {
      display: inline-flex; align-items: center; gap: .4rem;
      font-size: .82rem; color: #475569;
      background: #fff; padding: .45rem .7rem; border-radius: 8px;
      border: 1px solid #e2e8f0; align-self: flex-start;
    }
    .lvr-meta-icon { font-size: .9rem; }

    .lvr-section {
      background: #fff; border: 1px solid #e2e8f0; border-radius: 12px;
      padding: .85rem 1rem;
    }
    .lvr-section-head {
      display: flex; justify-content: space-between; align-items: center;
      margin-bottom: .55rem;
    }
    .lvr-label {
      display: inline-flex; align-items: center; gap: .4rem;
      font-weight: 600; font-size: .88rem; color: #1e293b;
    }
    .lvr-label-icon { font-size: 1rem; }
    .lvr-muted { font-weight: 400; color: #94a3b8; font-size: .78rem; }

    .lvr-notes-box {
      background: #f1f5f9; border: 1px solid #e2e8f0; border-radius: 8px;
      padding: .6rem .8rem; white-space: pre-wrap; font-size: .88rem;
      color: #334155; line-height: 1.5;
    }

    .lvr-input, .lvr-textarea {
      width: 100%; padding: .55rem .7rem;
      border: 1.5px solid #e2e8f0; border-radius: 8px;
      font: inherit; font-size: .88rem; background: #fff;
      transition: border-color .15s, box-shadow .15s;
      box-sizing: border-box;
    }
    .lvr-input:focus, .lvr-textarea:focus {
      outline: 0; border-color: #3b82f6;
      box-shadow: 0 0 0 3px rgba(59,130,246,.15);
    }
    .lvr-textarea { resize: vertical; min-height: 60px; font-family: inherit; }

    .lvr-chapters { display: flex; flex-direction: column; gap: .4rem; }
    .lvr-chap-row {
      display: grid; grid-template-columns: 90px 1fr auto;
      gap: .4rem; align-items: center;
    }
    .lvr-chap-time {
      padding: .5rem .55rem; font-size: .85rem;
      border: 1.5px solid #e2e8f0; border-radius: 8px;
      text-align: center; font-variant-numeric: tabular-nums;
      background: #fff; box-sizing: border-box;
    }
    .lvr-chap-title {
      padding: .5rem .65rem; font-size: .85rem;
      border: 1.5px solid #e2e8f0; border-radius: 8px;
      background: #fff; box-sizing: border-box;
    }
    .lvr-chap-time:focus, .lvr-chap-title:focus {
      outline: 0; border-color: #3b82f6;
      box-shadow: 0 0 0 3px rgba(59,130,246,.15);
    }

    .lvr-btn {
      display: inline-flex; align-items: center; justify-content: center;
      gap: .35rem; padding: .55rem 1rem; border-radius: 10px;
      font: inherit; font-weight: 600; font-size: .88rem;
      cursor: pointer; border: 1.5px solid transparent; line-height: 1;
      transition: background .15s, color .15s, border-color .15s, transform .1s, opacity .15s, box-shadow .15s;
    }
    .lvr-btn:disabled { opacity: .55; cursor: not-allowed; }
    .lvr-btn:active:not(:disabled) { transform: translateY(1px); }
    .lvr-btn-sm { padding: .35rem .65rem; font-size: .78rem; border-radius: 8px; }
    .lvr-btn-icon { font-size: 1rem; line-height: 1; }

    .lvr-btn-ghost {
      background: #fff; color: #475569; border-color: #e2e8f0;
    }
    .lvr-btn-ghost:hover:not(:disabled) {
      background: #f8fafc; border-color: #cbd5e1;
    }
    .lvr-btn-x {
      color: #ef4444; border-color: #fecaca;
    }
    .lvr-btn-x:hover:not(:disabled) { background: #fef2f2; }

    .lvr-btn-primary {
      background: linear-gradient(135deg, #2563eb 0%, #1e40af 100%);
      color: #fff; border-color: transparent;
      box-shadow: 0 2px 8px rgba(37,99,235,.3);
    }
    .lvr-btn-primary:hover:not(:disabled) {
      box-shadow: 0 4px 14px rgba(37,99,235,.45);
    }

    .lvr-btn-danger {
      background: #fff; color: #b91c1c; border-color: #fca5a5;
    }
    .lvr-btn-danger:hover:not(:disabled) {
      background: #fef2f2; border-color: #f87171;
    }

    .lvr-error {
      background: #fef2f2; border: 1px solid #fecaca; color: #b91c1c;
      padding: .55rem .8rem; border-radius: 8px; font-size: .85rem;
    }

    .lvr-footer {
      padding: .85rem 1.25rem; background: #fff;
      border-top: 1px solid #e2e8f0;
      display: flex; gap: .5rem; justify-content: flex-end; flex-wrap: wrap;
    }

    @media (max-width: 600px) {
      .lvr-card { max-height: 100vh; border-radius: 0; }
      .lvr-chap-row { grid-template-columns: 70px 1fr auto; }
    }
  `;
  const style = document.createElement('style');
  style.id = 'lvr-styles';
  style.textContent = css;
  document.head.appendChild(style);
}

function _lvrAddChapterRow() {
  const wrap = document.getElementById('lvr-chapters');
  if (!wrap) return;
  const row = document.createElement('div');
  row.className = 'lvr-chap-row';
  row.innerHTML = `
    <input type="text" class="lvr-chap-time" placeholder="00:00">
    <input type="text" class="lvr-chap-title" placeholder="כותרת הפרק" maxlength="200">
    <button type="button" class="lvr-btn lvr-btn-ghost lvr-btn-sm lvr-btn-x"
      onclick="this.parentElement.remove()" aria-label="הסר פרק">×</button>`;
  wrap.appendChild(row);
}

async function _lvrDecide(submissionId, reportId, action) {
  const errEl  = document.getElementById('lvr-error');
  const apprBtn = document.getElementById('lvr-approve-btn');
  const rejBtn  = document.getElementById('lvr-reject-btn');

  if (errEl) { errEl.hidden = true; errEl.textContent = ''; }

  let chapters = [];
  if (action === 'approve') {
    try {
      const rows = document.querySelectorAll('#lvr-chapters .lvr-chap-row');
      for (const row of rows) {
        const timeStr = row.querySelector('.lvr-chap-time')?.value || '';
        const title   = (row.querySelector('.lvr-chap-title')?.value || '').trim();
        if (!timeStr && !title) continue;
        const t = _lvrParseTime(timeStr);
        if (!Number.isFinite(t)) throw new Error(`זמן לא תקין: ${timeStr}`);
        if (!title) throw new Error(`כותרת חסרה לפרק בזמן ${timeStr}`);
        chapters.push({ timeSeconds: Math.floor(t), title });
      }
    } catch (e) {
      if (errEl) { errEl.textContent = e.message; errEl.hidden = false; }
      return;
    }
  } else if (action === 'reject') {
    if (!confirm('לדחות את הסרטון? הוא יימחק לצמיתות מ-Bunny.')) return;
  }

  if (apprBtn) apprBtn.disabled = true;
  if (rejBtn)  rejBtn.disabled  = true;

  const adminNotes = (document.getElementById('lvr-admin-notes')?.value || '').trim();

  try {
    const idToken = await firebase.auth().currentUser?.getIdToken();
    const r = await fetch('/.netlify/functions/lecturer-video-approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + idToken },
      body: JSON.stringify({
        videoGuid: submissionId,
        action,
        adminNotes,
        ...(action === 'approve' ? { chapters } : {}),
      }),
    });
    if (!r.ok) {
      const err = await r.json().catch(() => ({}));
      throw new Error(err.error || `failed (${r.status})`);
    }

    // Auto-close the report so it leaves the open queue
    if (reportId) {
      try {
        await db.collection('reports').doc(reportId).update({
          status: 'closed',
          closedAt: firebase.firestore.FieldValue.serverTimestamp(),
          closedByEmail: adminUser?.email || '',
          closedNote: action === 'approve' ? 'סרטון אושר ופורסם' : 'סרטון נדחה',
        });
      } catch (_) { /* non-fatal */ }
    }

    toast(action === 'approve' ? '✅ הסרטון פורסם' : '❌ הסרטון נדחה', 'success');
    document.getElementById('lvr-modal')?.remove();
    if (typeof renderReportsSection === 'function') renderReportsSection();
  } catch (e) {
    if (errEl) { errEl.textContent = 'שגיאה: ' + e.message; errEl.hidden = false; }
    if (apprBtn) apprBtn.disabled = false;
    if (rejBtn)  rejBtn.disabled  = false;
  }
}
